const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
// Built-in SQLite (Node >= 22.13): no native dependency to compile or
// download at deploy time, which is where better-sqlite3 installs break.
const { DatabaseSync } = require('node:sqlite');

const DEFAULT_DB_PATH = process.env.WA_DB_PATH || './data/bot.db';
const OWNER_PATTERN = /^[a-f0-9]{64}$/;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS owners (
    owner_id TEXT PRIMARY KEY,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS builtin_command_settings (
    owner_id TEXT NOT NULL REFERENCES owners(owner_id) ON DELETE CASCADE,
    command_name TEXT NOT NULL,
    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    PRIMARY KEY (owner_id, command_name)
);
CREATE TABLE IF NOT EXISTS custom_commands (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES owners(owner_id) ON DELETE CASCADE,
    trigger TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    output TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (owner_id, trigger)
);
CREATE INDEX IF NOT EXISTS idx_custom_commands_owner
    ON custom_commands(owner_id);
CREATE TABLE IF NOT EXISTS auto_send_jobs (
    owner_id TEXT PRIMARY KEY REFERENCES owners(owner_id) ON DELETE CASCADE,
    group_ids TEXT NOT NULL,
    text TEXT NOT NULL,
    interval_ms INTEGER NOT NULL,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_sent_at TEXT,
    next_run_at TEXT
);
CREATE TABLE IF NOT EXISTS auto_send_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id TEXT NOT NULL REFERENCES owners(owner_id) ON DELETE CASCADE,
    group_id TEXT NOT NULL,
    status TEXT NOT NULL,
    error TEXT,
    at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auto_send_history_owner
    ON auto_send_history(owner_id, id);
CREATE TABLE IF NOT EXISTS users (
    google_sub TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL UNIQUE REFERENCES owners(owner_id) ON DELETE CASCADE,
    email TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    picture TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    last_login_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS auth_sessions (
    token_hash TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES owners(owner_id) ON DELETE CASCADE,
    google_sub TEXT NOT NULL REFERENCES users(google_sub) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_owner
    ON auth_sessions(owner_id);
CREATE TABLE IF NOT EXISTS oauth_states (
    state_hash TEXT PRIMARY KEY,
    code_verifier TEXT NOT NULL,
    nonce TEXT NOT NULL,
    anonymous_owner_id TEXT,
    redirect_uri TEXT NOT NULL,
    expires_at TEXT NOT NULL
);
`;

class BotDatabase {
    constructor(dbPath = DEFAULT_DB_PATH) {
        this.path = dbPath === ':memory:' ? dbPath : path.resolve(dbPath);
        if (this.path !== ':memory:') {
            fs.mkdirSync(path.dirname(this.path), { recursive: true, mode: 0o700 });
        }
        this.db = new DatabaseSync(this.path, { timeout: 5000 });
        this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
        this.db.exec(SCHEMA);
        if (this.path !== ':memory:') {
            try { fs.chmodSync(this.path, 0o600); } catch (_) {}
        }
    }

    ensureOwner(ownerId) {
        if (!OWNER_PATTERN.test(ownerId || '')) throw new Error('Owner tidak valid.');
        this.db.prepare(
            'INSERT OR IGNORE INTO owners (owner_id, created_at) VALUES (?, ?)',
        ).run(ownerId, new Date().toISOString());
    }

    transaction(fn) {
        this.db.exec('BEGIN IMMEDIATE');
        try {
            const result = fn();
            this.db.exec('COMMIT');
            return result;
        } catch (error) {
            try { this.db.exec('ROLLBACK'); } catch (_) {}
            throw error;
        }
    }

    close() {
        this.db.close();
    }
}

async function readLegacyJsonFiles(dir) {
    let entries;
    try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
    }
    const files = [];
    for (const entry of entries) {
        if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name)) continue;
        try {
            files.push({
                ownerId: entry.name.slice(0, -5),
                data: JSON.parse(await fsp.readFile(path.join(dir, entry.name), 'utf8')),
            });
        } catch (error) {
            console.error('[DB MIGRATION] File JSON lama tidak terbaca, dilewati:', entry.name, error.message);
        }
    }
    return files;
}

// One-time import of the pre-SQLite JSON stores. Legacy files are left in
// place as a backup; a meta flag makes the import idempotent so restarts
// never resurrect data the admin has since deleted from SQLite.
async function migrateLegacyJson(database, options = {}) {
    const commandsDir = path.resolve(
        options.commandsDir || process.env.WA_COMMANDS_DIR || './data/wa-commands',
    );
    const autoSendDir = path.resolve(
        options.autoSendDir || process.env.WA_AUTOSEND_DIR || './data/wa-autosend',
    );
    const db = database.db;
    const done = db.prepare("SELECT value FROM meta WHERE key = 'legacy_json_migrated'").get();
    if (done?.value === '1') return { migrated: false, commands: 0, jobs: 0 };

    const commandFiles = await readLegacyJsonFiles(commandsDir);
    const jobFiles = await readLegacyJsonFiles(autoSendDir);
    let commandCount = 0;
    let jobCount = 0;

    database.transaction(() => {
        const insertBuiltin = db.prepare(`
            INSERT OR IGNORE INTO builtin_command_settings (owner_id, command_name, enabled)
            VALUES (?, ?, ?)
        `);
        const insertCustom = db.prepare(`
            INSERT OR IGNORE INTO custom_commands
                (id, owner_id, trigger, description, output, enabled, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const { ownerId, data } of commandFiles) {
            if (!data || typeof data !== 'object') continue;
            database.ensureOwner(ownerId);
            for (const [name, enabled] of Object.entries(data.builtins || {})) {
                if (typeof enabled === 'boolean') insertBuiltin.run(ownerId, name, enabled ? 1 : 0);
            }
            for (const item of Array.isArray(data.custom) ? data.custom : []) {
                if (!item?.id || !item?.trigger || !item?.output) continue;
                const now = new Date().toISOString();
                const result = insertCustom.run(
                    String(item.id), ownerId, String(item.trigger).toLowerCase(),
                    String(item.description || ''), String(item.output),
                    item.enabled === false ? 0 : 1, now, now,
                );
                commandCount += result.changes;
            }
        }

        const insertJob = db.prepare(`
            INSERT OR IGNORE INTO auto_send_jobs
                (owner_id, group_ids, text, interval_ms, status, created_at, last_sent_at, next_run_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `);
        const insertHistory = db.prepare(`
            INSERT INTO auto_send_history (owner_id, group_id, status, error, at)
            VALUES (?, ?, ?, ?, ?)
        `);
        for (const { ownerId, data: job } of jobFiles) {
            if (!job || job.ownerId !== ownerId || !Array.isArray(job.groupIds)) continue;
            database.ensureOwner(ownerId);
            const result = insertJob.run(
                ownerId, JSON.stringify(job.groupIds), String(job.text || ''),
                Number(job.intervalMs) || 0, 'paused',
                job.createdAt || new Date().toISOString(), job.lastSentAt || null, null,
            );
            if (result.changes) {
                jobCount += 1;
                for (const item of Array.isArray(job.history) ? job.history : []) {
                    insertHistory.run(
                        ownerId, String(item.groupId || ''), String(item.status || ''),
                        item.error ? String(item.error) : null,
                        item.at || new Date().toISOString(),
                    );
                }
            }
        }

        db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('legacy_json_migrated', '1')").run();
    });

    if (commandCount || jobCount) {
        console.log(`[DB MIGRATION] JSON lama diimpor ke SQLite: ${commandCount} custom command, ${jobCount} jadwal auto-send.`);
    }
    return { migrated: true, commands: commandCount, jobs: jobCount };
}

module.exports = { BotDatabase, migrateLegacyJson, DEFAULT_DB_PATH };
