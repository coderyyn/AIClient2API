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
    for (const code of ['IDENTITY_UNPROVEN', 'CREDENTIAL_UNAVAILABLE', 'PROXY_GEO_UNVERIFIED', 'COORDINATION_UNAVAILABLE', 'OWNER_LOST']) {
        install(post + "require('fs').appendFileSync(" + JSON.stringify(receipt) + ", 'sent');process.exit(0)" + end);
        await assert.rejects(run({beforeSend:async()=>{throw Object.assign(new Error('private-guard'),{code});}}), {code});
        assert.equal(fs.existsSync(receipt), false);
    }
    for (const code of ['invalid_grant', 'insufficient_quota', 'permission_denied', 'server_error']) {
        for (const exit of [6, 4]) {
            const denial = 'data: ' + JSON.stringify({type:'response.failed', response:{error:{code,message:'private-pipe-denial'}}}) + '\n\n';
            install(post + 'process.stdout.write(' + JSON.stringify(denial) + ', () => process.exit(' + exit + '));' + end);
            await assert.rejects(run(), {code:code === 'server_error' ? exit === 6 ? 'INCOMPLETE_WIRE' : 'RESPONSE_TOO_LARGE' : 'TRANSPORT_REJECTED'});
        }
    }
    const denied = 'data: ' + JSON.stringify({type:'response.failed', response:{error:{code:'invalid_grant'}}}) + '\n\n';
    install(post + 'process.stdout.write(' + JSON.stringify(denied.slice(0,20)) + ',()=>setImmediate(()=>process.stdout.write(' + JSON.stringify(denied.slice(20)) + ')));setInterval(()=>{},10000);' + end);
    await assert.rejects(run({timeoutMs:200}), {code:'TRANSPORT_REJECTED'});
    install(post + 'process.stdout.write(' + JSON.stringify('data: '+JSON.stringify({type:'response.failed',response:{error:{status:{toString:null,valueOf:null},code:'server_error'}}})+'\n\n') + ',()=>process.exit(6));' + end);
    await assert.rejects(run(), {code:'INCOMPLETE_WIRE'});
    install(post + "process.stdout.write('x'.repeat(16777217));process.stdin.destroy()" + end);
    await assert.rejects(run(), /RESPONSE_TOO_LARGE/);
    install(post + "process.stdout.write('partial', () => process.exit(6));" + end);
    await assert.rejects(run(), /INCOMPLETE_WIRE/);
    install(post + "process.exit(3)" + end);
    await assert.rejects(run(), /TRANSPORT_REJECTED/);
    install(post + "setInterval(()=>{},10000);" + end);
    await assert.rejects(run({ timeoutMs: 150 }), /TIMEOUT/);
    install(start + "setInterval(()=>{},10000);");
    await assert.rejects(run({ timeoutMs: 150, beforeSend: () => new Promise(() => {}) }), /TIMEOUT/);
    const controller = new AbortController();
    let finished = false;
    await assert.rejects(run({ signal: controller.signal, beforeSend: async () => {
        controller.abort();
        await new Promise(resolve => setTimeout(resolve, 25));
        finished = true;
    } }), /CANCELLED/);
    // Cancellation does not wait for an unbounded pre-send read. A late read
    // cannot write to the killed child's stdin or dispatch another request.
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(finished, true);
});
