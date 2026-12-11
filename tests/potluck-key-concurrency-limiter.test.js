import { jest } from '@jest/globals';
import {
    PotluckKeyConcurrencyLimiter,
    createKeyConcurrencyError
} from '../src/plugins/api-potluck/key-concurrency-limiter.js';

describe('PotluckKeyConcurrencyLimiter', () => {
    test('queues until a key slot is released, then admits the oldest waiter', async () => {
        const limiter = new PotluckKeyConcurrencyLimiter();
        const first = await limiter.acquire('batch', { maxConcurrency: 1, queueLimit: 1, queueTimeoutMs: 1000 });
        let admitted = false;
        const second = limiter.acquire('batch', { maxConcurrency: 1, queueLimit: 1, queueTimeoutMs: 1000 })
            .then(lease => { admitted = true; return lease; });

        await Promise.resolve();
        expect(admitted).toBe(false);
        await first.release();
        const secondLease = await second;
        expect(admitted).toBe(true);
        await secondLease.release();
    });

    test('rejects when the bounded queue is full with a diagnosable 429', async () => {
        const limiter = new PotluckKeyConcurrencyLimiter();
        const first = await limiter.acquire('batch', { maxConcurrency: 1, queueLimit: 1, queueTimeoutMs: 1000 });
        const waiting = limiter.acquire('batch', { maxConcurrency: 1, queueLimit: 1, queueTimeoutMs: 1000 });
        await expect(limiter.acquire('batch', { maxConcurrency: 1, queueLimit: 1, queueTimeoutMs: 1000 }))
            .rejects.toMatchObject({ status: 429, code: 'POTLUCK_KEY_CONCURRENCY_LIMIT', details: { reason: 'key_capacity_exhausted' } });
        await first.release();
        await (await waiting).release();
    });

    test('ignores obsolete shadow mode and enforces positive concurrency', async () => {
        const onEvent = jest.fn();
        const limiter = new PotluckKeyConcurrencyLimiter({ onEvent });
        const first = await limiter.acquire('batch', { maxConcurrency: 1, queueLimit: 0, mode: 'enforce' });
        await expect(limiter.acquire('batch', { maxConcurrency: 1, queueLimit: 0, mode: 'shadow' })).rejects.toMatchObject({status:429});
        expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ event: 'key_capacity_exhausted', keyId: 'batch' }));
        await first.release();
    });

    test('uses coordination reservations to enforce queueLimit across workers', async () => {
        let active = 0;
        const reservations = new Set();
        const coordination = {
            async acquirePotluckKeyLease() {
                if (active >= 1) return { acquired: false, active };
                active += 1;
                const leaseId = `lease-${active}`;
                return { acquired: true, leaseId, release: async () => { active = Math.max(0, active - 1); } };
            },
            async reservePotluckKeyQueue(_keyId, { queueLimit }) {
                if (reservations.size >= queueLimit) return { reserved: false, waiting: reservations.size };
                const reservationId = `reservation-${reservations.size + 1}`;
                reservations.add(reservationId);
                return { reserved: true, reservationId };
            },
            async releasePotluckKeyQueueReservation(reservation) {
                reservations.delete(reservation.reservationId);
                return true;
            }
        };
        const firstWorker = new PotluckKeyConcurrencyLimiter();
        const secondWorker = new PotluckKeyConcurrencyLimiter();
        const first = await firstWorker.acquire('shared', { maxConcurrency: 1, queueLimit: 1, coordination });
        const waiting = secondWorker.acquire('shared', { maxConcurrency: 1, queueLimit: 1, queueTimeoutMs: 1000, coordination });
        await expect(firstWorker.acquire('shared', { maxConcurrency: 1, queueLimit: 1, coordination }))
            .rejects.toMatchObject({ details: { reason: 'key_capacity_exhausted' } });
        await first.release();
        await (await waiting).release();
        expect(reservations.size).toBe(0);
    });

    test('releases a distributed reservation when a waiter is cancelled', async () => {
        const reservations = new Set();
        const coordination = {
            async acquirePotluckKeyLease() { return { acquired: false, active: 1 }; },
            async reservePotluckKeyQueue() {
                const reservationId = 'cancelled';
                reservations.add(reservationId);
                return { reserved: true, reservationId };
            },
            async releasePotluckKeyQueueReservation(reservation) {
                reservations.delete(reservation.reservationId);
                return true;
            }
        };
        const controller = new AbortController();
        const pending = new PotluckKeyConcurrencyLimiter().acquire('shared', {
            maxConcurrency: 1,
            queueLimit: 1,
            queueTimeoutMs: 1000,
            coordination,
            signal: controller.signal
        });
        await Promise.resolve();
        controller.abort();
        await expect(pending).rejects.toMatchObject({ status: 499, code: 'REQUEST_ABORTED', details: { reason: 'request_aborted' } });
        expect(reservations.size).toBe(0);
    });

    test('backs off distributed queue polling instead of hammering Redis every 50ms', async () => {
        jest.useFakeTimers();
        let attempts = 0;
        const coordination = {
            async acquirePotluckKeyLease() {
                attempts += 1;
                if (attempts < 4) return { acquired: false, active: 30 };
                return { acquired: true, release: async () => true };
            },
            async reservePotluckKeyQueue() {
                return { reserved: true, reservationId: 'backoff-test' };
            },
            async releasePotluckKeyQueueReservation() {
                return true;
            }
        };

        try {
            const pending = new PotluckKeyConcurrencyLimiter().acquire('batch', {
                maxConcurrency: 30,
                queueLimit: 100,
                queueTimeoutMs: 5_000,
                coordination
            });
            await jest.advanceTimersByTimeAsync(0);
            expect(attempts).toBe(2);

            await jest.advanceTimersByTimeAsync(99);
            expect(attempts).toBe(2);
            await jest.advanceTimersByTimeAsync(1);
            expect(attempts).toBe(3);

            await jest.advanceTimersByTimeAsync(199);
            expect(attempts).toBe(3);
            await jest.advanceTimersByTimeAsync(1);
            expect(attempts).toBe(4);
            await (await pending).release();
        } finally {
            jest.useRealTimers();
        }
    });

    test('uses one distributed poller per key for multiple queued waiters', async () => {
        jest.useFakeTimers();
        let attempts = 0;
        const coordination = {
            async acquirePotluckKeyLease() {
                if (attempts++ === 0) return { acquired: true, release: async () => true };
                return { acquired: false, active: 1 };
            },
            async reservePotluckKeyQueue() {
                return { reserved: true, reservationId: `reservation-${attempts}` };
            },
            async acquirePotluckKeyLeaseFromQueue() {
                attempts += 1;
                return { acquired: false, active: 1 };
            },
            async releasePotluckKeyQueueReservation() {
                return true;
            }
        };

        try {
            const limiter = new PotluckKeyConcurrencyLimiter();
            const first = await limiter.acquire('shared', { maxConcurrency: 1, queueLimit: 3, queueTimeoutMs: 5_000, coordination });
            const waiters = [1, 2, 3].map(() => limiter.acquire('shared', {
                maxConcurrency: 1,
                queueLimit: 3,
                queueTimeoutMs: 5_000,
                coordination
            }).catch(error => error));

            await jest.advanceTimersByTimeAsync(0);
            const attemptsAfterEnqueue = attempts;
            await jest.advanceTimersByTimeAsync(100);
            expect(attempts - attemptsAfterEnqueue).toBe(1);

            await first.release();
            await jest.advanceTimersByTimeAsync(5_000);
            for (const waiter of waiters) await expect(waiter).resolves.toMatchObject({ status: 429 });
        } finally {
            jest.useRealTimers();
        }
    });
});

test('createKeyConcurrencyError returns a stable 429 contract', () => {
    expect(createKeyConcurrencyError('batch', 'key_queue_timeout')).toMatchObject({
        status: 429,
        code: 'POTLUCK_KEY_CONCURRENCY_LIMIT',
        details: { keyId: 'batch', reason: 'key_queue_timeout' }
    });
});


test('reports only actual local queue intervals; direct leases report zero',async()=>{
    let now=1000;
    const limiter=new PotluckKeyConcurrencyLimiter({now:()=>now});
    const first=await limiter.acquire('timing',{maxConcurrency:1,queueLimit:1});
    expect(first.waitedMs).toBe(0);
    const waiting=limiter.acquire('timing',{maxConcurrency:1,queueLimit:1});
    now=1123;await first.release();
    const second=await waiting;expect(second.waitedMs).toBe(123);await second.release();
});

test('concurrency 20 with queue zero rejects request 21 immediately',async()=>{
    const limiter=new PotluckKeyConcurrencyLimiter();
    const leases=await Promise.all(Array.from({length:20},()=>limiter.acquire('twenty',{maxConcurrency:20,queueLimit:0})));
    await expect(limiter.acquire('twenty',{maxConcurrency:20,queueLimit:0})).rejects.toMatchObject({status:429,details:{reason:'key_capacity_exhausted',waitedMs:0}});
    await Promise.all(leases.map(lease=>lease.release()));
});
