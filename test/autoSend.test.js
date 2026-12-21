const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');

let tempDir;
let scheduler;
test('auto-send limits selections and enforces a five-minute minimum', async (t) => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wa-autosend-test-'));
    const { AutoSendScheduler } = require('../src/web/autoSendScheduler');
    const { BotDatabase } = require('../src/web/database');
    const database = new BotDatabase(path.join(tempDir, 'bot.db'));
    t.after(() => database.close());
    scheduler = new AutoSendScheduler({ sessions: new Map() }, { database });
    scheduler.listGroups = async () => Array.from({ length: 6 }, (_, index) => ({
        id: 'group' + index + '@g.us', name: 'Group ' + index, participants: 10,
    }));

    await assert.rejects(
        scheduler.create('a'.repeat(64), { groupIds: Array.from({ length: 6 }, (_, i) => 'group' + i + '@g.us'), text: 'Test', intervalMs: 3600000 }),
        /Pilih 1 sampai 5 grup/
    );
    await assert.rejects(
        scheduler.create('a'.repeat(64), { groupIds: ['group0@g.us'], text: 'Test', intervalMs: 299999 }),
        /Jeda minimal 5 menit/
    );
    const job = await scheduler.create('a'.repeat(64), {
        groupIds: ['group0@g.us', 'group1@g.us'], text: 'Pesan test', intervalMs: 3600000,
    });
    assert.equal(job.status, 'paused');
    assert.equal(job.groups.length, 2);
    assert.equal(job.intervalMs, 3600000);
    t.after(async () => fs.rm(tempDir, { recursive: true, force: true }));
});
