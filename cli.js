const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestWaWebVersion,
    Browsers,
} = require("@whiskeysockets/baileys");
const pino = require("pino");
const readline = require("readline");
const { tiktokPlugin } = require("./src/plugins/tiktok");
const commandHandler = require("./src/commands");
const { createRevisionGuard, isClientRevisionRejected, planConnectionStart } = require('./src/baileysVersion');
const { createQrGate, inspectPairingNotification, requestConfirmedPairingCode } = require('./src/baileysPairing');

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const question = (text) => new Promise((resolve) => rl.question(text, resolve));

let isStarting = false;
let currentSock = null;
let isConnected = false;
let reconnectAttempts = 0;
let reconnectTimer = null;
let bootGeneration = 0;
const MAX_RECONNECT_DELAY = 60_000;
const revisionGuard = createRevisionGuard();

function normalizePhoneNumber(phoneNumber) {
    const digits = String(phoneNumber || '').replace(/\D/g, '');
    if (digits.startsWith('0')) return `62${digits.slice(1)}`;
    return digits;
}

function cleanupSock(sock) {
    if (!sock) return;
    try { sock.ev.removeAllListeners(); } catch (_) {}
    try { sock.ws?.close(); } catch (_) {}
    try { sock.end?.(new Error('cleanup')); } catch (_) {}
}

function scheduleReconnect(label, delayOverride) {
    if (reconnectTimer) clearTimeout(reconnectTimer);

    reconnectAttempts++;
    const delay = delayOverride ?? Math.min(3000 * reconnectAttempts, MAX_RECONNECT_DELAY);

    console.log(`↻ Reconnect dijadwalkan (${label}) dalam ${delay}ms...`);

    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        startBot().catch((err) => {
            console.error('[RECONNECT]', err?.message || err);
            scheduleReconnect('retry-failed');
        });
    }, delay);
}

async function requestPairingCodeIfNeeded(sock, qrGate, pairingState) {
    if (sock.authState.creds.registered) { qrGate.dispose(); return; }
    try {
        const enteredNumber = await question('Masukkan nomor WhatsApp (Format internasional, contoh 628xxx): ');
        const phoneNumber = normalizePhoneNumber(enteredNumber);
        const { pairingCode, pairingRef } = await requestConfirmedPairingCode(sock, phoneNumber, { qrGate });
        pairingState.ref = pairingRef;
        console.log('\n🚀 KODE PAIRING TERKONFIRMASI: ' + pairingCode + '\n');
        console.log('Masukkan kode tersebut di WhatsApp > Perangkat tertaut > Tautkan perangkat.\n');
    } catch (error) {
        console.error('\n❌ Kode pairing tidak ditampilkan karena belum dikonfirmasi WhatsApp:', error?.code || error?.message || error);
    } finally { qrGate.dispose(); }
}

async function startBot() {
    if (isStarting) return;
    isStarting = true;

    const myGen = ++bootGeneration;

    if (currentSock) {
        cleanupSock(currentSock);
        currentSock = null;
    }

    isConnected = false;

    let state;
    let saveCreds;
    try {
        ({ state, saveCreds } = await useMultiFileAuthState('auth_session'));
    } catch (error) {
        isStarting = false;
        throw error;
    }
    if (myGen !== bootGeneration) {
        isStarting = false;
        return;
    }

    if (!state.creds.registered && state.creds.me) {
        delete state.creds.me;
        delete state.creds.pairingCode;
        await saveCreds();
        console.log('[PAIRING] State pairing yang belum selesai dibersihkan sebelum mencoba ulang.');
    }

    let plan;
    try {
        plan = await planConnectionStart({ fetchLatestWaWebVersion, revisionGuard });
    } catch (error) {
        isStarting = false;
        throw error;
    }
    if (myGen !== bootGeneration) { isStarting = false; return; }
    if (plan.action === 'defer') {
        isStarting = false;
        console.error('[VERSION 405] WhatsApp masih menerbitkan revisi yang ditolak (' + plan.label + '); koneksi ditunda ' + plan.delayMs + 'ms.');
        scheduleReconnect('revision-still-rejected', plan.delayMs);
        return;
    }
    const { version, label: versionLabel } = plan;
    if (myGen !== bootGeneration) {
        isStarting = false;
        return;
    }

    const sock = makeWASocket({
        version,
        logger: pino({ level: 'silent' }),
        auth: state,
        printQRInTerminal: false,
        browser: Browsers.ubuntu('Chrome'),
        markOnlineOnConnect: false,
        connectTimeoutMs: 60_000,
        keepAliveIntervalMs: 30_000,
        retryRequestDelayMs: 500,
    });

    currentSock = sock;
    isStarting = false;

    const qrGate = createQrGate(sock.ev);
    const pairingState = { ref: undefined };

    sock.ev.on('connection.update', (update) => {
        if (sock !== currentSock) return;

        const { connection, lastDisconnect } = update;

        if (connection === 'open') {
            isConnected = true;
            reconnectAttempts = 0;
            if (reconnectTimer) {
                clearTimeout(reconnectTimer);
                reconnectTimer = null;
            }
            console.log('✅ Bot WhatsApp Modular Aktif!');
            return;
        }

        if (connection === 'close') {
            isConnected = false;

            const statusCode = lastDisconnect?.error?.output?.statusCode ?? lastDisconnect?.error?.statusCode;
            const reason = lastDisconnect?.error?.message || 'Unknown reason';
            const isConflict = statusCode === 440 || /conflict/i.test(reason);
            const isRestart = statusCode === DisconnectReason.restartRequired || statusCode === 515 || /restart/i.test(reason);
            const isLoggedOut = statusCode === DisconnectReason.loggedOut;

            qrGate.dispose();
            cleanupSock(sock);
            if (currentSock === sock) currentSock = null;

            if (isClientRevisionRejected(statusCode)) {
                revisionGuard.reject(versionLabel);
                console.error('[VERSION 405] WhatsApp menolak revisi ' + versionLabel + '. Revisi ini tidak akan dicoba ulang sampai WhatsApp Web menerbitkan revisi baru.');
                scheduleReconnect('revision-405', revisionGuard.blockedDelayMs());
                return;
            }

            if (isLoggedOut) {
                console.log('❌ Session logout/rusak. Hapus folder auth_session lalu pairing ulang.');
                return;
            }

            if (isConflict) {
                console.log(`⚠️ Koneksi tertutup: ${reason} (${statusCode || '-'}) — conflict, reconnect...`);
                scheduleReconnect('conflict');
                return;
            }

            if (isRestart) {
                console.log(`⚠️ Koneksi tertutup: ${reason} (${statusCode || '-'}) — restart total...`);
                scheduleReconnect('restart');
                return;
            }

            console.log(`⚠️ Koneksi tertutup: ${reason} (${statusCode || '-'}) — reconnect...`);
            scheduleReconnect('close');
        }
    });

    sock.ev.on('messages.upsert', async (m) => {
        try {
            if (!isConnected || sock !== currentSock) return;

            const msg = m.messages?.[0];
            if (!msg?.message || msg.key?.fromMe) return;

            const remoteJid = msg.key.remoteJid;
            const rawMessage = (
                msg.message.conversation ||
                msg.message.extendedTextMessage?.text ||
                msg.message.imageMessage?.caption ||
                msg.message.videoMessage?.caption ||
                ''
            ).trim();

            const handledCommand = await commandHandler.handle(sock, msg);
            if (handledCommand) return;

            if (!isConnected || sock !== currentSock) return;

            if (rawMessage.toLowerCase() === 'ping') {
                return await sock.sendMessage(remoteJid, { text: 'pong 🏓' }, { quoted: msg });
            }
            if (['halo', 'hai', 'hi'].includes(rawMessage.toLowerCase())) {
                return await sock.sendMessage(remoteJid, { text: 'Halo! Ketik *!menu* untuk melihat daftar perintah.' }, { quoted: msg });
            }
            if (['produk', 'harga', 'list produk'].includes(rawMessage.toLowerCase())) {
                return await sock.sendMessage(remoteJid, { text: 'Ketik *!produk* untuk melihat list produk dan harga.' }, { quoted: msg });
            }
            await tiktokPlugin(sock, msg, remoteJid, rawMessage);
        } catch (error) {
            console.error('[❌] Error saat memproses pesan:', error?.message || error);
        }
    });

    sock.ev.on('creds.update', saveCreds);

    if (!sock.authState.creds.registered) {
        sock.ws.on('CB:notification,type:link_code_companion_reg', (node) => {
            if (sock !== currentSock) return;
            const inspection = inspectPairingNotification(node, pairingState.ref);
            if (inspection.ok) console.log('[PAIRING] Notifikasi WhatsApp valid (stage: ' + inspection.stage + ').');
            else console.warn('[PAIRING] Notifikasi pairing tidak sesuai ekspektasi:', inspection.problems.join(', '));
        });
        void requestPairingCodeIfNeeded(sock, qrGate, pairingState);
    } else {
        qrGate.dispose();
    }
}

process.on('SIGINT', async () => {
    try {
        if (reconnectTimer) clearTimeout(reconnectTimer);
        cleanupSock(currentSock);
    } finally {
        process.exit(0);
    }
});

startBot().catch((err) => {
    console.error('[FATAL]', err?.message || err);
    scheduleReconnect('boot-failed');
});
