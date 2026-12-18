#!/usr/bin/env node
// Run only inside a disposable source snapshot, sharing a fresh --network none
// Redis container's network namespace. No Docker operations or package installs.
// Caller: inspect Redis for NetworkMode=none, no ports/mounts; use --pull=never
// and --network container:<redis> for Node. Mount source only (no live configs,
// OAuth files or Docker socket), with local Linux node_modules available.
// Required env: CORE_REGRESSION_ISOLATED=true, LUNA_POOL_HTTP_ISOLATED=true,
// LUNA_POOL_REDIS_CONTAINER=luna-smoke-int-<unique>,
// LUNA_POOL_REDIS_HOST=127.0.0.1, LUNA_POOL_REDIS_PORT=6379,
// LUNA_RETRY_TEST_REDIS_PORT=6379. Set Redis key luna-pool-http:isolated-owner
// to the exact container name. The runner reads this key; it never creates it.
// --full retains jest.config.js's exclusion of live api-integration.test.js.
// All Redis opt-ins are enabled; only the exact real-clock load test may skip.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';

export const CORE_SUITES = Object.freeze([
    'luna-pool-http.integration.test.js', 'luna-retry-redis.integration.test.js',
    'openai-official-direct-http.test.js', 'gpt-mixed-routing.test.js',
    'image-edits-json.test.js', 'image-edits-multipart.test.js', 'native-image26.test.js',
    'codex-terminal-errors.test.js', 'codex-terminal-preservation.test.js', 'codex-stream-cooldown-integration.test.js',
    'codex-wire-audit.test.js',
    'request-audit-upstream-terminal.test.js',
    'core-business-http.test.js'
]);
export const OPTIONAL_LOAD_TEST = 'opt-in real-clock 600/min: completion, RPM accounting and complete lease release';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export function assertIsolation({ env, platform, container, interfaces }) {
    if (platform !== 'linux' || !container || env.CORE_REGRESSION_ISOLATED !== 'true'
        || env.LUNA_POOL_HTTP_ISOLATED !== 'true'
        || !/^luna-smoke-int-[a-z0-9-]+$/.test(env.LUNA_POOL_REDIS_CONTAINER || '')
        || env.LUNA_POOL_REDIS_HOST !== '127.0.0.1' || env.LUNA_POOL_REDIS_PORT !== '6379'
        || env.LUNA_RETRY_TEST_REDIS_PORT !== '6379'
        || !interfaces.length || interfaces.some(n => !n.internal)) {
        throw new Error('ISOLATION_REQUIRED');
    }
}

// Never forward the invoking shell's credentials, proxies, service URLs or NODE_OPTIONS.
export function childEnvironment(env, tempDir) {
    return {
        PATH: '/usr/local/bin:/usr/bin:/bin', HOME: tempDir, TMPDIR: tempDir,
        LANG: 'C.UTF-8', CI: 'true', NODE_ENV: 'test',
        CORE_REGRESSION_ISOLATED: 'true', LUNA_POOL_HTTP_ISOLATED: 'true', CORE_BUSINESS_HTTP_ISOLATED: 'true',
        LUNA_POOL_REDIS_CONTAINER: env.LUNA_POOL_REDIS_CONTAINER,
        LUNA_POOL_REDIS_HOST: '127.0.0.1', LUNA_POOL_REDIS_PORT: '6379',
        LUNA_RETRY_TEST_REDIS_PORT: '6379', RPM_TEST_REDIS_PORT: '6379',
        QUOTA_TEST_REDIS_PORT: '6379', EDGE_ADMISSION_TEST_REDIS_PORT: '6379',
        LUNA_POOL_HTTP_REALTIME_600: 'false', LUNA_POOL_HTTP_MINUTES: '1'
    };
}

export function assessReport(report, exitCode, required = CORE_SUITES) {
    const suites = Array.isArray(report?.testResults) ? report.testResults : [];
    const counts = { suites: suites.length, passed: 0, optionalSkipped: 0, failed: 0 };
    let ok = exitCode === 0 && report?.success === true && suites.length > 0;
    const seen = new Set();
    for (const suite of suites) {
        const name = path.basename(suite.name || '');
        if (seen.has(name)) ok = false;
        seen.add(name);
        const assertions = suite.assertionResults;
        // Jest 29 reports "focused" even for a single explicit test.skip.
        const optionalLoad = name === 'luna-pool-http.integration.test.js' &&
            Array.isArray(assertions) && assertions.filter(a => a.status === 'pending'
                && a.title === OPTIONAL_LOAD_TEST).length === 1;
        if ((suite.status !== 'passed' && !(suite.status === 'focused' && optionalLoad))
            || !Array.isArray(assertions) || !assertions.length) ok = false;
        let passed = 0;
        for (const assertion of assertions || []) {
            if (assertion.status === 'passed') { counts.passed++; passed++; }
            else if (optionalLoad
                && assertion.title === OPTIONAL_LOAD_TEST && assertion.status === 'pending') {
                counts.optionalSkipped++;
            } else { counts.failed++; ok = false; }
        }
        if (!passed) ok = false;
    }
    if (required.some(name => !seen.has(name))) ok = false;
    return { ok, ...counts };
}

export async function main(args = process.argv.slice(2)) {
    let tempDir;
    try {
        if (args.some(arg => arg !== '--full') || args.length > 1) throw new Error('INVALID_ARGUMENTS');
        assertIsolation({ env: process.env, platform: process.platform,
            container: fs.existsSync('/.dockerenv'), interfaces: Object.values(os.networkInterfaces()).flat().filter(Boolean) });
        if (CORE_SUITES.some(name => !fs.existsSync(path.join(root, 'tests', name)))) throw new Error('REQUIRED_SUITE_MISSING');
        const jest = createRequire(path.join(root, 'package.json')).resolve('jest/bin/jest');
        const { RedisRespClient } = await import('../../src/runtime/redis-resp-client.js');
        const redis = new RedisRespClient({ host: '127.0.0.1', port: 6379, commandTimeoutMs: 3000 });
        try {
            if (await redis.command(['GET', 'luna-pool-http:isolated-owner']) !== process.env.LUNA_POOL_REDIS_CONTAINER) {
                throw new Error('REDIS_OWNER_MISMATCH');
            }
        } finally { await redis.close(); }
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-regression-'));
        const reportPath = path.join(tempDir, 'result.json');
        const full = args.includes('--full');
        const jestArgs = [jest, '--runInBand', '--ci', '--no-cache', '--silent', '--json', '--outputFile', reportPath];
        if (!full) jestArgs.push('--runTestsByPath', ...CORE_SUITES.map(name => `tests/${name}`));
        const exitCode = await new Promise((resolve, reject) => {
            const child = spawn(process.execPath, jestArgs, { cwd: root, env: childEnvironment(process.env, tempDir), stdio: 'ignore' });
            child.once('error', reject);
            child.once('close', code => resolve(code));
        });
        const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
        const summary = assessReport(report, exitCode);
        if (!summary.ok) summary.checkSuites = report.testResults
            .filter(s => !assessReport({ success: true, testResults: [s] }, 0, []).ok)
            .map(s => path.basename(s.name));
        console.log(JSON.stringify({ kind: 'core-regression', mode: full ? 'full' : 'core', ...summary,
            optionalSkip: 'luna-real-clock-600-per-minute',
            excludedLiveSuite: full ? 'api-integration.test.js (requires separately authorized live server)' : undefined }));
        return summary.ok ? 0 : 1;
    } catch (error) {
        // Error text and Jest output can contain URLs, credentials and fixture bodies.
        const known = new Set(['ISOLATION_REQUIRED', 'INVALID_ARGUMENTS', 'REQUIRED_SUITE_MISSING', 'REDIS_OWNER_MISMATCH']);
        console.log(JSON.stringify({ kind: 'core-regression', ok: false,
            reason: known.has(error.message) ? error.message : 'RUNNER_FAILED' }));
        return 1;
    } finally {
        if (tempDir) {
            try { fs.rmSync(tempDir, { recursive: true }); }
            catch {
                console.log(JSON.stringify({ kind: 'core-regression', ok: false, reason: 'CLEANUP_FAILED' }));
                return 1;
            }
        }
    }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main();
