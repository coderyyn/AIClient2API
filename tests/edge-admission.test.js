import { jest } from '@jest/globals';
import { getEventListeners } from 'node:events';
import { EdgeAdmissionCoordinator, EDGE_ADMISSION_NAMESPACE } from '../src/edge-auth/edge-admission.js';

describe('Edge Admission coordinator contract', () => {
    test('acquires, renews and atomically finalizes a lease with key-scoped request mappings', async () => {
        const redis = { evalScript: jest.fn().mockResolvedValueOnce(JSON.stringify({ acquired: true, leaseId: 'lease-a' })).mockResolvedValue(1) };
        const coordinator = new EdgeAdmissionCoordinator({ redis });
        const lease = await coordinator.tryAcquire('key-a', { edgeAdmissionConcurrencyLimit: 2 }, 'request-a', { timeoutMs: 17, rpmBucketKey: 'rpm-a' });
        expect(lease).toMatchObject({ acquired: true, keyHash: 'key-a' });
        await expect(lease.renew()).resolves.toBe(true);
        await expect(lease.release()).resolves.toBe(true);
        expect(redis.evalScript.mock.calls.map(call => call[0])).toEqual(['edge-admission-acquire-v2', 'edge-admission-renew-v2', 'edge-admission-finalize-v2']);
        expect(redis.evalScript.mock.calls[0][2][3]).toBe(`${EDGE_ADMISSION_NAMESPACE}:request:key-a:request-a`);
        expect(redis.evalScript.mock.calls[0][4]).toEqual({ timeoutMs: 17 });
        expect(redis.evalScript.mock.calls[0][3][9]).toBe('rpm-a');
    });

    test('returns queued after a single attempt and clamps the timeout', async () => {
        const coordinator = new EdgeAdmissionCoordinator({ redis: {} });
        coordinator._eval = jest.fn().mockResolvedValue({ queued: true, leaseId: 'lease-q' });
        const before = Date.now();
        await expect(coordinator.tryAcquire('key-q', { edgeAdmissionQueueTimeoutMs: 900000 }, 'request-q')).resolves.toMatchObject({ queued: true });
        expect(coordinator._eval).toHaveBeenCalledTimes(1);
        expect(coordinator._eval.mock.calls[0][3][6] - before).toBeLessThanOrEqual(300010);
        expect(coordinator.metrics.queued).toBe(1);
    });

    test('exposes the namespace and rejects a full queue', async () => {
        expect(EDGE_ADMISSION_NAMESPACE).toBe('aiclient2api:edge-admission:v1');
        const coordinator = new EdgeAdmissionCoordinator({ redis: {} });
        coordinator._eval = jest.fn().mockResolvedValue({ reason: 'queue_full' });
        await expect(coordinator.tryAcquire('key-full')).rejects.toMatchObject({ code: 'EDGE_ADMISSION_CAPACITY_EXHAUSTED', status: 429 });
    });

    test('await reads current limits each tick and removes sleep abort listeners', async () => {
        const coordinator = new EdgeAdmissionCoordinator({ redis: {}, pollMs: 10 });
        const controller = new AbortController();
        const policy = jest.fn().mockReturnValueOnce({ edgeAdmissionConcurrencyLimit: 1 }).mockReturnValue({ edgeAdmissionConcurrencyLimit: 3 });
        coordinator._eval = jest.fn().mockResolvedValueOnce({ status: 'waiting' }).mockResolvedValue({ status: 'active', promoted: 1 });
        await expect(coordinator.awaitLease('key', 'lease', 'request', policy, { signal: controller.signal })).resolves.toMatchObject({ ok: true, status: 'active' });
        expect(coordinator._eval.mock.calls.map(call => call[3][5])).toEqual([1, 3]);
        expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
        expect(coordinator.metrics.promoted).toBe(1);
    });

    test.each([
        [{ status: 'timeout' }, 'EDGE_ADMISSION_QUEUE_TIMEOUT', 429, 2],
        [{ status: 'invalid' }, 'lease_invalid', 403, 1]
    ])('await handles %j without fail-open', async (state, code, status, calls) => {
        const coordinator = new EdgeAdmissionCoordinator({ redis: {} });
        coordinator._eval = jest.fn().mockResolvedValueOnce(state).mockResolvedValue(1);
        await expect(coordinator.awaitLease('key', 'lease', 'request', {})).rejects.toMatchObject({ code, status });
        expect(coordinator._eval).toHaveBeenCalledTimes(calls);
    });

    test('await Redis failure is unavailable and attempts cleanup', async () => {
        const coordinator = new EdgeAdmissionCoordinator({ redis: {} });
        coordinator._eval = jest.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(1);
        const log = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            await expect(coordinator.awaitLease('key', 'lease', 'request', {})).rejects.toMatchObject({ code: 'edge_admission_unavailable', status: 503 });
            expect(coordinator.metrics.awaitUnavailable).toBe(1);
            expect(coordinator._eval.mock.calls[1][3][3]).toBe('1');
        } finally { log.mockRestore(); }
    });

    test('abort after promotion finalizes with a refund', async () => {
        const coordinator = new EdgeAdmissionCoordinator({ redis: {} });
        const controller = new AbortController();
        coordinator._eval = jest.fn().mockImplementationOnce(async () => { controller.abort(); return { status: 'active' }; }).mockResolvedValue(1);
        await expect(coordinator.awaitLease('key', 'lease', 'request', {}, { signal: controller.signal })).rejects.toMatchObject({ code: 'EDGE_ADMISSION_CANCELLED', status: 499 });
        expect(coordinator._eval.mock.calls[1][3]).toEqual(['lease', 'key', 'request', '1']);
        expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    });
    test('acquire passes claim grace and records reaped leases even on capacity rejection', async () => {
        const coordinator = new EdgeAdmissionCoordinator({ redis: {}, claimGraceMs: 250 });
        coordinator._eval = jest.fn().mockResolvedValue({ reason: 'queue_full', unclaimedReaped: 2 });
        await expect(coordinator.tryAcquire('key')).rejects.toMatchObject({ status: 429 });
        expect(coordinator._eval.mock.calls[0][2][5]).toBe(`${EDGE_ADMISSION_NAMESPACE}:key:unclaimed`);
        expect(coordinator._eval.mock.calls[0][3][12]).toBe(250);
        expect(coordinator.metrics.unclaimedReaped).toBe(2);
    });

    test.each([undefined, { status: 'disabled' }, { status: 'revoked' }, { status: 'expired' }])('await never treats a missing or disabled policy as unlimited: %j', async policy => {
        const coordinator = new EdgeAdmissionCoordinator({ redis: {} });
        coordinator._eval = jest.fn().mockImplementation(async (_name, _script, _keys, args) => ({ status: args[7], unclaimedReaped: 1 }));
        await expect(coordinator.awaitLease('key', 'lease', 'request', () => policy)).rejects.toMatchObject({ status: 403, code: policy?.status || 'policy_missing' });
        expect(coordinator.metrics.awaitUnavailable).toBe(0);
        expect(coordinator.metrics.unclaimedReaped).toBe(1);
        expect(coordinator._eval).toHaveBeenCalledTimes(1);
    });

    test('status passes request ownership to atomic claim and finalize reports replay', async () => {
        const redis = { evalScript: jest.fn().mockResolvedValueOnce(JSON.stringify({ status: 'active', keyHash: 'key', requestId: 'request' })).mockResolvedValue(2) };
        const coordinator = new EdgeAdmissionCoordinator({ redis });
        await expect(coordinator.status('key', 'lease', 'request')).resolves.toMatchObject({ status: 'active' });
        expect(redis.evalScript.mock.calls[0][0]).toBe('edge-admission-status-v2');
        expect(redis.evalScript.mock.calls[0][3].slice(0, 3)).toEqual(['lease', 'key', 'request']);
        await expect(coordinator.release('key', 'lease', 'request')).resolves.toEqual({ ok: true, alreadyFinalized: true });
    });

});
