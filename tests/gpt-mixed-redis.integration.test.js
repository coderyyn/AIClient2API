import { getNextQuotaResetTime } from '../src/utils/quota-reset-time.js';
import { createHash, randomUUID } from 'node:crypto';
import { RedisRespClient } from '../src/runtime/redis-resp-client.js';
import { RedisLeaseCoordinator } from '../src/runtime/redis-lease-coordinator.js';
import { providerRpmState } from '../src/runtime/provider-rpm.js';
const suite = process.env.RPM_TEST_REDIS_PORT ? describe : describe.skip;
suite('GPT mixed routing with shared Redis', () => {
    let clients, workers, namespace;
    beforeEach(async () => {
        const epoch = 'mixed-test-' + randomUUID();
        clients = Array.from({ length: 4 }, () => new RedisRespClient({ port: Number(process.env.RPM_TEST_REDIS_PORT) }));
        workers = clients.map((redis, i) => new RedisLeaseCoordinator({ redis, epoch, providerRpmNamespace: `aiclient2api:${epoch}:rpm-shared`, workerId: 'worker-' + i }));
        namespace = workers[0].namespace;
        await Promise.all(workers.map(w => w.synchronize()));
        await clients[0].command(['SET', workers[0].providerRpmNamespace + ':epoch', '0']);
    });
    afterEach(async () => {
        for (const w of workers) for (const timer of w.renewTimers.values()) clearInterval(timer);
        const keys = await clients[0].command(['KEYS', namespace + ':*']);
        if (keys.length) await clients[0].command(['DEL', ...keys]);
        await Promise.all(clients.map(c => c.close()));
    });
    const candidate = (uuid, extra = {}) => ({ providerType: 'openaiResponses-custom', uuid, ...extra });
    const oauth = (uuid, nonLunaWeight, extra = {}) => ({
        providerType: 'openai-codex-oauth', uuid, limitGroup: 'nonLuna', nonLunaWeight, ...extra
    });
    test('four workers share smooth 5:1:1 turns independently of legacy node weights', async () => {
        const cs = [oauth('a', 5), oauth('b', 1, { providerWeight: 50 }), oauth('c', 1)];
        const opts = { mixedScope: 'text', requestedModel: 'gpt-6.1-terra' };
        const acquire = i => workers[i % 4].acquire(cs, opts);
        const first = [];
        for (let i = 0; i < 7; i++) first.push((await acquire(i)).uuid);
        expect(first.join('')).toBe('aabacaa');
        const leases = await Promise.all(Array.from({length: 70}, (_, i) => acquire(i)));
        expect(cs.map(c => leases.filter(l => l.uuid === c.uuid).length)).toEqual([50,10,10]);
        expect(leases.every(l => l.mixedReason === 'WEIGHTED_SHARE')).toBe(true);
    });
    test('affinity hits do not spend new turns, full accounts spill and weight edits reset scores', async () => {
        const cs = [oauth('a', 3), oauth('b', 1)];
        const opts = { mixedScope: 'sticky', requestedModel: 'gpt-6-sol' };
        const sticky = { ...opts, affinityKey: 'session' };
        const take = (options, pool = cs) => workers[0].acquire(pool, options);
        expect((await take(sticky)).uuid).toBe('a');
        for (let i = 0; i < 10; i++) expect((await take(sticky)).mixedReason).toBe('AFFINITY_HIT');
        expect((await take(opts)).uuid).toBe('a');
        expect((await take(opts)).uuid).toBe('b');
        const moved = await take(sticky, [oauth('a',3,{groupConcurrencyLimit:1}),cs[1]]);
        expect(moved).toMatchObject({uuid:'b',mixedReason:'AFFINITY_REASSIGNED'});
        expect((await take(opts)).uuid).toBe('a');
        cs[0].nonLunaWeight = 100;
        for (let i=0;i<20;i++) await take(opts);
        cs[0].nonLunaWeight = 1;
        const equal = [];
        for (let i=0;i<6;i++) equal.push((await take(opts)).uuid);
        expect(equal.join('')).toBe('ababab');
    });
    test('concurrent first requests share a binding, then capacity and eligibility changes rebind atomically', async () => {
        const cs = [candidate('a', {concurrencyLimit: 8}), candidate('b')];
        const options = {mixedScope: 'sessions', affinityKey: 'key-one:session', requestedModel: 'gpt-6-sol'};
        const leases = await Promise.all(workers.map(w => w.acquire(cs, options)));
        expect(new Set(leases.map(l => l.uuid)).size).toBe(1);
        expect(leases.filter(l => l.mixedReason === 'AFFINITY_ASSIGNED')).toHaveLength(1);
        expect(leases.filter(l => l.mixedReason === 'AFFINITY_HIT')).toHaveLength(3);
        const full = await workers[0].acquire([candidate('a', {concurrencyLimit: 4}), candidate('b')], options);
        expect(full.uuid).toBe('b');
        expect(full.mixedReason).toBe('AFFINITY_REASSIGNED');
        expect((await workers[1].acquire(cs, options)).uuid).toBe('b');
        const disabled = await workers[2].acquire([candidate('a')], options);
        expect(disabled.uuid).toBe('a');
        expect(disabled.mixedReason).toBe('AFFINITY_REASSIGNED');
    });
    test('existing eligible Codex binding migrates into key-isolated session scope', async () => {
        const cs = [candidate('a'), candidate('b')];
        const old = await workers[0].acquire(cs, {affinityKey: 'legacy'});
        const migrated = await workers[1].acquire(cs, {mixedScope: 'migration', affinityKey: 'isolated', legacyAffinityKey: 'legacy'});
        expect(migrated.uuid).toBe(old.uuid);
        expect((await workers[2].acquire(cs, {mixedScope: 'migration', affinityKey: 'isolated'})).uuid).toBe(old.uuid);
    });
    test('four workers share exact equal turns across provider types regardless of node weights', async () => {
        const cs = [candidate('key-a'), candidate('key-b'), { ...candidate('codex'), providerType: 'openai-codex-oauth' }];
        const selected = await Promise.all(Array.from({ length:  90 }, (_, i) => workers[i % 4].acquire(cs, { mixedScope: 'all', requestedModel: 'gpt-6-sol' })));
        const counts = {};
        for (const lease of selected) counts[lease.uuid] = (counts[lease.uuid] || 0) + 1;
        expect(counts).toEqual({ 'key-a': 30, 'key-b': 30, codex: 30 });
    });
    test('nearest expiring Key wins, full concurrency and exhausted Codex RPM spill to other candidates', async () => {
        const now = Date.now();
        const cs = [candidate('normal', { mixedResetAt: now + 4 * 86400000 }),
            candidate('urgent', { mixedResetAt: now + 86400000, concurrencyLimit: 1 }),
            candidate('later', { mixedResetAt: now + 2 * 86400000, concurrencyLimit: 1 })];
        const first = await workers[0].acquire(cs, { mixedScope: 'priority' });
        expect(first.uuid).toBe('urgent');expect(first.mixedReason).toBe('EXPIRING_KEY');
        const second = await workers[1].acquire(cs, { mixedScope: 'priority' });expect(second.uuid).toBe('later');
        const third = await workers[2].acquire(cs, { mixedScope: 'priority' });expect(third.uuid).toBe('normal');
        const codex = { providerType: 'openai-codex-oauth', uuid: 'limited', rpmLimit: 1 };
        await providerRpmState(workers[0], codex.providerType, codex.uuid, 1, true);
        expect((await workers[3].acquire([codex, candidate('key')], { mixedScope: 'rpm' })).uuid).toBe('key');
    });
    test('following-day noon drives the strict 72-hour Redis priority window', async () => {
        let clock=Date.parse('2026-11-09T04:00:00Z');
        const original=clients[0].evalScript.bind(clients[0]);
        clients[0].evalScript=(name,script,keys,args)=>original(`${name}-clock-${clock}`,script.replace("redis.call('TIME')",`{${Math.floor(clock/1000)},${(clock%1000)*1000}}`),keys,args);
        for (const [time,reason] of [
            ['2026-11-09T04:00:00Z','EQUAL_SHARE'],
            ['2026-11-09T04:00:00.001Z','EXPIRING_KEY'],
            ['2026-11-12T03:59:59Z','EXPIRING_KEY'],
            ['2026-11-12T04:00:00Z','EQUAL_SHARE']
        ]) {
            clock=Date.parse(time);
            const reset=getNextQuotaResetTime(11,'Asia/Shanghai',clock);
            const cs=[candidate('normal'),candidate('my2181695',{mixedResetAt:reset}),candidate('donerzafer10',{mixedResetAt:reset})];
            const lease=await workers[0].acquire(cs,{mixedScope:time});
            expect(lease.mixedReason).toBe(reason);
            if(reason==='EXPIRING_KEY') expect(lease.uuid).not.toBe('normal');
        }
    });
    test('72-hour boundary is strict using a controlled Redis clock', async () => {
        const clock = Date.now();const original = clients[0].evalScript.bind(clients[0]);
        clients[0].evalScript = (name, script, keys, args) => original(name, script.replace("redis.call('TIME')", `{${Math.floor(clock / 1000)},${(clock % 1000) * 1000}}`), keys, args);
        const cs = [candidate('normal'), candidate('boundary', { mixedResetAt: clock + 259200000 }), candidate('inside', { mixedResetAt: clock + 259199999 })];
        expect((await workers[0].acquire(cs, { mixedScope: 'boundary' })).uuid).toBe('inside');
        const lease = await workers[0].acquire(cs.slice(0,2), { mixedScope: 'boundary-exact' });expect(lease.mixedReason).toBe('EQUAL_SHARE');
    });

    test('same reset time shares turns and reset expiry exits the priority tier', async () => {
        const clock = Date.now();
        const original = clients[0].evalScript.bind(clients[0]);
        clients[0].evalScript = (name, script, keys, args) => original(name, script.replace("redis.call('TIME')", `{${Math.floor(clock / 1000)},${(clock % 1000) * 1000}}`), keys, args);
        const urgent = [candidate('a', { mixedResetAt: clock + 1000 }), candidate('b', { mixedResetAt: clock + 1000 }), candidate('normal')];
        const selected = [];
        for (let i = 0; i < 6; i++) selected.push((await workers[0].acquire(urgent, { mixedScope: 'same-reset' })).uuid);
        expect(selected).toEqual(['a', 'b', 'a', 'b', 'a', 'b']);
        urgent[0].mixedResetAt = clock;
        urgent[1].mixedResetAt = clock;
        expect((await workers[0].acquire(urgent, { mixedScope: 'same-reset' })).mixedReason).toBe('EQUAL_SHARE');
    });

    test('response binding survives release epochs, is scoped to the client Key and expires', async () => {
        const responseId = 'fixture-' + randomUUID();
        const keyRef = 'fixture-client';
        const bindingKey = 'aiclient2api:gpt-response:' + createHash('sha256').update(keyRef + ':' + responseId).digest('hex');
        try {
            const binding = { providerType: 'openaiResponses-custom', uuid: 'fixture-key', model: 'gpt-6-sol' };
            await workers[0].setMixedResponseBinding(keyRef, responseId, binding);
            const nextRelease = new RedisLeaseCoordinator({ redis: clients[1], epoch: 'another-release', workerId: 'another-worker' });
            expect(await nextRelease.getMixedResponseBinding(keyRef, responseId)).toEqual(binding);
            expect(await nextRelease.getMixedResponseBinding('other-client', responseId)).toBeNull();
            expect(Number(await clients[0].command(['TTL', bindingKey]))).toBeGreaterThan(2591900);
        } finally {
            await clients[0].command(['DEL', bindingKey]);
        }
    });
});
