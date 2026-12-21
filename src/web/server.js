const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { SessionManager, normalizePhoneNumber } = require('./sessionManager');
const { AutoSendScheduler } = require('./autoSendScheduler');

const app = express();
const manager = new SessionManager();
const scheduler = new AutoSendScheduler(manager);
const PORT = Number(process.env.PORT || 3000);
const COOKIE = 'wa_owner';
const OWNER_TTL = 180 * 24 * 60 * 60 * 1000;
const rateBuckets = new Map();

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
app.use(express.json({ limit: '8kb' }));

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

function rateLimit(req, res, next) {
    const now = Date.now();
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const bucket = rateBuckets.get(ip) || { count: 0, resetAt: now + 60_000 };
    if (now > bucket.resetAt) { bucket.count = 0; bucket.resetAt = now + 60_000; }
    bucket.count += 1;
    rateBuckets.set(ip, bucket);
    if (bucket.count > 12) return res.status(429).json({ error: 'Terlalu banyak permintaan. Coba lagi sebentar.' });
    next();
}
setInterval(() => {
    const now = Date.now();
    for (const [ip, bucket] of rateBuckets) if (now > bucket.resetAt) rateBuckets.delete(ip);
}, 60_000).unref();

app.get('/api/status', (req, res) => res.json(manager.getStatus(req.ownerId)));

app.get('/api/groups', rateLimit, async (req, res) => {
    try { res.json({ groups: await scheduler.listGroups(req.ownerId) }); }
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
    maxAge: process.env.NODE_ENV === 'production' ? '1h' : 0,
}));
app.use((req, res) => res.status(404).json({ error: 'Not found' }));

async function startServer() {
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

module.exports = { app, startServer };
