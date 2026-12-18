import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RuntimeHookStream } from '../src/runtime/runtime-hook-stream.js';
import { RedisRespClient } from '../src/runtime/redis-resp-client.js';
import { RuntimeHookBridge } from '../src/runtime/runtime-hook-bridge.js';
import { drainRuntimeHookTransport } from '../src/runtime/runtime-hook-shutdown.js';

const event = (eventId, bytes = 0) => ({ eventId, args: [{ sample: 'x'.repeat(bytes) }] });
function gate() {
    let release;
    const wait = new Promise(resolve => { release = resolve; });
    return { wait, release };
}

describe('producer spool and live XADD interleavings', () => {
    let dir, redis, stream, sent, offline, nextId, batches;
    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-races-'));
        sent = []; batches = []; offline = false; nextId = 0;
        // Use the real RESP pipeline's promise semantics without a socket.
        redis = new RedisRespClient();
        redis.command = jest.fn(async parts => {
            if (parts[0] === 'INFO') return 'used_memory:1\nmaxmemory:1000';
            if (offline) throw new Error('disconnected');
            sent.push(parts[4]);
            return `${++nextId}-0`;
        });
        const pipeline = redis.commandPipeline.bind(redis);
        redis.commandPipeline = (...args) => {
            batches.push(args[0].map(parts => Buffer.byteLength(parts.at(-1))));
            return pipeline(...args);
        };
        stream = new RuntimeHookStream({ redis, spoolDir: dir });
    });
    afterEach(() => {
        jest.restoreAllMocks();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    test.each([false,true])('persistent cleanup trouble does not block a different event (restart=%s)', async restart => {
        const bridge = new RuntimeHookBridge({ durableTransport: stream });
        const ctx = {requestId:'committed'};
        await bridge.handle('onRequestCompleted', ctx);
        const [id] = sent;
        const [name] = stream.spoolEntries.keys();
        const originalBytes = stream.snapshot().spoolBytes;
        const failure = Object.assign(new Error('file busy'), {code:'EBUSY'});
        const sync = fs.rmSync;
        if (restart) {
            jest.spyOn(fs, 'rmSync').mockImplementation((file,options)=>{
                if (path.basename(file)===name) throw failure;
                return sync(file,options);
            });
            stream = new RuntimeHookStream({redis, spoolDir:dir});
        }
        const current = restart ? new RuntimeHookBridge({durableTransport:stream}) : bridge;
        const remove = stream._removeSpoolEntry.bind(stream);
        const unlink = jest.spyOn(stream, '_removeSpoolEntry').mockImplementation(file=>{
            if (file===name) return Promise.reject(failure);
            return remove(file);
        });
        await expect(current.ack(id)).rejects.toThrow('file busy');
        expect(fs.existsSync(path.join(dir,name))).toBe(true);
        expect(stream.snapshot()).toMatchObject({spooled:1,spoolBytes:originalBytes});
        await expect(current.handle('onRequestCompleted', ctx)).rejects.toThrow('file busy');
        expect(sent).toEqual([id]);
        offline = true;
        await stream.publish(event('other'));
        offline = false;
        expect(await stream.flushSpool()).toBe(1);
        expect(sent).toEqual([id,'other']);
        await stream.acknowledge('other');
        await expect(drainRuntimeHookTransport({bridge:current,bridgeTimeoutMs:40}))
            .rejects.toMatchObject({code:'RUNTIME_HOOK_DRAIN_TIMEOUT',result:{pending:0,spooled:1}});
        expect(sent).toEqual([id,'other']);
        unlink.mockRestore();
        expect(await stream.flushSpool()).toBe(0);
        await expect(current.drain({timeoutMs:40})).resolves.toMatchObject({drained:true});
        expect(stream.snapshot()).toMatchObject({spooled:0,spoolBytes:0});
        expect(fs.existsSync(path.join(dir,name))).toBe(false);
    });

    test('a retired stream ID cannot create a new bridge waiter without a new publication', async () => {
        const context = {requestId:'previous-worker'};
        await new RuntimeHookBridge({durableTransport:stream}).handle('onRequestCompleted',context);
        const [id] = sent;
        const [name] = stream.spoolEntries.keys();
        const sync = fs.rmSync;
        jest.spyOn(fs,'rmSync').mockImplementation((file,options)=>{
            if (path.basename(file)===name) throw new Error('busy');
            return sync(file,options);
        });
        const next = new RuntimeHookStream({redis,spoolDir:dir});
        const bridge = new RuntimeHookBridge({durableTransport:next});
        const failing = jest.spyOn(next,'_removeSpoolEntry').mockRejectedValue(new Error('busy'));
        await expect(bridge.handle('onRequestCompleted',context)).rejects.toThrow('busy');
        expect(bridge.snapshot()).toMatchObject({pending:0,spooled:1});
        expect(sent).toEqual([id]);
        failing.mockRestore();
        await bridge.handle('onRequestCompleted',context);
        expect(sent).toEqual([id,id]);
        expect(bridge.snapshot()).toMatchObject({pending:1,spooled:1});
        await bridge.ack(id);
        expect(bridge.snapshot()).toMatchObject({pending:0,spooled:0});
    });

    test('a fully acknowledged replay batch does not postpone the following batch', async () => {
        offline = true;
        await stream.publishBatch([event('first',550000),event('next',550000)]);
        offline = false;
        const prepared = gate(),resume = gate();
        const prepare = stream._preparePublication.bind(stream);
        jest.spyOn(stream,'_preparePublication').mockImplementationOnce(async (...args)=>{
            await prepare(...args);
            prepared.release(); await resume.wait;
        });
        const flush = stream.flushSpool();
        await prepared.wait;
        await stream.acknowledge('first');
        resume.release();
        expect(await flush).toBe(1);
        expect(sent).toEqual(['next']);
        await stream.acknowledge('next');
        expect(stream.snapshot().spooled).toBe(0);
    });

    test.each(['same-tick', 'during-unlink', 'multiple', 'cleanup-failed', 'lost-reply'])(
        'a completed XADD keeps its ACK through WAL cleanup and a duplicate (%s)', async phase => {
            const context = { requestId: 'ack-after-publication' };
            const bridge = new RuntimeHookBridge({ durableTransport: stream });
            if (phase === 'lost-reply') {
                const send = redis.commandPipeline;
                jest.spyOn(redis, 'commandPipeline').mockImplementationOnce(async (...args) => {
                    await send(...args);
                    return [new Error('synthetic lost reply')];
                });
            }
            const publish = () => bridge.handle('onRequestCompleted', context);
            await publish();
            expect(sent).toHaveLength(1);
            expect(stream.publications.size).toBe(0);
            const ack = () => bridge.ack(sent[0]);
            const entered = gate(), resume = gate();
            if (phase === 'during-unlink' || phase === 'multiple') {
                const remove = stream._removeSpoolEntry.bind(stream);
                jest.spyOn(stream, '_removeSpoolEntry').mockImplementationOnce(async name => {
                    entered.release();
                    await resume.wait;
                    return remove(name);
                });
            }
            if (phase === 'cleanup-failed') {
                jest.spyOn(stream, '_removeSpoolEntry').mockRejectedValueOnce(new Error('unlink failed'));
                await expect(ack()).rejects.toThrow('unlink failed');
                await publish();
            } else {
                const pending = [ack()];
                if (phase === 'during-unlink' || phase === 'multiple') await entered.wait;
                pending.push(publish());
                if (phase === 'multiple') pending.push(ack(), publish(), publish());
                resume.release();
                await Promise.all(pending);
            }
            expect(sent).toHaveLength(1);
            await expect(drainRuntimeHookTransport({ bridge, bridgeTimeoutMs: 40 }))
                .resolves.toEqual({ usageEventStoreSnapshot: null });
            expect(bridge.snapshot()).toMatchObject({ pending: 0, spooled: 0 });
            expect(stream.publications.size).toBe(0);
            expect(stream.spoolEntries.size).toBe(0);
            // A completed cleanup must not create a permanent in-memory receipt.
            await publish();
            expect(sent).toHaveLength(2);
            expect(bridge.snapshot()).toMatchObject({ pending: 1, spooled: 1 });
            await ack();
        });

    test.each([false, true])('flush retries failed ACK cleanup without resending (missing marker=%s)', async lost => {
        const bridge = new RuntimeHookBridge({ durableTransport: stream });
        if (lost) jest.spyOn(stream, '_markPublished').mockRejectedValueOnce(new Error('marker lost'));
        await bridge.handle('onRequestCompleted', { requestId: 'receipt-first' });
        jest.spyOn(stream, '_removeSpoolEntry').mockRejectedValueOnce(new Error('unlink failed'));
        await expect(bridge.ack(sent[0])).rejects.toThrow('unlink failed');
        expect(stream.snapshot().spooled).toBe(1);
        expect(await stream.flushSpool()).toBe(0);
        expect(sent).toHaveLength(1);
        expect(bridge.snapshot()).toMatchObject({ pending: 0, spooled: 0 });
    });

    test('a late ACK for a recovered WAL row is visible before the first duplicate publish', async () => {
        const context = {requestId:'recovered-ack'};
        const original = new RuntimeHookBridge({durableTransport:stream});
        jest.spyOn(stream, '_markPublished').mockRejectedValueOnce(new Error('marker lost'));
        await original.handle('onRequestCompleted', context);
        expect(sent).toHaveLength(1);
        const recovered = new RuntimeHookStream({redis, spoolDir:dir});
        const bridge = new RuntimeHookBridge({durableTransport:recovered});
        await Promise.all([bridge.ack(sent[0]), bridge.handle('onRequestCompleted', context)]);
        expect(sent).toHaveLength(1);
        expect(bridge.snapshot()).toMatchObject({pending:0, spooled:0});
    });

    test('an ACK with failed cleanup cancels the next batch of an already-running replay', async () => {
        offline = true;
        await stream.publishBatch([event('first', 550000), event('next', 550000)]);
        offline = false;
        const entered = gate(), resume = gate();
        const send = redis.commandPipeline;
        jest.spyOn(redis, 'commandPipeline').mockImplementationOnce(async (...args) => {
            entered.release(); await resume.wait;
            return send(...args);
        });
        const replay = stream.flushSpool();
        await entered.wait;
        jest.spyOn(stream, '_removeSpoolEntry').mockRejectedValueOnce(new Error('unlink failed'));
        await expect(stream.acknowledge('next')).rejects.toThrow('unlink failed');
        resume.release();
        expect(await replay).toBe(1);
        expect(sent).toEqual(['first']);
        await stream.acknowledge('first');
        expect(await stream.flushSpool()).toBe(0);
        expect(stream.snapshot().spooled).toBe(0);
    });

    test.each([false, true])('ACK before a shared XADD settles drains duplicate bridge callers (lost reply=%s)', async lostReply => {
        const entered = gate(), resume = gate();
        const pipeline = redis.commandPipeline;
        jest.spyOn(redis, 'commandPipeline').mockImplementationOnce(async (...args) => {
            const replies = await pipeline(...args);
            entered.release();
            await resume.wait;
            return lostReply ? [new Error('socket closed after XADD')] : replies;
        });
        const bridge = new RuntimeHookBridge({ durableTransport: stream });
        const context = { requestId: 'ack-during-shared-publish' };
        const first = bridge.handle('onRequestCompleted', context);
        await entered.wait;
        const [eventId] = sent;
        await bridge.ack(eventId);
        const duplicate = bridge.handle('onRequestCompleted', context);
        resume.release();
        await Promise.all([first, duplicate]);
        expect(sent).toEqual([eventId]);
        await expect(drainRuntimeHookTransport({ bridge, bridgeTimeoutMs: 40 }))
            .resolves.toEqual({ usageEventStoreSnapshot: null });
        expect(bridge.snapshot()).toMatchObject({ pending: 0, spooled: 0 });
        expect(stream.publications.size).toBe(0);
    });

    test.each([false, true])('a shared publish without a control ACK stays pending (lost reply=%s)', async lostReply => {
        const entered = gate(), resume = gate();
        const pipeline = redis.commandPipeline;
        jest.spyOn(redis, 'commandPipeline').mockImplementationOnce(async (...args) => {
            const replies = await pipeline(...args);
            entered.release(); await resume.wait;
            return lostReply ? [new Error('socket closed after XADD')] : replies;
        });
        const bridge = new RuntimeHookBridge({ durableTransport: stream });
        const context = { requestId: 'no-control-ack' };
        const first = bridge.handle('onRequestCompleted', context);
        await entered.wait;
        const duplicate = bridge.handle('onRequestCompleted', context);
        resume.release();
        await Promise.all([first, duplicate]);
        expect(sent).toHaveLength(1);
        expect(bridge.snapshot()).toMatchObject({ pending: 1, spooled: 1 });
        await expect(drainRuntimeHookTransport({ bridge, bridgeTimeoutMs: 40 }))
            .rejects.toMatchObject({ code: 'RUNTIME_HOOK_DRAIN_TIMEOUT', result: { pending: 1 } });
        // A lost XADD reply can replay, but must not stand in for a control ACK.
        expect(sent).toHaveLength(lostReply ? 2 : 1);
        await bridge.ack(sent[0]);
        expect(await bridge.drain({ timeoutMs: 40 })).toMatchObject({ drained: true });
    });

    test.each([false, true])('ACK before the WAL marker settles survives duplicates (marker failure=%s)', async markerFailure => {
        const entered = gate(), resume = gate();
        const mark = stream._markPublished.bind(stream);
        jest.spyOn(stream, '_markPublished').mockImplementationOnce(async (...args) => {
            entered.release(); await resume.wait;
            if (markerFailure) throw new Error('single marker IO failure');
            return mark(...args);
        });
        const bridge = new RuntimeHookBridge({ durableTransport: stream });
        const context = { requestId: 'ack-before-marker' };
        const first = bridge.handle('onRequestCompleted', context);
        await entered.wait;
        await bridge.ack(sent[0]);
        const duplicate = bridge.handle('onRequestCompleted', context);
        resume.release();
        await Promise.all([first, duplicate]);
        expect(bridge.snapshot()).toMatchObject({ pending: 0, spooled: 0 });
        expect(sent).toHaveLength(1);
        expect(await bridge.drain({ timeoutMs: 40 })).toMatchObject({ drained: true });
    });

    test('one asynchronous ACK cleanup failure is retried by the real receipt, without another XADD', async () => {
        const entered = gate(), resume = gate();
        const pipeline = redis.commandPipeline;
        jest.spyOn(redis, 'commandPipeline').mockImplementationOnce(async (...args) => {
            const replies = await pipeline(...args);
            entered.release(); await resume.wait;
            return replies;
        });
        const bridge = new RuntimeHookBridge({ durableTransport: stream });
        const context = { requestId: 'ack-cleanup-retry' };
        const first = bridge.handle('onRequestCompleted', context);
        await entered.wait;
        jest.spyOn(stream, '_removeSpoolEntry').mockRejectedValueOnce(new Error('single unlink IO failure'));
        await expect(bridge.ack(sent[0])).rejects.toThrow('single unlink IO failure');
        expect(stream.snapshot().spooled).toBe(1);
        const duplicate = bridge.handle('onRequestCompleted', context);
        resume.release();
        await Promise.all([first, duplicate]);
        expect(sent).toHaveLength(1);
        expect(bridge.snapshot()).toMatchObject({ pending: 0, spooled: 0 });
        expect(stream.publications.size).toBe(0);
    });

    test('a reentrant control ACK and duplicate publish share a bounded reservation', async () => {
        let bridge, duplicate;
        const context = { requestId: 'reentrant-ack' };
        const pipeline = redis.commandPipeline;
        jest.spyOn(redis, 'commandPipeline').mockImplementationOnce(async (...args) => {
            const replies = await pipeline(...args);
            await bridge.ack(sent[0]);
            duplicate = bridge.handle('onRequestCompleted', context);
            return replies;
        });
        bridge = new RuntimeHookBridge({ durableTransport: stream });
        await bridge.handle('onRequestCompleted', context);
        await duplicate;
        expect(bridge.snapshot()).toMatchObject({ pending: 0, spooled: 0 });
        expect(sent).toHaveLength(1);
        expect(stream.publications.size).toBe(0);
        for (let i = 0; i < 50; i++) await bridge.ack(sent[0]);
        expect(stream.publications.size).toBe(0);
        // No permanent ACK cache: a later reservation requires its own ACK.
        await bridge.handle('onRequestCompleted', context);
        expect(sent).toHaveLength(2);
        expect(bridge.snapshot()).toMatchObject({ pending: 1, spooled: 1 });
        await bridge.ack(sent[0]);
        expect(bridge.snapshot()).toMatchObject({ pending: 0, spooled: 0 });
    });

    test('an ACK for another worker cannot confirm the same request on this worker', async () => {
        const previousWorker = process.env.RUNTIME_WORKER_ID;
        const other = new RuntimeHookStream({ redis, spoolDir: path.join(dir, 'worker-b'), workerId: 'worker-b' });
        const first = new RuntimeHookBridge({ durableTransport: stream });
        const second = new RuntimeHookBridge({ durableTransport: other });
        try {
            process.env.RUNTIME_WORKER_ID = 'worker-a';
            await first.handle('onRequestCompleted', { requestId: 'same-request' });
            process.env.RUNTIME_WORKER_ID = 'worker-b';
            await second.handle('onRequestCompleted', { requestId: 'same-request' });
            expect(sent[0]).not.toBe(sent[1]);
            await second.ack(sent[0]);
            expect(second.snapshot()).toMatchObject({ pending: 1, spooled: 1 });
            expect(first.snapshot()).toMatchObject({ pending: 1, spooled: 1 });
            await first.ack(sent[0]);
            await second.ack(sent[1]);
            expect(first.snapshot()).toMatchObject({ pending: 0, spooled: 0 });
            expect(second.snapshot()).toMatchObject({ pending: 0, spooled: 0 });
        } finally {
            if (previousWorker === undefined) delete process.env.RUNTIME_WORKER_ID;
            else process.env.RUNTIME_WORKER_ID = previousWorker;
        }
    });

    test.each(['before reply', 'before WAL marker'])('a retry cannot duplicate a live event %s', async phase => {
        const entered = gate(), resume = gate();
        const target = phase === 'before reply' ? redis : stream;
        const key = phase === 'before reply' ? 'commandPipeline' : '_markPublished';
        const original = target[key].bind(target);
        jest.spyOn(target, key).mockImplementationOnce(async (...args) => {
            entered.release();
            await resume.wait;
            return original(...args);
        });
        const live = stream.publish(event('busy'));
        await entered.wait;
        const replayed = await stream.flushSpool();
        resume.release();
        await live;
        expect({ replayed, sent }).toEqual({ replayed: 0, sent: ['busy'] });
    });

    test('two retry timers share a pass, duplicate callers share the result, unrelated live work proceeds', async () => {
        offline = true;
        await stream.publish(event('old'));
        offline = false;
        const entered = gate(), resume = gate();
        const pipeline = redis.commandPipeline;
        jest.spyOn(redis, 'commandPipeline').mockImplementationOnce(async (...args) => {
            entered.release(); await resume.wait;
            return pipeline(...args);
        });
        const first = stream.flushSpool();
        await entered.wait;
        const second = stream.flushSpool();
        const same = stream.publish(event('old'));
        const other = await stream.publish(event('new'));
        resume.release();
        expect(await Promise.all([first, second])).toEqual([1, 1]);
        expect(await same).toMatchObject({ spooled: false, streamId: '2-0' });
        expect(other.streamId).toBe('1-0');
        expect(sent).toEqual(['new', 'old']);
    });

    test('an ACK during the Redis memory check invalidates the prepared replay', async () => {
        offline = true;
        await stream.publish(event('acked'));
        offline = false;
        const entered = gate(), resume = gate();
        jest.spyOn(stream, '_getRedisMemorySnapshot').mockImplementationOnce(async () => {
            entered.release(); await resume.wait;
            return { critical: false };
        });
        const pending = stream.flushSpool();
        await entered.wait;
        await stream.acknowledge('acked');
        resume.release();
        expect(await pending).toBe(0);
        expect(sent).toEqual([]);
        expect(stream.snapshot().spooled).toBe(0);
    });

    test('one failing command cannot discard the successful sibling or release a slow one early', async () => {
        const entered = gate(), resume = gate();
        const command = redis.command.getMockImplementation();
        let held = false;
        redis.command.mockImplementation(async parts => {
            if (parts[4] === 'bad') throw new Error('OOM');
            if (parts[4] === 'slow' && !held) { held = true; entered.release(); await resume.wait; }
            return command(parts);
        });
        const live = stream.publishBatch(['ok', 'bad', 'slow', 'ok'].map(id => event(id)));
        await entered.wait;
        const count = await stream.flushSpool();
        resume.release();
        const results = await live;
        expect(count).toBe(0);
        expect(results.map(r => r.spooled)).toEqual([false, true, false, false]);
        expect(results[0]).toEqual(results[3]);
        redis.command.mockImplementation(command);
        expect(await stream.flushSpool()).toBe(1);
        expect(sent).toEqual(['ok', 'slow', 'bad']);
        expect(stream.snapshot().oomCommandErrors).toBe(1);
    });

    test('disk full partway through a batch leaves earlier durable files replayable', async () => {
        stream.spoolMaxBytes = 200;
        await expect(stream.publishBatch([event('first'), event('large', 512)]))
            .rejects.toMatchObject({ code: 'RUNTIME_HOOK_SPOOL_FULL' });
        expect(await stream.flushSpool()).toBe(1);
        expect(sent).toEqual(['first']);
    });

    test('a same-tick ACK for an earlier send must not leave a new, unpublished file', async () => {
        offline = true;
        await stream.publish(event('late-ack'));
        offline = false;
        const retry = stream.publish(event('late-ack'));
        await stream.acknowledge('late-ack');
        await retry;
        expect(await stream.flushSpool()).toBe(0);
        expect(sent).toEqual([]);
        expect(stream.snapshot().spooled).toBe(0);
    });

    test('a lost Redis response is retried with the original ID, a known sibling is not', async () => {
        const command = redis.command.getMockImplementation();
        redis.command.mockImplementation(async parts => {
            const result = await command(parts);
            if (parts[4] === 'uncertain') throw new Error('socket closed after XADD');
            return result;
        });
        const results = await stream.publishBatch([event('uncertain'), event('confirmed')]);
        expect(results.map(r => r.spooled)).toEqual([true, false]);
        redis.command.mockImplementation(command);
        expect(await stream.flushSpool()).toBe(1);
        expect(sent).toEqual(['uncertain', 'confirmed', 'uncertain']);
    });

    test('a failed marker and an empty XADD receipt do not leave permanent reservations', async () => {
        jest.spyOn(stream, '_markPublished').mockRejectedValueOnce(new Error('marker IO failure'));
        expect((await stream.publish(event('mark'))).spooled).toBe(true);
        jest.spyOn(redis, 'commandPipeline').mockResolvedValueOnce([null]);
        expect((await stream.publish(event('empty'))).spooled).toBe(true);
        expect(await stream.flushSpool()).toBe(2);
        expect(await stream.flushSpool()).toBe(0);
    });

    test('Redis pressure blocks replay, then the next healthy memory sample can recover the WAL', async () => {
        const memory = jest.spyOn(stream, '_getRedisMemorySnapshot').mockResolvedValue({ critical: true, ratio: 0.92 });
        expect((await stream.publish(event('limited'))).spooled).toBe(true);
        expect(await stream.flushSpool()).toBe(0);
        expect(sent).toEqual([]);
        memory.mockRestore();
        expect(await stream.flushSpool()).toBe(1);
        expect(sent).toEqual(['limited']);
    });

    test('restart recovery returns the total across bounded batches and retains unconfirmed files', async () => {
        offline = true;
        const events = Array.from({ length: 139 }, (_, i) => event(String(i), i < 3 ? 540000 : 0));
        await stream.publishBatch(events);
        batches.length = 0;
        offline = false;
        const restarted = new RuntimeHookStream({ redis, spoolDir: dir });
        expect(await restarted.flushSpool()).toBe(events.length);
        expect(Math.max(...batches.map(batch => batch.length))).toBeLessThanOrEqual(128);
        expect(Math.max(...batches.map(batch => batch.reduce((sum, bytes) => sum + bytes, 0)))).toBeLessThanOrEqual(1048576);
        expect(new Set(sent).size).toBe(events.length);
        expect(await restarted.flushSpool()).toBe(0);
        expect(restarted.snapshot().spooled).toBe(events.length);
        await Promise.all(events.map(e => restarted.acknowledge(e.eventId)));
        expect(restarted.snapshot()).toMatchObject({ spooled: 0, spoolBytes: 0 });
    });

    test('close waits for a live publish, does not duplicate it, then refuses new work', async () => {
        const entered = gate(), resume = gate();
        const pipeline = redis.commandPipeline;
        jest.spyOn(redis, 'commandPipeline').mockImplementationOnce(async (...args) => {
            entered.release(); await resume.wait;
            return pipeline(...args);
        });
        const live = stream.publish(event('closing'));
        await entered.wait;
        const closing = stream.close();
        resume.release();
        await Promise.all([live, closing]);
        expect(sent).toEqual(['closing']);
        await expect(stream.publish(event('late'))).rejects.toThrow(/closed/i);
    });
});
