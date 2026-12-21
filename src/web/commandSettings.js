const crypto = require('crypto');
const commandHandler = require('../commands');

const MAX_CUSTOM_COMMANDS = 50;
const MAX_OUTPUT_LENGTH = 4000;
const MAX_DESCRIPTION_LENGTH = 120;
// Custom triggers are a prefix character plus a free name: !produk, #cara,
// .info, /order. The prefix is required so a custom command can never
// intercept ordinary chat words.
const TRIGGER_PATTERN = /^[!.#\/][a-z0-9][a-z0-9_-]{0,31}$/;

// Auto-replies that are not modular commands but still belong in the
// dashboard filter, otherwise "disable everything" would not mean it.
const AUTO_REPLIES = [
    { name: 'ping', aliases: [], description: 'Balas "ping" dengan "pong".' },
    { name: 'halo', aliases: ['hai', 'hi'], description: 'Balas sapaan halo/hai/hi dengan petunjuk !menu.' },
];

function builtinCommands() {
    return [
        ...commandHandler.getCommands().filter((command) => !command.hidden),
        ...AUTO_REPLIES,
    ];
}

function reservedNames() {
    const names = new Set();
    for (const command of builtinCommands()) {
        names.add(command.name.toLowerCase());
        for (const alias of command.aliases || []) names.add(alias.toLowerCase());
    }
    return names;
}

function defaultSettings() {
    return {
        builtins: Object.fromEntries(builtinCommands().map((command) => [command.name, true])),
        custom: [],
    };
}

function normalizeTrigger(input) {
    const trigger = String(input || '').trim().toLowerCase();
    if (!TRIGGER_PATTERN.test(trigger)) {
        throw new Error('Trigger harus diawali ! . / atau # lalu nama command, contoh !produk atau #cara (huruf kecil, angka, - dan _).');
    }
    if (reservedNames().has(trigger.slice(1))) {
        throw new Error(`Trigger ${trigger} bentrok dengan command bawaan. Pakai nama lain.`);
    }
    return trigger;
}

function normalizeCustomInput(input) {
    const trigger = normalizeTrigger(input?.trigger);
    const output = String(input?.output || '').trim();
    if (!output || output.length > MAX_OUTPUT_LENGTH) {
        throw new Error(`Output wajib diisi (maksimal ${MAX_OUTPUT_LENGTH} karakter).`);
    }
    const description = String(input?.description || '').trim();
    if (description.length > MAX_DESCRIPTION_LENGTH) {
        throw new Error(`Deskripsi maksimal ${MAX_DESCRIPTION_LENGTH} karakter.`);
    }
    return {
        trigger,
        description,
        output,
        enabled: input?.enabled !== false,
    };
}

function rowToCustom(row) {
    return {
        id: row.id,
        trigger: row.trigger,
        description: row.description,
        output: row.output,
        enabled: row.enabled === 1,
    };
}

// Per-owner command settings backed by SQLite (see database.js). The async
// method signatures are kept from the JSON era so callers do not change,
// even though node:sqlite itself is synchronous.
class CommandSettingsStore {
    constructor(database) {
        if (!database?.db) throw new Error('CommandSettingsStore membutuhkan BotDatabase.');
        this.database = database;
        this.db = database.db;
        this.cache = new Map();
    }

    load(ownerId) {
        const cached = this.cache.get(ownerId);
        if (cached) return cached;
        this.database.ensureOwner(ownerId);
        const settings = defaultSettings();
        const builtinRows = this.db.prepare(
            'SELECT command_name, enabled FROM builtin_command_settings WHERE owner_id = ?',
        ).all(ownerId);
        for (const row of builtinRows) {
            if (row.command_name in settings.builtins) {
                settings.builtins[row.command_name] = row.enabled === 1;
            }
        }
        const customRows = this.db.prepare(
            'SELECT * FROM custom_commands WHERE owner_id = ? ORDER BY created_at, trigger',
        ).all(ownerId);
        for (const row of customRows) {
            // Rows imported from legacy JSON that no longer validate (e.g.
            // a trigger that became a built-in name) are skipped, not fatal.
            try {
                normalizeTrigger(row.trigger);
            } catch (_) {
                continue;
            }
            settings.custom.push(rowToCustom(row));
        }
        this.cache.set(ownerId, settings);
        return settings;
    }

    // Settings snapshot for the message handler; never throws into the
    // message path.
    async settingsFor(ownerId) {
        try {
            return this.load(ownerId);
        } catch (error) {
            console.error('[COMMAND SETTINGS]', ownerId, error.message);
            return defaultSettings();
        }
    }

    async publicSettings(ownerId) {
        const settings = this.load(ownerId);
        return {
            builtins: builtinCommands().map((command) => ({
                name: command.name,
                aliases: command.aliases || [],
                description: command.description || '',
                adminOnly: Boolean(command.adminOnly),
                groupOnly: Boolean(command.groupOnly),
                enabled: settings.builtins[command.name] !== false,
            })),
            custom: settings.custom,
        };
    }

    async updateBuiltins(ownerId, input) {
        if (!input || typeof input !== 'object' || Array.isArray(input)) {
            throw new Error('Format filter command tidak valid.');
        }
        const settings = this.load(ownerId);
        for (const [name, enabled] of Object.entries(input)) {
            if (!(name in settings.builtins)) throw new Error(`Command bawaan tidak dikenal: ${name}`);
            if (typeof enabled !== 'boolean') throw new Error(`Status ${name} harus true/false.`);
        }
        const upsert = this.db.prepare(`
            INSERT INTO builtin_command_settings (owner_id, command_name, enabled)
            VALUES (?, ?, ?)
            ON CONFLICT(owner_id, command_name) DO UPDATE SET enabled = excluded.enabled
        `);
        this.database.transaction(() => {
            for (const [name, enabled] of Object.entries(input)) {
                upsert.run(ownerId, name, enabled ? 1 : 0);
                settings.builtins[name] = enabled;
            }
        });
        return this.publicSettings(ownerId);
    }

    async createCustom(ownerId, input) {
        const settings = this.load(ownerId);
        if (settings.custom.length >= MAX_CUSTOM_COMMANDS) {
            throw new Error(`Maksimal ${MAX_CUSTOM_COMMANDS} custom command per akun.`);
        }
        const normalized = normalizeCustomInput(input);
        if (settings.custom.some((item) => item.trigger === normalized.trigger)) {
            throw new Error(`Trigger ${normalized.trigger} sudah dipakai custom command lain.`);
        }
        const command = { id: crypto.randomUUID(), ...normalized };
        const now = new Date().toISOString();
        try {
            this.db.prepare(`
                INSERT INTO custom_commands
                    (id, owner_id, trigger, description, output, enabled, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
                command.id, ownerId, command.trigger, command.description,
                command.output, command.enabled ? 1 : 0, now, now,
            );
        } catch (error) {
            if (String(error.message).includes('UNIQUE')) {
                throw new Error(`Trigger ${normalized.trigger} sudah dipakai custom command lain.`);
            }
            throw error;
        }
        settings.custom.push(command);
        return command;
    }

    async updateCustom(ownerId, id, input) {
        const settings = this.load(ownerId);
        const index = settings.custom.findIndex((item) => item.id === id);
        if (index === -1) throw new Error('Custom command tidak ditemukan.');
        const normalized = normalizeCustomInput(input);
        if (settings.custom.some((item) => item.id !== id && item.trigger === normalized.trigger)) {
            throw new Error(`Trigger ${normalized.trigger} sudah dipakai custom command lain.`);
        }
        try {
            this.db.prepare(`
                UPDATE custom_commands
                SET trigger = ?, description = ?, output = ?, enabled = ?, updated_at = ?
                WHERE id = ? AND owner_id = ?
            `).run(
                normalized.trigger, normalized.description, normalized.output,
                normalized.enabled ? 1 : 0, new Date().toISOString(), id, ownerId,
            );
        } catch (error) {
            if (String(error.message).includes('UNIQUE')) {
                throw new Error(`Trigger ${normalized.trigger} sudah dipakai custom command lain.`);
            }
            throw error;
        }
        settings.custom[index] = { id, ...normalized };
        return settings.custom[index];
    }

    async deleteCustom(ownerId, id) {
        const settings = this.load(ownerId);
        const result = this.db.prepare(
            'DELETE FROM custom_commands WHERE id = ? AND owner_id = ?',
        ).run(id, ownerId);
        if (!result.changes) throw new Error('Custom command tidak ditemukan.');
        settings.custom = settings.custom.filter((item) => item.id !== id);
        return { deleted: true };
    }
}

module.exports = {
    CommandSettingsStore,
    builtinCommands,
    normalizeTrigger,
    MAX_CUSTOM_COMMANDS,
    MAX_OUTPUT_LENGTH,
};
