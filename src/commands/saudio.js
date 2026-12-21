const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const baileys = require('@whiskeysockets/baileys');

const {
    proto,
    downloadMediaMessage,
    prepareWAMessageMedia,
} = baileys;

const execFileAsync = promisify(execFile);
const MAX_STICKER_BYTES = Number(process.env.SAUDIO_MAX_STICKER_BYTES) || 900 * 1024;
const MAX_STICKER_SECONDS = Number(process.env.SAUDIO_MAX_STICKER_SECONDS) || 6;
const AUDIO_BITRATE = process.env.SAUDIO_AUDIO_BITRATE || '64k';
const AUDIO_SAMPLE_RATE = Number(process.env.SAUDIO_SAMPLE_RATE) || 48000;
const WEBP_METHOD = Math.min(6, Math.max(0, Number(process.env.SAUDIO_WEBP_METHOD) || 3));

function unwrapMessage(message) {
    let current = message;
    while (current) {
        if (current.ephemeralMessage?.message) current = current.ephemeralMessage.message;
        else if (current.viewOnceMessage?.message) current = current.viewOnceMessage.message;
        else if (current.viewOnceMessageV2?.message) current = current.viewOnceMessageV2.message;
        else if (current.documentWithCaptionMessage?.message) current = current.documentWithCaptionMessage.message;
        else break;
    }
    return current || {};
}

function findMedia(message) {
    const content = unwrapMessage(message);
    for (const type of ['videoMessage', 'imageMessage', 'audioMessage', 'stickerMessage']) {
        const node = content[type];
        if (node?.url || node?.directPath) return { type, node };
    }
    return null;
}

function findContextInfo(message) {
    const content = unwrapMessage(message);
    for (const value of Object.values(content)) {
        if (value && typeof value === 'object' && value.contextInfo) return value.contextInfo;
    }
    return content.extendedTextMessage?.contextInfo || null;
}

function makeQuotedMessage(msg, contextInfo) {
    if (!contextInfo?.quotedMessage || !contextInfo?.stanzaId) return null;
    return {
        key: {
            remoteJid: msg.key.remoteJid,
            id: contextInfo.stanzaId,
            fromMe: Boolean(contextInfo.fromMe),
            participant: contextInfo.participant,
        },
        message: unwrapMessage(contextInfo.quotedMessage),
    };
}

async function downloadBuffer(message, expectedType, sock) {
    const media = findMedia(message?.message || message);
    if (!media || media.type !== expectedType) {
        throw new Error('MEDIA_NOT_FOUND');
    }

    const normalized = {
        key: message.key,
        message: {
            ...unwrapMessage(message.message || message),
            [expectedType]: media.node,
        },
    };

    const buffer = await downloadMediaMessage(normalized, 'buffer', {}, sock);
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        throw new Error('MEDIA_DOWNLOAD_EMPTY');
    }
    return buffer;
}

async function runFfmpeg(args, options = {}) {
    const timeout = Number(process.env.SAUDIO_FFMPEG_TIMEOUT_MS) || 120000;
    return execFileAsync('ffmpeg', args, {
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
        timeout,
        ...options,
    });
}

async function probeMedia(file) {
    const { stdout } = await execFileAsync('ffprobe', [
        '-v', 'error',
        '-show_entries', 'format=duration:stream=codec_type',
        '-of', 'json',
        file,
    ]);
    const data = JSON.parse(stdout || '{}');
    return {
        duration: Number(data.format?.duration) || 0,
        hasAudio: (data.streams || []).some((stream) => stream.codec_type === 'audio'),
    };
}

async function addStickerExif(webpBuffer) {
    try {
        const { Image } = require('node-webpmux');
        const image = new Image();
        await image.load(webpBuffer);

        const json = Buffer.from(JSON.stringify({
            'sticker-pack-id': crypto.randomUUID(),
            'sticker-pack-name': process.env.STICKER_PACK_NAME || 'InnerBot',
            'sticker-pack-publisher': process.env.STICKER_PACK_AUTHOR || 'InnerBot',
            emojis: ['🔊'],
        }));

        const exifHeader = Buffer.from([
            0x49, 0x49, 0x2A, 0x00, 0x08, 0x00, 0x00, 0x00,
            0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x16, 0x00, 0x00, 0x00,
        ]);
        const exif = Buffer.concat([exifHeader, json]);
        exif.writeUIntLE(json.length, 14, 4);
        image.exif = exif;
        return await image.save(null);
    } catch (error) {
        console.warn('[SAUDIO] Metadata sticker gagal ditambahkan:', error.message);
        return webpBuffer;
    }
}

async function imageToWebp(input, output) {
    await runFfmpeg([
        '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
        '-i', input,
        '-frames:v', '1',
        '-vf', 'scale=512:512:force_original_aspect_ratio=decrease:flags=bicubic,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=black@0,format=yuva420p',
        '-c:v', 'libwebp', '-lossless', '0', '-q:v', '80',
        '-compression_level', String(WEBP_METHOD),
        '-f', 'webp', output,
    ]);
    return fs.readFile(output);
}

async function videoToWebp(input, output, duration) {
    const profiles = [
        { size: 512, quality: 55, fps: 15 },
        { size: 448, quality: 42, fps: 15 },
        { size: 384, quality: 32, fps: 12 },
        { size: 320, quality: 24, fps: 10 },
        { size: 256, quality: 18, fps: 8 },
    ];

    const stickerDuration = Math.min(duration, MAX_STICKER_SECONDS);
    for (const profile of profiles) {
        await runFfmpeg([
            '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
            '-i', input,
            '-t', stickerDuration.toFixed(3),
            '-vf',
            'fps=' + profile.fps + ',scale=' + profile.size + ':' + profile.size +
            ':force_original_aspect_ratio=decrease:flags=bicubic,' +
            'pad=' + profile.size + ':' + profile.size + ':(ow-iw)/2:(oh-ih)/2:color=black@0,format=yuva420p',
            '-an', '-c:v', 'libwebp', '-lossless', '0',
            '-q:v', String(profile.quality),
            '-compression_level', String(WEBP_METHOD),
            '-loop', '0', '-preset', 'default',
            '-f', 'webp', output,
        ]);

        const result = await fs.readFile(output);
        if (result.length <= MAX_STICKER_BYTES) return result;
    }

    throw new Error('STICKER_TOO_LARGE');
}

async function toOggOpus(buffer, workDir, maxSeconds = 0) {
    const input = path.join(workDir, 'audio-input.bin');
    const output = path.join(workDir, 'audio-output.ogg');
    await fs.writeFile(input, buffer);

    const probe = await probeMedia(input);
    if (!probe.hasAudio) throw new Error('NO_AUDIO_STREAM');

    const filters = ['aresample=async=1:first_pts=0'];
    if (process.env.SAUDIO_NORMALIZE !== '0') {
        filters.push('loudnorm=I=-16:TP=-1.5:LRA=11');
    }

    await runFfmpeg([
        '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
        '-err_detect', 'ignore_err', '-fflags', '+discardcorrupt',
        '-i', input,
        '-map', '0:a:0', '-vn',
        '-af', filters.join(','),
        '-ar', String([8000, 12000, 16000, 24000, 48000].includes(AUDIO_SAMPLE_RATE) ? AUDIO_SAMPLE_RATE : 48000),
        '-ac', '1', '-c:a', 'libopus', '-b:a', AUDIO_BITRATE,
        '-vbr', 'on', '-compression_level', '5',
        '-application', 'audio', '-map_metadata', '-1',
        ...(maxSeconds > 0 ? ['-t', maxSeconds.toFixed(3)] : []),
        '-f', 'ogg', output,
    ]);

    const encoded = await fs.readFile(output);
    const encodedInfo = await probeMedia(output);
    return {
        buffer: encoded,
        seconds: Math.max(1, Math.ceil(encodedInfo.duration || probe.duration)),
    };
}

/*
 * WhatsApp's audio-sticker payload uses fields that are not present in every
 * published Baileys schema. Extend the generated encoders without replacing
 * the rest of Baileys' message serialization.
 */
function patchAudioStickerProto() {
    const Message = proto?.Message;
    const StickerMessage = Message?.StickerMessage;
    const AudioMessage = Message?.AudioMessage;
    const FutureProofMessage = Message?.FutureProofMessage;

    if (!Message || !StickerMessage || !AudioMessage || !FutureProofMessage) {
        throw new Error('PROTO_SCHEMA_UNSUPPORTED');
    }
    if (Message.__innerBotAudioStickerPatched) return;

    if (!StickerMessage.encode.toString().includes('audioMessage')) {
        const originalEncode = StickerMessage.encode.bind(StickerMessage);
        StickerMessage.encode = function encode(message, writer) {
            writer = originalEncode(message, writer);
            if (message?.audioMessage != null) {
                AudioMessage.encode(message.audioMessage, writer.uint32(210).fork()).ldelim();
            }
            return writer;
        };

        const originalFromObject = StickerMessage.fromObject.bind(StickerMessage);
        StickerMessage.fromObject = function fromObject(object) {
            const message = originalFromObject(object);
            if (object?.audioMessage != null) {
                message.audioMessage = AudioMessage.fromObject(object.audioMessage);
            }
            return message;
        };
    }

    if (!Message.encode.toString().includes('audioStickerMessage')) {
        const originalEncode = Message.encode.bind(Message);
        Message.encode = function encode(message, writer) {
            writer = originalEncode(message, writer);
            if (message?.audioStickerMessage != null) {
                FutureProofMessage.encode(
                    message.audioStickerMessage,
                    writer.uint32(1074).fork(),
                ).ldelim();
            }
            return writer;
        };

        const originalFromObject = Message.fromObject.bind(Message);
        Message.fromObject = function fromObject(object) {
            const message = originalFromObject(object);
            if (object?.audioStickerMessage != null) {
                message.audioStickerMessage = FutureProofMessage.fromObject(object.audioStickerMessage);
            }
            return message;
        };
    }

    Message.__innerBotAudioStickerPatched = true;
}

async function uploadMedia(sock, buffer, type, mimetype) {
    if (typeof sock.waUploadToServer !== 'function') {
        throw new Error('BAILEYS_UPLOAD_METHOD_UNAVAILABLE');
    }

    const payload = type === 'audio'
        ? { audio: buffer, mimetype, ptt: true }
        : { sticker: buffer, mimetype };

    const prepared = await prepareWAMessageMedia(payload, {
        upload: sock.waUploadToServer,
    });
    const media = prepared?.[type === 'audio' ? 'audioMessage' : 'stickerMessage'];
    if (!media?.url || !media?.directPath) {
        throw new Error('MEDIA_UPLOAD_FAILED_' + type.toUpperCase());
    }

    return {
        url: media.url,
        directPath: media.directPath,
        mediaKey: media.mediaKey,
        fileSha256: media.fileSha256,
        fileEncSha256: media.fileEncSha256,
        fileLength: media.fileLength || buffer.length,
        mediaKeyTimestamp: media.mediaKeyTimestamp || Math.floor(Date.now() / 1000),
        mimetype,
    };
}

function isAnimatedWebP(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 12) return false;
    if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WEBP') return false;
    let offset = 12;
    while (offset + 8 <= buffer.length) {
        const chunk = buffer.toString('ascii', offset, offset + 4);
        const size = buffer.readUInt32LE(offset + 4);
        if (chunk === 'ANIM' || chunk === 'ANMF') return true;
        offset += 8 + size + (size % 2);
    }
    return false;
}

async function sendAudioSticker(sock, remoteJid, stickerBuffer, audioResult) {
    patchAudioStickerProto();

    const [stickerMedia, audioMedia] = await Promise.all([
        uploadMedia(sock, stickerBuffer, 'sticker', 'image/webp'),
        uploadMedia(sock, audioResult.buffer, 'audio', 'audio/ogg; codecs=opus'),
    ]);

    const stickerMessage = {
        ...stickerMedia,
        width: 512,
        height: 512,
        isAnimated: isAnimatedWebP(stickerBuffer),
        isLottie: false,
        audioMessage: {
            ...audioMedia,
            ptt: true,
            seconds: audioResult.seconds,
        },
    };

    const payload = {
        messageContextInfo: { messageSecret: crypto.randomBytes(32) },
        audioStickerMessage: {
            message: { stickerMessage },
        },
    };

    await sock.relayMessage(remoteJid, payload, {});
}

function selectSources(msg) {
    const currentMessage = unwrapMessage(msg.message);
    const currentMedia = findMedia(currentMessage);
    const contextInfo = findContextInfo(currentMessage);
    const quotedMessage = makeQuotedMessage(msg, contextInfo);
    const quotedMedia = findMedia(quotedMessage?.message);

    const isVisual = (type) => ['imageMessage', 'videoMessage', 'stickerMessage'].includes(type);
    const isAudio = (type) => type === 'audioMessage';

    if (currentMedia && quotedMedia) {
        if (isVisual(currentMedia.type) && isAudio(quotedMedia.type)) {
            return { visual: msg, visualType: currentMedia.type, audio: quotedMessage, audioType: quotedMedia.type };
        }
        if (isAudio(currentMedia.type) && isVisual(quotedMedia.type)) {
            return { visual: quotedMessage, visualType: quotedMedia.type, audio: msg, audioType: currentMedia.type };
        }
    }

    if (currentMedia?.type === 'videoMessage') {
        return { visual: msg, visualType: currentMedia.type, audio: msg, audioType: currentMedia.type };
    }
    if (quotedMedia?.type === 'videoMessage') {
        return { visual: quotedMessage, visualType: quotedMedia.type, audio: quotedMessage, audioType: quotedMedia.type };
    }

    return null;
}

module.exports = {
    name: 'saudio',
    aliases: ['sa', 'stickeraudio', 'stikeraudio'],
    description: 'Buat sticker WhatsApp yang memiliki audio di dalamnya.',

    async execute({ sock, msg, remoteJid, reply }) {
        const sources = selectSources(msg);
        if (!sources) {
            await reply({
                text:
                    '❌ Cara pakai *!saudio*:\n\n' +
                    '1. Balas video yang memiliki suara dengan *!saudio*.\n' +
                    '2. Balas audio/VN dengan foto atau video bercaption *!saudio*.\n' +
                    '3. Balas foto/video dengan audio/VN bercaption *!saudio*.\n\n' +
                    'Untuk video tanpa suara, gabungkan dengan audio terpisah.',
            });
            return true;
        }

        const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'innerbot-saudio-'));
        const visualInput = path.join(workDir, 'visual-input.bin');
        const stickerOutput = path.join(workDir, 'sticker.webp');

        try {
            await sock.sendMessage(remoteJid, { react: { text: '⏳', key: msg.key } });

            const [visualBuffer, audioBuffer] = await Promise.all([
                downloadBuffer(sources.visual, sources.visualType, sock),
                sources.audio === sources.visual
                    ? downloadBuffer(sources.visual, sources.visualType, sock)
                    : downloadBuffer(sources.audio, sources.audioType, sock),
            ]);

            await fs.writeFile(visualInput, visualBuffer);
            const visualInfo = await probeMedia(visualInput);

            let stickerBuffer;
            if (sources.visualType === 'videoMessage') {
                if (!(visualInfo.duration > 0)) throw new Error('INVALID_VIDEO_DURATION');
                stickerBuffer = await videoToWebp(visualInput, stickerOutput, visualInfo.duration);
            } else if (sources.visualType === 'stickerMessage') {
                // Convert an existing sticker to a static WebP when FFmpeg cannot preserve its animation.
                await fs.writeFile(stickerOutput, visualBuffer);
                stickerBuffer = visualBuffer;
            } else {
                stickerBuffer = await imageToWebp(visualInput, stickerOutput);
            }

            stickerBuffer = await addStickerExif(stickerBuffer);
            const audioResult = await toOggOpus(audioBuffer, workDir);

            await sendAudioSticker(sock, remoteJid, stickerBuffer, audioResult);
            await sock.sendMessage(remoteJid, { react: { text: '✅', key: msg.key } });
        } catch (error) {
            console.error('[SAUDIO]', error);
            await sock.sendMessage(remoteJid, { react: { text: '❌', key: msg.key } }).catch(() => {});

            const messages = {
                NO_AUDIO_STREAM: '❌ Media tersebut tidak memiliki audio. Gabungkan dengan audio/VN terpisah.',
                INVALID_VIDEO_DURATION: '❌ Durasi video tidak dapat dibaca.',
                STICKER_TOO_LARGE: '❌ Ukuran animasi masih terlalu besar. Coba video yang lebih pendek.',
                PROTO_SCHEMA_UNSUPPORTED: '❌ Struktur Protobuf Baileys tidak cocok dengan patch Audio Sticker ini.',
                BAILEYS_UPLOAD_METHOD_UNAVAILABLE: '❌ Metode upload media Baileys tidak tersedia pada versi ini.',
            };
            await reply({ text: messages[error.message] || '❌ Gagal membuat audio sticker: ' + (error.message || 'Unknown error') });
        } finally {
            await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
        }

        return true;
    },
};
