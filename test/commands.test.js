const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

process.env.WA_DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wa-db-cmd-test-')), 'bot.db');
process.env.WA_SESSIONS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-sessions-cmd-test-'));
process.env.WA_SESSION_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString('base64');

const { CommandSettingsStore } = require('../src/web/commandSettings');
const { BotDatabase, migrateLegacyJson } = require('../src/web/database');
const { AutoSendScheduler } = require('../src/web/autoSendScheduler');
const commandHandler = require('../src/commands');
const { app, database } = require('../src/web/server');
const auth = require('../src/web/auth');
const crypto = require('crypto');

const ownerA = 'a'.repeat(64);
const ownerB = 'b'.repeat(64);

function tempStore() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-cmd-store-'));
    return new CommandSettingsStore(new BotDatabase(path.join(dir, 'bot.db')));
}

function fakeSock() {
    return {
        sent: [],
        async sendMessage(jid, content) {
            this.sent.push({ jid, content });
            return {};
        },
    };
}

function fakeMsg(text) {
    return {
        key: { remoteJid: '120363@g.us', participant: '628999999999@s.whatsapp.net' },
        message: { conversation: text },
    };
}

test('builtin !produk and !send are gone; names are free for custom commands', async () => {
    const names = commandHandler.getCommands().map((command) => command.name);
    assert.ok(!names.includes('produk'));
    assert.ok(!names.includes('send'));

    const sock = fakeSock();
    assert.equal(await commandHandler.handle(sock, fakeMsg('!produk')), false);
    assert.equal(await commandHandler.handle(sock, fakeMsg('!send')), false);
    assert.equal(sock.sent.length, 0);
});

test('tiktok: bare link is ignored, download requires !tiktok prefix', async () => {
    const sock = fakeSock();
    assert.equal(
        await commandHandler.handle(sock, fakeMsg('https://vt.tiktok.com/ZSxxxx/')),
        false,
        'bare TikTok link must not be treated as a command',
    );
    assert.equal(
        await commandHandler.handle(sock, fakeMsg('cek ini https://www.tiktok.com/@user/video/123')),
        false,
    );
    assert.equal(sock.sent.length, 0);

    assert.equal(await commandHandler.handle(sock, fakeMsg('!tiktok')), true);
    assert.match(sock.sent.at(-1).content.text, /!tiktok https:/);

    const store = tempStore();
    const settings = await store.publicSettings(ownerA);
    assert.ok(settings.builtins.some((command) => command.name === 'tiktok' && command.enabled));
});

test('defaults: every builtin enabled, no custom commands', async () => {
    const store = tempStore();
    const settings = await store.publicSettings(ownerA);
    assert.ok(settings.builtins.length >= 8);
    assert.ok(settings.builtins.every((command) => command.enabled));
    assert.deepEqual(settings.custom, []);
    const names = settings.builtins.map((command) => command.name);
    for (const expected of ['menu', 'sticker', 'saudio', 'kick', 'ping', 'halo']) {
        assert.ok(names.includes(expected), expected);
    }
});

test('filter: disabled builtin is consumed silently and hidden from menu', async () => {
    const store = tempStore();
    await store.updateBuiltins(ownerA, { sticker: false, saudio: false });
    const settings = await store.settingsFor(ownerA);

    const sock = fakeSock();
    assert.equal(await commandHandler.handle(sock, fakeMsg('!sticker'), { settings }), true);
    assert.equal(sock.sent.length, 0, 'disabled command must not reply or fall through');

    await commandHandler.handle(sock, fakeMsg('!menu'), { settings });
    const menu = sock.sent.at(-1).content.text;
    assert.doesNotMatch(menu, /!sticker/);
    assert.doesNotMatch(menu, /!saudio/);
    assert.match(menu, /!menu/);
    assert.doesNotMatch(menu, /!produk/);
    assert.doesNotMatch(menu, /!send/);
});

test('custom command: admin-defined trigger replies with admin output and appears in menu', async () => {
    const store = tempStore();
    await store.createCustom(ownerA, {
        trigger: '!produk',
        description: 'Menampilkan list produk dan harga.',
        output: '🛒 *LIST PRODUK*\nProduk A — Rp10.000',
    });
    await store.createCustom(ownerA, { trigger: '#cara', output: 'Cara order: chat admin.' });
    const settings = await store.settingsFor(ownerA);

    const sock = fakeSock();
    assert.equal(await commandHandler.handle(sock, fakeMsg('!produk'), { settings }), true);
    assert.match(sock.sent.at(-1).content.text, /LIST PRODUK/);
    assert.equal(await commandHandler.handle(sock, fakeMsg('#cara'), { settings }), true);
    assert.equal(sock.sent.at(-1).content.text, 'Cara order: chat admin.');

    await commandHandler.handle(sock, fakeMsg('!menu'), { settings });
    const menu = sock.sent.at(-1).content.text;
    assert.match(menu, /\*!produk\*/);
    assert.match(menu, /Menampilkan list produk/);
    assert.match(menu, /\*#cara\*/);
});

test('custom command: disabled, edited, and deleted states take effect', async () => {
    const store = tempStore();
    const created = await store.createCustom(ownerA, { trigger: '!info', output: 'v1' });
    await store.updateCustom(ownerA, created.id, { trigger: '!info', output: 'v2', enabled: false });

    const sock = fakeSock();
    let settings = await store.settingsFor(ownerA);
    assert.equal(await commandHandler.handle(sock, fakeMsg('!info'), { settings }), true);
    assert.equal(sock.sent.length, 0, 'disabled custom command stays silent');

    await store.updateCustom(ownerA, created.id, { trigger: '!info', output: 'v2', enabled: true });
    settings = await store.settingsFor(ownerA);
    await commandHandler.handle(sock, fakeMsg('!info'), { settings });
    assert.equal(sock.sent.at(-1).content.text, 'v2');

    await store.deleteCustom(ownerA, created.id);
    settings = await store.settingsFor(ownerA);
    assert.equal(await commandHandler.handle(sock, fakeMsg('!info'), { settings }), false);
});

test('validation: bad trigger, reserved name, duplicate, empty output rejected', async () => {
    const store = tempStore();
    await assert.rejects(store.createCustom(ownerA, { trigger: 'produk', output: 'x' }), /Trigger harus diawali/);
    await assert.rejects(store.createCustom(ownerA, { trigger: '!sticker', output: 'x' }), /bentrok dengan command bawaan/);
    await assert.rejects(store.createCustom(ownerA, { trigger: '!menu', output: 'x' }), /bentrok/);
    await assert.rejects(store.createCustom(ownerA, { trigger: '!kosong', output: '  ' }), /Output wajib diisi/);
    await store.createCustom(ownerA, { trigger: '!sama', output: 'x' });
    await assert.rejects(store.createCustom(ownerA, { trigger: '!SAMA', output: 'y' }), /sudah dipakai/);
    await assert.rejects(store.updateBuiltins(ownerA, { tidakada: true }), /tidak dikenal/);
});

test('isolation: owners have separate filters and custom commands, persisted in SQLite', async () => {
    const dbPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wa-cmd-iso-')), 'bot.db');
    const store = new CommandSettingsStore(new BotDatabase(dbPath));
    await store.updateBuiltins(ownerA, { menu: false });
    await store.createCustom(ownerA, { trigger: '!rahasia', output: 'punya A' });

    const settingsB = await store.settingsFor(ownerB);
    assert.equal(settingsB.builtins.menu, true);
    assert.deepEqual(settingsB.custom, []);

    const sock = fakeSock();
    assert.equal(await commandHandler.handle(sock, fakeMsg('!rahasia'), { settings: settingsB }), false);

    // Fresh store instance over the same database file sees owner A's settings.
    const reloaded = new CommandSettingsStore(new BotDatabase(dbPath));
    const settingsA = await reloaded.settingsFor(ownerA);
    assert.equal(settingsA.builtins.menu, false);
    assert.equal(settingsA.custom[0].trigger, '!rahasia');
});

test('migration: legacy JSON commands and auto-send jobs import into SQLite once', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-legacy-'));
    const commandsDir = path.join(root, 'wa-commands');
    const autoSendDir = path.join(root, 'wa-autosend');
    fs.mkdirSync(commandsDir, { recursive: true });
    fs.mkdirSync(autoSendDir, { recursive: true });
    fs.writeFileSync(path.join(commandsDir, ownerA + '.json'), JSON.stringify({
        builtins: { sticker: false },
        custom: [{ id: 'legacy-1', trigger: '!produk', description: 'List produk', output: 'Produk lama', enabled: true }],
    }));
    fs.writeFileSync(path.join(autoSendDir, ownerA + '.json'), JSON.stringify({
        ownerId: ownerA, groupIds: ['111@g.us'], text: 'Halo grup', intervalMs: 3600000,
        status: 'running', createdAt: '2026-12-20T00:00:00.000Z', lastSentAt: null,
        nextRunAt: '2026-12-21T00:00:00.000Z',
        history: [{ groupId: '111@g.us', status: 'sent', at: '2026-12-20T01:00:00.000Z' }],
    }));

    const database = new BotDatabase(path.join(root, 'bot.db'));
    const result = await migrateLegacyJson(database, { commandsDir, autoSendDir });
    assert.deepEqual(result, { migrated: true, commands: 1, jobs: 1 });

    const store = new CommandSettingsStore(database);
    const settings = await store.settingsFor(ownerA);
    assert.equal(settings.builtins.sticker, false);
    assert.equal(settings.custom[0].trigger, '!produk');
    assert.equal(settings.custom[0].output, 'Produk lama');

    const scheduler = new AutoSendScheduler({ sessions: new Map() }, { database });
    await scheduler.restore();
    const job = scheduler.jobs.get(ownerA);
    assert.equal(job.status, 'paused', 'restored jobs never resume sending on their own');
    assert.equal(job.text, 'Halo grup');
    assert.equal(job.history.length, 1);

    // Deleting the imported command must stick: a second migration run is
    // a no-op and cannot resurrect it from the legacy JSON backup.
    await store.deleteCustom(ownerA, 'legacy-1');
    const again = await migrateLegacyJson(database, { commandsDir, autoSendDir });
    assert.equal(again.migrated, false);
    const reloaded = new CommandSettingsStore(database);
    assert.deepEqual((await reloaded.settingsFor(ownerA)).custom, []);
    database.close();
});

test('HTTP: command settings CRUD is scoped to the logged-in owner', async (t) => {
    const server = app.listen(0, '127.0.0.1');
    t.after(() => server.close());
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const ownerAHttp = crypto.createHash('sha256').update('e'.repeat(64)).digest('hex');
    const ownerBHttp = crypto.createHash('sha256').update('f'.repeat(64)).digest('hex');
    auth.linkUser(database, { googleSub: 'sub-http-a', email: 'a@example.com', name: '', picture: '' }, ownerAHttp);
    auth.linkUser(database, { googleSub: 'sub-http-b', email: 'b@example.com', name: '', picture: '' }, ownerBHttp);
    const headersA = { cookie: `wa_auth=${auth.createSession(database, ownerAHttp, 'sub-http-a')}`, origin: base, 'content-type': 'application/json' };
    const headersB = { cookie: `wa_auth=${auth.createSession(database, ownerBHttp, 'sub-http-b')}`, origin: base, 'content-type': 'application/json' };

    const created = await fetch(base + '/api/commands/custom', {
        method: 'POST', headers: headersA,
        body: JSON.stringify({ trigger: '!produk', description: 'List produk', output: 'Produk A Rp10.000' }),
    });
    assert.equal(created.status, 201);
    const { command } = await created.json();
    assert.equal(command.trigger, '!produk');

    const put = await fetch(base + '/api/commands/builtins', {
        method: 'PUT', headers: headersA,
        body: JSON.stringify({ enabled: { sticker: false } }),
    });
    assert.equal(put.status, 200);

    const mine = await (await fetch(base + '/api/commands', { headers: headersA })).json();
    assert.equal(mine.custom.length, 1);
    assert.equal(mine.builtins.find((item) => item.name === 'sticker').enabled, false);

    const theirs = await (await fetch(base + '/api/commands', { headers: headersB })).json();
    assert.deepEqual(theirs.custom, []);
    assert.equal(theirs.builtins.find((item) => item.name === 'sticker').enabled, true);

    const crossDelete = await fetch(base + '/api/commands/custom/' + command.id, {
        method: 'DELETE', headers: headersB,
    });
    assert.equal(crossDelete.status, 400, 'another owner cannot delete this custom command');

    const removed = await fetch(base + '/api/commands/custom/' + command.id, {
        method: 'DELETE', headers: headersA,
    });
    assert.equal(removed.status, 200);
});

// --- Frontend harness for the admin panel ---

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
        this._text = '';
    }
    set textContent(value) { this._text = String(value); this.children = []; }
    get textContent() { return this._text + this.children.map((child) => child.textContent).join(''); }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = [...nodes]; this._text = ''; }
    addEventListener(type, handler) { (this.listeners[type] ||= []).push(handler); }
    setAttribute() {}
    removeAttribute() {}
    async dispatch(type) {
        for (const handler of this.listeners[type] || []) await handler({ preventDefault() {} });
    }
    querySelectorAll(selector) {
        const found = [];
        const walk = (node) => {
            for (const child of node.children) {
                if (child.tagName === 'INPUT' && child.type === 'checkbox'
                    && (!selector.includes(':checked') || child.checked)) found.push(child);
                walk(child);
            }
        };
        walk(this);
        return found;
    }
}

test('frontend: admin panel renders filter, saves it, and creates a custom command', async () => {
    const ids = [
        'pair-form', 'phone', 'pair-button', 'disconnect-button', 'status-text',
        'status-dot', 'pair-code', 'code-value', 'error', 'group-list',
        'group-count', 'refresh-groups', 'auto-message', 'auto-interval',
        'auto-status', 'auto-history', 'save-auto', 'start-auto',
        'pause-auto', 'stop-auto', 'builtin-list', 'custom-list',
        'commands-status', 'custom-trigger', 'custom-description',
        'custom-output', 'custom-enabled', 'save-custom', 'cancel-custom',
        'save-builtins',
    ];
    const elements = Object.fromEntries(ids.map((id) => [id, new FakeElement()]));
    elements['custom-enabled'].checked = true;
    const requests = [];
    let custom = [];
    const fetchStub = async (url, options = {}) => {
        requests.push({ url, method: options.method || 'GET', body: options.body });
        const respond = (ok, body, status = ok ? 200 : 400) => ({ ok, status, json: async () => body });
        if (url === '/api/status') return respond(true, { status: 'not_connected' });
        if (url === '/api/auto-send') return respond(true, { job: null });
        if (url === '/api/commands' && !options.method) {
            return respond(true, {
                builtins: [
                    { name: 'menu', description: 'Menu', enabled: true },
                    { name: 'sticker', description: 'Stiker', enabled: true },
                ],
                custom,
            });
        }
        if (url === '/api/commands/builtins') {
            const enabled = JSON.parse(options.body).enabled;
            return respond(true, {
                builtins: [
                    { name: 'menu', description: 'Menu', enabled: enabled.menu },
                    { name: 'sticker', description: 'Stiker', enabled: enabled.sticker },
                ],
                custom,
            });
        }
        if (url === '/api/commands/custom' && options.method === 'POST') {
            const command = { id: 'cmd-1', ...JSON.parse(options.body) };
            custom = [command];
            return respond(true, { command }, 201);
        }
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
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8'), context);
    const flush = async () => { for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r)); };
    await flush();

    const checkboxes = elements['builtin-list'].querySelectorAll('input[type="checkbox"]');
    assert.equal(checkboxes.length, 2);
    checkboxes.find((box) => box.value === 'sticker').checked = false;
    await elements['save-builtins'].dispatch('click');
    await flush();
    const put = requests.find((request) => request.url === '/api/commands/builtins');
    assert.deepEqual(JSON.parse(put.body).enabled, { menu: true, sticker: false });
    assert.match(elements['commands-status'].textContent, /Filter command disimpan/);

    elements['custom-trigger'].value = '!produk';
    elements['custom-description'].value = 'List produk';
    elements['custom-output'].value = 'Produk A Rp10.000';
    await elements['save-custom'].dispatch('click');
    await flush();
    const post = requests.find((request) => request.url === '/api/commands/custom' && request.method === 'POST');
    assert.equal(JSON.parse(post.body).trigger, '!produk');
    assert.match(elements['custom-list'].textContent, /!produk/);
    assert.equal(elements['custom-trigger'].value, '', 'form resets after save');
});
