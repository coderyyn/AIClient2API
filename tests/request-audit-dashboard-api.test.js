import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import plugin from '../src/plugins/request-audit/index.js';
import { configureAuditDashboard,closeAuditDashboard } from '../src/ui-modules/audit-dashboard-api.js';
import { handleUIApiRequests } from '../src/services/ui-manager.js';
import { checkAuth } from '../src/ui-modules/auth.js';
jest.mock('../src/ui-modules/auth.js', () => ({checkAuth:jest.fn()}));
// The admin router imports every provider through its unrelated configuration routes.
jest.mock('../src/utils/tls-sidecar.js', () => ({getTLSSidecar:jest.fn()}));
jest.mock('../src/providers/adapter.js', () => ({}));
jest.mock('open', () => jest.fn());
import { RequestAuditStore } from '../src/plugins/request-audit/audit-store.js';

const root = '/api/request-audit/dashboard';
async function get(suffix = '', auth = true, method = 'GET') {
    const url = root + suffix;
    const pathname = url.split('?')[0];
    const route = plugin.routes.find(route => route.path === '/api/request-audit');
    const result = {};
    const res = {
        writeHead(status, headers) { result.status = status; Object.assign(result,headers); },
        setHeader(name, value) { result[name] = value; },
        end(body) { Object.assign(result, JSON.parse(body)); }
    };
    const req = {url,headers:{}};
    checkAuth.mockResolvedValue(auth);
    expect(await route.handler(method, pathname, req, res, {})).toBe(false);
    await handleUIApiRequests(method,pathname,req,res,{});
    return result;
}

test('admin dashboard authenticates every level; real lifecycle includes non-GPT, unlike the legacy projection', async () => {
    const dir = await mkdtemp(path.join(tmpdir(),'audit-dash-api-'));
    const store = new RequestAuditStore({dir});
    const keyHash = 'sha256:1122334455667788';
    try {
        await plugin.init({
            _requestAuditStore:store, REQUEST_AUDIT_ANALYZER_ENABLED:false,
            REQUEST_AUDIT_RAW_CAPTURE_DIR:path.join(dir,'capture'), GPT_REQUEST_AUDIT_DB_PATH:':memory:',
            GPT_DIAGNOSTICS_DIR:path.join(dir,'diagnostics'), REQUEST_AUDIT_ANALYSIS_DIR:path.join(dir,'analysis')
        });
        configureAuditDashboard({REQUEST_AUDIT_DIR:dir},()=>plugin.getRuntimeMetrics());
        for (const suffix of ['', '/requests', '/detail']) expect((await get(suffix,false)).status).toBe(401);
        expect((await get('',true,'POST')).status).toBe(405);
        expect((await get('?minutes=1440')).status).toBe(400);
        expect((await get('?keyHash=unhashed')).status).toBe(400);
        for (const [model,provider] of [['gemini-test','gemini-antigravity'],['claude-test','claude-kiro'],['gpt-test','openai-custom']]) {
            const requestId='synthetic-'+model;
            const context = {requestId,_requestAuditLifecycle:true,_runtimeEventId:'event-'+model,
                potluckKeyHash:keyHash, model,toProvider:provider,method:'POST',path:'/v1/chat/completions'};
            await plugin.hooks.onContentGenerated(context);
            await plugin.hooks.onRequestCompleted({...context,response:{httpStatus:200,completed:true,durationMs:50}});
        }
        const result=await get('?minutes=20');
        expect(result.status).toBe(200);
        expect(result['Cache-Control']).toBe('no-store');
        expect(result.data.summary.requests).toBe(3);
        const filtered=await get('?model=gemini-test&keyHash='+encodeURIComponent(keyHash)+'&provider=gemini-antigravity&outcome=success');
        expect(filtered.data.summary.requests).toBe(1);
        const {version,points}=filtered.data;
        const minute=points.find(p=>p.requests).minute;
        const page=await get('/requests?version='+version+'&minute='+encodeURIComponent(minute));
        expect(page.data.total).toBe(1);
        const detail=await get('/detail?version='+version+'&id='+page.data.requests[0].id);
        expect(detail.data.request.requestId).toBe('synthetic-gemini-test');
        expect(detail.data.request.potluckKey.hash).toBe(keyHash);
        expect((await get('/requests?version='+version+'&category=__proto__')).status).toBe(400);
        expect((await get('/requests?version=11111111-2222-3333-4444-555555555555')).status).toBe(409);
        expect((await get('/detail?version='+version+'&id=9999')).status).toBe(409);
    } finally {
        await closeAuditDashboard();
        await plugin.destroy();
        await rm(dir,{recursive:true,force:true});
    }
});
