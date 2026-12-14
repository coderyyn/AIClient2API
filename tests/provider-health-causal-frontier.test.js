import { ProviderPoolManager } from '../src/providers/provider-pool-manager.js';
import { ensureRuntimeState, runtimeSnapshot, recordRuntimeChange, mergeRuntimeEvent, mergeRuntimeSnapshot, mergeProviderPolicy } from '../src/runtime/provider-runtime-state.js';
import requestContext from '../src/utils/context.js';
import { beginOpenAIQuotaAttempt, finishOpenAIQuotaAttempt } from '../src/services/openai-quota-recovery.js';
import { handleStreamRequest, handleUnaryRequest } from '../src/utils/common.js';
import { EventEmitter } from 'node:events';

jest.mock('../src/providers/adapter.js', () => ({ getServiceAdapter: jest.fn(), getRegisteredProviders: () => [], invalidateServiceAdapter: jest.fn() }));
jest.mock('../src/ui-modules/event-broadcast.js', () => ({ broadcastEvent: jest.fn() }));
const type = 'synthetic-causal';
const managers = [];
const seed = () => {
    const config = { uuid: 'causal', usageCount: 7, isHealthy: true, errorCount: 0, scheduledRecoveryTime: null };
    ensureRuntimeState(type, config); return config;
};
const manager = initial => {
    const m = new ProviderPoolManager({ [type]: [structuredClone(initial)] }, { persistenceEnabled: false, logLevel: 'error' });
    managers.push(m); return m;
};
afterEach(() => { for (const m of managers.splice(0)) { clearTimeout(m.saveTimer); clearTimeout(m.stateEventTimer); } });
const configOf = m => m._findProvider(type, 'causal').config;
function change(config, source, patch) {
    const before = runtimeSnapshot(config); Object.assign(config, patch);
    return recordRuntimeChange(type, config, before, source, 0);
}
const failure = (config, source, count = 1, recovery = '2027-01-01T00:00:00Z') => change(config, source,
    { isHealthy: false, errorCount: count, lastErrorMessage: `synthetic-${count}`, scheduledRecoveryTime: recovery });
const recovery = (config, source) => change(config, source,
    { isHealthy: true, errorCount: 0, lastErrorMessage: null, scheduledRecoveryTime: null });
function permutations(values) { return values.length ? values.flatMap((v, i) => permutations(values.filter((_, j) => i !== j)).map(rest => [v, ...rest])) : [[]]; }

test('two concurrent sources and a partial observed recovery converge in every order', () => {
    const initial = seed(), a = structuredClone(initial), b = structuredClone(initial);
    const fa = failure(a, 'a'), fb = failure(b, 'b', 2), ra = recovery(a, 'recovery');
    for (const order of permutations([fa, fb, ra])) {
        const target = structuredClone(initial);
        for (const event of order) mergeRuntimeEvent(target, event, 0);
        expect(target).toMatchObject({ isHealthy: false, errorCount: 2, usageCount: 7 });
        expect(target._runtimeState.healthCausal.recovered.a).toBe(1);
        const restart = manager(JSON.parse(JSON.stringify(target)));
        const captured = restart.captureProviderConfig(configOf(restart));
        restart.markProviderHealthCheckSucceeded(type, captured, 'synthetic');
        expect(configOf(restart)).toMatchObject({ isHealthy: true, errorCount: 0, scheduledRecoveryTime: null, usageCount: 7 });
        mergeRuntimeEvent(configOf(restart), fb, 0);
        expect(configOf(restart).isHealthy).toBe(true);
    }
});

test('same-source cumulative failures and recoveries survive reverse delivery and duplication', () => {
    const initial = seed(), worker = structuredClone(initial);
    const events = [failure(worker, 'owner'), recovery(worker, 'owner'), failure(worker, 'owner', 3)];
    for (const order of permutations(events)) {
        const target = structuredClone(initial);
        for (const event of [...order, ...events]) mergeRuntimeEvent(target, event, 0);
        expect(target).toMatchObject({ isHealthy: false, errorCount: 3 });
        const restored = structuredClone(target);
        const recovered = recovery(worker, 'owner');
        mergeRuntimeEvent(restored, recovered, 0);
        mergeRuntimeEvent(restored, events[2], 0);
        expect(restored.isHealthy).toBe(true);
        // Keep each permutation independent of the final recovery above.
        Object.assign(worker, structuredClone(target));
    }
});

test('recovery of both observed failures cannot clear a third concurrent failure in any order', () => {
    const initial = seed(), a = structuredClone(initial), b = structuredClone(initial), c = structuredClone(initial);
    const fa = failure(a, 'a'), fb = failure(b, 'b'), fc = failure(c, 'c', 3, null);
    mergeRuntimeEvent(a, fb, 0);
    const recovered = recovery(a, 'recover-both');
    for (const order of permutations([fa, fb, fc, recovered])) {
        const target = structuredClone(initial);
        for (const event of order) mergeRuntimeEvent(target, event, 0);
        expect(target).toMatchObject({ isHealthy: false, errorCount: 3, scheduledRecoveryTime: null });
    }
});

test('partial local recovery clears only its captured frontier and publishes metadata even when another failure survives', () => {
    const initial = seed(), a = structuredClone(initial), b = structuredClone(initial), m = manager(initial);
    mergeRuntimeEvent(configOf(m), failure(a, 'a'), 0);
    const captured = m.captureProviderConfig(configOf(m));
    mergeRuntimeEvent(configOf(m), failure(b, 'b', 2), 0);
    m.runtimeBaselines.set(`${type}/causal`, runtimeSnapshot(configOf(m)));
    m.markProviderRequestSucceeded(type, captured);
    const current = configOf(m), event = m.pendingStateEvents.get(type).get('causal');
    expect(current).toMatchObject({ usageCount: 8, isHealthy: false, errorCount: 2 });
    expect(event.healthCausal.recovered.a).toBe(1);
    expect(event.healthCausal.recovered.b).toBeUndefined();
});

test('UUID-only common completion uses the selection capture; a saved attempt capture survives reselection', async () => requestContext.run({}, async () => {
    const m = manager(seed());
    m.captureProviderConfig(configOf(m), type);
    const attempt = m.getCapturedProviderConfig(type, 'causal');
    m.markProviderUnhealthyImmediately(type, attempt, 'later');
    m.markProviderRequestSucceeded(type, { uuid: 'causal' });
    expect(configOf(m)).toMatchObject({ isHealthy: false, usageCount: 8 });
    m.captureProviderConfig(configOf(m), type); // A new operation observes the failure.
    m.markProviderRequestSucceeded(type, attempt); // Previous callback still uses its own capture.
    expect(configOf(m)).toMatchObject({ isHealthy: false, usageCount: 9 });
    m.markProviderRequestSucceeded(type, m.getCapturedProviderConfig(type, 'causal'));
    expect(configOf(m)).toMatchObject({ isHealthy: true, usageCount: 10 });
}));

test('health check and subthreshold error state are protected from stale success without creating consumption', () => {
    const m = manager(seed()), old = m.captureProviderConfig(configOf(m));
    m.markProviderHealthCheckFailed(type, old, 'new error', 'synthetic');
    const count = configOf(m).errorCount;
    m.markProviderHealthCheckSucceeded(type, old, 'synthetic');
    expect(configOf(m)).toMatchObject({ errorCount: count, usageCount: 7 });
    m.markProviderHealthCheckSucceeded(type, m.captureProviderConfig(configOf(m)), 'synthetic');
    expect(configOf(m)).toMatchObject({ isHealthy: true, errorCount: 0, usageCount: 7 });
});

test('same-sequence authoritative snapshots merge newly learned failure frontiers without consumption', () => {
    const initial = seed(), a = structuredClone(initial), b = structuredClone(initial);
    mergeRuntimeEvent(initial, failure(a, 'a'), 0);
    const target = structuredClone(initial);
    mergeRuntimeEvent(initial, failure(b, 'b', 3), 0);
    // Both target and incoming already know source a's contribution checkpoint.
    mergeRuntimeSnapshot(target, initial); mergeRuntimeSnapshot(target, initial);
    expect(target).toMatchObject({ usageCount: 7, isHealthy: false, errorCount: 3 });
    expect(target._runtimeState.healthCausal.failures.b.seq).toBe(1);
});

test('retained checkpoint restores health after an old writer clears display fields; legacy healthy packets cannot recover', () => {
    const initial = seed(), worker = structuredClone(initial);
    const bad = failure(worker, 'a'); mergeRuntimeEvent(initial, bad, 0);
    const oldWriter = structuredClone(initial); Object.assign(oldWriter, { isHealthy: true, errorCount: 0, scheduledRecoveryTime: null });
    const m = manager(oldWriter);
    expect(configOf(m)).toMatchObject({ isHealthy: false, errorCount: 1 });
    const legacy = { ...bad, source: 'legacy', sequence: 1, contribution: 1, healthCausal: undefined,
        state: { usageCount: 8, isHealthy: true, errorCount: 0 }, versions: { health: [10000, 'legacy'] } };
    mergeRuntimeEvent(configOf(m), legacy, 0);
    expect(configOf(m)).toMatchObject({ isHealthy: false, errorCount: 1, usageCount: 8 });
});

test('a retained healthy checkpoint never erases a failure written by an older binary', () => {
    const initial = seed();
    initial.isHealthy = false; initial.errorCount = 4; initial.lastErrorMessage = 'synthetic-downgrade-failure';
    const m = manager(initial), current = configOf(m);
    expect(current).toMatchObject({ isHealthy: false, errorCount: 4, usageCount: 7 });
    expect(current._runtimeState.healthCausal.failures.legacyCheckpoint.seq).toBe(1);
    m.markProviderHealthCheckSucceeded(type, m.captureProviderConfig(current));
    expect(current.isHealthy).toBe(true);
});

test.each(['reauthorize', 'archive', 'reset'])('%s rejects old generation health and consumption after restart', action => {
    const initial = seed(), old = structuredClone(initial), event = failure(old, 'old');
    event.contribution = 1;
    const next = mergeProviderPolicy(type, initial, { ...initial, ...(action === 'archive' ? { isArchived: true } : {}) }, { action, revision: 1 });
    const m = manager(next);
    expect(mergeRuntimeEvent(configOf(m), event, 1)).toBe(false);
    expect(configOf(m).usageCount).toBe(7);
});

test('old business success preserves new recovery plan, quota state, disabled policy and bucket cooldowns', () => {
    const m = manager(seed()), captured = m.captureProviderConfig(configOf(m));
    const current = configOf(m);
    current.isDisabled = true;
    current.openaiQuotaRecovery = { phase: 'waiting', version: 'synthetic', recoveryAt: 1900000000000 };
    current.codexQuotaHealth = { general: { isHealthy: false, version: 'quota' } };
    current.codexRateLimitCooldown = { general: { isCoolingDown: true, version: 'cooldown' } };
    m.markProviderUnhealthyWithRecoveryTime(type, captured, 'quota', '2027-01-01T00:00:00Z');
    const before = structuredClone(current);
    m.markProviderRequestSucceeded(type, captured);
    expect(current).toMatchObject({ isDisabled: true, isHealthy: false, usageCount: 8,
        errorCount: before.errorCount, scheduledRecoveryTime: before.scheduledRecoveryTime,
        openaiQuotaRecovery: before.openaiQuotaRecovery, codexQuotaHealth: before.codexQuotaHealth,
        codexRateLimitCooldown: before.codexRateLimitCooldown });
});

test('a legal old OpenAI success still consumes once while a new quota recovery wait remains pending', () => {
    const openai = 'openaiResponses-custom', initial = seed();
    const m = new ProviderPoolManager({ [openai]: [initial] }, { persistenceEnabled: false, logLevel: 'error' }); managers.push(m);
    const current = m._findProvider(openai, initial.uuid).config, captured = m.captureProviderConfig(current);
    current.openaiQuotaRecovery = { phase: 'blocked', version: 'later-quota', recoveryAt: null };
    m.markProviderUnhealthyWithRecoveryTime(openai, captured, 'synthetic-quota');
    m.markProviderRequestSucceeded(openai, captured);
    expect(current).toMatchObject({ isHealthy: false, usageCount: 8, openaiQuotaRecovery: { phase: 'blocked', version: 'later-quota' } });
});

test('real manager quota trial success recovers the failure observed before its generation request', async () => {
    const openai = 'openaiResponses-custom', initial = { uuid: 'quota-causal', usageCount: 7, isHealthy: false,
        openaiQuotaRecovery: { phase: 'waiting', version: 'old-wait', recoveryAt: Date.now() - 1000 }, errorCount: 1 };
    const m = new ProviderPoolManager({ [openai]: [initial] }, { persistenceEnabled: false, logLevel: 'error' }); managers.push(m);
    await requestContext.run({ providerLeaseScope: { keyRef: 'synthetic-lease' } }, async () => {
        const ticket = await beginOpenAIQuotaAttempt(initial.uuid, m);
        expect(ticket.trial).toBe(true);
        await finishOpenAIQuotaAttempt(ticket);
    });
    expect(m._findProvider(openai, initial.uuid).config).toMatchObject({ isHealthy: true, errorCount: 0,
        usageCount: 7, scheduledRecoveryTime: null, openaiQuotaRecovery: { phase: 'normal' } });
});

test('an asynchronous quota trial success cannot recover an auth failure raised after generation started', async () => {
    const openai = 'openaiResponses-custom', initial = { uuid: 'quota-late', usageCount: 7, isHealthy: false,
        openaiQuotaRecovery: { phase: 'waiting', version: 'old-wait', recoveryAt: Date.now() - 1000 }, errorCount: 1 };
    const m = new ProviderPoolManager({ [openai]: [initial] }, { persistenceEnabled: false, logLevel: 'error' }); managers.push(m);
    await requestContext.run({ providerLeaseScope: { keyRef: 'synthetic-lease' } }, async () => {
        const ticket = await beginOpenAIQuotaAttempt(initial.uuid, m);
        m.markProviderUnhealthyImmediately(openai, ticket.config, 'later-auth');
        await finishOpenAIQuotaAttempt(ticket);
    });
    expect(m._findProvider(openai, initial.uuid).config).toMatchObject({ isHealthy: false, usageCount: 7 });
});

test.each(['performInitialHealthChecks', 'performHealthChecks'])('%s keeps the health basis captured before await', async method => {
    const m = manager(seed());
    m.globalConfig.SCHEDULED_HEALTH_CHECK = { enabled: true, interval: 0, providerTypes: [type] };
    let resolveCheck;
    const pending = new Promise(resolve => { resolveCheck = resolve; });
    jest.spyOn(m, '_checkProviderHealth').mockReturnValue(pending);
    const checking = m[method]();
    m.markProviderUnhealthyImmediately(type, m.captureProviderConfig(configOf(m)), 'failure-during-check');
    resolveCheck({ success: true, modelName: 'synthetic' }); await checking;
    expect(configOf(m)).toMatchObject({ isHealthy: false, usageCount: 7 });
    jest.restoreAllMocks();
});

class SyntheticResponse extends EventEmitter {
    constructor() { super(); this.body = ''; this.writableEnded = false; }
    writeHead(statusCode) { this.statusCode = statusCode; this.headersSent = true; }
    write(value) { this.body += String(value); }
    end(value = '') { this.body += String(value); this.writableEnded = true; }
}

test.each(['unary', 'stream'])('real common %s holds the original health basis across reselection', async mode => requestContext.run({}, async () => {
    const openai = 'openai', initial = seed();
    const m = new ProviderPoolManager({ [openai]: [initial] }, { persistenceEnabled: false, logLevel: 'error' }); managers.push(m);
    const current = m._findProvider(openai, initial.uuid).config;
    const captured = m.captureProviderConfig(current, openai);
    const during = () => {
        m.markProviderUnhealthyImmediately(openai, captured, 'later-failure');
        m.captureProviderConfig(current, openai); // Must not rebind this completion.
    };
    const service = { generateContent: async () => { during(); return { choices: [{ message: { content: 'synthetic' }, finish_reason: 'stop' }] }; },
        async *generateContentStream() { during(); yield { choices: [{ delta: { content: 'synthetic' }, finish_reason: 'stop' }] }; } };
    const handler = mode === 'unary' ? handleUnaryRequest : handleStreamRequest;
    await handler(new SyntheticResponse(), service, 'synthetic-model', { messages: [] }, openai, openai,
        'none', null, m, initial.uuid, 'synthetic', { maxRetries: 0, CONFIG: {} });
    expect(current).toMatchObject({ isHealthy: false, usageCount: 8 });
}));

test.each(['unary', 'stream'])('real common %s rejects old failure after reauthorization and same-UUID reselection', async mode => requestContext.run({}, async () => {
    const openai = 'openai', initial = seed();
    const m = new ProviderPoolManager({ [openai]: [initial] }, { persistenceEnabled: false, logLevel: 'error' }); managers.push(m);
    m.captureProviderConfig(m._findProvider(openai, initial.uuid).config, openai);
    const during = () => {
        m.publishProviderConfig(openai, [{ ...m._findProvider(openai, initial.uuid).config, OPENAI_API_KEY: 'synthetic-replacement' }], { action: 'reauthorize' });
        m.captureProviderConfig(m._findProvider(openai, initial.uuid).config, openai);
        throw Object.assign(new Error('synthetic-old-401'), { response: { status: 401 }, skipRetry: true });
    };
    const service = { generateContent: async () => during(), async *generateContentStream() { during(); } };
    const handler = mode === 'unary' ? handleUnaryRequest : handleStreamRequest;
    await handler(new SyntheticResponse(), service, 'synthetic-model', { messages: [] }, openai, openai,
        'none', null, m, initial.uuid, 'synthetic', { maxRetries: 0, CONFIG: {} });
    expect(m._findProvider(openai, initial.uuid).config).toMatchObject({ isHealthy: true, usageCount: 7 });
}));
