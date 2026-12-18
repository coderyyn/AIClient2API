import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { RedisRespClient } from '../src/runtime/redis-resp-client.js';
import { RuntimeHookStream } from '../src/runtime/runtime-hook-stream.js';

// Keep the actual RESP encoder, parser, socket callbacks, pipeline and WAL.
// Only transport timing is controlled here.
class Socket extends EventEmitter {
    writes = [];
    setNoDelay() {}
    write(data, callback) {
        this.writes.push({ text: data.toString(), callback });
        this.emit('write', this.writes.length);
        return true;
    }
    reply(text) { this.emit('data', Buffer.from(text)); }
    end() { this.destroy(); }
    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        queueMicrotask(() => this.emit('close'));
    }
}

let sockets, client;
async function writes(index, count) {
    const deadline = Date.now() + 2000;
    while ((sockets[index]?.writes.length || 0) < count) {
        if (Date.now() > deadline) throw new Error(`Redis socket ${index} did not receive ${count} writes`);
        await new Promise(resolve => setImmediate(resolve));
    }
    return sockets[index];
}

beforeEach(() => {
    sockets = [];
    jest.spyOn(net, 'createConnection').mockImplementation(() => {
        const socket = new Socket();
        sockets.push(socket);
        queueMicrotask(() => socket.emit('connect'));
        return socket;
    });
    client = new RedisRespClient({ commandTimeoutMs: 300 });
});
afterEach(async () => { await client.close(); jest.restoreAllMocks(); });

test('the only receipt on the new connection cannot mark either old WAL entry as published', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wal-reconnect-'));
    const stream = new RuntimeHookStream({ redis: client, spoolDir: dir, redisCommandTimeoutMs: 300 });
    try {
        const old = stream.publishBatch([{eventId:'A'}, {eventId:'B'}]);
        const first = await writes(0, 1);
        first.reply('+used_memory:10\r\n');
        await writes(0, 3);
        first.destroyed = true;
        first.emit('close'); // Clean FIN without any XADD receipts.
        const live = stream.publish({eventId:'C'});
        const fresh = await writes(1, 1);
        fresh.reply('$3\r\n1-0\r\n');
        const [oldResults, newResult] = await Promise.all([old, live]);
        await stream.acknowledge('C');
        expect(oldResults.map(r => r.spooled)).toEqual([true, true]);
        expect(newResult.streamId).toBe('1-0');
        // Startup deletes WAL files carrying a Redis receipt. Both old
        // entries must still be present and replayable after this point.
        const restart = new RuntimeHookStream({ redis: client, spoolDir: dir });
        expect(restart.snapshot().spooled).toBe(2);
        const replay = restart.flushSpool();
        await writes(1, 2);
        fresh.reply('+used_memory:10\r\n');
        await writes(1, 4);
        expect(fresh.writes.slice(2).map(w => w.text.match(/eventId\r\n\$1\r\n(.)/)[1]).sort()).toEqual(['A','B']);
        fresh.reply('$3\r\n2-0\r\n$3\r\n3-0\r\n');
        expect(await replay).toBe(2);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test.each(['end','error','timeout','callback','invalid'])('%s discards partial frames and old callbacks cannot settle a replacement command', async cause => {
    const batch = client.commandPipeline([['PING'],['PING']], { timeoutMs: 80, returnErrors: true });
    const first = await writes(0, 2);
    if (cause === 'invalid') first.reply('!invalid\r\n');
    else first.reply('$7\r\nold');
    if (cause === 'end') { first.emit('end'); first.destroy(); }
    if (cause === 'error') { first.emit('error',new Error('reset')); first.destroy(); }
    if (cause === 'callback') first.writes[0].callback(new Error('failed send'));
    const rejected = await batch;
    expect(rejected.every(error => error.redisUnavailable)).toBe(true);
    const newReply = client.command(['PING']);
    const second = await writes(1, 1);
    first.reply('+obsolete\r\n');
    first.writes[1].callback(new Error('late write error'));
    first.emit('error',new Error('late socket error'));
    first.emit('close');
    second.reply('+PONG\r\n');
    await expect(newReply).resolves.toBe('PONG');
});

test('a confirmed pipeline prefix survives a clean close while the unconfirmed suffix is rejected', async () => {
    const batch = client.commandPipeline([['PING'],['PING']],{returnErrors:true});
    const first = await writes(0, 2);
    first.reply('+confirmed\r\n+part');
    first.destroy();
    const [ok, lost] = await batch;
    expect(ok).toBe('confirmed');
    expect(lost).toMatchObject({redisUnavailable:true});
    const next = client.command(['PING']);
    (await writes(1,1)).reply('+PONG\r\n');
    await expect(next).resolves.toBe('PONG');
});

test('concurrent sends wait for SELECT on the exact socket that accepted them', async () => {
    client = new RedisRespClient({database: 3, commandTimeoutMs:300});
    const first = client.command(['PING']);
    const socket = await writes(0,1);
    expect(socket.writes[0].text).toContain('SELECT');
    const second = client.command(['PING']);
    await new Promise(resolve=>setImmediate(resolve));
    const before = socket.writes.length;
    socket.reply('+OK\r\n');
    await writes(0,3);
    socket.reply('+PONG\r\n+PONG\r\n');
    await expect(Promise.all([first,second])).resolves.toEqual(['PONG','PONG']);
    expect(before).toBe(1);
});

test('a rejected SELECT never sends queued commands, and a subsequent connection selects again', async () => {
    client = new RedisRespClient({database: 3, commandTimeoutMs:300});
    const queued = client.commandPipeline([['PING'],['PING']],{returnErrors:true});
    const first = await writes(0,1);
    first.reply('-ERR database unavailable\r\n');
    const errors = await queued;
    expect(errors.every(error => error.redisUnavailable)).toBe(true);
    expect(first.writes).toHaveLength(1);
    const next = client.command(['PING']);
    const second = await writes(1,1);
    expect(second.writes[0].text).toContain('SELECT');
    second.reply('+OK\r\n');
    await writes(1,2);
    second.reply('+PONG\r\n');
    await expect(next).resolves.toBe('PONG');
});

test('mixed valid Redis replies stay ordered and errors reject a default pipeline', async () => {
    const mixed = client.commandPipeline([['PING'],['PING'],['PING']], {returnErrors:true});
    const socket = await writes(0,3);
    socket.reply('+PONG\r\n-ERR command rejected\r\n$');
    socket.reply('3\r\n3-0\r\n');
    expect(await mixed).toEqual(['PONG',expect.objectContaining({redis:true}),'3-0']);
    const strict = client.commandPipeline([['PING'],['PING']]);
    await writes(0,5);
    socket.reply('-ERR one command failed\r\n+PONG\r\n');
    await expect(strict).rejects.toThrow('one command failed');
});
