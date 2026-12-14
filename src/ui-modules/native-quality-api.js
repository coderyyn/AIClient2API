import { getNativeQualityMonitor } from '../services/native-quality-monitor.js';
import { manualRecord } from '../services/native-quality-manual.js';

async function body(req) {
    let bytes = 0, chunks = [];
    for await (const chunk of req) {
        bytes += Buffer.byteLength(chunk);
        if (bytes > 4096) throw new Error();
        chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks.map(c => Buffer.from(c))).toString('utf8') || '{}');
}

// Invoked only after handleUIApiRequests' existing admin authentication gate.
export async function handleNativeQualityApi(method, pathname, req, res, manager) {
    if (!pathname.startsWith('/api/native-quality')) return false;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    const monitor = getNativeQualityMonitor();
    const reply = (status, value) => { res.writeHead(status); res.end(JSON.stringify(value)); return true; };
    if (method === 'GET' && pathname === '/api/native-quality') return reply(200, (await monitor?.currentStatus()) || { enabled: false, running: false,
        available: false, identities: [], retention: [], reason: 'MONITOR_NOT_CONFIGURED' });
    if (!monitor) return reply(503, { error: 'MONITOR_NOT_CONFIGURED' });
    try {
        if (method === 'POST' && pathname === '/api/native-quality/pause') return reply(200, await monitor.pause());
        if (method === 'POST' && pathname === '/api/native-quality/manual/preview') {
            return reply(200, await monitor.manual.preview());
        }
        if (method === 'POST' && pathname === '/api/native-quality/trigger') {
            const input = await body(req);
            if (!monitor.enabled() && !input?.taskId) return reply(200, { outcome: 'disabled' });
            return reply(202, monitor.manual.start(input));
        }
        const task = pathname.match(/^\/api\/native-quality\/manual\/([a-f0-9-]{36})(\/cancel)?$/);
        if (task && method === 'GET' && !task[2]) {
            const job = manualRecord(monitor.store, task[1]);
            return job ? reply(200, job) : reply(404, { error: 'UNKNOWN_TASK' });
        }
        if (task && method === 'POST' && task[2]) return reply(202, monitor.manual.cancel(task[1]));
        if (method === 'POST' && pathname === '/api/native-quality/annotation') {
            const value = await body(req);
            if (!(manager?.providerStatus?.['openai-codex-oauth'] || []).some(p => p.config.uuid === value.uuid)) return reply(400, { error: 'UNKNOWN_PROVIDER' });
            const state = await monitor.currentStatus();
            const bound = state.currentBindings[value.uuid];
            if (state.identities.some(item => item.uuids.includes(value.uuid))
                && (!bound || value.generation !== bound.generation || value.segment !== bound.segment)) {
                return reply(409, { error: 'IDENTITY_DRIFT' });
            }
            monitor.store.annotate(value.uuid, value);
            return reply(200, monitor.status());
        }
        if (method === 'POST' && pathname === '/api/native-quality/parallel') {
            const value = await body(req);
            if (!Number.isInteger(value.maxParallel) || value.maxParallel < 1 || value.maxParallel > 4) throw new Error();
            monitor.store.set('maxParallel', value.maxParallel);
            return reply(200, { maxParallel: monitor.store.get('maxParallel') });
        }
        return reply(404, { error: 'NOT_FOUND' });
    } catch (error) {
        if (['DISABLED', 'BUSY', 'SCOPE_CHANGED', 'PREVIEW_EXPIRED', 'COORDINATION_UNAVAILABLE', 'OWNER_LOST'].includes(error?.code))
            return reply(409, { error: error.code });
        if (error?.code === 'UNKNOWN_TASK') return reply(404, { error: error.code });
        if (error?.code === 'CONFIRMATION_REQUIRED') return reply(400, { error: error.code });
        return reply(400, { error: 'QUALITY_ACTION_REJECTED' });
    }
}
