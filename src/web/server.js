const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { SessionManager, normalizePhoneNumber } = require('./sessionManager');
const { AutoSendScheduler } = require('./autoSendScheduler');
const { CommandSettingsStore } = require('./commandSettings');
const { BotDatabase, migrateLegacyJson } = require('./database');
const auth = require('./auth');

const app = express();
const database = new BotDatabase();
const commandSettings = new CommandSettingsStore(database);
const manager = new SessionManager({ commandSettings });
const scheduler = new AutoSendScheduler(manager, { database });
const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = path.resolve(__dirname, '../../public');
const rateBuckets = new Set();

if (Buffer.from(process.env.WA_SESSION_ENCRYPTION_KEY || '', 'base64').length !== 32) {
    throw new Error('WA_SESSION_ENCRYPTION_KEY belum valid. Buat key acak 32 byte dan simpan di environment server.');
}

app.disable('x-powered-by');
app.set('trust proxy', process.env.TRUST_PROXY === '1' ? 1 : false);
app.use((req, res, next) => {
    if (req.path.startsWith('/api/') || req.path.startsWith('/auth/')) {
        res.setHeader('Cache-Control', 'no-store');
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data: https://*.googleusercontent.com; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
    next();
});
// 32kb: a custom command output alone may be 4,000 characters.
app.use(express.json({ limit: '32kb' }));

function parseCookies(req) {
    const cookies = {};
    for (const part of (req.headers.cookie || '').split(';')) {
        const index = part.indexOf('=');
        if (index === -1) continue;
        cookies[part.slice(0, index).trim()] = part.slice(index + 1).trim();
    }
    return cookies;
}

// Dashboard access requires a Google login session. The pre-login
// anonymous cookie no longer grants access; it is only read once during
// the first login so that browser can claim its existing owner data.
app.use((req, res, next) => {
    req.cookies = parseCookies(req);
    const anonymousToken = req.cookies.wa_owner;
    req.anonymousOwnerId = /^[a-f0-9]{64}$/.test(anonymousToken || '')
        ? crypto.createHash('sha256').update(anonymousToken).digest('hex')
        : null;
    const session = auth.resolveSession(database, req.cookies[auth.AUTH_COOKIE]);
    req.ownerId = session?.ownerId || null;
    req.user = session?.user || null;
    next();
});

function requireAuth(req, res, next) {
    if (req.ownerId) return next();
    return res.status(401).json({
        error: 'Login Google diperlukan untuk mengakses dashboard.',
        code: 'LOGIN_REQUIRED',
        loginUrl: '/auth/google',
    });
}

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

app.get('/auth/google', rateLimit, (req, res) => {
    if (req.ownerId) return res.redirect('/');
    try {
        return res.redirect(auth.beginLogin(database, req, req.anonymousOwnerId));
    } catch (error) {
        return res.redirect('/?error=' + encodeURIComponent(error.message));
    }
});

app.get('/auth/google/callback', rateLimit, async (req, res) => {
    if (req.query.error) {
        return res.redirect('/?error=' + encodeURIComponent('Login Google dibatalkan.'));
    }
    try {
        const { token } = await auth.handleCallback(database, {
            code: req.query.code,
            state: req.query.state,
        });
        res.setHeader('Set-Cookie', auth.sessionCookie(token));
        // app.js reloads the dashboard once when it sees this marker, so
        // Chrome fetches fresh data instead of reusing the pre-login page.
        return res.redirect('/?login=success');
    } catch (error) {
        console.error('[AUTH]', error.message);
        return res.redirect('/?error=' + encodeURIComponent(error.message));
    }
});

app.post('/auth/logout', sameOrigin, rateLimit, (req, res) => {
    auth.destroySession(database, req.cookies[auth.AUTH_COOKIE]);
    res.setHeader('Set-Cookie', auth.clearSessionCookie());
    res.json({ ok: true });
});

app.get('/api/auth/me', (req, res) => {
    if (!req.user) {
        return res.status(401).json({
            error: 'Belum login.',
            code: 'LOGIN_REQUIRED',
            googleConfigured: auth.isConfigured(),
        });
    }
    return res.json({
        user: { email: req.user.email, name: req.user.name, picture: req.user.picture },
    });
});

// Everything else under /api/ requires the Google login session.
app.use('/api/', requireAuth);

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

app.get(['/', '/index.html'], (req, res) => {
    // The same URL serves login.html or index.html depending on the session
    // cookie. no-cache was not enough: Chrome/Cloudflare could hand back
    // the cached pre-login page after login (a random query string was the
    // only way in). Never store this response, and vary on the cookie.
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Vary', 'Cookie');
    res.sendFile(path.join(PUBLIC_DIR, req.ownerId ? 'index.html' : 'login.html'));
});

app.use(express.static(PUBLIC_DIR, {
    extensions: ['html'],
    etag: true,
    // The dashboard HTML/JS must revalidate on every load. Serving them with
    // a one-hour max-age meant browsers kept running the previous app.js
    // after a deploy: status polling worked, but the group-loading code in
    // the new bundle never ran, leaving the placeholder text on screen.
    maxAge: 0,
    // JS/HTML must never be stored: a cached app.js once paired new HTML
    // (group search box) with old JS that had no search handler, so the
    // feature looked dead. Script URLs are also versioned in the HTML.
    setHeaders: (res, filePath) => res.setHeader(
        'Cache-Control',
        /\.(?:js|html)$/.test(filePath) ? 'no-store' : 'no-cache, must-revalidate',
    ),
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
