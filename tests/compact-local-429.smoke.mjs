import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import plugin from '../src/plugins/request-audit/index.js';
import { RequestAuditStore } from '../src/plugins/request-audit/audit-store.js';
import { GptRequestStore } from '../src/plugins/request-audit/gpt-request-store.js';
import { buildRequestAuditEvent } from '../src/plugins/request-audit/audit-event.js';
import { compactLocalRejection } from '../src/plugins/request-audit/compact-local-rejection.js';
import { compactAuditRecord } from '../src/plugins/request-audit/compact-luna.js';
import { measureUsage, rebuildAudit } from '../scripts/ops/audit-storage.mjs';

function context(id) {
    return { requestId: id, eventId: id, model: 'gpt-test', path: '/v1/chat/completions',
        errorClass: 'PROVIDER_CONCURRENCY_EXHAUSTED', outcome: 'stream_error',
        response: { completed: true, httpStatus: 429 }, _runtimeEventId: id,
        failure: { source: 'internal', code: 'PROVIDER_CONCURRENCY_EXHAUSTED', message: 'local rejection' } };
}

test('Luna summaries preserve lookup and billing, and retain ambiguous events in full', async t => {
    const local = buildRequestAuditEvent({ ...context('luna-case'), model: 'gpt-6-luna' });
    const success = structuredClone(local);
    success.status = { outcome: 'success', retryCount: 0, httpStatus: 200 };
    success.response = { httpStatus: 200, completed: true, clientAborted: false };
    success.usage = { promptTokens: 3, completionTokens: 2, reasoningTokens: 1, cachedTokens: 1, totalTokens: 5, cacheHitRatio: 1/3 };
    success.cost = { ...local.cost, actualUsd: 0.01, usd: 0.01 };
    success.attempts = [{ attemptId: 'attempt-1', sequence: 1, startedAt: success.timestamp, status: 'success', httpStatus: 200 }];
    delete success.failure;
    const db = await new GptRequestStore({ dbPath: ':memory:' }).init();
    t.after(() => db.close());
    for (const event of [local, success]) {
        assert.equal(compactAuditRecord(event, false, false), event);
        const summary = compactAuditRecord(event, false, true);
        assert.equal(summary.detailLevel, 'luna-summary');
        for (const key of ['eventId','requestId','timestamp','request','potluckKey','account','status','usage','cost']) {
            assert.deepEqual(summary[key], event[key]);
        }
        db.appendBatch([summary, summary]);
        assert.equal(db.get(event.requestId).detailLevel, 'luna-summary');
        assert.equal(db.queryRequestIds({ requestId: event.requestId }).length, 1);
        assert.equal(compactAuditRecord(summary, true, true), summary);
    }
    for (const mutate of [
        e => { e.request.requestedModel = 'gpt-6-sol'; e.request.outboundModel = 'gpt-6-luna'; },
        e => { e.usage.totalTokens++; }, e => { e.cost.actualUsd = -1; },
        e => { e.cost.missingPriceTokens = 2; }, e => { e.capture.status = 'failed'; },
        e => { e.attempts[0].httpStatus = 429; }, e => { e.status.retryCount = 1; }
    ]) {
        const e = structuredClone(success);
        mutate(e);
        assert.equal(compactAuditRecord(e, true, true), e);
    }
});

test('only known terminal zero-cost local rejections are eligible', () => {
    const event = buildRequestAuditEvent(context('compact-test'));
    assert.equal(compactLocalRejection(event).detailLevel, 'compact');
    for (const change of [
        e => { e.attempts = [{}]; }, e => { delete e.attempts; }, e => { delete e.usage; },
        e => { e.usage.reasoningTokens = 1; }, e => { e.usage.futureTokens = 4; },
        e => { e.cost.estimatedUsd = 0.01; }, e => { e.cost.actualUsd = 0.02; },
        e => { e.capture.status = 'failed'; }, e => { e.capture.missingFields = ['usage']; },
        e => { e.response.completed = false; }, e => { e.status.httpStatus = 200; },
        e => { e.failure.source = 'upstream'; }, e => { e.failure.upstreamHttpStatus = 429; },
        e => { e.status.errorClass = 'http_429'; }, e => { e.account.attribution = 'used'; },
        e => { e.status.outcome = 'success'; }, e => { e.routing.temporaryModelRoute = { targetAttempted: true }; }
    ]) {
        const uncertain = structuredClone(event);
        change(uncertain);
        assert.equal(compactLocalRejection(uncertain), uncertain);
    }
    const edge = buildRequestAuditEvent({ ...context('compact-edge'), failure: null, outcome: 'admission_rejected', errorClass: 'EDGE_ADMISSION_REJECTED' });
    assert.equal(compactLocalRejection(edge).detailLevel, 'compact');
    let full = 0;
    for (let i=0; i<10000; i++) {
        const original = { ...edge, eventId: 'stable-' + i };
        const converted = compactLocalRejection(original);
        assert.deepEqual(converted, compactLocalRejection(structuredClone(original)));
        if (original === converted) full++;
    }
    assert(full > 65 && full < 135);
});

test('flag, batch, replay, lookup and historical rebuild preserve both stores', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'audit-storage-test-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, 'audit.sqlite');
    for (const flag of [false,true,true]) {
        const store = new RequestAuditStore({ dir: path.join(dir, 'jsonl') });
        const gpt = await new GptRequestStore({ dbPath }).init();
        await plugin.init({ REQUEST_AUDIT_ANALYZER_ENABLED: false, ...(flag ? {REQUEST_AUDIT_COMPACT_LOCAL_429:true} : {}),
            _requestAuditStore: store, _gptRequestStore: gpt, _gptDiagnosticsRunner: {}, _requestAuditRawCaptureStore: {cleanup: async () => {}} });
        try {
            if (flag) plugin.beginUsageProjectionBatch();
            const id = flag ? 'compact-test' : 'legacy-test';
            await plugin.hooks.onRequestCompleted(context(id));
            if (flag) await plugin.commitUsageProjectionBatch();
            const rows = await store.query({ requestId: id });
            assert.equal(rows.length, 1);
            assert.equal(rows[0].detailLevel, flag ? 'compact' : undefined);
            assert.equal(gpt.get(id).detailLevel, rows[0].detailLevel);
            assert.equal(gpt.queryRequestIds({requestId:id}).length, 1);
            if (flag) {
                const queued = { ...context('queued-test'), _runtimeEventId: null, _requestAuditLifecycle: true };
                await plugin.hooks.onRequestCompleted(queued);
            }
        } finally { await plugin.destroy(); }
    }
    const reopened = new RequestAuditStore({ dir: path.join(dir, 'jsonl') });
    const ids = [];
    for (const file of await reopened.listFiles()) {
        for await (const event of reopened.readEvents(file)) ids.push(event.requestId);
    }
    assert.deepEqual(ids.sort(), ['compact-test','legacy-test','queued-test']);
    const db = new Database(dbPath);
    db.exec("CREATE TABLE glm_usage_events (id INTEGER PRIMARY KEY AUTOINCREMENT, data BLOB); INSERT INTO glm_usage_events(data) VALUES(x'0123'),(x'0044'); DELETE FROM glm_usage_events WHERE id=2");
    db.exec("CREATE TABLE glm_usage_daily (day TEXT PRIMARY KEY, n INTEGER) WITHOUT ROWID; INSERT INTO glm_usage_daily VALUES('test',1)");
    db.prepare('INSERT INTO gpt_request_attempts(attempt_id,request_id,sequence,payload_json) VALUES(?,?,?,?)').run('attempt','legacy-test',1,'{}');
    db.close();
    const legacy = await new GptRequestStore({ dbPath }).init();
    legacy.append(buildRequestAuditEvent(context('historical-429')));
    legacy.close();
    const result = rebuildAudit(dbPath, dir);
    assert.equal(result.changed, 1);
    const copy = await new GptRequestStore({dbPath: result.candidate}).init();
    try {
        assert.equal(copy.get('historical-429').detailLevel, 'compact');
        assert.equal(copy.get('legacy-test').detailLevel, undefined);
        assert.equal(copy.get('legacy-test').attempts.length, 1);
        assert.equal(copy.db.prepare('SELECT hex(data) FROM glm_usage_events').pluck().get(), '0123');
        assert.equal(copy.get('compact-test').status.httpStatus, 429);
        assert.equal(copy.get('queued-test').detailLevel, 'compact');
        assert.equal(copy.db.prepare("SELECT seq FROM sqlite_sequence WHERE name='glm_usage_events'").pluck().get(), 2);
    } finally { copy.close(); }
    assert(measureUsage(dbPath).tables.some(t => t.name === 'gpt_requests' && t.indexBytes > 0));
});
