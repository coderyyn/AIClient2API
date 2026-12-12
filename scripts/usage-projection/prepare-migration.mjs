import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
    usageProjectionDigest, usageCounterBaseline, prepareUsageProjectionManifest,
    initializeUsageProjectionCompatibility, inspectUsageProjectionExport
} from '../../src/runtime/usage-projection-migration.js';

const SUMMARY_FIELDS = ['requestCount', 'promptTokens', 'completionTokens', 'reasoningTokens', 'totalTokens', 'cachedTokens'];

function inputBaseline(db, keysFile) {
    const keys = JSON.parse(readFileSync(keysFile, 'utf8')).keys;
    if (!keys || typeof keys !== 'object' || Array.isArray(keys)) throw new Error('Invalid key store');
    const hasMeta = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='model_usage_meta'").get();
    const summary = hasMeta ? JSON.parse(db.prepare('SELECT summary_json FROM model_usage_meta WHERE singleton=1').get()?.summary_json || '{}') : {};
    const modelSummary = {};
    for (const field of SUMMARY_FIELDS) {
        if (!Object.hasOwn(summary, field)) continue;
        const value = summary[field];
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error(`Invalid model summary scalar ${field}`);
        modelSummary[field] = value;
    }
    const values = { potluck: usageCounterBaseline(keys), modelSummary };
    return {
        values,
        hash: usageProjectionDigest(values),
        hasLegacyState: Object.keys(keys).length > 0 || Object.keys(modelSummary).length > 0
    };
}

export function migrationCommand(argv) {
    const [command, ...rest] = argv;
    const options = {};
    for (let i = 0; i < rest.length; i += 2) {
        if (!/^--(db|keys|evidence|manifest|out|approval|approvalhash)$/.test(rest[i]) || !rest[i + 1] || options[rest[i].slice(2)]) throw new Error('Expected unique --name value');
        options[rest[i].slice(2)] = rest[i + 1];
    }
    if (!['baseline', 'prepare', 'import', 'inspect'].includes(command) || !options.db) {
        throw new Error('Usage: baseline|prepare|import|inspect --db <sqlite> [--keys <JSON>] [--evidence <JSON>] [--manifest <JSON>] [--out <JSON>]');
    }
    // Existing file required even on import: a typo must not silently create a fresh store.
    const db = new Database(path.resolve(options.db), { readonly: command !== 'import', fileMustExist: true });
    try {
        if (command === 'inspect') return inspectUsageProjectionExport(db);
        if (!options.keys) throw new Error('--keys required');
        const baseline = inputBaseline(db, path.resolve(options.keys));
        if (command === 'baseline') return { baselineHash: baseline.hash, hasLegacyState: baseline.hasLegacyState };
        const sourceAuthority = options.approval && options.approvalhash ? {
            approval: JSON.parse(readFileSync(path.resolve(options.approval), 'utf8')), approvalHash: options.approvalhash
        } : {};
        if (command === 'prepare') {
            if (!options.evidence || !options.out) throw new Error('--evidence and --out required');
            const manifest = prepareUsageProjectionManifest(JSON.parse(readFileSync(options.evidence, 'utf8')), sourceAuthority);
            if (manifest.baselineHash !== baseline.hash) throw new Error('Evidence baseline differs from current committed input');
            writeFileSync(path.resolve(options.out), `${JSON.stringify(manifest, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
            return { prepared: true, manifestHash: usageProjectionDigest(manifest), producerEpoch: manifest.producerEpoch };
        }
        if (!options.manifest) throw new Error('--manifest required');
        const manifest = prepareUsageProjectionManifest(JSON.parse(readFileSync(options.manifest, 'utf8')), sourceAuthority);
        const result = initializeUsageProjectionCompatibility(db, {
            producerEpoch: manifest.producerEpoch, manifest, baselineHash: baseline.hash,
            baseline: baseline.values,
            hasLegacyState: baseline.hasLegacyState, sourceAuthority
        });
        return { imported: true, manifestHash: result.manifest_hash, producerEpoch: result.producer_epoch };
    } finally { db.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    try { process.stdout.write(`${JSON.stringify(migrationCommand(process.argv.slice(2)))}\n`); }
    catch (error) { process.stderr.write(`${error.code || error.name}: ${error.message}\n`); process.exitCode = 1; }
}
