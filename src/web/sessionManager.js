const fs = require('fs/promises');
const path = require('path');
const pino = require('pino');
const {
    default: makeWASocket,
    DisconnectReason,
    fetchLatestWaWebVersion,
    Browsers,
} = require('@whiskeysockets/baileys');
const { tiktokPlugin } = require('../plugins/tiktok');
const commandHandler = require('../commands');
const { createRevisionGuard, isClientRevisionRejected, planConnectionStart } = require('../baileysVersion');
const { createQrGate, inspectPairingNotification, requestConfirmedPairingCode } = require('../baileysPairing');
const { useEncryptedAuthState } = require('./encryptedAuthState');

const ROOT = path.resolve(process.env.WA_SESSIONS_DIR || './data/wa-sessions');
const MAX_RECONNECT_DELAY = 60_000;
const configuredMaxSessions = Number(process.env.WA_MAX_SESSIONS || 25);
const MAX_SESSIONS = Number.isInteger(configuredMaxSessions) && configuredMaxSessions > 0 ? configuredMaxSessions : 25;
const logger = pino({ level: 'silent' });

function normalizePhoneNumber(input) {
    const raw = String(input || '').trim();
    if (!raw || !/^[+0-9\s()-]+$/.test(raw)) {
        throw new Error('Nomor hanya boleh berisi angka dan pemisah nomor telepon.');
    }
    let digits = raw.replace(/\D/g, '');
    if (digits.startsWith('0')) digits = '62' + digits.slice(1);
    if (!/^[1-9]\d{6,14}$/.test(digits)) {
        throw new Error('Nomor harus menggunakan format internasional, contoh 628123456789.');
    }
    return digits;
}

function safeStatus(session) {
    return {
        status: session.status,
        phone: session.phone || null,
        pairingCode: session.status === 'waiting_pairing' ? session.pairingCode || null : null,
        connectedAt: session.connectedAt || null,
        lastError: session.lastError || null,
    };
}

class SessionManager {
    constructor(options = {}) {
        this.sessions = new Map();
        this.revisionGuard = createRevisionGuard();
        this.commandSettings = options.commandSettings || null;
    }

    folder(ownerId) {
        return path.join(ROOT, ownerId);
    }

    async startPairing(ownerId, phoneInput) {
        const phone = normalizePhoneNumber(phoneInput);
        const current = this.sessions.get(ownerId);
        if (current && ['connecting', 'waiting_pairing', 'connected', 'reconnecting'].includes(current.status)) {
            throw new Error('Sesi WhatsApp sedang aktif. Putuskan sesi lama terlebih dahulu.');
        }
        if (current?.reconnectTimer) clearTimeout(current.reconnectTimer);
        if (current?.sock) this.cleanupSocket(current.sock);
        if (current) this.sessions.delete(ownerId);
        const activeSessions = [...this.sessions.values()].filter((item) => item.status !== 'disconnected').length;
        if (activeSessions >= MAX_SESSIONS) throw new Error('Kapasitas sesi bot sedang penuh. Coba lagi nanti.');
        const session = {
            ownerId, phone, status: 'connecting', pairingCode: null, connectedAt: null,
            lastError: null, sock: null, reconnectTimer: null, attempts: 0, generation: 0,
            pairingRef: null, pairingInProgress: false, requiresPairing: true,
        };
        this.sessions.set(ownerId, session);
        await fs.rm(this.folder(ownerId), { recursive: true, force: true });
        await fs.mkdir(this.folder(ownerId), { recursive: true, mode: 0o700 });
        this.connect(session, true).catch((error) => this.fail(session, error));
        return safeStatus(session);
    }

    async connect(session, requestPairing = false) {
        if (session.pairingInProgress) return;
        session.pairingInProgress = true;
        const generation = ++session.generation;
        try {
            const { state, saveCreds } = await useEncryptedAuthState(this.folder(session.ownerId));
            if (generation !== session.generation) return;
            const plan = await planConnectionStart({
                fetchLatestWaWebVersion,
                revisionGuard: this.revisionGuard,
            });
            if (generation !== session.generation) return;
            if (plan.action === 'defer') {
                session.status = 'reconnecting';
                session.pairingInProgress = false;
                this.scheduleReconnect(session, plan.delayMs);
                return;
            }

            const sock = makeWASocket({
                version: plan.version,
                logger,
                auth: state,
                printQRInTerminal: false,
                browser: Browsers.ubuntu('Chrome'),
                markOnlineOnConnect: false,
                connectTimeoutMs: 60_000,
                keepAliveIntervalMs: 30_000,
                retryRequestDelayMs: 500,
            });
            session.sock = sock;
            session.status = state.creds.registered ? 'connecting' : 'waiting_pairing';
            session.pairingInProgress = false;

            const qrGate = createQrGate(sock.ev);
            const onClose = (update) => {
                if (generation !== session.generation || update.connection !== 'close') return;
                const error = update.lastDisconnect?.error;
                const statusCode = error?.output?.statusCode ?? error?.statusCode;
                const reason = error?.message || 'Koneksi WhatsApp terputus';
                qrGate.dispose();
                this.cleanupSocket(sock);
                if (session.sock === sock) session.sock = null;

                if (isClientRevisionRejected(statusCode)) {
                    this.revisionGuard.reject(plan.label);
                    session.status = 'reconnecting';
                    session.lastError = 'WhatsApp menolak versi protokol sementara.';
                    this.scheduleReconnect(session, this.revisionGuard.blockedDelayMs());
                } else if (statusCode === DisconnectReason.loggedOut) {
                    session.status = 'disconnected';
                    session.lastError = 'Perangkat ditautkan telah logout. Hapus sesi lalu pairing ulang.';
                } else {
                    session.status = 'reconnecting';
                    session.lastError = reason;
                    this.scheduleReconnect(session);
                }
            };

            sock.ev.on('connection.update', (update) => {
                if (generation !== session.generation) return;
                if (update.connection === 'open') {
                    session.status = 'connected';
                    session.requiresPairing = false;
                    session.pairingCode = null;
                    session.connectedAt = new Date().toISOString();
                    session.lastError = null;
                    session.attempts = 0;
                    if (session.reconnectTimer) clearTimeout(session.reconnectTimer);
                    session.reconnectTimer = null;
                }
                onClose(update);
            });

            sock.ev.on('creds.update', () => {
                saveCreds().catch((error) => {
                    session.lastError = 'Gagal menyimpan kredensial terenkripsi.';
                    console.error('[WA SESSION] Gagal menyimpan kredensial:', error.message);
                });
            });

            sock.ev.on('messages.upsert', async (event) => {
                if (generation !== session.generation || session.status !== 'connected') return;
                for (const msg of event.messages || []) {
                    try {
                        if (!msg?.message || msg.key?.fromMe) continue;
                        const remoteJid = msg.key.remoteJid;
                        const rawMessage = (
                            msg.message.conversation ||
                            msg.message.extendedTextMessage?.text ||
                            msg.message.imageMessage?.caption ||
                            msg.message.videoMessage?.caption ||
                            ''
                        ).trim();
                        const settings = this.commandSettings
                            ? await this.commandSettings.settingsFor(session.ownerId)
                            : null;
                        if (await commandHandler.handle(sock, msg, { settings })) continue;
                        if (rawMessage.toLowerCase() === 'ping' && settings?.builtins?.ping !== false) {
                            await sock.sendMessage(remoteJid, { text: 'pong 🏓' }, { quoted: msg });
                        } else if (['halo', 'hai', 'hi'].includes(rawMessage.toLowerCase()) && settings?.builtins?.halo !== false) {
                            await sock.sendMessage(remoteJid, { text: 'Halo! Ketik *!menu* untuk melihat daftar perintah.' }, { quoted: msg });
                        } else {
                            await tiktokPlugin(sock, msg, remoteJid, rawMessage);
                        }
                    } catch (error) {
                        console.error('[WA MESSAGE]', error.message);
                    }
                }
            });

            if (!state.creds.registered && requestPairing) {
                sock.ws.on('CB:notification,type:link_code_companion_reg', (node) => {
                    const result = inspectPairingNotification(node, session.pairingRef);
                    if (!result.ok) console.warn('[PAIRING]', result.problems.join(', '));
                });
                this.requestPairingCode(session, sock, qrGate, generation)
                    .catch((error) => console.error('[PAIRING]', error.message));
            } else {
                qrGate.dispose();
            }
        } finally {
            session.pairingInProgress = false;
        }
    }

    async requestPairingCode(session, sock, qrGate, generation) {
        try {
            const result = await requestConfirmedPairingCode(sock, session.phone, { qrGate });
            if (generation === session.generation && session.sock === sock) {
                session.pairingRef = result.pairingRef;
                session.pairingCode = result.pairingCode;
                session.status = 'waiting_pairing';
            }
        } catch (error) {
            if (generation === session.generation && session.sock === sock) {
                session.status = 'disconnected';
                session.lastError = error.code || 'Pairing gagal dikonfirmasi WhatsApp.';
                this.cleanupSocket(sock);
                session.sock = null;
            }
        } finally {
            qrGate.dispose();
        }
    }

    cleanupSocket(sock) {
        if (!sock) return;
        try { sock.ev.removeAllListeners(); } catch (_) {}
        try { sock.ws?.close(); } catch (_) {}
        try { sock.end?.(new Error('session cleanup')); } catch (_) {}
    }

    scheduleReconnect(session, override) {
        if (session.reconnectTimer) clearTimeout(session.reconnectTimer);
        session.attempts += 1;
        const delay = override ?? Math.min(3000 * session.attempts, MAX_RECONNECT_DELAY);
        session.reconnectTimer = setTimeout(() => {
            session.reconnectTimer = null;
            this.connect(session, session.requiresPairing).catch((error) => this.fail(session, error));
        }, delay);
    }

    fail(session, error) {
        session.status = 'disconnected';
        session.lastError = 'Koneksi gagal. Coba mulai pairing kembali.';
        console.error('[WA SESSION]', error?.stack || error);
    }

    getStatus(ownerId) {
        const session = this.sessions.get(ownerId);
        return session ? safeStatus(session) : { status: 'not_connected', phone: null, pairingCode: null };
    }

    async disconnect(ownerId) {
        const session = this.sessions.get(ownerId);
        if (session) {
            session.generation += 1;
            if (session.reconnectTimer) clearTimeout(session.reconnectTimer);
            session.reconnectTimer = null;
            const sock = session.sock;
            session.sock = null;
            try { if (sock) await sock.logout(); } catch (_) { this.cleanupSocket(sock); }
            session.status = 'disconnected';
            this.sessions.delete(ownerId);
        }
        await fs.rm(this.folder(ownerId), { recursive: true, force: true });
        return { status: 'not_connected' };
    }

    async restoreSessions() {
        await fs.mkdir(ROOT, { recursive: true, mode: 0o700 });
        const entries = await fs.readdir(ROOT, { withFileTypes: true });
        for (const entry of entries) {
            if (this.sessions.size >= MAX_SESSIONS) {
                console.warn('[RESTORE SESSION] Batas sesi aktif tercapai; sesi sisanya tidak dimuat.');
                break;
            }
            if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue;
            try {
                const { state } = await useEncryptedAuthState(this.folder(entry.name));
                if (!state.creds.registered) continue;
                const session = {
                    ownerId: entry.name, phone: state.creds.me?.id?.split(':')[0] || '',
                    status: 'reconnecting', pairingCode: null, connectedAt: null, lastError: null,
                    sock: null, reconnectTimer: null, attempts: 0, generation: 0,
                    pairingRef: null, pairingInProgress: false, requiresPairing: false,
                };
                this.sessions.set(entry.name, session);
                this.connect(session, false).catch((error) => this.fail(session, error));
            } catch (error) {
                console.error('[RESTORE SESSION] Sesi terenkripsi tidak dapat dibuka:', entry.name, error.message);
            }
        }
    }
}

module.exports = { SessionManager, normalizePhoneNumber };
