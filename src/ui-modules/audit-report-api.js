import { AuditReports } from '../runtime/audit-reports.js';
import { isUnifiedReport, reportContext } from '../plugins/request-audit/api-routes.js';

function sendJson(res, status, data) {
    res.writeHead(status, { 'Content-Type':'application/json; charset=utf-8', 'Cache-Control':'no-store' });
    res.end(JSON.stringify(data));
}

// Called only after the host UI has authenticated the administrator.
export async function handleAuditReport(method, path, req, res, config = {}) {
    if (!isUnifiedReport(method, path, req)) return false;
    const requestUrl = new URL(req.url, 'http://localhost');
    const { source, materialized, filters } = reportContext(requestUrl, config);
    try {
        if (!source?.db || !source.dbPath || source.dbPath === ':memory:') throw new Error();
        source.reports ??= new AuditReports(source.dbPath);
        const action = path.endsWith('/summary') ? 'summary' : 'requests';
        if (filters.requestId && !filters.since && filters.until && Number.isFinite(Date.parse(filters.until))) {
            filters.since = new Date(Date.parse(filters.until) - source.retentionDays * 86400000).toISOString();
        }
        const observedAt = source.clock();
        const data = await source.reports.query(action, filters, requestUrl.searchParams);
        if (action === 'summary') {
            data.meta.retentionDays = source.retentionDays;
            if (source.lunaRetention) data.meta.lunaDetailHours = 24;
            const cutoff = observedAt - (source.lunaRetention ? 1 : source.retentionDays) * 86400000;
            // A rolling 24h request may arrive milliseconds after its client-side end time.
            if (Date.parse(filters.since) < cutoff - 1000) {
                Object.assign(data.meta, { partial:true, complete:false, historicalPartial:true });
            }
            data.dashboard.meta = data.meta;
            data.analysisFreshness = await materialized.readFreshness();
        } else {
            const diagnostics = await materialized.readDiagnostics({ requestIds: data.requests.map(event => event.requestId).filter(Boolean) });
            for (const event of data.requests) event.diagnosis = diagnostics[event.requestId] || null;
        }
        sendJson(res, 200, { success:true, data });
    } catch (error) {
        const code = error.statusCode || 503;
        const message = code === 409 ? '查询快照已过期，请刷新整页' : code === 400 ? '请检查时间范围与筛选条件'
            : code === 413 ? '记录过多，请缩短时间范围' : '审计统计暂不可用，请稍后重试';
        sendJson(res, code, {success:false,error:{message}});
    }
    return true;
}
