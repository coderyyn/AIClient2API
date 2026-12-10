import { jest } from '@jest/globals';

import {
    EdgeAuthService,
    extractApiKey,
    hashKeyId,
    policiesFromPotluckStore
} from '../src/edge-auth/edge-auth-service.js';
import { createEdgeAuthServer, isMainModule } from '../src/edge-auth/server.js';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

class FakeRedis {
    constructor() {
        this.values = new Map();
        this.hashes = new Map();
        this.fail = false;
        this.rateCounts = new Map();
        this.failEval = false;
    }

    async command(parts) {
        if (this.fail) throw Object.assign(new Error('redis unavailable'), { redisUnavailable: true });
        const [name, ...args] = parts;
        if (name === 'GET') return this.values.get(args[0]) ?? null;
        if (name === 'SET') {
            this.values.set(args[0], args[1]);
            return 'OK';
        }
        if (name === 'HSET') {
            const target = this.hashes.get(args[0]) || new Map();
            for (let index = 1; index < args.length; index += 2) target.set(args[index], args[index + 1]);
            this.hashes.set(args[0], target);
            return 1;
        }
        if (name === 'HGETALL') {
            const target = this.hashes.get(args[0]) || new Map();
            return [...target.entries()].flat();
        }
        if (name === 'DEL') {
            this.values.delete(args[0]);
            this.hashes.delete(args[0]);
            return 1;
        }
        throw new Error(`unsupported command ${name}`);
    }

    async evalScript(name, script, keys, args) {
        if (this.fail || this.failEval) throw Object.assign(new Error('redis unavailable'), { redisUnavailable: true });
        if (name === 'edge-auth-rate:key-reserve') {
            const count = this.rateCounts.get(keys[0]) || 0;
            const limit = Number(args[0]);
            if (count >= limit) return [count, limit, 0];
            this.rateCounts.set(keys[0], count + 1);
            return [count + 1, limit, 1];
        }
        if (name === 'edge-auth-rate:key-refund') {
            const count = this.rateCounts.get(keys[0]) || 0;
            if (count > 0) this.rateCounts.set(keys[0], count - 1);
            return Math.max(0, count - 1);
        }
        const counts = keys.map(key => {
            const next = (this.rateCounts.get(key) || 0) + 1;
            this.rateCounts.set(key, next);
            return next;
        });
        return [counts[0], Number(args[0]), counts[1], Number(args[1])];
    }
}

function activePolicy(apiKey, overrides = {}) {
    return {
        id: hashKeyId(apiKey),
        status: 'active',
        rpmLimit: 100000,
        ...overrides
    };
}

describe('edge auth service', () => {
    test('detects the executable module on Windows and POSIX paths', () => {
        expect(isMainModule('C:\\app\\src\\edge-auth\\server.js', 'file:///C:/app/src/edge-auth/server.js')).toBe(true);
        expect(isMainModule('/app/src/edge-auth/server.js', 'file:///app/src/edge-auth/server.js')).toBe(true);
    });

    test('loads production keyId and object-entry key schemas', () => {
        const policies = policiesFromPotluckStore({ keys: {
            maki_entry: { enabled: true },
            ignored_name: { keyId: 'maki_record', enabled: false }
        } });
        expect(policies).toEqual(expect.arrayContaining([
            expect.objectContaining({ id: hashKeyId('maki_entry'), status: 'active' }),
            expect.objectContaining({ id: hashKeyId('maki_record'), status: 'disabled' })
        ]));
    });

    test('extracts supported API key headers without accepting arbitrary schemes', () => {
        expect(extractApiKey({ 'x-edge-original-uri': '/v1/responses', authorization: 'Bearer maki_demo' })).toBe('maki_demo');
        expect(extractApiKey({ 'x-api-key': 'maki_claude' })).toBe('maki_claude');
        expect(extractApiKey({ 'x-goog-api-key': 'maki_gemini' })).toBe('maki_gemini');
        expect(extractApiKey({ 'x-edge-query-key': 'maki_query' })).toBe('maki_query');
        expect(extractApiKey({ 'x-edge-original-uri': '/v1/responses', authorization: 'Basic abc' })).toBeNull();
    });

    test('extracts legacy query API keys from the original request URI', () => {
        expect(extractApiKey({}, '/gemini-antigravity/v1beta/models/foo:generateContent?key=maki_query')).toBe('maki_query');
        expect(extractApiKey({}, '/v1/chat/completions?api_key=maki_api_query')).toBe('maki_api_query');
        expect(extractApiKey({}, '/v1/models?key=')).toBeNull();
    });

    test('rejects missing, unknown, and disabled keys before admission', async () => {
        const redis = new FakeRedis();
        const service = new EdgeAuthService({ redis, ipEnforce: false });
        await service.replacePolicies([
            activePolicy('maki_disabled', { status: 'disabled' })
        ]);
        redis.values.set(`edge:key-status:${hashKeyId('maki_unknown')}`, 'active');

        await expect(service.authorize({ headers: {}, clientIp: '203.0.113.1' }))
            .resolves.toMatchObject({ allowed: false, statusCode: 401, reason: 'missing_key' });
        await expect(service.authorize({ headers: { 'x-edge-original-uri': '/v1/responses', authorization: 'Bearer maki_unknown' }, clientIp: '203.0.113.1' }))
            .resolves.toMatchObject({ allowed: false, statusCode: 401, reason: 'unknown_key' });
        await expect(service.authorize({ headers: { 'x-edge-original-uri': '/v1/responses', authorization: 'Bearer maki_disabled' }, clientIp: '203.0.113.1' }))
            .resolves.toMatchObject({ allowed: false, statusCode: 403, reason: 'disabled' });
    });

    test('local disabled state wins over a stale active Redis status', async () => {
        const redis = new FakeRedis();
        const service = new EdgeAuthService({ redis, ipEnforce: false });
        const apiKey = 'maki_disabled_stale';
        await service.replacePolicies([activePolicy(apiKey, { status: 'disabled' })]);
        redis.values.set(`edge:key-status:${hashKeyId(apiKey)}`, 'active');

        await expect(service.authorize({
            headers: { 'x-edge-original-uri': '/v1/responses', authorization: `Bearer ${apiKey}` },
            clientIp: '203.0.113.6'
        })).resolves.toMatchObject({ allowed: false, statusCode: 403, reason: 'disabled' });
    });

    test('Redis disabled state wins over a locally active policy', async () => {
        const redis = new FakeRedis();
        const service = new EdgeAuthService({ redis, ipEnforce: false });
        const apiKey = 'maki_redis_disabled';
        await service.replacePolicies([activePolicy(apiKey)]);
        redis.values.set(`edge:key-status:${hashKeyId(apiKey)}`, 'disabled');

        await expect(service.authorize({
            headers: { 'x-edge-original-uri': '/v1/responses', authorization: `Bearer ${apiKey}` },
            clientIp: '203.0.113.8'
        })).resolves.toMatchObject({ allowed: false, statusCode: 403, reason: 'disabled' });
    });

    test('allows active keys below the configured high RPM threshold', async () => {
        const redis = new FakeRedis();
        const service = new EdgeAuthService({ redis, defaultKeyRpm: 100000, ipEnforce: false });
        await service.replacePolicies([activePolicy('maki_active')]);

        await expect(service.authorize({
            headers: { 'x-edge-original-uri': '/v1/responses', authorization: 'Bearer maki_active' },
            clientIp: '203.0.113.2'
        })).resolves.toMatchObject({ allowed: true, statusCode: 204, failOpen: false, redisHealthy: true });
    });

    test('acquires Edge Admission lease only for enforced keys and releases idempotently', async () => {
        const redis = new FakeRedis();
        const admission = {
            tryAcquire: jest.fn().mockResolvedValue({ leaseId: 'lease-1' }),
            release: jest.fn().mockResolvedValueOnce(true).mockResolvedValue({ ok: true, alreadyFinalized: true }),
            renew: jest.fn().mockResolvedValue(true),
            status: jest.fn().mockResolvedValue({ redis: true, active: 1, waiting: 0 })
        };
        const apiKey = 'maki_edge_admission';
        const service = new EdgeAuthService({ redis, admission, ipEnforce: false });
        await service.replacePolicies([activePolicy(apiKey, {
            edgeAdmissionMode: 'enforce', edgeAdmissionConcurrencyLimit: 2,
            edgeAdmissionQueueLimit: 3, edgeAdmissionQueueTimeoutMs: 1000
        })]);
        const result = await service.authorize({ headers: { 'x-edge-original-uri': '/v1/responses', authorization: `Bearer ${apiKey}` }, requestId: 'req-1' });
        expect(result).toMatchObject({ allowed: true, leaseId: 'lease-1', leaseMode: 'enforce' });
        expect(result.requestId).not.toBe('req-1');
        expect(admission.tryAcquire).toHaveBeenCalledWith(hashKeyId(apiKey), expect.objectContaining({ edgeAdmissionConcurrencyLimit: 2 }), result.requestId, expect.objectContaining({ rpmBucketKey: expect.any(String), timeoutMs: expect.any(Number) }));
        await expect(service.release(result)).resolves.toBe(true);
        await expect(service.release(result)).resolves.toEqual({ ok: true, alreadyFinalized: true });
        expect(service.metrics.releaseFailures).toBe(0);
        expect(admission.release).toHaveBeenCalledTimes(2);
    });

    test('zero concurrency has no Edge lease regardless of obsolete mode', async () => {
        const redis = new FakeRedis();
        const admission = { tryAcquire: jest.fn() };
        const apiKey = 'maki_edge_disabled';
        const service = new EdgeAuthService({ redis, admission, ipEnforce: false });
        await service.replacePolicies([activePolicy(apiKey, { edgeAdmissionMode: 'enforce', edgeAdmissionConcurrencyLimit:0 })]);
        await service.authorize({ headers: { 'x-edge-original-uri': '/v1/responses', authorization: `Bearer ${apiKey}` } });
        expect(admission.tryAcquire).not.toHaveBeenCalled();
    });

    test('returns 429 when a key exceeds its RPM threshold', async () => {
        const redis = new FakeRedis();
        const service = new EdgeAuthService({ redis, ipEnforce: false });
        await service.replacePolicies([activePolicy('maki_limited', { rpmLimit: 1 })]);
        const request = { headers: { 'x-edge-original-uri': '/v1/responses', authorization: 'Bearer maki_limited' }, clientIp: '203.0.113.3' };

        await expect(service.authorize(request)).resolves.toMatchObject({ allowed: true });
        await expect(service.authorize(request)).resolves.toMatchObject({
            allowed: false,
            statusCode: 429,
            reason: 'key_rate_exceeded'
        });
    });

    test('rejected requests do not consume the key RPM window', async () => {
        const redis = new FakeRedis();
        const service = new EdgeAuthService({ redis, ipEnforce: false });
        const apiKey = 'maki_rpm_admitted_only';
        await service.replacePolicies([activePolicy(apiKey, { rpmLimit: 2 })]);
        const request = { headers: { 'x-edge-original-uri': '/v1/responses', authorization: `Bearer ${apiKey}` }, clientIp: '203.0.113.20' };

        await expect(service.authorize(request)).resolves.toMatchObject({ allowed: true });
        await expect(service.authorize(request)).resolves.toMatchObject({ allowed: true });
        for (let attempt = 0; attempt < 5; attempt += 1) {
            await expect(service.authorize(request)).resolves.toMatchObject({ allowed: false, reason: 'key_rate_exceeded' });
        }
        const keyBuckets = [...redis.rateCounts.entries()].filter(([key]) => key.startsWith('edge:key-rate:'));
        expect(keyBuckets.map(([, count]) => count)).toEqual([2]);
    });

    test('refunds the key RPM slot when Edge Admission rejects for capacity', async () => {
        const redis = new FakeRedis();
        const capacityError = Object.assign(new Error('full'), { code: 'EDGE_ADMISSION_CAPACITY_EXHAUSTED', status: 429 });
        const admission = {
            tryAcquire: jest.fn()
                .mockRejectedValueOnce(capacityError)
                .mockResolvedValue({ leaseId: 'lease-after-refund' })
        };
        const apiKey = 'maki_rpm_refund';
        const service = new EdgeAuthService({ redis, admission, ipEnforce: false });
        await service.replacePolicies([activePolicy(apiKey, {
            rpmLimit: 1, edgeAdmissionMode: 'enforce', edgeAdmissionConcurrencyLimit: 1
        })]);
        const request = { headers: { 'x-edge-original-uri': '/v1/responses', authorization: `Bearer ${apiKey}` }, clientIp: '203.0.113.21' };

        await expect(service.authorize(request)).resolves.toMatchObject({
            allowed: false, statusCode: 429, reason: 'EDGE_ADMISSION_CAPACITY_EXHAUSTED'
        });
        await expect(service.authorize(request)).resolves.toMatchObject({ allowed: true, leaseId: 'lease-after-refund' });
        await expect(service.authorize(request)).resolves.toMatchObject({ allowed: false, reason: 'key_rate_exceeded' });
    });

    test('observes IP rate without rejecting when IP enforcement is disabled', async () => {
        const redis = new FakeRedis();
        const service = new EdgeAuthService({ redis, ipRpm: 1, ipEnforce: false });
        await service.replacePolicies([activePolicy('maki_ip_shadow')]);
        const request = { headers: { 'x-edge-original-uri': '/v1/responses', authorization: 'Bearer maki_ip_shadow' }, clientIp: '203.0.113.4' };

        await expect(service.authorize(request)).resolves.toMatchObject({ allowed: true, ipWouldReject: false });
        await expect(service.authorize(request)).resolves.toMatchObject({ allowed: true, ipWouldReject: true });
    });

    test('uses a short local policy cache for limited fail-open when Redis is unavailable', async () => {
        const redis = new FakeRedis();
        const onFailOpen = jest.fn();
        const service = new EdgeAuthService({ redis, ipEnforce: false, onFailOpen });
        await service.replacePolicies([
            activePolicy('maki_cached'),
            activePolicy('maki_cached_disabled', { status: 'disabled' })
        ]);
        redis.fail = true;

        await expect(service.authorize({
            headers: { 'x-edge-original-uri': '/v1/responses', authorization: 'Bearer maki_cached' },
            clientIp: '203.0.113.5'
        })).resolves.toMatchObject({ allowed: true, failOpen: true });
        await expect(service.authorize({
            headers: { 'x-edge-original-uri': '/v1/responses', authorization: 'Bearer maki_cached_disabled' },
            clientIp: '203.0.113.5'
        })).resolves.toMatchObject({ allowed: false, statusCode: 403, reason: 'disabled' });
        expect(onFailOpen).toHaveBeenCalledTimes(1);
    });

    test('uses limited fail-open when Redis rate accounting fails after status lookup', async () => {
        const redis = new FakeRedis();
        const service = new EdgeAuthService({ redis, ipEnforce: false });
        await service.replacePolicies([activePolicy('maki_rate_failure')]);
        redis.failEval = true;

        await expect(service.authorize({
            headers: { 'x-edge-original-uri': '/v1/responses', authorization: 'Bearer maki_rate_failure' },
            clientIp: '203.0.113.7'
        })).resolves.toMatchObject({ allowed: true, statusCode: 204, failOpen: true });
    });

    test('uses limited fail-open when Redis is not configured', async () => {
        const service = new EdgeAuthService({ redis: null, failOpenLocalRpm: 1 });
        await service.replacePolicies([activePolicy('maki_no_redis')]);
        const request = { headers: { 'x-edge-original-uri': '/v1/responses', authorization: 'Bearer maki_no_redis' }, clientIp: '203.0.113.9' };

        await expect(service.authorize(request)).resolves.toMatchObject({ allowed: true, failOpen: true });
        await expect(service.authorize(request)).resolves.toMatchObject({
            allowed: false,
            statusCode: 429,
            reason: 'fail_open_ip_guard'
        });
    });

    test('bounds fail-open IP tracking memory', async () => {
        const redis = new FakeRedis();
        const service = new EdgeAuthService({ redis, maxLocalRateEntries: 2 });
        await service.replacePolicies([activePolicy('maki_memory')]);
        redis.fail = true;
        for (const clientIp of ['203.0.113.10', '203.0.113.11', '203.0.113.12']) {
            await service.authorize({ headers: { 'x-edge-original-uri': '/v1/responses', authorization: 'Bearer maki_memory' }, clientIp });
        }
        expect(service.localRate.size).toBeLessThanOrEqual(2);
    });

    test('serves NGINX auth_request-compatible 204, 401, and 403 responses', async () => {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-auth-'));
        const policyFile = path.join(tempDir, 'api-potluck-keys.json');
        fs.writeFileSync(policyFile, JSON.stringify({ keys: {
            maki_active: { id: 'maki_active', enabled: true },
            maki_disabled: { id: 'maki_disabled', enabled: false }
        } }));
        const instance = createEdgeAuthServer({ policyFile, redis: new FakeRedis() });
        await instance.reloadPolicies();
        await new Promise(resolve => instance.server.listen(0, '127.0.0.1', resolve));
        const { port } = instance.server.address();
        const request = (headers = {}) => new Promise((resolve, reject) => {
            const req = http.request({ port, host: '127.0.0.1', path: '/authorize', headers }, res => {
                res.resume();
                res.on('end', () => resolve(res.statusCode));
            });
            req.on('error', reject);
            req.end();
        });
        await expect(request({ 'x-edge-original-uri': '/v1/responses', authorization: 'Bearer maki_active' })).resolves.toBe(204);
        await expect(request()).resolves.toBe(401);
        await expect(request({ 'x-edge-original-uri': '/v1/responses', authorization: 'Bearer maki_disabled' })).resolves.toBe(403);
        await instance.close();
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    test('encodes rate-limit 429 for NGINX auth_request using a 403 subrequest response', async () => {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-auth-rate-'));
        const policyFile = path.join(tempDir, 'api-potluck-keys.json');
        fs.writeFileSync(policyFile, JSON.stringify({ keys: {
            maki_limited_http: { keyId: 'maki_limited_http', enabled: true, edgeAuthRpmLimit: 1 }
        } }));
        const instance = createEdgeAuthServer({ policyFile, redis: new FakeRedis(), policyPollMs: 0 });
        await instance.reloadPolicies();
        await new Promise(resolve => instance.server.listen(0, '127.0.0.1', resolve));
        const { port } = instance.server.address();
        const request = () => new Promise((resolve, reject) => {
            const req = http.request({ port, host: '127.0.0.1', path: '/authorize', headers: {
                'x-edge-original-uri': '/v1/responses', authorization: 'Bearer maki_limited_http'
            } }, res => {
                res.resume();
                res.on('end', () => resolve({ statusCode: res.statusCode, headers: res.headers }));
            });
            req.on('error', reject);
            req.end();
        });
        await request();
        await expect(request()).resolves.toMatchObject({
            statusCode: 403,
            headers: { 'x-edge-response-status': '429' }
        });
        await instance.close();
        fs.rmSync(tempDir, { recursive: true, force: true });
    });
    test('authorize returns queued immediately and ignores repeated client request IDs', async () => {
        const admission = { tryAcquire: jest.fn().mockResolvedValue({ queued: true, leaseId: 'queued' }) };
        const service = new EdgeAuthService({ redis: new FakeRedis(), admission });
        await service.replacePolicies([activePolicy('maki_queued', { edgeAdmissionMode: 'enforce', edgeAdmissionConcurrencyLimit: 1 })]);
        const request = { headers: { 'x-edge-original-uri': '/v1/responses', authorization: 'Bearer maki_queued', 'x-request-id': 'same-client-id' }, requestId: 'same-client-id' };
        const first = await service.authorize(request);
        const second = await service.authorize(request);
        expect(first).toMatchObject({ allowed: true, leaseMode: 'queued' });
        expect(first.requestId).not.toBe(second.requestId);
        expect(first.requestId).not.toBe('same-client-id');
    });

    test('total budget exhaustion uses bounded fail-open even if the adapter never resolves', async () => {
        const redis = new FakeRedis();
        const service = new EdgeAuthService({ redis, authorizeBudgetMs: 30 });
        await service.replacePolicies([activePolicy('maki_budget')]);
        redis.command = jest.fn(() => new Promise(() => {}));
        const started = Date.now();
        await expect(service.authorize({ headers: { 'x-edge-original-uri': '/v1/responses', authorization: 'Bearer maki_budget' } })).resolves.toMatchObject({ allowed: true, failOpen: true });
        expect(Date.now() - started).toBeLessThan(200);
        expect(redis.command.mock.calls[0][1].timeoutMs).toBeLessThanOrEqual(30);
    });

    test.each([
        ['EDGE_ADMISSION_QUEUE_TIMEOUT', 429], ['unexpected_timeout_bug', 503]
    ])('classifies %s structurally rather than by timeout text', async (code, statusCode) => {
        const admission = { tryAcquire: jest.fn().mockRejectedValue(Object.assign(new Error('timeout redis'), { code })) };
        const service = new EdgeAuthService({ redis: new FakeRedis(), admission });
        await service.replacePolicies([activePolicy('maki_error', { edgeAdmissionMode: 'enforce', edgeAdmissionConcurrencyLimit: 1 })]);
        await expect(service.authorize({ headers: { 'x-edge-original-uri': '/v1/responses', authorization: 'Bearer maki_error' } })).resolves.toMatchObject({ allowed: false, statusCode });
        expect(service.metrics.failOpen).toBe(0);
    });

    test('fail-open leases release by stored ownership once, renew and expire', async () => {
        jest.useFakeTimers();
        const admission = { release: jest.fn().mockResolvedValue(false) };
        const service = new EdgeAuthService({ admission, leaseTtlMs: 1000 });
        try {
            await service.replacePolicies([activePolicy('maki_local', { edgeAdmissionConcurrencyLimit: 2 })]);
            const request = { headers: { 'x-edge-original-uri': '/v1/responses', authorization: 'Bearer maki_local' } };
            const first = await service.authorize(request);
            const second = await service.authorize(request);
            await expect(service.authorize(request)).resolves.toMatchObject({ allowed: false, reason: 'fail_open_concurrency_guard' });
            await expect(service.status('wrong', first.leaseId)).resolves.toMatchObject({ status: 'invalid' });
            await expect(service.release({ ...first, keyHash: 'wrong' })).resolves.toBe(false);
            await expect(service.release(first)).resolves.toBe(true);
            expect(admission.release).not.toHaveBeenCalled();
            await expect(service.release(first)).resolves.toEqual({ ok: true, alreadyFinalized: true });
            expect(service.metrics.releaseFailures).toBe(0);
            expect(service.getMetrics()).toMatchObject({ failOpenInFlight: 1, failOpenKeyCount: 1 });
            jest.advanceTimersByTime(800);
            await expect(service.renew(second)).resolves.toBe(true);
            jest.advanceTimersByTime(800);
            expect(service.getMetrics().failOpenInFlight).toBe(1);
            jest.advanceTimersByTime(1100);
            expect(service.getMetrics().failOpenInFlight).toBe(0);
        } finally { service.close(); jest.useRealTimers(); }
    });

    test('explicit fail-open cap never overrides unlimited canonical concurrency', async () => {
        const service = new EdgeAuthService({ failOpenMaxInFlight: 1 });
        await service.replacePolicies([activePolicy('maki_cap', { concurrencyLimit: 3, edgeAdmissionConcurrencyLimit: 0 })]);
        const request = { headers: { 'x-edge-original-uri': '/v1/responses', authorization: 'Bearer maki_cap' } };
        await expect(service.authorize(request)).resolves.toMatchObject({ allowed: true });
        await expect(service.authorize(request)).resolves.toMatchObject({ allowed: true, leaseMode: 'disabled' });
        service.close();
        const fallback = new EdgeAuthService();
        await fallback.replacePolicies([activePolicy('maki_cap', { concurrencyLimit: 3, edgeAdmissionConcurrencyLimit: 0 })]);
        for (let i = 0; i < 3; i++) await expect(fallback.authorize(request)).resolves.toMatchObject({ allowed: true });
        await expect(fallback.authorize(request)).resolves.toMatchObject({ allowed:true,leaseMode:'disabled' });
        expect(fallback.getMetrics().failOpenInFlight).toBe(0);
        fallback.close();
    });

    test('positive canonical fail-open limit honors override',async()=>{
        const service=new EdgeAuthService({failOpenMaxInFlight:1});
        await service.replacePolicies([activePolicy('maki_positive',{edgeAdmissionConcurrencyLimit:3,concurrencyLimit:0})]);
        const request={headers:{'x-edge-original-uri':'/v1/responses',authorization:'Bearer maki_positive'}};
        await expect(service.authorize(request)).resolves.toMatchObject({allowed:true,leaseMode:'fail-open'});
        await expect(service.authorize(request)).resolves.toMatchObject({allowed:false,reason:'fail_open_concurrency_guard'});
        service.close();
    });

    test('internal HTTP endpoints preserve await errors, real ok flags and structured status failures', async () => {
        const service = {
            status: jest.fn().mockRejectedValue(new Error('offline')),
            release: jest.fn().mockResolvedValue(false), renew: jest.fn().mockResolvedValue(false),
            awaitLease: jest.fn().mockRejectedValue(Object.assign(new Error('queue expired'), { code: 'EDGE_ADMISSION_QUEUE_TIMEOUT', status: 429 }))
        };
        const instance = createEdgeAuthServer({ service });
        await new Promise(resolve => instance.server.listen(0, '127.0.0.1', resolve));
        const call = (path, body) => new Promise((resolve, reject) => {
            const req = http.request({ host: '127.0.0.1', port: instance.server.address().port, path, method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json' } }, res => {
                let value = '';
                res.on('data', chunk => { value += chunk; });
                res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(value) }));
            });
            req.on('error', reject); req.end(body && JSON.stringify(body));
        });
        const lease = { keyHash: 'key', leaseId: 'lease', requestId: 'request' };
        try {
            await expect(call('/status?keyHash=key&leaseId=lease')).resolves.toMatchObject({ status: 503, body: { ok: false, error: 'edge_admission_unavailable' } });
            await expect(call('/release', lease)).resolves.toMatchObject({ status: 200, body: { ok: false } });
            service.release.mockResolvedValueOnce({ ok: true, alreadyFinalized: true });
            await expect(call('/release', lease)).resolves.toMatchObject({ status: 200, body: { ok: true, alreadyFinalized: true } });
            await expect(call('/renew', lease)).resolves.toMatchObject({ status: 200, body: { ok: false } });
            await expect(call('/await', {})).resolves.toMatchObject({ status: 403, body: { error: 'lease_invalid' } });
            await expect(call('/await', lease)).resolves.toMatchObject({ status: 429, headers: { 'retry-after': '1' }, body: { error: 'EDGE_ADMISSION_QUEUE_TIMEOUT' } });
            service.awaitLease.mockResolvedValueOnce({ ok: true, status: 'active', ...lease });
            await expect(call('/await', lease)).resolves.toMatchObject({ status: 200, body: { ok: true, status: 'active', ...lease } });
            service.awaitLease.mockRejectedValueOnce(Object.assign(new Error('offline'), { code: 'edge_admission_unavailable', status: 503 }));
            await expect(call('/await', lease)).resolves.toMatchObject({ status: 503, body: { error: 'edge_admission_unavailable' } });
        } finally { await instance.close(); }
    });

    test('HTTP await disconnect aborts the coordinator signal', async () => {
        let entered;
        const started = new Promise(resolve => { entered = resolve; });
        let aborted;
        const cancelled = new Promise(resolve => { aborted = resolve; });
        const service = { awaitLease: jest.fn((_lease, { signal }) => new Promise((_, reject) => {
            signal.addEventListener('abort', () => { aborted(); reject(Object.assign(new Error('cancelled'), { status: 499 })); }, { once: true });
            entered();
        })) };
        const instance = createEdgeAuthServer({ service });
        await new Promise(resolve => instance.server.listen(0, '127.0.0.1', resolve));
        try {
            const req = http.request({ host: '127.0.0.1', port: instance.server.address().port, path: '/await', method: 'POST' });
            req.on('error', () => {});
            req.end(JSON.stringify({ keyHash: 'key', leaseId: 'lease', requestId: 'request' }));
            await started;
            req.destroy();
            await cancelled;
        } finally { await instance.close(); }
    });

    test('policy normalizes the queue timeout cap at 300 seconds', async () => {
        const service = new EdgeAuthService();
        await service.replacePolicies([activePolicy('maki_timeout_cap', { edgeAdmissionQueueTimeoutMs: 999999 })]);
        expect(service.policies.get(hashKeyId('maki_timeout_cap')).edgeAdmissionQueueTimeoutMs).toBe(300000);
        service.close();
    });


    test.each([
        ['/v1/models', undefined, false], ['/v1/responses', 'GET', false],
        ['/v1/responses/', 'POST', true], ['/openai-codex-oauth/v1/responses?stream=true', undefined, true],
        ['/embedded/v1beta/models/foo:generateContent/suffix?key=maki_routes', 'POST', true],
        ['', undefined, false]
    ])('authorize route %s method %s only grants protected leases', async (uri, method, protectedRoute) => {
        const redis = new FakeRedis();
        const admission = { tryAcquire: jest.fn().mockResolvedValue({ leaseId: 'lease' }) };
        const service = new EdgeAuthService({ redis, admission });
        await service.replacePolicies([activePolicy('maki_routes', { edgeAdmissionMode: 'enforce', edgeAdmissionConcurrencyLimit: 1, rpmLimit: 1 })]);
        const request = { headers: { authorization: 'Bearer maki_routes', 'x-edge-original-uri': uri,
            ...(method ? { 'x-edge-original-method': method } : {}) } };
        try {
            await expect(service.authorize(request)).resolves.toMatchObject({ allowed: true, leaseMode: protectedRoute ? 'enforce' : 'disabled', leaseId: protectedRoute ? 'lease' : null });
            expect(admission.tryAcquire).toHaveBeenCalledTimes(protectedRoute ? 1 : 0);
            await expect(service.authorize(request)).resolves.toMatchObject({ statusCode: 429, reason: 'key_rate_exceeded' });
            await service.replacePolicies([activePolicy('maki_routes', { status: 'disabled' })]);
            await expect(service.authorize(request)).resolves.toMatchObject({ statusCode: 403, reason: 'disabled' });
        } finally { service.close(); }
    });

    test('unprotected fail-open requests consume no local concurrency leases', async () => {
        const service = new EdgeAuthService();
        await service.replacePolicies([activePolicy('maki_routes')]);
        try {
            const result = await service.authorize({ headers: { authorization: 'Bearer maki_routes', 'x-edge-original-uri': '/v1/models' } });
            expect(result).toMatchObject({ allowed: true, failOpen: true, leaseMode: 'disabled' });
            expect(result.leaseId).toBeUndefined();
            expect(service.getMetrics().failOpenInFlight).toBe(0);
        } finally { service.close(); }
    });

    test('one shared authorize deadline covers sequential Redis operations', async () => {
        const redis = new FakeRedis();
        const service = new EdgeAuthService({ redis, authorizeBudgetMs: 50 });
        await service.replacePolicies([activePolicy('maki_total_budget')]);
        const timeouts = [];
        const originalCommand = redis.command.bind(redis);
        const originalEval = redis.evalScript.bind(redis);
        const delay = () => new Promise(resolve => setTimeout(resolve, 25));
        redis.command = async (parts, options) => { timeouts.push(options.timeoutMs); await delay(); return originalCommand(parts); };
        redis.evalScript = async (...args) => { timeouts.push(args[4].timeoutMs); await delay(); return originalEval(...args); };
        const started = Date.now();
        await expect(service.authorize({ headers: { 'x-edge-original-uri': '/v1/responses', authorization: 'Bearer maki_total_budget' } })).resolves.toMatchObject({ failOpen: true });
        expect(Date.now() - started).toBeLessThan(150);
        expect(timeouts[1]).toBeLessThan(timeouts[0]);
        service.close();
    });

});
