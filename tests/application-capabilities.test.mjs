import test from 'node:test';
import assert from 'node:assert/strict';
import { DYNAMIC_OFFICIAL_CATALOG_ENABLED, NATIVE_QUALITY_ENABLED } from '../src/runtime/application-capabilities.js';
import { prepareMixedCatalogCandidates, allowsMixedCatalogModel, validateMixedCatalogSend } from '../src/services/gpt-mixed-catalog.js';
import { NativeQualityMonitor, startNativeQualityMonitor } from '../src/services/native-quality-monitor.js';
import { NativeQualityTransport } from '../src/services/native-quality-transport.js';
import { mixedCandidateRejection } from '../src/services/gpt-mixed-routing.js';
test('release has an explicit source capability pair', () => {
    assert.equal(typeof DYNAMIC_OFFICIAL_CATALOG_ENABLED, 'boolean'); assert.equal(NATIVE_QUALITY_ENABLED, DYNAMIC_OFFICIAL_CATALOG_ENABLED);
});
test('recovery source rejects dynamic/old-cached qualification at entry and final send with every legacy switch enabled', { skip: DYNAMIC_OFFICIAL_CATALOG_ENABLED }, async () => {
    const config = { GPT_MIXED_ROUTING_ENABLED: true, MODEL_PROVIDER: 'openai-codex-oauth' };
    assert.deepEqual(await prepareMixedCatalogCandidates({}, config, 'gpt-6.3-astra-fast', 'priority'), {});
    assert.equal(allowsMixedCatalogModel('openaiResponses-custom', { uuid: 'synthetic' }, 'gpt-6.3-astra-fast', {}), false);
    await assert.rejects(validateMixedCatalogSend({ catalog: { expires: Date.now() + 5000 } }), /authorization changed/);
    for (const model of ['gpt-6-luna', 'gpt-6-sol-spark']) assert.equal(allowsMixedCatalogModel('openaiResponses-custom', {}, model, {}), false);
});
test('recovery source blocks monitor startup and direct late transport before any store/preparation/send', { skip: NATIVE_QUALITY_ENABLED }, async () => {
    assert.equal(startNativeQualityMonitor({ env: { RUNTIME_WORKER_ROLE: 'control', NATIVE_QUALITY_MONITOR_STORE: '/synthetic' } }), null);
    const monitor = new NativeQualityMonitor({ store: {}, env: {} });
    assert.throws(() => monitor.start(), /CAPABILITY_DISABLED/);
    monitor.enabled = () => true; assert.equal((await monitor.tick()).outcome, 'disabled');
    await assert.rejects(monitor.runWindow(0, new AbortController().signal), /CAPABILITY_DISABLED/);
    let prepared = 0, sent = 0;
    const transport = Object.assign(Object.create(NativeQualityTransport.prototype), { verify: async () => { prepared++; }, send: async () => { sent++; } });
    await assert.rejects(transport.execute({}, {}, new AbortController().signal, async () => {}), /CAPABILITY_DISABLED/);
    assert.equal(prepared, 0); assert.equal(sent, 0);
});
test('static Luna exception remains explicit and does not dynamically admit Spark or arbitrary models', () => {
    const provider = { uuid: 'synthetic', isHealthy: true, supportedModels: ['gpt-6-luna'] };
    assert.equal(mixedCandidateRejection('openaiResponses-custom', provider, 'gpt-6-luna'), null);
    assert.equal(mixedCandidateRejection('openaiResponses-custom', provider, 'gpt-6-sol-spark'), 'MODEL_CATALOG_UNAVAILABLE');
    assert.equal(mixedCandidateRejection('openaiResponses-custom', provider, 'gpt-unknown'), 'MODEL_CATALOG_UNAVAILABLE');
});
