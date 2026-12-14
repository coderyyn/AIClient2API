import { getNativeQualityMonitor } from '../services/native-quality-monitor.js';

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
        if (method === 'POST' && pathname === '/api/native-quality/trigger') return reply(200, await monitor.tick({ manual: true }));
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
    } catch { return reply(400, { error: 'QUALITY_ACTION_REJECTED' }); }
}
