import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CaptureSessionStore } from '../src/plugins/request-audit/capture-session.js';

const GiB = 1024 ** 3;
const hash = 'sha256:7a30aa1a95674348';
const parts = { clientInput: { body: { prompt: 'sample' } }, clientOutput: { body: 'response' } };
let dir, now, free, stores;

function open(extra = {}) {
    const store = new CaptureSessionStore({
        dbPath: path.join(dir, 'index.sqlite'),
        rawDir: path.join(dir, 'raw'),
        clock: () => now,
        freeBytes: () => free,
        ...extra,
    });
    stores.push(store);
    return store;
}

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-session-'));
    now = 1700000000000;
    free = 10 * GiB;
    stores = [];
});
afterEach(() => {
    for (const store of stores) store.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

test('two workers share admission, append multiple records per segment, and deduplicate replay', async () => {
    const a = open(),
        b = open();
    const run = a.start({ keyHashes: [hash], durationMinutes: 10 });
    expect(b.register({ requestId: 'excluded', keyHash: 'other' })).toBeNull();
    const rows = await Promise.all(
        Array.from({ length: 101 }, async (_, i) => {
            const worker = i % 2 ? a : b;
            const handle = worker.register({ requestId: String(i), keyHash: hash, model: 'luna' });
            await worker.finish(handle, { parts, httpStatus: 400 });
            return handle;
        }),
    );
    await a.finish(rows[0], { parts: {}, httpStatus: 200 });
    expect(b.detail(run.sessionId, '0')).toMatchObject({ parts, httpStatus: 400, state: 'complete' });
    expect(a.status().counts).toMatchObject({ matched: 101, complete: 101 });
    expect(a.list(run.sessionId, { limit: 10, httpStatus: 400 })).toMatchObject({ total: 101, limit: 10 });
    expect(
        fs.readdirSync(path.join(dir, 'raw'), { recursive: true }).filter((f) => f.endsWith('.gz')).length,
    ).toBeLessThan(5);
});

test('queue failure recorded separately, time boundary independent from original retention', async () => {
    const a = open({ queueBytes: 1 });
    const run = a.start({ keyHashes: [hash], durationMinutes: 10 });
    await a.finish(a.register({ requestId: '1', keyHash: hash }), { parts, httpStatus: 400 });
    expect(a.detail(run.sessionId, '1')).toMatchObject({ state: 'failed', reason: 'queue_full' });
    now += 600000;
    expect(a.status()).toMatchObject({ enabled: false, stopReason: 'duration' });
    expect(a.detail(run.sessionId, '1').expired).toBe(false);
    now += 86400000;
    await a.cleanup();
    expect(a.detail(run.sessionId, '1').expired).toBe(true);
});

test('insufficient disk and a shared compressed quota stop new admissions', async () => {
    const a = open(),
        b = open();
    const run = a.start({ keyHashes: [hash], totalBytes: 90 });
    const handles = [a, b].map((s, i) => s.register({ requestId: String(i), keyHash: hash }));
    await Promise.all(handles.map((h, i) => [a, b][i].finish(h, { parts, httpStatus: 200 })));
    expect(a.status(run.sessionId)).toMatchObject({ enabled: false, stopReason: 'capacity' });
    expect(a.status().usedBytes).toBeLessThanOrEqual(90);
    free = 4 * GiB - 1;
    const stopped = b.start({ keyHashes: [hash] });
    expect(stopped).toMatchObject({ enabled: false, stopReason: 'disk' });
    expect(a.register({ requestId: 'next', keyHash: hash })).toBeNull();
});

test('expired bodies are unlinked at 24 hours and metadata ages out after seven days', async () => {
    const a = open();
    const run = a.start({ keyHashes: [hash] });
    const handle = a.register({ requestId: 'hold', keyHash: hash });
    await a.finish(handle, { parts, httpStatus: 400, state: 'partial', reason: 'client_output_truncated' });
    const detail = a.detail(run.sessionId, 'hold');
    expect(detail).toMatchObject({ state: 'partial', reason: 'client_output_truncated', parts });
    const filename = fs.readdirSync(a.rawDir).find((f) => f.endsWith('.gz'));
    now += 86400000;
    expect(a.detail(run.sessionId, 'hold')).toMatchObject({ expired: true, parts: null });
    await a.cleanup();
    expect(fs.existsSync(path.join(a.rawDir, filename))).toBe(false);
    now += 6 * 86400000;
    await a.cleanup();
    expect(a.detail(run.sessionId, 'hold')).toBeNull();
    expect(a.status(run.sessionId).sessionId).toBeNull();
});

test('filesystem error finishes the row and orphaned worker admission is recovered', async () => {
    const a = open();
    const run = a.start({ keyHashes: [hash] });
    const first = a.register({ requestId: 'write', keyHash: hash });
    fs.rmdirSync(a.rawDir);
    await a.finish(first, { parts, httpStatus: 200 });
    expect(a.detail(run.sessionId, 'write')).toMatchObject({
        state: 'failed',
        reason: 'write_error',
        parts: null,
    });
    const abandoned = a.register({ requestId: 'crash', keyHash: hash });
    expect(abandoned).toBeTruthy();
    now += 5 * 60000 + 1;
    const kill = jest.spyOn(process,'kill').mockImplementation(() => { throw new Error('plugin process control denied'); });
    try {
        const b = open();
        expect(kill).not.toHaveBeenCalled();
        expect(b.detail(run.sessionId, 'crash')).toMatchObject({ state: 'failed', reason: 'writer_restarted' });
    } finally {
        kill.mockRestore();
    }
});

test('recovery keeps a complete compressed member when a writer exits before the index commit', async () => {
    const a = open();
    const run = a.start({ keyHashes: [hash] });
    await a.finish(a.register({ requestId: 'committed-body', keyHash: hash }), {
        parts,
        state: 'partial',
        reason: 'client_output_truncated',
    });
    a.db.exec(
        "UPDATE raw_capture_record SET state='queued', reservedBytes=savedBytes,savedBytes=0; UPDATE raw_capture_round SET reservedBytes=usedBytes,usedBytes=0",
    );
    now += 5 * 60000 + 1;
    const b = open();
    expect(b.detail(run.sessionId, 'committed-body')).toMatchObject({
        state: 'partial',
        reason: 'client_output_truncated',
        parts,
    });
    expect(b.status().reservedBytes).toBe(0);
});

test('request id lookup selects the most recent round and enforces its retention', async () => {
    const a = open();
    for (const httpStatus of [200, 400]) {
        a.start({ keyHashes: [hash], durationMinutes: 10 });
        await a.finish(a.register({ requestId: 'repeat', keyHash: hash }), { parts, httpStatus });
        now += 600000;
    }
    expect(a.detailByRequestId('repeat')).toMatchObject({ httpStatus: 400, parts });
    now += 86400000;
    expect(a.detailByRequestId('repeat')).toMatchObject({ httpStatus: 400, expired: true, parts: null });
    expect(a.detailByRequestId('unknown')).toBeNull();
});

test('new data crosses the disk stop threshold without putting raw text in the main database', async () => {
    free = 4 * GiB;
    const a = open();
    const run = a.start({ keyHashes: [hash] });
    const marker = 'ONLY_IN_CAPTURE_SEGMENT_32839';
    await a.finish(a.register({ requestId: 'first', keyHash: hash }), {
        parts: { clientInput: { body: marker } },
    });
    expect(a.detail(run.sessionId, 'first').parts.clientInput.body).toBe(marker);
    for (const file of fs.readdirSync(dir).filter((f) => f.startsWith('index.sqlite'))) {
        expect(fs.readFileSync(path.join(dir, file)).includes(Buffer.from(marker))).toBe(false);
    }
    free--;
    expect(a.register({ requestId: 'second', keyHash: hash })).toBeNull();
    expect(a.status()).toMatchObject({ enabled: false, stopReason: 'disk', endedAt: now, counts: { matched: 1 } });
});
