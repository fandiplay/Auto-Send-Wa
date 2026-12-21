module.exports = {
    name: 'menu',
    aliases: ['help', 'commands'],
    description: 'Menampilkan daftar perintah.',

    async execute({ reply, commandHandler, isAdmin, settings }) {
        const commands = commandHandler
            .getCommands()
            .filter(cmd => !cmd.hidden)
            .filter(cmd => !cmd.adminOnly || isAdmin)
            .filter(cmd => !settings || settings.builtins?.[cmd.name] !== false)
            .filter((cmd, index, arr) =>
                arr.findIndex(item => item.name === cmd.name) === index
            );

        const builtinList = commands
            .map(cmd =>
`• *!${cmd.name}*
> ${cmd.description || 'Tidak ada deskripsi.'}`);

        const customList = (settings?.custom || [])
            .filter(cmd => cmd.enabled)
            .map(cmd =>
`• *${cmd.trigger}*
> ${cmd.description || 'Perintah khusus dari admin.'}`);

        const list = [...builtinList, ...customList].join('\n\n');
        const total = builtinList.length + customList.length;

        const text = `
╭─────────────────────╮
│ 🤖 *BASIC BOT WA* 🤖 │
╰─────────────────────╯

Selamat datang 👋

Berikut daftar command yang tersedia.

${list || 'Belum ada command yang diaktifkan admin.'}

━━━━━━━━━━━━━━━━━━━━

📌 *Informasi*
> Prefix : *!* *.* */* (custom bisa juga *#*)
> Total Command : *${total}*
> Status : 🟢 Online

━━━━━━━━━━━━━━━━━━━━
© Basic Bot WhatsApp
`.trim();

        await reply({ text });

        return true;
    },
};
