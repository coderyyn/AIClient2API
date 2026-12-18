import { beforeEach, afterEach, expect, jest, test } from '@jest/globals';

let manager;
let getterError;
let importAttempts;
let importFailures;
let plugin;

beforeEach(async () => {
    jest.resetModules();
    manager = null;
    getterError = null;
    importAttempts = 0;
    importFailures = 0;
    jest.doMock('../src/services/service-manager.js', () => {
        importAttempts++;
        if (importFailures-- > 0) throw new Error('synthetic import failure');
        return { getProviderPoolManager() {
            if (getterError) throw getterError;
            return manager;
        } };
    });
    plugin = (await import('../src/plugins/api-potluck/index.js')).default;
});

afterEach(() => {
    jest.dontMock('../src/services/service-manager.js');
    jest.restoreAllMocks();
});

const completed = () => plugin.hooks.onRequestCompleted({
    requestId: 'synthetic-lifecycle', potluckQuotaReservationId: 'synthetic-reservation',
    response: { httpStatus: 200 }
});

test('local stream settlement trusts server evidence only and keeps cancellation separate from quota', async () => {
    const { CODEX_STREAM_SETTLEMENT } = await import('../src/utils/codex-stream-settlement.js');
    const settle = jest.fn(), release = jest.fn();
    manager = { coordination: { settlePotluckDailyQuota: settle, releasePotluckDailyQuota: release } };
    for (const [id,response] of [
        ['synthetic-ignored',{httpStatus:200,codexStreamSettlement:'release'}],
        ['synthetic-no-output',{httpStatus:200,[CODEX_STREAM_SETTLEMENT]:'release'}],
        ['synthetic-partial',{httpStatus:499,clientAborted:true,[CODEX_STREAM_SETTLEMENT]:'settle'}]
    ]) await plugin.hooks.onRequestCompleted({requestId:id,potluckQuotaReservationId:id,response});
    expect(release.mock.calls).toEqual([['synthetic-no-output']]);
    expect(settle.mock.calls).toEqual([['synthetic-ignored'],['synthetic-partial']]);
});

test('reads a late manager and each replacement instance through the cached module', async () => {
    await completed();
    const first = jest.fn().mockResolvedValue({ status: 'settled' });
    manager = { coordination: { settlePotluckDailyQuota: first } };
    await completed();
    const second = jest.fn().mockResolvedValue({ status: 'already-settled' });
    manager = { coordination: { settlePotluckDailyQuota: second } };
    await completed();
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledWith('synthetic-reservation');
    expect(importAttempts).toBe(1);
});

test('failed imports surface and retry on the next call without a retry loop', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    importFailures = 1;
    await completed();
    expect(importAttempts).toBe(1);
    expect(plugin.getRuntimeMetrics().finalizeErrors).toBe(1);
    const settle = jest.fn().mockResolvedValue({ status: 'settled' });
    manager = { coordination: { settlePotluckDailyQuota: settle } };
    await completed();
    expect(importAttempts).toBe(2);
    expect(settle).toHaveBeenCalledTimes(1);
    expect(plugin.getRuntimeMetrics().finalizeErrors).toBe(1);
});

test('manager getter errors are surfaced rather than cached as an absent manager', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    getterError = new Error('synthetic manager getter failure');
    await completed();
    await completed();
    expect(plugin.getRuntimeMetrics().finalizeErrors).toBe(2);
    expect(warn.mock.calls.flat().join(' ')).toContain(getterError.message);
    expect(importAttempts).toBe(1);
});


test('failed completion releases one reservation and only its own pending usage', async () => {
 const release=jest.fn().mockResolvedValue({status:'released'}),settle=jest.fn();
 manager={coordination:{releasePotluckDailyQuota:release,settlePotluckDailyQuota:settle}};
 for(const requestId of ['failed-no-content','other-pending'])await plugin.hooks.onStreamChunk({requestId,nativeChunk:{usage:{input_tokens:2,total_tokens:2}},usageAttempt:{attemptId:requestId,status:'error',usageKnown:true}});
 expect(plugin.getRuntimeMetrics().pendingUsage).toBe(2);
 await plugin.hooks.onRequestCompleted({requestId:'failed-no-content',potluckQuotaReservationId:'one-reservation',response:{httpStatus:504}});
 expect(release).toHaveBeenCalledTimes(1);expect(release).toHaveBeenCalledWith('one-reservation');expect(settle).not.toHaveBeenCalled();
 expect(plugin.getRuntimeMetrics().pendingUsage).toBe(1);
 await plugin.hooks.onRequestCompleted({requestId:'other-pending',response:{httpStatus:499,clientAborted:true}});
 expect(plugin.getRuntimeMetrics().pendingUsage).toBe(0);
});
