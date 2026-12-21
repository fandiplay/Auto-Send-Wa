const { prefixes, adminNumbers } = require('../config');
const { getMessageText, getSenderNumbers, isGroupJid } = require('../utils/message');

// Built-in commands only. !produk / !send used to live here; they are now
// admin-defined custom commands from the dashboard (see commandSettings).
const commandModules = [
    require('./help'),
    require('./reply'),
    require('./sticker'),
    require('./saudio'),
    require('./tiktok'),
    ...require('./moderation'),
];

class CommandHandler {
    constructor(commands) {
        this.commands = new Map();
        commands.forEach((command) => this.register(command));
    }

    register(command) {
        const names = [command.name, ...(command.aliases || [])];
        names.forEach((name) => this.commands.set(name.toLowerCase(), command));
    }

    getCommands() {
        return [...new Set(this.commands.values())];
    }

    async handle(sock, msg, options = {}) {
        const remoteJid = msg.key.remoteJid;
        const rawMessage = getMessageText(msg.message);
        if (!rawMessage) return false;
        // Per-owner dashboard settings; absent (CLI runner) means every
        // built-in is enabled and there are no custom commands.
        const settings = options.settings || null;

        // Custom commands match their exact trigger (prefix included, e.g.
        // "!produk" or "#cara") before built-in parsing, because their
        // prefix may not be one of the built-in prefixes.
        const firstToken = rawMessage.trim().split(/\s+/)[0].toLowerCase();
        const custom = (settings?.custom || []).find(
            (item) => item.trigger.toLowerCase() === firstToken,
        );
        if (custom) {
            if (custom.enabled) {
                await sock.sendMessage(remoteJid, { text: custom.output }, { quoted: msg });
            }
            // Disabled custom commands are consumed silently instead of
            // falling through to other auto-reply plugins.
            return true;
        }

        const prefix = prefixes.find((item) => rawMessage.startsWith(item));
        if (!prefix) return false;

        const [commandName, ...args] = rawMessage.slice(prefix.length).trim().split(/\s+/);
        const command = this.commands.get((commandName || '').toLowerCase());
        if (!command) return false;

        if (settings && settings.builtins?.[command.name] === false) return true;

        const senderNumbers = await getSenderNumbers(sock, msg);
        const senderNumber = senderNumbers[0] || '';
        const isAdmin = senderNumbers.some((number) => adminNumbers.includes(number));

        if (command.adminOnly && !isAdmin) {
            console.log(`[ADMIN FILTER] Ditolak. Sender terdeteksi: ${senderNumbers.join(', ') || '-'} | Admin: ${adminNumbers.join(', ')}`);
            await sock.sendMessage(remoteJid, { text: '❌ Perintah ini khusus admin bot.' }, { quoted: msg });
            return true;
        }

        if (command.groupOnly && !isGroupJid(remoteJid)) {
            await sock.sendMessage(remoteJid, { text: '❌ Perintah ini hanya bisa dipakai di grup.' }, { quoted: msg });
            return true;
        }

        try {
            const reply = (content) => sock.sendMessage(remoteJid, content, { quoted: msg });
            return await command.execute({
                sock,
                msg,
                remoteJid,
                rawMessage,
                args,
                senderNumber,
                senderNumbers,
                isAdmin,
                commandHandler: this,
                settings,
                reply,
            });
        } catch (error) {
            console.error(`[❌] Command error (${commandName}):`, error);
            await sock.sendMessage(remoteJid, { text: '❌ Terjadi error saat menjalankan perintah.' }, { quoted: msg });
            return true;
        }
    }
}

module.exports = new CommandHandler(commandModules);
module.exports.CommandHandler = CommandHandler;
