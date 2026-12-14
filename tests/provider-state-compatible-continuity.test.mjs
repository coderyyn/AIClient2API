import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
test('cold processes preserve independent constants 7 -> 9 -> 12 -> 15 -> 15 across full/recovery source switches', {
    skip: !process.env.STATE_COMPATIBLE_ROOT || !process.env.STATE_LEGACY_ROOT
}, () => {
    const primary = path.resolve(fileURLToPath(new URL('../', import.meta.url))), compatible = process.env.STATE_COMPATIBLE_ROOT, legacy = process.env.STATE_LEGACY_ROOT;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'state-continuity-')), file = path.join(dir, 'pools.json');
    fs.writeFileSync(file, JSON.stringify({ 'openaiResponses-custom': [{ uuid: 'synthetic', usageCount: 0, isHealthy: true, errorCount: 0 }] }));
    const stages = [[legacy,7,'legacy',7], [primary,2,'primary',9], [compatible,3,'recovery',12], [compatible,3,'recovery-cold',15], [primary,0,'primary-return',15]];
    const results = [];
    try {
        for (const [source, increments, stage, expected] of stages) {
            const run = spawnSync(process.execPath, [fileURLToPath(new URL('./fixtures/provider-state-continuity-cold.mjs', import.meta.url)), source, file, String(increments), stage],
                { cwd: dir, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: os.tmpdir(), TMP: os.tmpdir() }, encoding: 'utf8', timeout: 15000 });
            if (process.env.STATE_SAFETY_EVIDENCE_DIR) { fs.mkdirSync(process.env.STATE_SAFETY_EVIDENCE_DIR, { recursive: true });
                fs.writeFileSync(path.join(process.env.STATE_SAFETY_EVIDENCE_DIR, `continuity-${stage}.log`), JSON.stringify({ status: run.status, stdout: run.stdout, stderr: run.stderr })); }
            assert.equal(run.status, 0, run.stderr || run.stdout);
            const row = JSON.parse(run.stdout.trim().split(/\r?\n/).at(-1)); assert.equal(row.usageCount, expected); results.push(row);
        }
        assert.ok(results[1].generation); assert.equal(new Set(results.slice(1).map(row => row.generation)).size, 1);
        assert.equal(new Set(results.slice(1).map(row => row.scope)).size, 1);
        assert.equal(results[1].checkpoint.usageBase, 7);
    } finally { fs.rmSync(dir, { recursive: true }); }
});
