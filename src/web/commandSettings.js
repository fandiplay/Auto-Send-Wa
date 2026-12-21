const crypto = require('crypto');
const fs = require('fs/promises');
const path = require('path');
const commandHandler = require('../commands');

const ROOT = path.resolve(process.env.WA_COMMANDS_DIR || './data/wa-commands');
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

function normalizeSettings(raw) {
    const settings = defaultSettings();
    if (raw && typeof raw === 'object') {
        for (const name of Object.keys(settings.builtins)) {
            if (typeof raw.builtins?.[name] === 'boolean') settings.builtins[name] = raw.builtins[name];
        }
        const seen = new Set();
        for (const item of Array.isArray(raw.custom) ? raw.custom : []) {
            try {
                const normalized = normalizeCustomInput(item);
                if (seen.has(normalized.trigger)) continue;
                seen.add(normalized.trigger);
                settings.custom.push({
                    id: typeof item.id === 'string' && item.id ? item.id : crypto.randomUUID(),
                    ...normalized,
                });
            } catch (_) {
                // Skip entries that no longer validate instead of taking the
                // whole settings file (and the bot) down with them.
            }
            if (settings.custom.length >= MAX_CUSTOM_COMMANDS) break;
        }
    }
    return settings;
}

class CommandSettingsStore {
    constructor(root = ROOT) {
        this.root = root;
        this.cache = new Map();
    }

    file(ownerId) {
        if (!/^[a-f0-9]{64}$/.test(ownerId || '')) throw new Error('Owner tidak valid.');
        return path.join(this.root, ownerId + '.json');
    }

    async load(ownerId) {
        const cached = this.cache.get(ownerId);
        if (cached) return cached;
        let settings;
        try {
            settings = normalizeSettings(JSON.parse(await fs.readFile(this.file(ownerId), 'utf8')));
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
            settings = defaultSettings();
        }
        this.cache.set(ownerId, settings);
        return settings;
    }

    async save(ownerId, settings) {
        await fs.mkdir(this.root, { recursive: true, mode: 0o700 });
        const target = this.file(ownerId);
        const temp = target + '.' + process.pid + '.tmp';
        await fs.writeFile(temp, JSON.stringify(settings, null, 2), { mode: 0o600 });
        await fs.rename(temp, target);
        this.cache.set(ownerId, settings);
        return settings;
    }

    // Settings snapshot for the message handler; never throws into the
    // message path. A corrupt file falls back to defaults and is logged,
    // while the dashboard API still surfaces the read error to the admin.
    async settingsFor(ownerId) {
        try {
            return await this.load(ownerId);
        } catch (error) {
            console.error('[COMMAND SETTINGS]', ownerId, error.message);
            return defaultSettings();
        }
    }

    async publicSettings(ownerId) {
        const settings = await this.load(ownerId);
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
        const settings = await this.load(ownerId);
        for (const [name, enabled] of Object.entries(input)) {
            if (!(name in settings.builtins)) throw new Error(`Command bawaan tidak dikenal: ${name}`);
            if (typeof enabled !== 'boolean') throw new Error(`Status ${name} harus true/false.`);
            settings.builtins[name] = enabled;
        }
        await this.save(ownerId, settings);
        return this.publicSettings(ownerId);
    }

    async createCustom(ownerId, input) {
        const settings = await this.load(ownerId);
        if (settings.custom.length >= MAX_CUSTOM_COMMANDS) {
            throw new Error(`Maksimal ${MAX_CUSTOM_COMMANDS} custom command per akun.`);
        }
        const normalized = normalizeCustomInput(input);
        if (settings.custom.some((item) => item.trigger === normalized.trigger)) {
            throw new Error(`Trigger ${normalized.trigger} sudah dipakai custom command lain.`);
        }
        const command = { id: crypto.randomUUID(), ...normalized };
        settings.custom.push(command);
        await this.save(ownerId, settings);
        return command;
    }

    async updateCustom(ownerId, id, input) {
        const settings = await this.load(ownerId);
        const index = settings.custom.findIndex((item) => item.id === id);
        if (index === -1) throw new Error('Custom command tidak ditemukan.');
        const normalized = normalizeCustomInput(input);
        if (settings.custom.some((item) => item.id !== id && item.trigger === normalized.trigger)) {
            throw new Error(`Trigger ${normalized.trigger} sudah dipakai custom command lain.`);
        }
        settings.custom[index] = { id, ...normalized };
        await this.save(ownerId, settings);
        return settings.custom[index];
    }

    async deleteCustom(ownerId, id) {
        const settings = await this.load(ownerId);
        const before = settings.custom.length;
        settings.custom = settings.custom.filter((item) => item.id !== id);
        if (settings.custom.length === before) throw new Error('Custom command tidak ditemukan.');
        await this.save(ownerId, settings);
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
