const MIN_INTERVAL_MS = 5 * 60 * 1000;
const MAX_GROUPS = 5;
const MAX_MESSAGE_LENGTH = 4000;
const DEFAULT_GROUP_FETCH_TIMEOUT_MS = 25_000;

class GroupListError extends Error {
    constructor(message, code, statusCode) {
        super(message);
        this.name = 'GroupListError';
        this.code = code;
        this.statusCode = statusCode;
    }
}

class AutoSendScheduler {
    constructor(manager, options = {}) {
        this.manager = manager;
        this.database = options.database || null;
        this.jobs = new Map();
        this.timers = new Map();
        this.cycles = new Map();
        this.groupRequests = new Map();
        this.groupFetchTimeoutMs = options.groupFetchTimeoutMs || DEFAULT_GROUP_FETCH_TIMEOUT_MS;
    }

    requireDatabase() {
        if (!this.database?.db) throw new Error('AutoSendScheduler membutuhkan BotDatabase.');
        return this.database;
    }

    rowToJob(row) {
        const history = this.database.db.prepare(
            'SELECT group_id, status, error, at FROM auto_send_history WHERE owner_id = ? ORDER BY id',
        ).all(row.owner_id).map((item) => ({
            groupId: item.group_id,
            status: item.status,
            ...(item.error ? { error: item.error } : {}),
            at: item.at,
        }));
        return {
            ownerId: row.owner_id,
            groupIds: JSON.parse(row.group_ids),
            text: row.text,
            intervalMs: row.interval_ms,
            status: row.status,
            createdAt: row.created_at,
            lastSentAt: row.last_sent_at,
            nextRunAt: row.next_run_at,
            history,
        };
    }

    async read(ownerId) {
        const database = this.requireDatabase();
        const row = database.db.prepare(
            'SELECT * FROM auto_send_jobs WHERE owner_id = ?',
        ).get(ownerId);
        return row ? this.rowToJob(row) : null;
    }

    async write(job) {
        const database = this.requireDatabase();
        database.ensureOwner(job.ownerId);
        database.transaction(() => {
            database.db.prepare(`
                INSERT INTO auto_send_jobs
                    (owner_id, group_ids, text, interval_ms, status, created_at, last_sent_at, next_run_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(owner_id) DO UPDATE SET
                    group_ids = excluded.group_ids,
                    text = excluded.text,
                    interval_ms = excluded.interval_ms,
                    status = excluded.status,
                    last_sent_at = excluded.last_sent_at,
                    next_run_at = excluded.next_run_at
            `).run(
                job.ownerId, JSON.stringify(job.groupIds), job.text, job.intervalMs,
                job.status, job.createdAt, job.lastSentAt, job.nextRunAt,
            );
            database.db.prepare('DELETE FROM auto_send_history WHERE owner_id = ?').run(job.ownerId);
            const insertHistory = database.db.prepare(`
                INSERT INTO auto_send_history (owner_id, group_id, status, error, at)
                VALUES (?, ?, ?, ?, ?)
            `);
            for (const item of job.history.slice(-100)) {
                insertHistory.run(job.ownerId, item.groupId, item.status, item.error || null, item.at);
            }
        });
    }

    async listGroups(ownerId) {
        // Concurrent callers for the same owner (status polling, manual
        // refresh, scheduler validation) share one Baileys query instead of
        // stacking identical group fetches on the same socket.
        const inFlight = this.groupRequests.get(ownerId);
        if (inFlight) return inFlight;
        const request = this.fetchGroups(ownerId).finally(() => {
            if (this.groupRequests.get(ownerId) === request) this.groupRequests.delete(ownerId);
        });
        this.groupRequests.set(ownerId, request);
        return request;
    }

    async fetchGroups(ownerId) {
        const session = this.manager.sessions.get(ownerId);
        if (!session || session.status !== 'connected' || !session.sock
            || typeof session.sock.groupFetchAllParticipating !== 'function') {
            throw new GroupListError(
                'Hubungkan WhatsApp terlebih dahulu.',
                'WHATSAPP_NOT_CONNECTED',
                409,
            );
        }
        const sock = session.sock;
        let timer;
        let groups;
        try {
            groups = await Promise.race([
                sock.groupFetchAllParticipating(),
                new Promise((_, reject) => {
                    timer = setTimeout(() => reject(new GroupListError(
                        'WhatsApp tidak merespons saat mengambil daftar grup. Coba muat ulang grup.',
                        'GROUP_FETCH_TIMEOUT',
                        504,
                    )), this.groupFetchTimeoutMs);
                    // No timer.unref() here: on Node 22 the test runner
                    // cancels the pending test when the event loop looks
                    // empty, and a hung Baileys query must still time out.
                }),
            ]);
        } catch (error) {
            if (error instanceof GroupListError) throw error;
            // Never disguise a Baileys failure as "no groups": surface the
            // real error so the dashboard can show it and the user can retry.
            throw new GroupListError(
                'Gagal mengambil daftar grup dari WhatsApp: ' + (error?.message || 'error tidak diketahui'),
                'GROUP_FETCH_FAILED',
                502,
            );
        } finally {
            clearTimeout(timer);
        }
        // The session may have been disconnected or re-paired with another
        // account while the query was in flight. Returning the old socket's
        // groups then would leak one account's groups into another session.
        const current = this.manager.sessions.get(ownerId);
        if (!current || current.sock !== sock || current.status !== 'connected') {
            throw new GroupListError(
                'Sesi WhatsApp berubah saat daftar grup dimuat. Muat ulang grup.',
                'WHATSAPP_SESSION_CHANGED',
                409,
            );
        }
        if (!groups || typeof groups !== 'object' || Array.isArray(groups)) {
            throw new GroupListError(
                'WhatsApp mengembalikan daftar grup yang tidak valid.',
                'GROUP_FETCH_INVALID_RESPONSE',
                502,
            );
        }
        const byId = new Map();
        for (const [key, group] of Object.entries(groups)) {
            const id = typeof group?.id === 'string' && group.id ? group.id : key;
            if (typeof id !== 'string' || !id.endsWith('@g.us') || byId.has(id)) continue;
            byId.set(id, {
                id,
                name: group?.subject || 'Grup tanpa nama',
                participants: Array.isArray(group?.participants)
                    ? group.participants.length
                    : (Number(group?.size) || 0),
            });
        }
        return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name, 'id'));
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
        // Saving updates the existing job in place: a running schedule
        // keeps running with the new groups/text/interval (next cycle
        // rescheduled), a paused one stays paused. History is kept.
        const old = this.jobs.get(ownerId);
        const job = old || {
            ownerId, status: 'paused',
            createdAt: new Date().toISOString(), lastSentAt: null, nextRunAt: null,
            history: [],
        };
        job.groupIds = groupIds;
        job.text = text;
        job.intervalMs = intervalMs;
        if (job.status === 'running') {
            this.clearTimer(ownerId);
            job.nextRunAt = new Date(Date.now() + intervalMs).toISOString();
            this.timers.set(ownerId, setTimeout(() => {
                this.timers.delete(ownerId);
                this.runCycle(ownerId).catch((error) => console.error('[AUTO SEND]', error.message));
            }, intervalMs));
        } else {
            job.status = 'paused';
            job.nextRunAt = null;
        }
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
        const database = this.requireDatabase();
        const rows = database.db.prepare('SELECT * FROM auto_send_jobs').all();
        for (const row of rows) {
            try {
                const job = this.rowToJob(row);
                // Jobs always come back paused after a restart so sending
                // never resumes without the admin pressing Start again.
                job.status = 'paused';
                job.nextRunAt = null;
                this.jobs.set(job.ownerId, job);
                await this.write(job);
            } catch (error) { console.error('[AUTO SEND RESTORE]', row.owner_id, error.message); }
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

module.exports = { AutoSendScheduler, GroupListError, MIN_INTERVAL_MS, MAX_GROUPS };
