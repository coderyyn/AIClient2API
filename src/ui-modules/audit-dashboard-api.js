import { AuditDashboard, dashboardFilters } from '../runtime/audit-dashboard.js';

// Host-owned reader: never allow a plugin or an HTTP parameter to choose a
// worker script, data directory, or executable action. UI auth runs first.
let dashboard = null;
let metrics = null;

export function configureAuditDashboard(config, readMetrics) {
    if ([false,'false'].includes(config.REQUEST_AUDIT_ENABLED) || dashboard) return;
    metrics = readMetrics;
    dashboard = new AuditDashboard({
        dir: config.REQUEST_AUDIT_DIR,
        backlog: config._requestAuditRuntimeHookBacklog,
        losses: () => readMetrics()?.auditLossCount ?? 0
    });
}

export async function closeAuditDashboard() {
    const active = dashboard;
    dashboard = null;
    metrics = null;
    await active?.close();
}

export async function handleAuditDashboard(method, path, req, res) {
    const route = /^\/api\/request-audit\/dashboard(?:\/(requests|detail))?$/.exec(path);
    if (!route) return false;
    function send(status, body) {
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(status, { 'Content-Type':'application/json; charset=utf-8', 'Cache-Control':'no-store',
            ...(status === 503 ? {'Retry-After':'3'} : {}) });
        res.end(JSON.stringify(body));
    }
    if (method !== 'GET') {
        send(405, {success:false,error:{message:'Method not allowed'}});
        return true;
    }
    try {
        const action = route[1] || 'overview';
        const filters = dashboardFilters(action, new URL(req.url, 'http://localhost').searchParams);
        if (!dashboard || !metrics?.()) throw new Error('Dashboard unavailable');
        send(200, {success:true, data:await dashboard.query(action, filters)});
    } catch (error) {
        const status = [400,409].includes(error.statusCode) ? error.statusCode : 503;
        const message = status === 400 ? '看板筛选条件无效' : status === 409
            ? '看板快照已过期，请刷新看板' : '看板繁忙或暂不可用，请稍后刷新';
        send(status,{success:false,error:{message}});
    }
    return true;
}
