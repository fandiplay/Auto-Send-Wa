const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.WA_DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wa-db-auth-test-')), 'bot.db');
process.env.WA_SESSIONS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-sessions-auth-test-'));
process.env.WA_SESSION_ENCRYPTION_KEY = Buffer.alloc(32, 11).toString('base64');
process.env.GOOGLE_CLIENT_ID = 'test-client-id';
process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.GOOGLE_REDIRECT_URI = 'https://dashboard.example/auth/google/callback';

const { app, database } = require('../src/web/server');
const auth = require('../src/web/auth');

const fakeReq = { protocol: 'https', get: () => 'dashboard.example' };

function mockGoogleFetch(profile, nonce) {
    return async (url) => {
        if (String(url).startsWith('https://oauth2.googleapis.com/tokeninfo')) {
            return {
                ok: true,
                json: async () => ({
                    aud: 'test-client-id',
                    iss: 'https://accounts.google.com',
                    exp: String(Math.floor(Date.now() / 1000) + 3600),
                    nonce,
                    sub: profile.sub,
                    email: profile.email,
                    email_verified: 'true',
                    name: profile.name || '',
                    picture: '',
                }),
            };
        }
        return { ok: true, json: async () => ({ id_token: 'fake-id-token' }) };
    };
}

async function loginAs(profile, anonymousOwnerId) {
    const url = new URL(auth.beginLogin(database, fakeReq, anonymousOwnerId));
    assert.equal(url.searchParams.get('client_id'), 'test-client-id');
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    return auth.handleCallback(database, {
        code: 'fake-code',
        state: url.searchParams.get('state'),
    }, mockGoogleFetch(profile, url.searchParams.get('nonce')));
}

test('dashboard and API are locked without a Google login session', async (t) => {
    const server = app.listen(0, '127.0.0.1');
    t.after(() => server.close());
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;

    const page = await fetch(base + '/');
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('cache-control'), 'no-store');
    assert.match(page.headers.get('vary') || '', /Cookie/);
    assert.match(await page.text(), /Login dengan Google/);

    const status = await fetch(base + '/api/status');
    assert.equal(status.status, 401);
    assert.equal((await status.json()).code, 'LOGIN_REQUIRED');

    const me = await fetch(base + '/api/auth/me');
    assert.equal(me.status, 401);
    assert.equal((await me.json()).googleConfigured, true);
});

test('first Google login claims the anonymous owner; later logins resolve to it', async () => {
    const anonymousOwnerId = crypto.createHash('sha256').update('a'.repeat(64)).digest('hex');
    database.ensureOwner(anonymousOwnerId);
    database.db.prepare(`
        INSERT INTO custom_commands (id, owner_id, trigger, description, output, enabled, created_at, updated_at)
        VALUES ('claim-1', ?, '!produk', '', 'Produk lama', 1, ?, ?)
    `).run(anonymousOwnerId, new Date().toISOString(), new Date().toISOString());

    const first = await loginAs({ sub: 'sub-arfan', email: 'arfan@example.com' }, anonymousOwnerId);
    assert.equal(first.claimed, true);
    assert.equal(first.ownerId, anonymousOwnerId, 'existing WhatsApp session/settings stay attached');
    const session = auth.resolveSession(database, first.token);
    assert.equal(session.ownerId, anonymousOwnerId);
    assert.equal(session.user.email, 'arfan@example.com');

    // Same Google account from another device (no anonymous cookie) lands
    // on the same owner.
    const second = await loginAs({ sub: 'sub-arfan', email: 'arfan@example.com' }, null);
    assert.equal(second.ownerId, anonymousOwnerId);
    assert.equal(second.claimed, false);

    // A different Google account presenting the same old anonymous cookie
    // must not take over the claimed owner.
    const intruder = await loginAs({ sub: 'sub-lain', email: 'lain@example.com' }, anonymousOwnerId);
    assert.notEqual(intruder.ownerId, anonymousOwnerId);
});

test('allowlist rejects Google accounts that are not listed', async () => {
    process.env.GOOGLE_ALLOWED_EMAILS = 'pemilik@example.com';
    try {
        await assert.rejects(
            loginAs({ sub: 'sub-asing', email: 'asing@example.com' }, null),
            /tidak diizinkan/,
        );
    } finally {
        delete process.env.GOOGLE_ALLOWED_EMAILS;
    }
});

test('frontend: first dashboard load after Google login reloads exactly once', async () => {
    const vm = require('vm');
    const elements = new Map();
    const element = () => ({
        style: {}, value: '', textContent: '', disabled: false,
        addEventListener() {}, removeAttribute() {}, setAttribute() {},
        querySelectorAll: () => [],
    });
    let reloads = 0;
    let replacedUrl = null;
    let reloadDelay = null;
    const context = vm.createContext({
        document: {
            getElementById: (id) => {
                if (!elements.has(id)) elements.set(id, element());
                return elements.get(id);
            },
            createElement: () => element(),
        },
        window: {
            location: { search: '?login=success', reload: () => { reloads += 1; } },
            history: { replaceState: (_state, _title, url) => { replacedUrl = url; } },
        },
        fetch: async (url) => ({
            ok: true,
            status: 200,
            json: async () => (url === '/api/auth/me'
                ? { user: { email: 'arfan@example.com', picture: '' } }
                : url === '/api/status'
                    ? { status: 'connected', phone: '628123456789' }
                    : url === '/api/commands'
                        ? { builtins: [], custom: [] }
                        : { job: null }),
        }),
        setInterval: () => 1,
        setTimeout: (fn, delay) => { reloadDelay = delay; fn(); return 1; },
        URLSearchParams,
        console,
    });
    vm.runInContext(
        fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8'),
        context,
    );
    for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r));
    assert.equal(reloads, 1, 'dashboard reloads once to fetch fresh data');
    assert.equal(reloadDelay, 1000, 'reload waits one second on the dashboard');
    assert.equal(replacedUrl, '/', 'login marker stripped so reload cannot loop');
});

test('logout destroys the login session', async (t) => {
    const { token } = await loginAs({ sub: 'sub-logout', email: 'logout@example.com' }, null);
    const server = app.listen(0, '127.0.0.1');
    t.after(() => server.close());
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const headers = { cookie: `wa_auth=${token}`, origin: base, 'content-type': 'application/json' };

    const me = await fetch(base + '/api/auth/me', { headers });
    assert.equal(me.status, 200);
    assert.equal((await me.json()).user.email, 'logout@example.com');

    const logout = await fetch(base + '/auth/logout', { method: 'POST', headers, body: '{}' });
    assert.equal(logout.status, 200);

    const after = await fetch(base + '/api/auth/me', { headers });
    assert.equal(after.status, 401);
});
