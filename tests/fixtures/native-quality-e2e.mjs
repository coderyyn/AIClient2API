// Task-owned Go test supplies a loopback sidecar/proxy and a synthetic CA.
// No public network, real account, browser state or production config is used.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'native-quality-e2e-'));
process.chdir(directory);
const { NativeQualityStore } = await import('../../src/services/native-quality-store.js');
const { NativeQualityMonitor } = await import('../../src/services/native-quality-monitor.js');
const { NativeQualityTransport } = await import('../../src/services/native-quality-transport.js');
const { proxyRouteHash } = await import('../../src/utils/proxy-pool-store.js');
const { qualityWindow, QUALITY_WINDOW_MS } = await import('../../src/services/native-quality-policy.js');
const [sidecarUrl, proxyUrl, binary] = process.argv.slice(2);
assert.equal(new URL(sidecarUrl).hostname, '127.0.0.1');
assert.equal(new URL(proxyUrl).hostname, '127.0.0.1');
fs.mkdirSync('configs');
const uuid = 'synthetic-e2e-account';
const claims = { sub: 'synthetic-e2e-subject', exp: Date.now() / 1000 + 3600,
    'https://api.openai.com/auth': { chatgpt_account_id: 'synthetic-e2e-account-id' } };
fs.writeFileSync('credential.json', JSON.stringify({ access_token: `synthetic.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.synthetic`, account_id: 'synthetic-e2e-account-id' }), { mode: 0o600 });
fs.writeFileSync('configs/usage-cache.json', JSON.stringify({ timestamp: new Date().toISOString(), providers: { 'openai-codex-oauth': { instances: [{ uuid, usageObservedAt: new Date().toISOString(),
    usage: { summary: { plan: 'pro' }, items: [{ id: 'primary_window', percent: 0 }, { id: 'secondary_window', percent: 0 }] } }] } } }));
const proxy = { id: 'synthetic-e2e-proxy', url: proxyUrl, enabled: true };
proxy.geo = { status: 'verified', routeHash: proxyRouteHash(proxy), ip: '192.0.2.1', countryCode: 'US', timezone: 'UTC' };
fs.writeFileSync('configs/proxy-pools.json', JSON.stringify([proxy]));
let acquired = 0, released = 0;
const config = { uuid, isHealthy: true, lastKnownCodexPlan: 'pro',
    CODEX_OAUTH_CREDS_FILE_PATH: path.join(directory, 'credential.json'), PROXY_ID: proxy.id,
    TLS_SIDECAR_ENABLED: !binary, TLS_SIDECAR_ENABLED_PROVIDERS: binary ? [] : ['openai-codex-oauth'], codexGpt6Model: 'gpt-6-luna' };
const original = structuredClone(config);
const manager = { providerStatus: { 'openai-codex-oauth': [{ config }] }, coordination: {
    acquireNativeQuality: async () => ({ leaseId: `synthetic-${++acquired}` }), renewNativeQuality: async () => true, release: async () => { released++; }
} };
const sidecar = binary ? { isReady: () => false, getBaseUrl: () => assert.fail('business listener used') }
    : { isReady: () => true, getBaseUrl: () => sidecarUrl };
const store = new NativeQualityStore(path.join(directory, 'private'));
let now = qualityWindow(Date.now()) + 1000;
const env = { RUNTIME_WORKER_ROLE: 'control', RUNTIME_MULTI_WORKER_ENABLED: 'true', NATIVE_QUALITY_MONITOR_TARGET: os.hostname(),
    NATIVE_QUALITY_MONITOR_RELEASE: '1'.repeat(40), RUNTIME_DEPLOYMENT_EPOCH: 'synthetic-e2e' };
const monitor = new NativeQualityMonitor({ store, manager, transport: new NativeQualityTransport({ manager, sidecar, binary }), env, now: () => now, fleetReady: () => true }).start();
store.set('control', { enabled: true, nonce: monitor.binding.nonce, effectiveFrom: qualityWindow(now) + QUALITY_WINDOW_MS });
for (let elapsed = 0; elapsed < QUALITY_WINDOW_MS; elapsed += 60000) { now += 60000; assert.equal(store.renewOwner(monitor.token, now), true); }
assert.equal((await monitor.tick({ manual: true })).outcome, 'finished');
const snapshot = monitor.status();
assert.equal(snapshot.identities.length, 1);
assert.ok(['matched', 'mismatch', 'low_confidence'].includes(snapshot.identities[0].records[0].kind));
assert.equal(acquired, 3); assert.equal(released, 3);
assert.equal(store.db.prepare("SELECT COUNT(*) n FROM claims WHERE status='complete'").get().n, 3);
assert.equal((await monitor.tick()).outcome, 'window_already_claimed');
assert.equal(config.codexGpt6Model, 'gpt-6-luna');
assert.deepEqual(config, original);
assert.doesNotMatch(store.db.prepare('SELECT result FROM observations').get().result, /"text"|access_token|127\.0\.0\.1|synthetic-e2e-account-id/);
console.log(JSON.stringify({ e2e: 'complete', sends: acquired, released, kind: snapshot.identities[0].records[0].kind, rawStored: false }));
await monitor.stop();
