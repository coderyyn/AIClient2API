import { ProviderPoolManager } from '../src/providers/provider-pool-manager.js';
import requestContext from '../src/utils/context.js';
import { createProviderStateEvent, applyProviderStateEvent } from '../src/runtime/provider-state-event.js';

jest.mock('../src/providers/adapter.js', () => ({ getServiceAdapter: jest.fn(), getRegisteredProviders: () => ['openai-codex-oauth'], invalidateServiceAdapter: jest.fn() }));
jest.mock('../src/ui-modules/event-broadcast.js', () => ({ broadcastEvent: jest.fn() }));
const type = 'openai-codex-oauth';
const managers = [];
function setup(extra = {}) {
    const manager = new ProviderPoolManager({ [type]: [{ uuid: 'Test-1', isHealthy: true, lastKnownCodexPlan: 'pro', concurrencyLimit: 2,
        lunaConcurrencyLimit: 2, nonLunaConcurrencyLimit: 1, ...extra }] }, { persistenceEnabled: false, saveDebounceTime: 3600000 });
    jest.spyOn(manager, '_filterCodexProvidersByTokenQuota').mockImplementation((_type, providers) => providers);
    managers.push(manager);
    return manager;
}
afterEach(() => { managers.splice(0).forEach(manager => clearTimeout(manager.saveTimer)); jest.restoreAllMocks(); });

test('unscoped single-process releases decrement exactly the acquired group and retain the total gate', async () => {
    const manager = setup();
    await manager.acquireSlot(type, 'gpt-6-sol');
    await expect(manager.acquireSlot(type, 'gpt-6-sol')).rejects.toMatchObject({ status: 429 });
    await manager.acquireSlot(type, 'gpt-6-luna');
    await expect(manager.acquireSlot(type, 'gpt-6-luna')).rejects.toMatchObject({ status: 429 });
    const state = manager.providerStatus[type][0].state;
    expect(state.groupActiveCounts).toEqual({ nonLuna: 1, luna: 1 });
    manager.releaseSlot(type, 'Test-1');
    expect(state.groupActiveCounts).toEqual({ nonLuna: 1, luna: 0 });
    manager.releaseSlot(type, 'Test-1');
    expect(state.activeCount).toBe(0);
    expect(state.groupActiveCounts).toEqual({ nonLuna: 0, luna: 0 });
    await manager.acquireSlot(type, 'gpt-6-sol');
    manager.releaseSlot(type, 'Test-1');
});

test.each([0, null, ''])('empty or zero group fields (%p) cannot remove the total gate', async value => {
    const manager = setup({ concurrencyLimit: 1, lunaConcurrencyLimit: value, nonLunaConcurrencyLimit: value });
    await manager.acquireSlot(type, 'gpt-6-luna');
    await expect(manager.acquireSlot(type, 'gpt-6-sol')).rejects.toMatchObject({ status: 429 });
    manager.releaseSlot(type, 'Test-1');
});

test('request contexts can release interleaved Luna and non-Luna leases independently', async () => {
    const manager = setup();
    const first = {}, second = {};
    await requestContext.run(first, () => manager.acquireSlot(type, 'gpt-6-luna'));
    await requestContext.run(second, () => manager.acquireSlot(type, 'gpt-6-sol'));
    requestContext.run(first, () => manager.releaseSlot(type, 'Test-1'));
    expect(manager.providerStatus[type][0].state.groupActiveCounts).toEqual({ luna: 0, nonLuna: 1 });
    requestContext.run(second, () => manager.releaseSlot(type, 'Test-1'));
    expect(manager.providerStatus[type][0].state.activeCount).toBe(0);
});

test('queued requests recheck the group gate after waking', async () => {
    const manager = setup({ queueLimit: 3 });
    const lunaA = {}, lunaB = {}, nonA = {}, nonB = {};
    await requestContext.run(lunaA, () => manager.acquireSlot(type, 'gpt-6-luna'));
    await requestContext.run(lunaB, () => manager.acquireSlot(type, 'gpt-6-luna'));
    const first = requestContext.run(nonA, () => manager.acquireSlot(type, 'gpt-6-sol', { queueTimeout: 1000 }));
    const second = requestContext.run(nonB, () => manager.acquireSlot(type, 'gpt-6-sol', { queueTimeout: 1000 }));
    await new Promise(resolve => setImmediate(resolve));
    requestContext.run(lunaA, () => manager.releaseSlot(type, 'Test-1'));
    await first;
    requestContext.run(lunaB, () => manager.releaseSlot(type, 'Test-1'));
    await expect(second).rejects.toMatchObject({ status: 429 });
    expect(manager.providerStatus[type][0].state.groupActiveCounts.nonLuna).toBe(1);
    requestContext.run(nonA, () => manager.releaseSlot(type, 'Test-1'));
});

test('execution cannot publish account policies or smuggle them back through mutable state events', () => {
    const previous = process.env.RUNTIME_WORKER_ROLE;
    process.env.RUNTIME_WORKER_ROLE = 'execution';
    try {
        const manager = setup();
        expect(manager.persistenceEnabled).toBe(false);
        expect(() => manager.publishProviderConfig(type, [{ uuid: 'Test-1', identity: 'fixed' }])).toThrow('control-worker-only');
        const pools = { [type]: [{ uuid: 'Test-1', identity: 'legacy' }] };
        const event = createProviderStateEvent(type, { uuid: 'Test-1', identity: 'fixed', session: 'mapped', lunaRpmLimit: 1 }, 0);
        event.state.identity = 'fixed';
        event.state.session = 'mapped';
        applyProviderStateEvent(pools, event);
        expect(pools[type][0].identity).toBe('legacy');
        expect(pools[type][0].session).toBeUndefined();
    } finally {
        if (previous === undefined) delete process.env.RUNTIME_WORKER_ROLE; else process.env.RUNTIME_WORKER_ROLE = previous;
    }
});
