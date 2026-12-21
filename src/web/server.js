const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { SessionManager, normalizePhoneNumber } = require('./sessionManager');
const { AutoSendScheduler } = require('./autoSendScheduler');
const { CommandSettingsStore } = require('./commandSettings');
const { BotDatabase, migrateLegacyJson } = require('./database');

const app = express();
const database = new BotDatabase();
const commandSettings = new CommandSettingsStore(database);
const manager = new SessionManager({ commandSettings });
const scheduler = new AutoSendScheduler(manager, { database });
const PORT = Number(process.env.PORT || 3000);
const COOKIE = 'wa_owner';
const OWNER_TTL = 180 * 24 * 60 * 60 * 1000;
const rateBuckets = new Set();

if (Buffer.from(process.env.WA_SESSION_ENCRYPTION_KEY || '', 'base64').length !== 32) {
    throw new Error('WA_SESSION_ENCRYPTION_KEY belum valid. Buat key acak 32 byte dan simpan di environment server.');
}

app.disable('x-powered-by');
app.set('trust proxy', process.env.TRUST_PROXY === '1' ? 1 : false);
app.use((req, res, next) => {
    if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
    next();
});
// 32kb: a custom command output alone may be 4,000 characters.
app.use(express.json({ limit: '32kb' }));

function ownerFor(req, res) {
    let token = req.cookies?.[COOKIE];
    if (!token || !/^[a-f0-9]{64}$/.test(token)) {
        token = crypto.randomBytes(32).toString('hex');
        const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
        res.setHeader('Set-Cookie', COOKIE + '=' + token + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + Math.floor(OWNER_TTL / 1000) + secure);
    }
    return crypto.createHash('sha256').update(token).digest('hex');
}

app.use((req, res, next) => {
    const raw = req.headers.cookie || '';
    const cookieValue = raw.split(';').map((part) => part.trim()).find((part) => part.startsWith('wa_owner='));
    const token = cookieValue?.slice('wa_owner='.length);
    const match = token && /^[a-f0-9]{64}$/.test(token) ? [null, token] : null;
    req.cookies = match ? { [COOKIE]: match[1] } : {};
    req.ownerId = ownerFor(req, res);
    next();
});

function sameOrigin(req, res, next) {
    const origin = req.get('origin');
    if (!origin) return res.status(403).json({ error: 'Origin tidak valid.' });
    try {
        if (new URL(origin).host !== req.get('host')) return res.status(403).json({ error: 'Cross-origin request ditolak.' });
    } catch (_) {
        return res.status(403).json({ error: 'Origin tidak valid.' });
    }
    next();
}

function makeRateLimit({ limit = 12, keyFor = (req) => req.ip || req.socket.remoteAddress || 'unknown', groupsResponse = false } = {}) {
    const buckets = new Map();
    rateBuckets.add(buckets);
    return (req, res, next) => {
        const now = Date.now();
        const key = keyFor(req);
        const bucket = buckets.get(key) || { count: 0, resetAt: now + 60_000 };
        if (now > bucket.resetAt) { bucket.count = 0; bucket.resetAt = now + 60_000; }
        bucket.count += 1;
        buckets.set(key, bucket);
        if (bucket.count > limit) {
            const body = { error: 'Terlalu banyak permintaan. Coba lagi sebentar.', code: 'RATE_LIMITED' };
            if (groupsResponse) body.groups = null;
            return res.status(429).json(body);
        }
        next();
    };
}
const rateLimit = makeRateLimit();
// Group loading is polled/retried by the dashboard and, behind a reverse
// proxy without TRUST_PROXY, every user shares one IP bucket. Key it by the
// owner session instead so one user cannot starve another user's group list.
const groupsRateLimit = makeRateLimit({ limit: 30, keyFor: (req) => req.ownerId, groupsResponse: true });
setInterval(() => {
    const now = Date.now();
    for (const buckets of rateBuckets) {
        for (const [key, bucket] of buckets) if (now > bucket.resetAt) buckets.delete(key);
    }
}, 60_000).unref();

app.get('/api/status', (req, res) => res.json(manager.getStatus(req.ownerId)));

app.get('/api/groups', groupsRateLimit, async (req, res) => {
    try {
        // Same req.ownerId (same cookie-derived session) as /api/status.
        res.json({ groups: await scheduler.listGroups(req.ownerId) });
    } catch (error) {
        // groups:null (not []) so an error can never be rendered as
        // "this account has no groups".
        res.status(error.statusCode || 500).json({
            groups: null,
            error: error.message || 'Gagal memuat daftar grup.',
            code: error.code || 'GROUP_FETCH_FAILED',
        });
    }
});

// Command filter + admin custom commands, scoped to the same cookie-derived
// owner as the WhatsApp session, so each dashboard only edits its own bot.
app.get('/api/commands', async (req, res) => {
    try { res.json(await commandSettings.publicSettings(req.ownerId)); }
    catch (error) { res.status(500).json({ error: 'Gagal membaca pengaturan command.' }); }
});

app.put('/api/commands/builtins', sameOrigin, rateLimit, async (req, res) => {
    try { res.json(await commandSettings.updateBuiltins(req.ownerId, req.body?.enabled)); }
    catch (error) { res.status(400).json({ error: error.message }); }
});

app.post('/api/commands/custom', sameOrigin, rateLimit, async (req, res) => {
    try { res.status(201).json({ command: await commandSettings.createCustom(req.ownerId, req.body) }); }
    catch (error) { res.status(400).json({ error: error.message }); }
});

app.put('/api/commands/custom/:id', sameOrigin, rateLimit, async (req, res) => {
    try { res.json({ command: await commandSettings.updateCustom(req.ownerId, req.params.id, req.body) }); }
    catch (error) { res.status(400).json({ error: error.message }); }
});

app.delete('/api/commands/custom/:id', sameOrigin, rateLimit, async (req, res) => {
    try { res.json(await commandSettings.deleteCustom(req.ownerId, req.params.id)); }
    catch (error) { res.status(400).json({ error: error.message }); }
});

app.get('/api/auto-send', async (req, res) => {
    try { res.json({ job: await scheduler.get(req.ownerId) }); }
    catch (error) { res.status(500).json({ error: 'Gagal membaca jadwal.' }); }
});

app.post('/api/auto-send', sameOrigin, rateLimit, async (req, res) => {
    try { res.status(201).json({ job: await scheduler.create(req.ownerId, req.body) }); }
    catch (error) { res.status(400).json({ error: error.message }); }
});

app.post('/api/auto-send/start', sameOrigin, rateLimit, async (req, res) => {
    try { res.json({ job: await scheduler.start(req.ownerId) }); }
    catch (error) { res.status(400).json({ error: error.message }); }
});

app.post('/api/auto-send/pause', sameOrigin, rateLimit, async (req, res) => {
    try { res.json({ job: await scheduler.pause(req.ownerId) }); }
    catch (error) { res.status(400).json({ error: error.message }); }
});

app.post('/api/auto-send/stop', sameOrigin, rateLimit, async (req, res) => {
    try { res.json({ job: await scheduler.stop(req.ownerId) }); }
    catch (error) { res.status(400).json({ error: error.message }); }
});

app.post('/api/pair', sameOrigin, rateLimit, async (req, res) => {
    try {
        const phone = normalizePhoneNumber(req.body?.phone);
        const status = await manager.startPairing(req.ownerId, phone);
        res.status(202).json(status);
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});

app.post('/api/disconnect', sameOrigin, rateLimit, async (req, res) => {
    try {
        await manager.disconnect(req.ownerId);
        res.json({ status: 'not_connected' });
    } catch (error) {
        res.status(500).json({ error: 'Gagal memutuskan sesi.' });
    }
});

app.use(express.static(path.resolve(__dirname, '../../public'), {
    extensions: ['html'],
    etag: true,
    // The dashboard HTML/JS must revalidate on every load. Serving them with
    // a one-hour max-age meant browsers kept running the previous app.js
    // after a deploy: status polling worked, but the group-loading code in
    // the new bundle never ran, leaving the placeholder text on screen.
    maxAge: 0,
    setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache, must-revalidate'),
}));
app.use((req, res) => res.status(404).json({ error: 'Not found' }));

async function startServer() {
    await migrateLegacyJson(database);
    await manager.restoreSessions();
    await scheduler.restore();
    const server = app.listen(PORT, '0.0.0.0', () => {
        console.log('🌐 Auto-Send-Wa web aktif di port ' + PORT);
    });
    const shutdown = async () => {
        server.close();
        for (const session of manager.sessions.values()) {
            if (session.reconnectTimer) clearTimeout(session.reconnectTimer);
            manager.cleanupSocket(session.sock);
        }
        process.exit(0);
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    return server;
}

module.exports = { app, startServer, manager, scheduler, commandSettings, database };
