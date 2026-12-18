import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { assertIsolation, childEnvironment, assessReport, CORE_SUITES, OPTIONAL_LOAD_TEST } from '../scripts/ops/core-regression.mjs';

const env = { CORE_REGRESSION_ISOLATED: 'true', LUNA_POOL_HTTP_ISOLATED: 'true',
    LUNA_POOL_REDIS_CONTAINER: 'luna-smoke-int-synthetic', LUNA_POOL_REDIS_HOST: '127.0.0.1',
    LUNA_POOL_REDIS_PORT: '6379', LUNA_RETRY_TEST_REDIS_PORT: '6379' };
const isolation = { env, platform: 'linux', container: true, interfaces: [{ internal: true }] };
const assertion = (status = 'passed', title = 'synthetic') => ({ status, title });
const suite = (name, assertions = [assertion()]) => ({ name: `/work/tests/${name}`, status: 'passed', assertionResults: assertions });
const report = () => ({ success: true, testResults: CORE_SUITES.map(name => suite(name)) });

test('isolation fails closed before any Redis or Jest access', () => {
    assert.doesNotThrow(() => assertIsolation(isolation));
    for (const change of [{ platform: 'win32' }, { container: false }, { interfaces: [] },
        { interfaces: [{ internal: false }] }, { env: {} }, { env: { ...env, LUNA_POOL_REDIS_HOST: 'service' } },
        { env: { ...env, LUNA_RETRY_TEST_REDIS_PORT: '6380' } }]) {
        assert.throws(() => assertIsolation({ ...isolation, ...change }), /ISOLATION_REQUIRED/);
    }
});

test('child receives only synthetic isolated service settings', () => {
    const child = childEnvironment({ ...env, API_KEY: 'secret', TEST_SERVER_BASE_URL: 'https://service',
        NODE_OPTIONS: '--require=secret', HTTPS_PROXY: 'secret' }, '/tmp/synthetic');
    for (const key of ['API_KEY', 'TEST_SERVER_BASE_URL', 'NODE_OPTIONS', 'HTTPS_PROXY']) assert.equal(child[key], undefined);
    assert.equal(child.CORE_BUSINESS_HTTP_ISOLATED, 'true');
    for (const key of ['RPM_TEST_REDIS_PORT', 'QUOTA_TEST_REDIS_PORT', 'EDGE_ADMISSION_TEST_REDIS_PORT']) assert.equal(child[key], '6379');
});

test('every required suite must exist in report and execute passing assertions', () => {
    assert.equal(assessReport(report(), 0).ok, true);
    assert.equal(assessReport(report(), null).ok, false);
    assert.equal(assessReport(report(), 1).ok, false);
    assert.equal(assessReport({ success: true, testResults: [] }, 0).ok, false);
    for (const transform of [r => r.testResults.pop(), r => r.testResults[0].assertionResults = [],
        r => r.testResults[0].status = 'pending', r => r.success = false,
        r => r.testResults[0].assertionResults = [assertion('failed')],
        r => r.testResults[0].assertionResults.push(assertion('pending')),
        r => r.testResults[0].assertionResults.push(assertion('todo'))]) {
        const r = report(); transform(r); assert.equal(assessReport(r, 0).ok, false);
    }
});

test('only the exact opt-in load assertion may skip, alongside executed tests', () => {
    const r = report();
    r.testResults[0].assertionResults.push(assertion('pending', OPTIONAL_LOAD_TEST));
    assert.equal(assessReport(r, 0).ok, true);
    assert.equal(assessReport(r, 0).optionalSkipped, 1);
    r.testResults[0].status = 'focused';
    assert.equal(assessReport(r, 0).ok, true);
    r.testResults[0].assertionResults.push(assertion('pending', OPTIONAL_LOAD_TEST));
    assert.equal(assessReport(r, 0).ok, false);
    r.testResults[0].assertionResults.pop();
    r.testResults[0].assertionResults.shift();
    assert.equal(assessReport(r, 0).ok, false);
    r.testResults[0] = suite('unrelated.test.js', [assertion(), assertion('pending', OPTIONAL_LOAD_TEST)]);
    assert.equal(assessReport(r, 0, []).ok, false);
});

test('full mode rejects skipped or failed non-core suites too', () => {
    const r = report(); r.testResults.push(suite('extra.test.js', [assertion('pending')]));
    assert.equal(assessReport(r, 0).ok, false);
});

test('CLI without isolation refuses with a sanitized nonzero result', () => {
    const child = spawnSync(process.execPath, ['scripts/ops/core-regression.mjs'], {
        cwd: new URL('..', import.meta.url), env: { PATH: process.env.PATH, SECRET: 'never-print-this' }, encoding: 'utf8'
    });
    assert.equal(child.status, 1);
    assert.deepEqual(JSON.parse(child.stdout), { kind: 'core-regression', ok: false, reason: 'ISOLATION_REQUIRED' });
    assert.equal(child.stderr, '');
    assert.equal(child.stdout.includes('never-print-this'), false);
});
