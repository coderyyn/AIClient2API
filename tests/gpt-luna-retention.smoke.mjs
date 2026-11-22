import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { GptRequestStore } from '../src/plugins/request-audit/gpt-request-store.js';

const now = new Date('2026-11-22T12:00:00Z');
function event(id, model, ageHours = 25) {
    return {
        eventId: id, requestId: id, timestamp: new Date(+now - ageHours * 3600000).toISOString(),
        schemaVersion: 7, detailLevel: 'luna-summary',
        request: { requestedModel: model, outboundModel: 'gpt-6-luna', path: '/v1/responses' },
        status: { outcome: 'success', httpStatus: 200 }, attempts: [], usage: { totalTokens: 4 }, cost: { usd: 1 }
    };
}

test('existing database, aliases, boundary, shared attempts, GLM and resumable batches', async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'gpt-retention-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, 'audit.sqlite');
    let store = await new GptRequestStore({ dbPath }).init();
    store.db.exec("CREATE TABLE glm_usage_meta(k TEXT PRIMARY KEY); INSERT INTO glm_usage_meta VALUES ('keep')");
    const keep = event('keep','gpt-6-sol');
    keep.requestId = 'shared';
    keep.attempts = [{ attemptId: 'sol-attempt', sequence: 1, status: 'success' }];
    const old = { ...event('old','openai-codex-oauth:gpt-5.3-codex-spark',24.5), requestId: 'shared',
        attempts: [{ attemptId: 'luna-attempt', sequence: 1, status: 'success' }] };
    store.appendBatch([keep, old, event('unknown',null), event('boundary','gpt-6-luna-fast',24),
        event('expired-sol','gpt-6-sol',169), ...Array.from({ length: 260 }, (_,i) => event('batch-'+i,'gpt-6-luna'))]);
    assert.equal(store.db.prepare("SELECT count(*) FROM sqlite_schema WHERE name='luna_expiry'").pluck().get(), 0);
    const original = store.db.prepare('SELECT payload_json FROM gpt_requests WHERE event_id=?').get('keep');
    store.close();
    store = await new GptRequestStore({ dbPath, lunaRetention: true }).init();
    store.db.exec(`CREATE TRIGGER fail_cleanup BEFORE DELETE ON gpt_requests WHEN old.event_id='batch-160'
        BEGIN SELECT raise(ABORT,'interrupted batch'); END`);
    await assert.rejects(store.cleanup(now), /interrupted batch/);
    const progress = store.lunaRetention.progress.get();
    assert.ok(progress.cursor > 0 && progress.cursor < progress.high);
    store.db.exec('DROP TRIGGER fail_cleanup');
    store.close();
    store = await new GptRequestStore({ dbPath, lunaRetention: true, clock: () => +now }).init();
    await store.cleanup(now);
    assert.deepEqual(store.get('shared').attempts,keep.attempts);
    assert.deepEqual(store.db.prepare('SELECT payload_json FROM gpt_requests WHERE event_id=?').get('keep'),original);
    assert.ok(store.get('unknown'));
    assert.ok(store.get('boundary'));
    assert.equal(store.db.prepare('SELECT count(*) n FROM gpt_requests').get().n,3);
    assert.equal(store.db.prepare('SELECT k FROM glm_usage_meta').pluck().get(),'keep');
    store.append(old);
    assert.equal(store.db.prepare("SELECT 1 FROM gpt_requests WHERE event_id='old'").get(),undefined);
    assert.deepEqual(store.get('shared').attempts,keep.attempts);
    store.close();
    store = await new GptRequestStore({ dbPath, lunaRetention: true }).init();
    try {
        await store.cleanup(new Date(+now+1));
        assert.equal(store.get('boundary'),null);
        assert.deepEqual(store.get('shared').attempts,keep.attempts);
    } finally { store.close(); }
});

test('exception counts dedupe, retain three full samples per hour/reason and preserve recent receipt charges', async () => {
    let current = +now;
    const store = await new GptRequestStore({ dbPath: ':memory:', lunaRetention: true, clock: () => current }).init();
    try {
        const events = Array.from({ length: 8 }, (_,i) => {
            const e = event('error-'+i,'gpt-6-luna',1);
            delete e.detailLevel;
            e.capture = { status: 'failed', missingFields: ['accountEmail'] };
            e.attempts = [{ attemptId: 'a'+i, sequence: 1, startedAt: e.timestamp, httpStatus: 429 }];
            return e;
        });
        store.appendBatch(events);
        store.appendBatch(events);
        await store.cleanup(now);
        assert.deepEqual(store.lunaRetention.buckets.all('','9999'),[
            { hour: '2026-11-22T11', reason: 'capture-failed', events: 8, samples: 3 }
        ]);
        const receipt = store.get('error-7');
        assert.deepEqual(receipt.cost,events[7].cost);
        assert.deepEqual(receipt.usage,events[7].usage);
        assert.equal(receipt.request.pricingStartedAt,events[7].timestamp);
        assert.equal(receipt.detailLevel,'luna-exception-summary');
        await store.cleanup(new Date(+now+86400000));
        assert.equal(store.get('error-7'),null);
        current += 86400000;
        store.append(events[7]);
        assert.equal(store.get('error-7'),null);
        assert.equal(store.get('error-0').attempts.length,1);
        assert.equal(store.lunaRetention.buckets.all('','9999')[0].events,8);
        await store.cleanup(new Date(+now+7*86400000));
        assert.deepEqual(store.lunaRetention.buckets.all('','9999'),[]);
    } finally {store.close();}
});
