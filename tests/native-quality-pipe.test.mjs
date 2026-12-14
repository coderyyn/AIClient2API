import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { qualityPipeOnce } from '../src/services/native-quality-pipe.js';

const headers = { authorization: 'synthetic-private-marker' };
const body = { model: 'gpt-6-sol' };
const request = { headers, body, beforeSend: async () => {} };
test('private worker unavailable, over-size input and pre-aborted inputs fail closed', async () => {
    await assert.rejects(qualityPipeOnce({ ...request, binary: path.join(os.tmpdir(), 'absent-native-worker', 'missing') }), /QUALITY_PROCESS_UNAVAILABLE/);
    assert.throws(() => qualityPipeOnce({ ...request, body: { text: 'x'.repeat(256 * 1024) } }), /INVALID_REQUEST/);
    assert.throws(() => qualityPipeOnce({ ...request, signal: AbortSignal.abort() }), /abort/i);
});

// The production image is Alpine Linux. Use a real local process and pipes,
// without a socket, production credentials, a network or a shell invocation.
test('private worker checks startup, abort, output bounds and process termination', {
    skip: process.platform === 'win32' ? 'POSIX executable fixture' : false
}, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quality-child-'));
    t.after(() => fs.rmSync(dir, { recursive: true }));
    const exe = path.join(dir, 'quality-child');
    const receipt = path.join(dir, 'seen');
    const install = code => fs.writeFileSync(exe, '#!' + process.execPath + '\n' + code, { mode: 0o700 });
    const run = opts => qualityPipeOnce({ ...request, binary: exe, ...opts });
    const start = "process.stdout.write('native-quality-once-v1\\n');";
    const post = start + "process.stdin.once('data', chunk => {";
    const end = "});";
    const protocol = "if (process.argv.length !== 3 || process.argv[2] !== '--native-quality-once-v1' || Object.values(process.env).includes('synthetic-private-marker')) process.exit(1);";
    install(protocol + post + "if(JSON.parse(chunk).headers.authorization !== 'synthetic-private-marker') process.exit(2);process.stdout.write('done');process.stdin.destroy();" + end);
    let checks = 0;
    assert.equal(await run({ beforeSend: async () => { checks++; } }), 'done');
    assert.equal(checks, 1);
    install("process.stdout.write('other protocol\\n');");
    await assert.rejects(run({ beforeSend: async () => { checks++; } }), /QUALITY_PROCESS_UNAVAILABLE/);
    assert.equal(checks, 1);
    install(post + "require('fs').appendFileSync(" + JSON.stringify(receipt) + ", 'sent');process.exit(0)" + end);
    await assert.rejects(run({ beforeSend: async () => { throw new Error('synthetic-private-marker'); } }), /QUALITY_GUARD_DENIED/);
    assert.equal(fs.existsSync(receipt), false);
    install(post + "process.stdout.write('x'.repeat(2097153));process.stdin.destroy()" + end);
    await assert.rejects(run(), /RESPONSE_TOO_LARGE/);
    install(post + "process.stdout.write('partial', () => process.exit(6));" + end);
    await assert.rejects(run(), /INCOMPLETE_WIRE/);
    install(post + "process.exit(3)" + end);
    await assert.rejects(run(), /TRANSPORT_REJECTED/);
    install(post + "setInterval(()=>{},10000);" + end);
    await assert.rejects(run({ timeoutMs: 150 }), /TIMEOUT/);
    const controller = new AbortController();
    let finished = false;
    await assert.rejects(run({ signal: controller.signal, beforeSend: async () => {
        controller.abort();
        await new Promise(resolve => setTimeout(resolve, 25));
        finished = true;
    } }), /CANCELLED/);
    assert.equal(finished, true);
});
