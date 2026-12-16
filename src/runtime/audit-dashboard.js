import { Worker } from 'node:worker_threads';
import { categories } from '../plugins/request-audit/dashboard-metrics.js';

const busy = () => Object.assign(new Error('Dashboard unavailable'), { statusCode: 503 });
const invalid = () => Object.assign(new Error('Invalid dashboard filters'), { statusCode: 400 });
const fields = {
    overview: ['minutes', 'keyHash', 'provider', 'model', 'outcome'],
    requests: ['version', 'minute', 'category', 'offset', 'limit'],
    detail: ['version', 'id']
};

export function dashboardFilters(action, params) {
    const filters = {};
    for (const [key,value] of params) {
        if (!fields[action].includes(key) || params.getAll(key).length !== 1 || value.length > 256
            || /[\x00-\x1f]/.test(value) || /^(?:maki_|sk-|Bearer )/i.test(value.trim())) throw invalid();
        if (value.trim()) filters[key] = value.trim();
    }
    if (action === 'overview') {
        if (filters.minutes && !['20','60','360'].includes(filters.minutes)) throw invalid();
        filters.minutes = Number(filters.minutes || 20);
        if (filters.keyHash && !/^(?:sha256:[0-9a-f]{16}|unknown)$/.test(filters.keyHash)) throw invalid();
    } else {
        if (!/^[a-f0-9-]{36}$/.test(filters.version || '')) throw invalid();
        if (action === 'detail') {
            if (!/^\d{1,16}$/.test(filters.id || '')) throw invalid();
        } else {
            if (filters.minute && !Number.isFinite(Date.parse(filters.minute))) throw invalid();
            if (filters.category && !Object.hasOwn(categories,filters.category)) throw invalid();
            if (!/^\d{1,7}$/.test(filters.offset || '0') || !/^\d{1,3}$/.test(filters.limit || '50')) throw invalid();
            filters.offset = Number(filters.offset || 0);
            filters.limit = Number(filters.limit || 50);
            if (filters.limit < 1 || filters.limit > 100) throw invalid();
        }
    }
    return filters;
}

// One lazily allocated, serial reader per control process. Idle eviction releases
// all records and file handles. There is no dashboard hook on the writer path.
export class AuditDashboard {
    constructor({ dir, archiveDir, backlog, losses, idleMs = 300_000, maxBytes, maxRows } = {}) {
        this.source = { dir, archiveDir, maxBytes, maxRows };
        this.backlog = backlog;
        this.losses = losses;
        this.idleMs = idleMs;
        this.worker = null;
        this.pending = new Map();
        this.shared = new Map();
        this.cache = new Map();
        this.sequence = 0;
        this.closed = false;
    }

    start() {
        const worker = new Worker(new URL('./audit-dashboard-worker.js',import.meta.url), {
            workerData:this.source,
            resourceLimits:{maxOldGenerationSizeMb:192, maxYoungGenerationSizeMb:16}
        });
        this.worker = worker;
        worker.on('message', ({id,data,error}) => {
            if (worker !== this.worker) return;
            const task = this.pending.get(id);
            if (!task) return;
            this.pending.delete(id);
            clearTimeout(task.timeout);
            if (error) task.reject(Object.assign(busy(),{statusCode:error}));
            else task.resolve(data);
            if (this.pending.size === 0) this.idle = setTimeout(() => this.stop(),this.idleMs).unref();
        });
        worker.on('error', () => { if (worker === this.worker) this.stop(); });
        worker.on('exit', () => { if (worker === this.worker) this.stop(); });
    }

    stop() {
        clearTimeout(this.idle);
        const worker = this.worker;
        this.worker = null;
        this.cache.clear();
        for (const task of this.pending.values()) {
            clearTimeout(task.timeout);
            task.reject(busy());
        }
        this.pending.clear();
        return worker?.terminate();
    }

    async run(action,filters) {
        let paused = false;
        if (action === 'overview' && this.backlog) {
            // Same pressure threshold as the request audit analyzer.
            try { paused = !(Number(await this.backlog()) <= 500); }
            catch { paused = true; }
        }
        if (this.closed) throw busy();
        if (!this.worker) {
            if (action !== 'overview') throw Object.assign(busy(), { statusCode:409 });
            if (paused) throw busy();
            this.start();
        }
        clearTimeout(this.idle);
        const id = ++this.sequence;
        const data = await new Promise((resolve, reject) => {
            const timeout = setTimeout(() => this.stop(), 6500);
            this.pending.set(id, {resolve,reject,timeout});
            this.worker.postMessage({id, action,filters,paused});
        });
        if (action === 'overview') {
            data.meta.lossCount = this.losses?.() || 0;
            if (data.meta.lossCount) data.meta.partial = true;
        }
        return data;
    }

    query(action, filters = {}) {
        if (this.closed) return Promise.reject(busy());
        const key = JSON.stringify([action, ...fields[action].map(name => filters[name])]);
        const cached = this.cache.get(key);
        if (cached && cached.expires > Date.now()) return Promise.resolve(cached.data);
        if (this.shared.has(key)) return this.shared.get(key);
        if (this.shared.size >= 8) return Promise.reject(busy());
        const task = this.run(action,filters).then(data => {
            if (action === 'overview' && !this.closed && !data.meta.stale) {
                if (this.cache.size >= 8) this.cache.delete(this.cache.keys().next().value);
                this.cache.set(key,{ data, expires:Date.now()+2000 });
            }
            return data;
        }).finally(() => this.shared.delete(key));
        this.shared.set(key,task);
        return task;
    }

    async close() {
        this.closed = true;
        await this.stop();
    }
}
