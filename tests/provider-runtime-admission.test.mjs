import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto';
import { ensureRuntimeState, identityFields, validateProtectedProviderPools } from '../src/runtime/provider-runtime-state.js';
import { verifyRuntimeRelease, assertRuntimeAdmission } from '../src/runtime/provider-runtime-admission.js';
import { freshRuntimeFleet, advanceFleetSamples, createFleetSafetyTracker } from '../src/runtime/runtime-safety-proof.js';
const hash = data => createHash('sha256').update(data).digest('hex');
test('protected boot rejects counter/health display divergence instead of repairing signed input', () => {
    const config = { uuid: 'synthetic', usageCount: 7, isHealthy: true, errorCount: 0 }; ensureRuntimeState('synthetic', config);
    for (const alter of [row => { row.usageCount = 3; }, row => { row.isHealthy = false; }, row => { row._runtimeState.healthCausal.failures.seed = { seq: 1, frame: { isHealthy: false, errorCount: 2 } }; }]) {
        const row = structuredClone(config); alter(row); const before = JSON.stringify(row);
        assert.throws(() => validateProtectedProviderPools({ synthetic: [row] }), /unproved displayed/i);
        assert.equal(JSON.stringify(row), before);
    }
});
test('protected shared limits reject null, fractions, negatives and unsafe integers without changing scheduling weights', () => {
    const config = { uuid: 'synthetic', usageCount: 7, isHealthy: true, errorCount: 0, providerWeight: 1.5 }; ensureRuntimeState('synthetic', config);
    for (const value of [null, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) assert.throws(() => validateProtectedProviderPools({ synthetic: [{ ...config, rpmLimit: value }] }), /shared limit/);
    assert.equal(validateProtectedProviderPools({ synthetic: [{ ...config, rpmLimit: 0, concurrencyLimit: 2 }] }), true);
    assert.equal(config.providerWeight, 1.5);
});
test('signed synthetic release binds exact source, target, stopped writers and every incarnation; booleans cannot approve', async () => {
    const config = { uuid: 'synthetic', usageCount: 7, isHealthy: true, errorCount: 0 }; ensureRuntimeState('synthetic', config);
    const target = { synthetic: [config] }, targetBytes = Buffer.from(JSON.stringify(target)), sourceBytes = Buffer.from('{}');
    const record = { schema: 1, releaseId: 'synthetic-release', sourceSha256: hash(sourceBytes), targetSha256: hash(targetBytes), schedulerTailProofSha256: hash('synthetic-tail'),
        stoppedWriters: ['control-1','execution-1','execution-2','execution-3'].map(slot => ({ slot, boot: `boot-${slot}`, receiptSha256: hash(slot) })),
        providers: [{ type: 'synthetic', uuid: config.uuid, generation: config._runtimeState.generation, scope: config._runtimeState.stateScope,
            identitySha256: hash(JSON.stringify(identityFields(config).map(field => [field, config[field]]))) }] };
    const recordBytes = Buffer.from(JSON.stringify(record)), { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const signature = sign(null, recordBytes, privateKey), verifyProtectedRecord = (bytes, sig) => verify(null, bytes, publicKey, sig);
    const proof = await verifyRuntimeRelease({ recordBytes, signature, verifyProtectedRecord, sourceBytes, targetBytes });
    assert.equal(assertRuntimeAdmission(target, proof), true);
    assert.throws(() => assertRuntimeAdmission(target, true), /externally verified/);
    const changed = structuredClone(target); changed.synthetic[0].usageCount = 8;
    assert.throws(() => assertRuntimeAdmission(changed, proof), /externally verified/);
    await assert.rejects(verifyRuntimeRelease({ recordBytes, signature, sourceBytes, targetBytes }), /external protected/);
    await assert.rejects(verifyRuntimeRelease({ recordBytes, signature, verifyProtectedRecord, sourceBytes: Buffer.from('changed'), targetBytes }), /provenance/);
    await assert.rejects(verifyRuntimeRelease({ recordBytes: Buffer.from(JSON.stringify({ ...record, stoppedWriters: [] })), signature,
        verifyProtectedRecord, sourceBytes, targetBytes }), /external protected/);
});
test('four fresh process samples, exact policy/key sets and three advancing rounds cannot be replaced by max revision or old zeros', () => {
    const epoch = 'synthetic', now = Date.now(), snapshots = new Map(), instances = new Map();
    for (const id of ['control-1','execution-1','execution-2','execution-3']) {
        const role = id.startsWith('control') ? 'control' : 'execution', boot = `boot-${id}`;
        instances.set(id, { role, boot });
        snapshots.set(id, { runtimeSample: { workerId: id, role, boot, epoch, at: now, sequence: 1, monotonicMs: 1 },
            providerState: { pending: 0, pendingTypes: 0, activeWrites: 0, redisPending: 0, redisFailed: 0, failed: false },
            hooks: { pending: 0, spooled: 0, consumerLag: 0 },
            providerPolicyProof: [{ type: 'synthetic', digest: 'a'.repeat(64) }], keyConfigProof: { epoch: 'keys', revision: 3 },
            providerCoordination: { epoch, ready: true, bootId: 'redis-boot', recovering: false } });
    }
    const check = () => freshRuntimeFleet({ snapshots, instances, expectedExecution: 3, epoch, now: now + 5 });
    const first = check(); assert.equal(first.ready, true); assert.equal(advanceFleetSamples(first, first), false);
    const observe = createFleetSafetyTracker(); assert.equal(observe(first).ready, false); assert.equal(observe(first).observedRounds, 1);
    for (const snapshot of snapshots.values()) Object.assign(snapshot.runtimeSample, { at: now + 1, sequence: 2, monotonicMs: 2 });
    const second = check(); assert.equal(advanceFleetSamples(first, second), true);
    assert.equal(observe(second).ready, false); assert.equal(observe(second).observedRounds, 2);
    for (const snapshot of snapshots.values()) Object.assign(snapshot.runtimeSample, { at: now + 2, sequence: 3, monotonicMs: 3 });
    const third = check(); assert.equal(advanceFleetSamples(second, third), true); assert.equal(observe(third).ready, true);
    const saved = structuredClone(snapshots.get('execution-3'));
    for (const mutate of [s => { delete s.providerState.activeWrites; }, s => { s.runtimeSample.boot = 'old'; },
        s => { s.runtimeSample.at = now + 10000; }, s => { s.providerPolicyProof = []; },
        s => { s.keyConfigProof.revision = 4; }, s => { s.providerCoordination.bootId = 'old'; }, s => { s.providerState.failed = true; }]) {
        snapshots.set('execution-3', structuredClone(saved)); mutate(snapshots.get('execution-3')); assert.equal(check().ready, false);
    }
    snapshots.delete('execution-3'); assert.equal(check().ready, false);
});

import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { adoptLegacyPools, admitProviderFile } from '../src/runtime/provider-runtime-admission.js';
import { runtimeStateScope } from '../src/runtime/provider-runtime-state.js';

const legacy = () => ({'openai-codex-oauth': [{uuid:'one',isHealthy:true,errorCount:0,usageCount:7,nonLunaRpmLimit:null}],
    'openaiResponses-custom':[{uuid:'two',isHealthy:false,errorCount:2,usageCount:31,openaiQuotaRecovery:{
        phase:'waiting',version:'synthetic',revision:2,recoveryAt:Date.now()+10000,updatedAt:new Date().toISOString()}}]});
async function fixture(t) {
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'provider-adoption-test-'));
    t.after(async()=>{await fs.rm(root,{recursive:true,force:true});});
    const file=path.join(root,'providers.json');
    await fs.writeFile(file,JSON.stringify(legacy()),{mode:0o600});
    return {file,marker:file+'.runtime-v1.json'};
}
test('first legacy adoption handles only the known Codex object placeholder, keeping real restrictions and policy', async t => {
    const {file} = await fixture(t);
    const data = legacy();
    const codex = data['openai-codex-oauth'];
    const quota = {general:{isHealthy:false, scheduledRecoveryTime:'2099-01-01T00:00:00.000Z'}};
    Object.assign(codex[0], {codexRateLimitCooldown:'[object Object]', codexQuotaHealth:quota,
        isHealthy:false, errorCount:4, codexAllowNonLuna:false, rpmLimit:180, timeContext:'proxy'});
    const real = {general:{isCoolingDown:true, scheduledRecoveryTime:'2099-02-01T00:00:00.000Z'}};
    codex.push({uuid:'real', isHealthy:true, usageCount:8, errorCount:0, codexRateLimitCooldown:real});
    await fs.writeFile(file, JSON.stringify(data));
    const {pools} = await admitProviderFile({file, role:'control'});
    const [first, second] = pools['openai-codex-oauth'];
    assert.deepEqual(first.codexRateLimitCooldown, {});
    assert.equal(first._runtimeState.legacyCooldownUnknown, true);
    assert.equal(second._runtimeState.legacyCooldownUnknown, undefined);
    assert.deepEqual(second.codexRateLimitCooldown, real);
    const {_runtimeState, ...fields} = first;
    assert.deepEqual(fields, {...codex[0], codexRateLimitCooldown:{}});
    assert.equal(runtimeStateScope(first), '');
    assert.deepEqual((await admitProviderFile({file,role:'execution'})).pools, pools);
    first.codexRateLimitCooldown = '[object Object]';
    const bad = JSON.stringify(pools);
    await fs.writeFile(file, bad);
    await assert.rejects(admitProviderFile({file, role:'control'}), /quota object/);
    assert.equal(await fs.readFile(file,'utf8'), bad);
    for (const value of ['{}', 'unknown', '', 1, [], '[object Object] ']) {
        const input = legacy();
        input['openai-codex-oauth'][0].codexRateLimitCooldown = value;
        assert.throws(() => adoptLegacyPools(input), /quota object/);
    }
    const other = legacy();
    other['openaiResponses-custom'][0].codexRateLimitCooldown = '[object Object]';
    assert.throws(() => adoptLegacyPools(other), /quota object/);
});
test('first control adoption retains legacy data and scopes, execution sees the same generations and restart never resets usage',async t=>{
    const {file}=await fixture(t);
    const pending=admitProviderFile({file,role:'execution',timeoutMs:3000});
    const first=await admitProviderFile({file,role:'control'});
    const execution=await pending;
    assert.deepEqual(execution.pools,first.pools);
    const [a,b]=Object.values(first.pools).flat();
    assert.equal(a.nonLunaRpmLimit,null);assert.equal(a.usageCount,7);assert.equal(b.usageCount,31);assert.equal(b.isHealthy,false);
    assert.equal(b.openaiQuotaRecovery.phase,'waiting');
    assert.equal(runtimeStateScope(b),'');assert.equal(runtimeStateScope(a),'');
    assert.notEqual(a._runtimeState.generation,b._runtimeState.generation);
    const bytes=await fs.readFile(file);
    const second=await admitProviderFile({file,role:'control'});
    assert.deepEqual(bytes,await fs.readFile(file));assert.deepEqual(first.pools,second.pools);
    assert.equal(assertRuntimeAdmission(second.pools,second.proof),true);
    assert.throws(()=>assertRuntimeAdmission(second.pools,{}));
    second.pools['openai-codex-oauth'][0].rpmLimit=4;
    assert.throws(()=>assertRuntimeAdmission(second.pools,second.proof));
});
test('execution cannot initialize legacy files and partial or deleted metadata cannot be bootstrapped again',async t=>{
    const {file}=await fixture(t);
    await assert.rejects(admitProviderFile({file,role:'execution',timeoutMs:5}),/incomplete/);
    const {pools}=await admitProviderFile({file,role:'control'});
    delete pools['openai-codex-oauth'][0]._runtimeState;
    assert.throws(()=>adoptLegacyPools(pools),/mixed/);
    for(const data of [pools,legacy(),{bad:'not an array'}]){
        const b=JSON.stringify(data);await fs.writeFile(file,b);
        await assert.rejects(admitProviderFile({file,role:'control'}),/Unproved/);
        assert.equal(await fs.readFile(file,'utf8'),b);
    }
});
test('pending adoption accepts only exact interrupted source or verified target',async t=>{
    const {file,marker}=await fixture(t);
    const input=await fs.readFile(file);const adopted=adoptLegacyPools(JSON.parse(input));
    const bytes=JSON.stringify(adopted);
    const record={version:1,phase:'preparing',source:hash(input),target:hash(bytes)};
    await fs.writeFile(marker,JSON.stringify(record));await fs.writeFile(file,bytes+' ');
    await assert.rejects(admitProviderFile({file,role:'control'}),/drift/);
    await fs.writeFile(file,bytes);const out=await admitProviderFile({file,role:'control'});
    assert.deepEqual(out.pools,adopted);assert.equal(JSON.parse(await fs.readFile(marker)).phase,'active');
});
