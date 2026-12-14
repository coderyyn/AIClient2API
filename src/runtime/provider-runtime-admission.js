import { createHash } from 'node:crypto';
import { stateError, safeSource } from './provider-state-validation.js';
import fs from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { withFileLock, atomicWriteFile } from '../utils/file-lock.js';
import { validateRuntimePools } from './provider-state-validation.js';
import { identityFields, validateProtectedProviderPools, ensureRuntimeState } from './provider-runtime-state.js';
const approvals = new WeakMap();
const sha = value => createHash('sha256').update(value).digest('hex');
const canonical = pools => JSON.stringify(Object.fromEntries(Object.keys(pools).sort().map(type => [type,
    [...pools[type]].sort((a,b) => a.uuid.localeCompare(b.uuid))])));
const hashPattern = /^[a-f0-9]{64}$/;
// Optional externally verified receipt for offline interoperability tests.
// The runtime uses the single-writer file protocol below.
export async function verifyRuntimeRelease({ recordBytes, signature, verifyProtectedRecord, sourceBytes, targetBytes } = {}) {
    if (typeof verifyProtectedRecord !== 'function' || !await verifyProtectedRecord(recordBytes, signature)) throw stateError('external protected release verification required');
    const record = JSON.parse(recordBytes.toString('utf8'));
    if (record.schema !== 1 || !safeSource(record.releaseId) || !hashPattern.test(record.sourceSha256)
        || !hashPattern.test(record.targetSha256) || !hashPattern.test(record.schedulerTailProofSha256)
        || sha(sourceBytes) !== record.sourceSha256 || sha(targetBytes) !== record.targetSha256
        || !Array.isArray(record.stoppedWriters) || record.stoppedWriters.length !== 4
        || new Set(record.stoppedWriters.map(row => row.slot)).size !== 4
        || !record.stoppedWriters.every(row => ['control-1','execution-1','execution-2','execution-3'].includes(row.slot)
            && safeSource(row.boot) && hashPattern.test(row.receiptSha256)) || !Array.isArray(record.providers)) throw stateError('incomplete release provenance');
    const target = JSON.parse(targetBytes.toString('utf8'));
    validateProtectedProviderPools(target);
    const rows = Object.entries(target).flatMap(([type, entries]) => entries.map(config => ({ type, config })));
    if (rows.length !== record.providers.length) throw stateError('release provider set');
    for (const { type, config } of rows) {
        const matches = record.providers.filter(row => row.type === type && row.uuid === config.uuid);
        const identityDigest = sha(JSON.stringify(identityFields(config).map(field => [field, config[field]])));
        if (matches.length !== 1 || matches[0].generation !== config._runtimeState.generation
            || !safeSource(matches[0].scope) || matches[0].scope !== config._runtimeState.stateScope
            || matches[0].identitySha256 !== identityDigest) throw stateError('release incarnation binding');
    }
    const proof = Object.freeze({ releaseId: record.releaseId });
    approvals.set(proof, { target: sha(canonical(target)), sourceSha256: record.sourceSha256, targetSha256: record.targetSha256 });
    return proof;
}
export function assertRuntimeAdmission(pools, proof) {
    const verified = proof && approvals.get(proof);
    if (!verified || verified.target !== sha(canonical(pools))) throw stateError('fresh externally verified release target required');
    return true;
}

// The existing provider file stays authoritative. The companion contains no
// credentials or accounting data. Its only job is to distinguish first adoption
// from losing ALL checkpoints later. No attempt to reconstruct missing history.
const LIMITS = ['concurrencyLimit', 'rpmLimit', 'nonLunaConcurrencyLimit', 'nonLunaRpmLimit', 'queueLimit'];
export function adoptLegacyPools(input) {
    const pools = structuredClone(input);
    // Some legacy files contain a stringified object. It contains no bucket
    // data. Preserve that fact without inferring any quota or health recovery.
    const unknownCooldowns = new Set();
    const codex = pools?.['openai-codex-oauth'];
    if (Array.isArray(codex)) for (const item of codex) {
        if (item?.codexRateLimitCooldown === '[object Object]' && !Object.hasOwn(item, '_runtimeState')) {
            unknownCooldowns.add(item);
            item.codexRateLimitCooldown = {};
        }
    }
    validateRuntimePools(pools, { allowMissing: true });
    for (const [type, values] of Object.entries(pools)) for (const item of values) {
        if (Object.hasOwn(item, '_runtimeState')) throw stateError('mixed legacy and protected providers');
        if (item.usageCount === undefined) item.usageCount = 0;
        if (item.errorCount === undefined) item.errorCount = 0;
        if (item.isHealthy === undefined) {
            if (!item.isArchived && !item.isDisabled) throw stateError('missing active provider health');
            item.isHealthy = false;
        }
        const meta = ensureRuntimeState(type, item);
        // Reuse the pre-existing UUID-scoped Redis keys for this incarnation.
        // No old Redis record is cloned, dropped or reseeded into a new scope.
        meta.stateScope = 'retained_uuid_v1';
        if (unknownCooldowns.has(item)) meta.legacyCooldownUnknown = true;
        meta.legacyNullLimits = LIMITS.filter(key => item[key] === null);
    }
    validateProtectedProviderPools(pools);
    return pools;
}

async function receiptAt(file) {
    try {
        const marker = JSON.parse(await fs.readFile(file, 'utf8'));
        if (marker.version !== 1 || !['preparing','active'].includes(marker.phase)
            || !hashPattern.test(marker.source) || !hashPattern.test(marker.target)) throw stateError('invalid checkpoint receipt');
        return marker;
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
}
function acceptDiskSnapshot(pools, marker) {
    validateProtectedProviderPools(pools);
    const proof = Object.freeze({ releaseId: 'provider-state-local-v1' });
    approvals.set(proof, { target: sha(canonical(pools)), sourceSha256: marker.source, targetSha256: marker.target });
    return { pools, proof };
}

// On a legacy installation only control may adopt the saved state. The same
// deployment lock, management write pause and old-writer handoff as before
// are required. Every worker re-reads a validated snapshot on normal restart.
export async function admitProviderFile({ file, role, timeoutMs = 30000 } = {}) {
    if (!file || !['execution','control'].includes(role)) throw stateError('invalid provider file owner');
    const markerPath = file + '.runtime-v1.json';
    const stopAt = Date.now() + timeoutMs;
    if (role === 'execution') {
        while (true) {
            const marker = await receiptAt(markerPath);
            if (marker?.phase === 'active') return acceptDiskSnapshot(JSON.parse(await fs.readFile(file,'utf8')),marker);
            if (Date.now() >= stopAt) throw stateError('control adoption incomplete');
            await delay(75);
        }
    }
    return withFileLock(file, async assertOwner => {
        const original = await fs.readFile(file);
        const input = JSON.parse(original.toString('utf8'));
        const prior = await receiptAt(markerPath);
        if (prior?.phase === 'active') return acceptDiskSnapshot(input,prior);
        const fingerprint = sha(original);
        if (prior && ![prior.source,prior.target].includes(fingerprint)) throw stateError('interrupted adoption drift');
        let marker = prior;
        if (!prior || prior.target !== fingerprint) {
            const pools = adoptLegacyPools(input);
            const text = JSON.stringify(pools, null, 2);
            marker = { version:1, phase:'preparing', source:fingerprint, target:sha(text) };
            assertOwner();
            await atomicWriteFile(markerPath,JSON.stringify(marker),{encoding:'utf8',mode:0o600});
            assertOwner();
            if (sha(await fs.readFile(file)) !== fingerprint) throw stateError('provider file changed during adoption');
            await atomicWriteFile(file,text,{encoding:'utf8',mode:0o600});
        }
        const durable = await fs.readFile(file);
        if (sha(durable) !== marker.target) throw stateError('checkpoint adoption readback');
        const accepted = acceptDiskSnapshot(JSON.parse(durable.toString('utf8')),marker);
        assertOwner();
        await atomicWriteFile(markerPath,JSON.stringify({ ...marker,phase:'active' }),{encoding:'utf8',mode:0o600});
        if ((await receiptAt(markerPath))?.phase !== 'active') throw stateError('adoption publication');
        return accepted;
    });
}
