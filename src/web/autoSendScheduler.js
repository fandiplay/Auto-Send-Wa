const fs = require('fs/promises');
const path = require('path');

const ROOT = path.resolve(process.env.WA_AUTOSEND_DIR || './data/wa-autosend');
const MIN_INTERVAL_MS = 5 * 60 * 1000;
const MAX_GROUPS = 5;
const MAX_MESSAGE_LENGTH = 4000;

class AutoSendScheduler {
    constructor(manager) {
        this.manager = manager;
        this.jobs = new Map();
        this.timers = new Map();
        this.cycles = new Map();
    }

    file(ownerId) { return path.join(ROOT, ownerId + '.json'); }

    async read(ownerId) {
        try { return JSON.parse(await fs.readFile(this.file(ownerId), 'utf8')); }
        catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    }

    async write(job) {
        await fs.mkdir(ROOT, { recursive: true, mode: 0o700 });
        const target = this.file(job.ownerId);
        const temp = target + '.' + process.pid + '.tmp';
        await fs.writeFile(temp, JSON.stringify(job, null, 2), { mode: 0o600 });
        await fs.rename(temp, target);
    }

    async listGroups(ownerId) {
        const session = this.manager.sessions.get(ownerId);
        if (!session || session.status !== 'connected' || !session.sock) {
            throw new Error('Hubungkan WhatsApp terlebih dahulu.');
        }
        const groups = await session.sock.groupFetchAllParticipating();
        return Object.values(groups).map((group) => ({
            id: group.id,
            name: group.subject || 'Grup tanpa nama',
            participants: Array.isArray(group.participants) ? group.participants.length : 0,
        })).sort((a, b) => a.name.localeCompare(b.name));
    }

    async create(ownerId, input) {
        const text = String(input?.text || '').trim();
        const groupIds = [...new Set(Array.isArray(input?.groupIds) ? input.groupIds : [])];
        const intervalMs = Number(input?.intervalMs);
        if (!text || text.length > MAX_MESSAGE_LENGTH) throw new Error('Pesan wajib diisi (maksimal 4.000 karakter).');
        if (groupIds.length < 1 || groupIds.length > MAX_GROUPS) throw new Error('Pilih 1 sampai 5 grup.');
        if (!Number.isSafeInteger(intervalMs) || intervalMs < MIN_INTERVAL_MS || intervalMs > 30 * 24 * 60 * 60 * 1000) {
            throw new Error('Jeda minimal 5 menit dan maksimal 30 hari.');
        }
        const available = await this.listGroups(ownerId);
        const allowed = new Set(available.map((group) => group.id));
        if (groupIds.some((id) => typeof id !== 'string' || !allowed.has(id) || !id.endsWith('@g.us'))) {
            throw new Error('Daftar grup tidak valid atau sudah tidak terhubung.');
        }
        const old = this.jobs.get(ownerId);
        if (old?.status === 'running') throw new Error('Hentikan atau jeda jadwal aktif sebelum membuat jadwal baru.');
        const job = {
            ownerId, groupIds, text, intervalMs, status: 'paused',
            createdAt: new Date().toISOString(), lastSentAt: null, nextRunAt: null,
            history: [],
        };
        this.jobs.set(ownerId, job);
        await this.write(job);
        return this.publicJob(job, available);
    }

    publicJob(job, groups = []) {
        const names = new Map(groups.map((group) => [group.id, group.name]));
        return {
            groupIds: job.groupIds,
            groups: job.groupIds.map((id) => ({ id, name: names.get(id) || id })),
            text: job.text, intervalMs: job.intervalMs, status: job.status,
            createdAt: job.createdAt, lastSentAt: job.lastSentAt,
            nextRunAt: job.nextRunAt, history: job.history.slice(-30),
        };
    }

    async restore() {
        await fs.mkdir(ROOT, { recursive: true, mode: 0o700 });
        const entries = await fs.readdir(ROOT, { withFileTypes: true });
        for (const entry of entries) {
            if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name)) continue;
            try {
                const job = JSON.parse(await fs.readFile(path.join(ROOT, entry.name), 'utf8'));
                if (job && job.ownerId === entry.name.slice(0, -5) && Array.isArray(job.groupIds)) {
                    job.status = 'paused';
                    job.nextRunAt = null;
                    this.jobs.set(job.ownerId, job);
                    await this.write(job);
                }
            } catch (error) { console.error('[AUTO SEND RESTORE]', entry.name, error.message); }
        }
    }

    async start(ownerId) {
        const job = this.jobs.get(ownerId);
        if (!job) throw new Error('Buat jadwal terlebih dahulu.');
        if (job.status === 'running') throw new Error('Jadwal sudah berjalan.');
        const session = this.manager.sessions.get(ownerId);
        if (!session || session.status !== 'connected' || !session.sock) throw new Error('WhatsApp belum terhubung.');
        const available = await this.listGroups(ownerId);
        const allowed = new Set(available.map((group) => group.id));
        if (job.groupIds.some((id) => !allowed.has(id))) throw new Error('Ada grup yang tidak lagi tersedia. Perbarui pilihan grup.');
        this.clearTimer(ownerId);
        job.status = 'running';
        job.nextRunAt = new Date(Date.now() + job.intervalMs).toISOString();
        await this.write(job);
        this.runCycle(ownerId).catch((error) => console.error('[AUTO SEND]', error.message));
        return this.publicJob(job, available);
    }

    runCycle(ownerId) {
        if (this.cycles.has(ownerId)) return this.cycles.get(ownerId);
        const cycle = this.performCycle(ownerId).finally(() => this.cycles.delete(ownerId));
        this.cycles.set(ownerId, cycle);
        return cycle;
    }

    async performCycle(ownerId) {
        const job = this.jobs.get(ownerId);
        if (!job || job.status !== 'running') return;
        const session = this.manager.sessions.get(ownerId);
        if (!session || session.status !== 'connected' || !session.sock) {
            job.status = 'paused';
            job.nextRunAt = null;
            await this.write(job);
            return;
        }
        for (const groupId of job.groupIds) {
            if (job.status !== 'running') break;
            try {
                await session.sock.sendMessage(groupId, { text: job.text });
                job.lastSentAt = new Date().toISOString();
                job.history.push({ groupId, status: 'sent', at: job.lastSentAt });
            } catch (error) {
                job.history.push({ groupId, status: 'failed', at: new Date().toISOString(), error: String(error.message || 'Gagal mengirim').slice(0, 160) });
            }
            job.history = job.history.slice(-100);
            await this.write(job);
        }
        if (job.status === 'running') {
            job.nextRunAt = new Date(Date.now() + job.intervalMs).toISOString();
            await this.write(job);
            this.timers.set(ownerId, setTimeout(() => {
                this.timers.delete(ownerId);
                this.runCycle(ownerId).catch((error) => console.error('[AUTO SEND]', error.message));
            }, job.intervalMs));
        }
    }

    clearTimer(ownerId) {
        const timer = this.timers.get(ownerId);
        if (timer) clearTimeout(timer);
        this.timers.delete(ownerId);
    }

    async pause(ownerId) {
        const job = this.jobs.get(ownerId);
        if (!job) throw new Error('Jadwal tidak ditemukan.');
        this.clearTimer(ownerId);
        job.status = 'paused';
        job.nextRunAt = null;
        await this.write(job);
        return this.publicJob(job);
    }

    async stop(ownerId) {
        this.clearTimer(ownerId);
        const job = this.jobs.get(ownerId);
        if (!job) return { status: 'stopped' };
        job.status = 'stopped';
        job.nextRunAt = null;
        await this.write(job);
        return this.publicJob(job);
    }

    async get(ownerId) {
        const job = this.jobs.get(ownerId);
        if (!job) return null;
        let groups = [];
        try { groups = await this.listGroups(ownerId); } catch (_) {}
        return this.publicJob(job, groups);
    }
}

module.exports = { AutoSendScheduler, MIN_INTERVAL_MS, MAX_GROUPS };
