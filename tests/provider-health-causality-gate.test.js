// Deliberately red handoff gates. Do not skip or relax these assertions: the
// current health-frame merge still needs a causal conflict policy and a health
// version captured before the request starts, independently of its credential.
import { ProviderPoolManager } from '../src/providers/provider-pool-manager.js';
import { ensureRuntimeState, runtimeSnapshot, recordRuntimeChange, mergeRuntimeEvent } from '../src/runtime/provider-runtime-state.js';

jest.mock('../src/providers/adapter.js', () => ({ getServiceAdapter: jest.fn(), getRegisteredProviders: () => [], invalidateServiceAdapter: jest.fn() }));
jest.mock('../src/ui-modules/event-broadcast.js', () => ({ broadcastEvent: jest.fn() }));

const type = 'synthetic-provider';
function seed() {
    const config = { uuid: 'synthetic-health', usageCount: 7, isHealthy: true, errorCount: 0, scheduledRecoveryTime: null };
    ensureRuntimeState(type, config); return config;
}

test('concurrent health outcomes converge independently of delivery order without discarding valid consumption', () => {
    const initial = seed(), good = structuredClone(initial), bad = structuredClone(initial);
    const goodBefore = runtimeSnapshot(good), badBefore = runtimeSnapshot(bad);
    good.usageCount++; good.lastHealthStateTime = new Date().toISOString();
    bad.isHealthy = false; bad.errorCount = 1; bad.lastHealthStateTime = new Date().toISOString();
    bad.scheduledRecoveryTime = '2027-01-01T00:00:00Z';
    const success = recordRuntimeChange(type, good, goodBefore, 'z-worker', 0);
    const failure = recordRuntimeChange(type, bad, badBefore, 'a-worker', 0);
    const outcomes = [[success, failure], [failure, success]].map(events => {
        const target = structuredClone(initial);
        for (const event of events) mergeRuntimeEvent(target, event, 0);
        return { usageCount: target.usageCount, isHealthy: target.isHealthy, scheduledRecoveryTime: target.scheduledRecoveryTime };
    });
    const expected = { usageCount: 8, isHealthy: false, scheduledRecoveryTime: '2027-01-01T00:00:00Z' };
    expect(outcomes).toEqual([expected, expected]);
});

test('an old same-generation request may finish consumption but cannot clear a newer failure', () => {
    const manager = new ProviderPoolManager({ [type]: [seed()] }, { persistenceEnabled: false, logLevel: 'error' });
    const capturedBeforeFailure = manager.captureProviderConfig(manager._findProvider(type, 'synthetic-health').config);
    manager.markProviderUnhealthyImmediately(type, capturedBeforeFailure, 'synthetic newer failure');
    manager.markProviderRequestSucceeded(type, capturedBeforeFailure);
    const current = manager._findProvider(type, 'synthetic-health').config;
    expect(current.usageCount).toBe(8);
    expect(current.isHealthy).toBe(false);
});
