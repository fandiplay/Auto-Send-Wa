const fs = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const pino = require('pino');
const {
    BufferJSON,
    initAuthCreds,
    makeCacheableSignalKeyStore,
    proto,
} = require('@whiskeysockets/baileys');

function getEncryptionKey() {
    const raw = process.env.WA_SESSION_ENCRYPTION_KEY || '';
    const key = Buffer.from(raw, 'base64');
    if (key.length !== 32) {
        throw new Error('WA_SESSION_ENCRYPTION_KEY wajib diisi dengan base64 dari 32 byte acak.');
    }
    return key;
}

function encrypt(value, key) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const plain = Buffer.from(JSON.stringify(value, BufferJSON.replacer));
    const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64');
}

function decrypt(payload, key) {
    const packed = Buffer.from(payload, 'base64');
    if (packed.length < 29) throw new Error('Encrypted session file tidak valid.');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, packed.subarray(0, 12));
    decipher.setAuthTag(packed.subarray(12, 28));
    const plain = Buffer.concat([decipher.update(packed.subarray(28)), decipher.final()]);
    return JSON.parse(plain.toString('utf8'), BufferJSON.reviver);
}

async function atomicWrite(file, contents) {
    const temp = file + '.' + crypto.randomBytes(6).toString('hex') + '.tmp';
    await fs.writeFile(temp, contents, { mode: 0o600, flag: 'wx' });
    await fs.rename(temp, file);
    await fs.chmod(file, 0o600).catch(() => {});
}

async function useEncryptedAuthState(folder) {
    const key = getEncryptionKey();
    const keysFolder = path.join(folder, 'keys');
    await fs.mkdir(keysFolder, { recursive: true, mode: 0o700 });
    await fs.chmod(folder, 0o700).catch(() => {});
    await fs.chmod(keysFolder, 0o700).catch(() => {});

    const credsFile = path.join(folder, 'creds.enc');
    const read = async (file) => {
        try {
            return decrypt(await fs.readFile(file, 'utf8'), key);
        } catch (error) {
            if (error.code === 'ENOENT') return null;
            throw error;
        }
    };
    const write = async (file, value) => atomicWrite(file, encrypt(value, key));
    const keyFile = (type, id) => path.join(keysFolder, crypto.createHash('sha256').update(type + ':' + id).digest('hex') + '.enc');

    const creds = (await read(credsFile)) || initAuthCreds();
    const rawKeys = {
        get: async (type, ids) => {
            const entries = await Promise.all(ids.map(async (id) => {
                const value = await read(keyFile(type, id));
                if (type === 'app-state-sync-key' && value) {
                    return [id, proto.Message.AppStateSyncKeyData.fromObject(value)];
                }
                return [id, value];
            }));
            return Object.fromEntries(entries);
        },
        set: async (data) => {
            const jobs = [];
            for (const type of Object.keys(data)) {
                for (const [id, value] of Object.entries(data[type] || {})) {
                    const file = keyFile(type, id);
                    jobs.push(value == null
                        ? fs.unlink(file).catch((error) => { if (error.code !== 'ENOENT') throw error; })
                        : write(file, value));
                }
            }
            await Promise.all(jobs);
        },
        clear: async () => {
            const files = await fs.readdir(keysFolder);
            await Promise.all(files.map((file) => fs.unlink(path.join(keysFolder, file))));
        },
    };

    return {
        state: { creds, keys: makeCacheableSignalKeyStore(rawKeys, pino({ level: 'silent' })) },
        saveCreds: () => write(credsFile, creds),
    };
}

module.exports = { useEncryptedAuthState };
