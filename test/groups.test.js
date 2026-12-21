const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

process.env.WA_DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wa-db-groups-test-')), 'bot.db');
process.env.WA_SESSIONS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-sessions-test-'));
process.env.WA_SESSION_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
process.env.NODE_ENV = 'production';

const { AutoSendScheduler } = require('../src/web/autoSendScheduler');
const { app, manager, database } = require('../src/web/server');
const auth = require('../src/web/auth');

const ownerA = 'a'.repeat(64);
const ownerB = 'b'.repeat(64);

function fakeSession(groups, status = 'connected') {
    return {
        status,
        sock: {
            calls: 0,
            async groupFetchAllParticipating() {
                this.calls += 1;
                if (groups instanceof Error) throw groups;
                return groups;
            },
        },
    };
}

function groupMap(count, prefix = 'Grup') {
    return Object.fromEntries(Array.from({ length: count }, (_, index) => {
        const id = `${1000 + index}@g.us`;
        return [id, { id, subject: `${prefix} ${String(index).padStart(3, '0')}`, participants: [{}, {}] }];
    }));
}

test('connected session loads all groups, sorted, with participant counts', async () => {
    const scheduler = new AutoSendScheduler({ sessions: new Map([[ownerA, fakeSession(groupMap(120))]]) });
    const groups = await scheduler.listGroups(ownerA);
    assert.equal(groups.length, 120);
    assert.equal(groups[0].name, 'Grup 000');
    assert.equal(groups[119].name, 'Grup 119');
    assert.equal(groups[0].participants, 2);
});

test('account with no groups returns an empty list, not an error', async () => {
    const scheduler = new AutoSendScheduler({ sessions: new Map([[ownerA, fakeSession({})]]) });
    assert.deepEqual(await scheduler.listGroups(ownerA), []);
});

test('session that is not connected gets a 409, not an empty list', async () => {
    const scheduler = new AutoSendScheduler({
        sessions: new Map([[ownerA, fakeSession(groupMap(3), 'waiting_pairing')]]),
    });
    await assert.rejects(scheduler.listGroups(ownerA), (error) => {
        assert.equal(error.code, 'WHATSAPP_NOT_CONNECTED');
        assert.equal(error.statusCode, 409);
        return true;
    });
    await assert.rejects(scheduler.listGroups(ownerB), /Hubungkan WhatsApp terlebih dahulu/);
});

test('Baileys failure surfaces as 502 with the real message', async () => {
    const scheduler = new AutoSendScheduler({
        sessions: new Map([[ownerA, fakeSession(new Error('connection closed'))]]),
    });
    await assert.rejects(scheduler.listGroups(ownerA), (error) => {
        assert.equal(error.code, 'GROUP_FETCH_FAILED');
        assert.equal(error.statusCode, 502);
        assert.match(error.message, /connection closed/);
        return true;
    });
});

test('group fetch times out instead of hanging forever', async () => {
    const session = { status: 'connected', sock: { groupFetchAllParticipating: () => new Promise(() => {}) } };
    const scheduler = new AutoSendScheduler(
        { sessions: new Map([[ownerA, session]]) },
        { groupFetchTimeoutMs: 10 },
    );
    await assert.rejects(scheduler.listGroups(ownerA), (error) => error.code === 'GROUP_FETCH_TIMEOUT' && error.statusCode === 504);
});

test('different owners only ever see their own groups', async () => {
    const scheduler = new AutoSendScheduler({
        sessions: new Map([
            [ownerA, fakeSession(groupMap(2, 'Milik A'))],
            [ownerB, fakeSession(groupMap(3, 'Milik B'))],
        ]),
    });
    const [a, b] = await Promise.all([scheduler.listGroups(ownerA), scheduler.listGroups(ownerB)]);
    assert.ok(a.every((group) => group.name.startsWith('Milik A')));
    assert.ok(b.every((group) => group.name.startsWith('Milik B')));
});

test('session swapped mid-fetch does not leak the previous account groups', async () => {
    const sessions = new Map();
    const session = {
        status: 'connected',
        sock: {
            async groupFetchAllParticipating() {
                sessions.set(ownerA, fakeSession(groupMap(1, 'Akun Baru')));
                return groupMap(1, 'Akun Lama');
            },
        },
    };
    sessions.set(ownerA, session);
    const scheduler = new AutoSendScheduler({ sessions });
    await assert.rejects(scheduler.listGroups(ownerA), (error) => error.code === 'WHATSAPP_SESSION_CHANGED');
});

test('concurrent group loads share one Baileys query', async () => {
    const session = fakeSession(groupMap(5));
    const scheduler = new AutoSendScheduler({ sessions: new Map([[ownerA, session]]) });
    const [first, second] = await Promise.all([scheduler.listGroups(ownerA), scheduler.listGroups(ownerA)]);
    assert.equal(session.sock.calls, 1);
    assert.deepEqual(first, second);
    await scheduler.listGroups(ownerA);
    assert.equal(session.sock.calls, 2, 'a later refresh fetches fresh data');
});

test('HTTP: /api/status and /api/groups use the same login session; dashboard assets revalidate', async (t) => {
    const ownerId = crypto.createHash('sha256').update('c'.repeat(64)).digest('hex');
    auth.linkUser(database, { googleSub: 'sub-http-groups', email: 'groups@example.com', name: '', picture: '' }, ownerId);
    const authToken = auth.createSession(database, ownerId, 'sub-http-groups');
    manager.sessions.set(ownerId, fakeSession(groupMap(4, 'HTTP')));
    t.after(() => manager.sessions.delete(ownerId));

    const server = app.listen(0, '127.0.0.1');
    t.after(() => server.close());
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const cookie = { cookie: `wa_auth=${authToken}` };

    const status = await (await fetch(base + '/api/status', { headers: cookie })).json();
    assert.equal(status.status, 'connected');

    const groupsResponse = await fetch(base + '/api/groups', { headers: cookie });
    assert.equal(groupsResponse.status, 200);
    const groupsBody = await groupsResponse.json();
    assert.equal(groupsBody.groups.length, 4);
    assert.ok(groupsBody.groups.every((group) => group.name.startsWith('HTTP')));

    // Without a Google login session the API is locked, anonymous cookie or not.
    const stranger = await fetch(base + '/api/groups', { headers: { cookie: 'wa_owner=' + 'd'.repeat(64) } });
    assert.equal(stranger.status, 401);
    const strangerBody = await stranger.json();
    assert.equal(strangerBody.code, 'LOGIN_REQUIRED');

    // Regression: production dashboard assets were served with
    // max-age=3600, so browsers ran stale app.js after deploys.
    for (const asset of ['/', '/app.js']) {
        const response = await fetch(base + asset);
        // '/' is no-store (it varies by session cookie); assets revalidate.
        assert.match(response.headers.get('cache-control') || '', /no-(cache|store)/);
        assert.doesNotMatch(response.headers.get('cache-control') || '', /max-age=3600/);
    }
});

// --- Frontend harness: run public/app.js against a minimal fake DOM ---

class FakeElement {
    constructor(tagName = 'div') {
        this.tagName = tagName.toUpperCase();
        this.children = [];
        this.listeners = {};
        this.style = {};
        this.className = '';
        this.value = '';
        this.type = '';
        this.checked = false;
        this.disabled = false;
        this.attributes = {};
        this._text = '';
    }
    set textContent(value) { this._text = String(value); this.children = []; }
    get textContent() {
        return this._text + this.children.map((child) => child.textContent).join('');
    }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = [...nodes]; this._text = ''; }
    addEventListener(type, handler) { (this.listeners[type] ||= []).push(handler); }
    setAttribute(name, value) { this.attributes[name] = value; }
    removeAttribute(name) { delete this.attributes[name]; }
    async dispatch(type) {
        for (const handler of this.listeners[type] || []) {
            await handler({ preventDefault() {} });
        }
    }
    querySelectorAll(selector) {
        const found = [];
        const walk = (node) => {
            for (const child of node.children) {
                if (selector === '.group-option' && child.className === 'group-option') found.push(child);
                else if (selector.startsWith('input') && child.tagName === 'INPUT' && child.type === 'checkbox'
                    && (!selector.includes(':checked') || child.checked)) found.push(child);
                walk(child);
            }
        };
        walk(this);
        return found;
    }
}

function loadDashboard({ groupsResponse }) {
    const ids = [
        'pair-form', 'phone', 'pair-button', 'disconnect-button', 'status-text',
        'status-dot', 'pair-code', 'code-value', 'error', 'group-list',
        'group-count', 'group-search', 'group-search-empty', 'refresh-groups',
        'auto-message', 'auto-interval',
        'auto-status', 'auto-history', 'save-auto', 'start-auto',
        'pause-auto', 'stop-auto', 'builtin-list', 'custom-list',
        'commands-status', 'custom-trigger', 'custom-description',
        'custom-output', 'custom-enabled', 'save-custom', 'cancel-custom',
        'save-builtins',
    ];
    const elements = Object.fromEntries(ids.map((id) => [id, new FakeElement()]));
    const calls = [];
    const fetchStub = async (url) => {
        calls.push(url);
        const respond = (ok, body, status = ok ? 200 : 502) => ({
            ok, status, json: async () => body,
        });
        if (url === '/api/status') return respond(true, { status: 'connected', phone: '628123456789' });
        if (url === '/api/auto-send') return respond(true, { job: null });
        if (url === '/api/commands') return respond(true, { builtins: [], custom: [] });
        if (url === '/api/groups') return groupsResponse(respond);
        throw new Error('unexpected fetch ' + url);
    };
    const context = vm.createContext({
        document: {
            getElementById: (id) => elements[id],
            createElement: (tag) => new FakeElement(tag),
        },
        fetch: fetchStub,
        setInterval: () => 1,
        console,
    });
    const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    vm.runInContext(source, context);
    return { elements, calls };
}

const flush = async () => { for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r)); };

test('frontend: connected status auto-loads groups, max 5 selectable, refresh refetches', async () => {
    const groups = Array.from({ length: 7 }, (_, index) => ({
        id: `${2000 + index}@g.us`, name: `Grup UI ${index}`, participants: 3,
    }));
    const { elements, calls } = loadDashboard({
        groupsResponse: (respond) => respond(true, { groups }),
    });
    await flush();

    assert.equal(calls.filter((url) => url === '/api/groups').length, 1, 'groups load automatically once connected');
    const checkboxes = elements['group-list'].querySelectorAll('input[type="checkbox"]');
    assert.equal(checkboxes.length, 7);
    assert.match(elements['group-count'].textContent, /7 grup ditemukan/);

    for (const checkbox of checkboxes.slice(0, 6)) {
        checkbox.checked = true;
        await checkbox.dispatch('change');
    }
    assert.equal(elements['group-list'].querySelectorAll('input[type="checkbox"]:checked').length, 5);
    assert.match(elements.error.textContent, /Maksimal 5 grup/);

    await elements['refresh-groups'].dispatch('click');
    await flush();
    assert.equal(calls.filter((url) => url === '/api/groups').length, 2, 'refresh button refetches groups');
    assert.equal(elements['refresh-groups'].disabled, false);
});

test('frontend: group search filters by name and keeps hidden selections', async () => {
    const groups = [
        { id: '1@g.us', name: 'Keluarga Besar', participants: 10 },
        { id: '2@g.us', name: 'Kantor Pusat', participants: 20 },
        { id: '3@g.us', name: 'keluarga kecil', participants: 4 },
    ];
    const { elements } = loadDashboard({
        groupsResponse: (respond) => respond(true, { groups }),
    });
    await flush();

    const checkboxes = elements['group-list'].querySelectorAll('input[type="checkbox"]');
    checkboxes[1].checked = true;
    await checkboxes[1].dispatch('change');

    elements['group-search'].value = 'KELUARGA';
    await elements['group-search'].dispatch('input');
    const options = elements['group-list'].querySelectorAll('.group-option');
    assert.deepEqual(options.map((option) => option.style.display), ['', 'none', '']);
    assert.match(elements['group-count'].textContent, /2 dari 3 grup tampil, 1 dipilih/);
    assert.equal(
        elements['group-list'].querySelectorAll('input[type="checkbox"]:checked').length,
        1,
        'selected group stays selected while hidden by the filter',
    );

    elements['group-search'].value = 'tidak-ada';
    await elements['group-search'].dispatch('input');
    assert.equal(elements['group-search-empty'].style.display, 'block');
});

test('frontend: API error is shown verbatim instead of the placeholder', async () => {
    const { elements } = loadDashboard({
        groupsResponse: (respond) => respond(false, { groups: null, error: 'Gagal mengambil daftar grup dari WhatsApp: connection closed' }),
    });
    await flush();
    assert.match(elements['group-list'].textContent, /Gagal memuat grup: .*connection closed/);
    assert.doesNotMatch(elements['group-list'].textContent, /Hubungkan WhatsApp untuk memuat grup/);
});

test('frontend: zero groups shows a not-found message', async () => {
    const { elements } = loadDashboard({
        groupsResponse: (respond) => respond(true, { groups: [] }),
    });
    await flush();
    assert.match(elements['group-list'].textContent, /Grup belum ditemukan/);
});
