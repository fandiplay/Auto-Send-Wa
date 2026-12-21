const { tiktokPlugin } = require('../plugins/tiktok');

module.exports = {
    name: 'tiktok',
    aliases: ['tt', 'ttdl'],
    description: 'Download video TikTok tanpa watermark. Contoh: !tiktok <link>. Link tanpa prefix diabaikan.',

    async execute({ sock, msg, remoteJid, args }) {
        return tiktokPlugin(sock, msg, remoteJid, args.join(' '));
    },
};
