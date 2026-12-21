const crypto = require('crypto');

const AUTH_COOKIE = 'wa_auth';
const SESSION_DAYS = Math.max(1, Number(process.env.AUTH_SESSION_DAYS || 30) || 30);
const SESSION_TTL_MS = SESSION_DAYS * 24 * 60 * 60 * 1000;
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

function googleConfig() {
    return {
        clientId: process.env.GOOGLE_CLIENT_ID || '',
        clientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
        redirectUri: process.env.GOOGLE_REDIRECT_URI || '',
        allowedEmails: (process.env.GOOGLE_ALLOWED_EMAILS || '')
            .split(',').map((email) => email.trim().toLowerCase()).filter(Boolean),
    };
}

function isConfigured() {
    const { clientId, clientSecret } = googleConfig();
    return Boolean(clientId && clientSecret);
}

function redirectUriFor(req) {
    const configured = googleConfig().redirectUri;
    if (configured) return configured;
    return `${req.protocol}://${req.get('host')}/auth/google/callback`;
}

function sha256(value) {
    return crypto.createHash('sha256').update(value).digest('hex');
}

function base64url(buffer) {
    return buffer.toString('base64url');
}

// Starts the OAuth flow. The anonymous owner (from the pre-login cookie) is
// remembered with the state so the first Google login from that browser can
// claim the existing WhatsApp session/settings instead of starting empty.
function beginLogin(database, req, anonymousOwnerId) {
    if (!isConfigured()) throw new Error('Login Google belum dikonfigurasi di server.');
    const { clientId } = googleConfig();
    const state = base64url(crypto.randomBytes(32));
    const nonce = base64url(crypto.randomBytes(32));
    const codeVerifier = base64url(crypto.randomBytes(48));
    const codeChallenge = base64url(crypto.createHash('sha256').update(codeVerifier).digest());
    const redirectUri = redirectUriFor(req);

    database.db.prepare('DELETE FROM oauth_states WHERE expires_at < ?')
        .run(new Date().toISOString());
    database.db.prepare(`
        INSERT INTO oauth_states (state_hash, code_verifier, nonce, anonymous_owner_id, redirect_uri, expires_at)
        VALUES (?, ?, ?, ?, ?, ?)
    `).run(
        sha256(state), codeVerifier, nonce,
        /^[a-f0-9]{64}$/.test(anonymousOwnerId || '') ? anonymousOwnerId : null,
        redirectUri, new Date(Date.now() + OAUTH_STATE_TTL_MS).toISOString(),
    );

    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    url.searchParams.set('client_id', clientId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', 'openid email profile');
    url.searchParams.set('state', state);
    url.searchParams.set('nonce', nonce);
    url.searchParams.set('code_challenge', codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('prompt', 'select_account');
    return url.toString();
}

async function exchangeAndVerify(code, stateRow, fetchImpl) {
    const { clientId, clientSecret, allowedEmails } = googleConfig();
    const tokenResponse = await fetchImpl('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
            code,
            client_id: clientId,
            client_secret: clientSecret,
            redirect_uri: stateRow.redirect_uri,
            grant_type: 'authorization_code',
            code_verifier: stateRow.code_verifier,
        }),
    });
    const tokenBody = await tokenResponse.json().catch(() => ({}));
    if (!tokenResponse.ok || !tokenBody.id_token) {
        throw new Error('Google menolak kode login. Coba login lagi.');
    }

    // Google's tokeninfo endpoint validates the ID token signature for us;
    // we still check audience, issuer, expiry, nonce and email ourselves.
    const infoResponse = await fetchImpl(
        'https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(tokenBody.id_token),
    );
    const info = await infoResponse.json().catch(() => ({}));
    const nowSeconds = Math.floor(Date.now() / 1000);
    if (!infoResponse.ok
        || info.aud !== clientId
        || !['accounts.google.com', 'https://accounts.google.com'].includes(info.iss)
        || Number(info.exp) <= nowSeconds
        || info.nonce !== stateRow.nonce
        || !info.sub
        || info.email_verified !== 'true'
        || !info.email) {
        throw new Error('Identitas Google tidak valid. Coba login lagi.');
    }
    const email = String(info.email).toLowerCase();
    if (allowedEmails.length && !allowedEmails.includes(email)) {
        throw new Error('Akun Google ini tidak diizinkan mengakses dashboard.');
    }
    return {
        googleSub: String(info.sub),
        email,
        name: String(info.name || ''),
        picture: String(info.picture || ''),
    };
}

// Resolves which owner a Google account controls: its previously linked
// owner, or the anonymous owner being claimed on first login, or a fresh
// owner. An anonymous owner already claimed by another Google account is
// never handed over.
function linkUser(database, profile, anonymousOwnerId) {
    const db = database.db;
    const now = new Date().toISOString();
    return database.transaction(() => {
        const existing = db.prepare('SELECT * FROM users WHERE google_sub = ?').get(profile.googleSub);
        if (existing) {
            db.prepare('UPDATE users SET email = ?, name = ?, picture = ?, last_login_at = ? WHERE google_sub = ?')
                .run(profile.email, profile.name, profile.picture, now, profile.googleSub);
            return { ownerId: existing.owner_id, claimed: false };
        }
        let ownerId = null;
        let claimed = false;
        if (/^[a-f0-9]{64}$/.test(anonymousOwnerId || '')) {
            const claimedBy = db.prepare('SELECT google_sub FROM users WHERE owner_id = ?').get(anonymousOwnerId);
            if (!claimedBy) {
                ownerId = anonymousOwnerId;
                claimed = true;
            }
        }
        if (!ownerId) ownerId = crypto.randomBytes(32).toString('hex');
        database.ensureOwner(ownerId);
        db.prepare(`
            INSERT INTO users (google_sub, owner_id, email, name, picture, created_at, last_login_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(profile.googleSub, ownerId, profile.email, profile.name, profile.picture, now, now);
        return { ownerId, claimed };
    });
}

function createSession(database, ownerId, googleSub) {
    const token = base64url(crypto.randomBytes(48));
    const now = new Date();
    database.db.prepare('DELETE FROM auth_sessions WHERE expires_at < ?').run(now.toISOString());
    database.db.prepare(`
        INSERT INTO auth_sessions (token_hash, owner_id, google_sub, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?)
    `).run(
        sha256(token), ownerId, googleSub,
        now.toISOString(), new Date(now.getTime() + SESSION_TTL_MS).toISOString(),
    );
    return token;
}

async function handleCallback(database, { code, state }, fetchImpl = fetch) {
    if (!code || !state) throw new Error('Respons login Google tidak lengkap.');
    const stateRow = database.db.prepare('SELECT * FROM oauth_states WHERE state_hash = ?')
        .get(sha256(state));
    if (!stateRow) throw new Error('Sesi login kedaluwarsa. Coba login lagi.');
    database.db.prepare('DELETE FROM oauth_states WHERE state_hash = ?').run(stateRow.state_hash);
    if (stateRow.expires_at < new Date().toISOString()) {
        throw new Error('Sesi login kedaluwarsa. Coba login lagi.');
    }
    const profile = await exchangeAndVerify(code, stateRow, fetchImpl);
    const { ownerId, claimed } = linkUser(database, profile, stateRow.anonymous_owner_id);
    const token = createSession(database, ownerId, profile.googleSub);
    return { token, ownerId, claimed, user: profile };
}

function resolveSession(database, token) {
    if (!token || typeof token !== 'string') return null;
    const row = database.db.prepare(`
        SELECT s.owner_id, s.expires_at, u.google_sub, u.email, u.name, u.picture
        FROM auth_sessions s
        JOIN users u ON u.google_sub = s.google_sub
        WHERE s.token_hash = ?
    `).get(sha256(token));
    if (!row) return null;
    if (row.expires_at < new Date().toISOString()) {
        database.db.prepare('DELETE FROM auth_sessions WHERE token_hash = ?').run(sha256(token));
        return null;
    }
    return {
        ownerId: row.owner_id,
        user: {
            googleSub: row.google_sub,
            email: row.email,
            name: row.name,
            picture: row.picture,
        },
    };
}

function destroySession(database, token) {
    if (!token) return;
    database.db.prepare('DELETE FROM auth_sessions WHERE token_hash = ?').run(sha256(token));
}

function sessionCookie(token) {
    const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
    return `${AUTH_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secure}`;
}

function clearSessionCookie() {
    const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
    return `${AUTH_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
}

module.exports = {
    AUTH_COOKIE,
    isConfigured,
    beginLogin,
    handleCallback,
    createSession,
    resolveSession,
    destroySession,
    linkUser,
    sessionCookie,
    clearSessionCookie,
};
