import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildRequestAuditEvent } from '../src/plugins/request-audit/audit-event.js';
import { RequestAuditStore } from '../src/plugins/request-audit/audit-store.js';
import { GptRequestStore } from '../src/plugins/request-audit/gpt-request-store.js';
import { randomUUID } from 'node:crypto';
import { RedisRespClient } from '../src/runtime/redis-resp-client.js';
import { RedisLeaseCoordinator } from '../src/runtime/redis-lease-coordinator.js';
import { ProviderWeightedQueue } from '../src/runtime/provider-weighted-queue.js';
import { closeProviderLeaseScope } from '../src/runtime/provider-lease-scope.js';
import context from '../src/utils/context.js';

const suite = process.env.RPM_TEST_REDIS_PORT ? describe : describe.skip;
const sleep = ms => new Promise(r => setTimeout(r, ms));
suite('explicit Redis queue terminal reasons survive cross-worker cleanup', () => {
    let redis, owner, other, q, root, candidate;
    const auditObservations = [];
    afterAll(() => {
        if (process.env.EGRESS_TEST_EVIDENCE_DIR) fs.writeFileSync(path.join(process.env.EGRESS_TEST_EVIDENCE_DIR, 'audit-observations.json'), JSON.stringify(auditObservations, null, 2));
    });
    beforeEach(async () => {
        redis = new RedisRespClient({ port: Number(process.env.RPM_TEST_REDIS_PORT) });
        const epoch = `terminal-${randomUUID()}`;
        owner = new RedisLeaseCoordinator({ redis, epoch, workerId: 'owner' });
        other = new RedisLeaseCoordinator({ redis, epoch, workerId: 'other' });
        await owner.synchronize(); await other.synchronize();
        q = owner.providerQueue = new ProviderWeightedQueue(owner); q.wake = () => {};
        root = `${owner.namespace}:weighted:${owner.bootId}:openai-codex-oauth`;
        candidate = { providerType: 'openai-codex-oauth', uuid: 'synthetic', concurrencyLimit: 1,
            limitGroup: 'luna', groupConcurrencyLimit: 1 };
    });
    afterEach(async () => {
        q.close(); clearTimeout(q.timer);
        for (const c of [owner, other]) for (const t of c.renewTimers.values()) clearInterval(t);
        const keys = await redis.command(['KEYS', `${owner.namespace}:*`]);
        if (keys.length) await redis.command(['DEL', ...keys]);
        await redis.close();
    });
    const now = async redis => { const t = await redis.command(['TIME']); return Number(t[0]) * 1000 + Math.floor(Number(t[1]) / 1000); };
    async function until(at) { for (let i = 0; i < 300; i++) { if (await now(redis) > at) return; await sleep(10); } throw new Error('Redis deadline not reached'); }
    async function queued(deadlineMs, controller) {
        const store = { requestAudit: {}, potluckKeyConcurrencyLease: { release: jest.fn() } };
        const keyLease = store.potluckKeyConcurrencyLease;
        const promise = context.run(store, () => owner.acquireWeighted([candidate], {}, {
            keyId: 'synthetic-key', deadlineAt: Date.now() + deadlineMs, signal: controller?.signal }).catch(e => e));
        for (let i = 0; i < 100; i++) { if ([...q.waiters.values()].some(w => w.enqueued)) break; await sleep(5); }
        const w = [...q.waiters.values()][0]; expect(w?.enqueued).toBe(true);
        clearTimeout(w.timeout); // Explicitly place Redis cleanup before the local deadline callback.
        const item = JSON.parse(await redis.command(['HGET', `${root}:meta`, w.id]));
        expect(item.grant).toBeUndefined();
        return { store, keyLease, promise, w, item };
    }
    test.each(['owner-waiting', 'grant-unclaimed', 'other-snapshot-waiting'])('%s maps an exact outcome, releases Key and total/group leases', async scenario => {
        let hold = await other.acquire([candidate]);
        const { store, keyLease, promise, w, item } = await queued(scenario === 'grant-unclaimed' ? 7000 : 150);
        let expires = item.deadlineAt;
        if (scenario === 'grant-unclaimed') {
            await other.release(hold.leaseId); hold = null;
            await other._weightedQueueCall('pump', { ids: [], random: 0.5 });
            const promoted = JSON.parse(await redis.command(['HGET', `${root}:meta`, w.id]));
            expect(promoted.grant).toBeDefined(); expires = promoted.claimUntil;
        }
        await until(expires);
        if (scenario === 'other-snapshot-waiting') {
            await other.providerQueueSnapshot();
            expect(await redis.command(['HGET', `${root}:meta`, w.id])).toBeNull();
            expect(JSON.parse(await redis.command(['GET', `${root}:terminal:${w.id}`]))).toMatchObject({ outcome: 'timeout', workerId: 'owner' });
            // A different worker cannot consume the owner's terminal reason.
            await other._weightedQueueCall('pump', { ids: [w.id], skipDispatch: true });
            expect(await redis.command(['EXISTS', `${root}:terminal:${w.id}`])).toBe(1);
        }
        await q.pump(); const result = await promise;
        const outcome = scenario === 'grant-unclaimed' ? 'claim_expired' : 'timeout';
        expect(result).toMatchObject({ status: 429, code: 'PROVIDER_CONCURRENCY_EXHAUSTED', providerQueueOutcome: outcome,
            details: { outcome } });
        expect(store.requestAudit.providerQueueOutcome).toBe(outcome);
        const event = buildRequestAuditEvent({ ...store.requestAudit, requestId: `terminal-${scenario}` });
        expect(event.routing.providerQueueOutcome).toBe(outcome);
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-terminal-audit-'));
        try {
            const auditStore = new RequestAuditStore({ dir });
            await auditStore.append(event);
            const rows = await auditStore.query({ queueOutcome: outcome });
            expect(rows).toHaveLength(1);
            expect(rows[0].routing.providerQueueOutcome).toBe(outcome);
            expect(await auditStore.query({ queueOutcome: 'granted' })).toEqual([]);
            // Verify the production SQLite query contract without claiming native binding coverage.
            const { clauses, params } = new GptRequestStore().buildFilter({ queueOutcome: outcome });
            expect(clauses.join(' ')).toContain("json_extract(payload_json, '$.routing.providerQueueOutcome') = @queueOutcome");
            expect(params.queueOutcome).toBe(outcome);
            auditObservations.push({ scenario, eventOutcome: event.routing.providerQueueOutcome, persistedOutcome: rows[0].routing.providerQueueOutcome, queryOutcome: params.queueOutcome });
        } finally { fs.rmSync(dir, { recursive: true }); }

        expect(await redis.command(['EXISTS', `${root}:terminal:${w.id}`])).toBe(0);
        await q.pump(); // Repeated local pump has no waiter and cannot duplicate completion.
        await closeProviderLeaseScope(store); await closeProviderLeaseScope(store);
        expect(keyLease.release).toHaveBeenCalledTimes(1);
        if (hold) await other.release(hold.leaseId);
        expect((await owner.listProviderLeases()).total).toBe(0);
        expect(await redis.command(['ZCARD', `${owner.namespace}:active:openai-codex-oauth:synthetic`])).toBe(0);
        expect(await redis.command(['ZCARD', `${owner.namespace}:active:openai-codex-oauth:synthetic:luna`])).toBe(0);
        expect(await redis.command(['KEYS', `${root}:*`])).toEqual([]);
        if (scenario === 'grant-unclaimed') expect(await now(redis)).toBeLessThan(item.deadlineAt);
    });
    test('unconsumed terminal has finite TTL; cancel and repeated pump are idempotent', async () => {
        const hold = await other.acquire([candidate]);
        const first = await queued(150);
        await until(first.item.deadlineAt); await other.providerQueueSnapshot();
        const terminal = `${root}:terminal:${first.w.id}`;
        const ttl = await redis.command(['PTTL', terminal]);
        expect(ttl).toBeGreaterThan(0); expect(ttl).toBeLessThanOrEqual(335000);
        // Shorten only the test key's already-proven finite TTL to exercise Redis expiry without a five-minute sleep.
        await redis.command(['PEXPIRE', terminal, 30]); await sleep(50);
        expect(await redis.command(['EXISTS', terminal])).toBe(0);
        const controller = new AbortController();
        // A lost reason is explicit coordination loss; never infer a deadline from the JS clock.
        await q.pump();
        expect(await first.promise).toMatchObject({ status: 429, providerQueueOutcome: 'coordination_lost' });
        expect(first.store.requestAudit.providerQueueOutcome).toBe('coordination_lost');
        const second = await queued(1000, controller); controller.abort();
        expect(await second.promise).toMatchObject({ status: 499, providerQueueOutcome: 'cancelled' });
        await q.pump(); await q.pump();
        await closeProviderLeaseScope(first.store); await closeProviderLeaseScope(second.store);
        expect(first.keyLease.release).toHaveBeenCalledTimes(1); expect(second.keyLease.release).toHaveBeenCalledTimes(1);
        await other.release(hold.leaseId);
        expect((await owner.listProviderLeases()).total).toBe(0);
        expect(await redis.command(['KEYS', `${root}:*`])).toEqual([]);
    });
});
