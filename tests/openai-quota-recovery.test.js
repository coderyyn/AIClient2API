import { Readable } from 'node:stream';
import axios from 'axios';
import requestContext from '../src/utils/context.js';
import { beginOpenAIQuotaAttempt, finishOpenAIQuotaAttempt, completeOpenAIQuotaBusiness,
    createQuotaWait, QUOTA_RETRY_MS, probeOpenAIKey } from '../src/services/openai-quota-recovery.js';
import { OpenAIResponsesApiService } from '../src/providers/openai/openai-responses-core.js';

jest.mock('axios', () => ({ create: jest.fn() }));
jest.mock('../src/services/gpt-mixed-routing.js', () => ({
    validateMixedSend: jest.fn(), validateMixedNativeSend: jest.fn(), hasMixedNativeAttempts: () => false, MIXED_KEY: 'openaiResponses-custom'
}));
jest.mock('../src/utils/proxy-utils.js', () => ({ configureTLSSidecar: config => config }));

const initial = Date.parse('2026-11-10T01:00:00Z');
const exhausted = code => Object.assign(new Error('Quota exhausted'), {
    response: { status: 429, data: { error: { code, type: 'insufficient_quota' } } }
});
function setup(state, coordination) {
    const config = { uuid: 'fixture', quotaResetDay: 11, openaiQuotaRecovery: structuredClone(state) };
    const manager = { coordination, _findProvider: () => ({ config }), _debouncedSave: jest.fn() };
    return { config, manager };
}
function business(manager, action, extra = {}) {
    return requestContext.run({ providerLeaseScope: { keyRef: 'sha256:fixture' },
        gptMixedState: { manager }, ...extra }, action);
}
beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    jest.setSystemTime(initial);
    jest.clearAllMocks();
});
afterEach(() => jest.useRealTimers());

test.each(['insufficient_quota', 'credit_balance_exhausted', 'usage_limit_reached'])(
    'initial %s waits until configured following-day noon', async code => {
        const { manager, config } = setup();
        const ticket = await beginOpenAIQuotaAttempt(config.uuid, manager);
        await finishOpenAIQuotaAttempt(ticket, exhausted(code));
        expect(config.isHealthy).toBe(false);
        expect(config.scheduledRecoveryTime).toBe('2026-11-12T04:00:00.000Z');
        await expect(business(manager, () => beginOpenAIQuotaAttempt(config.uuid))).rejects.toMatchObject({ code: 'OPENAI_QUOTA_RECOVERY_WAIT' });
    });

test('no date or invalid timezone remains blocked', async () => {
    expect(createQuotaWait({})).toMatchObject({ phase: 'blocked', recoveryAt: null });
    expect(createQuotaWait({ quotaResetDay: 11, quotaResetTimezone: 'invalid' }).phase).toBe('blocked');
});

test('standalone simultaneous requests claim exactly one attempt', async () => {
    const { manager, config } = setup(createQuotaWait({ quotaResetDay: 11 }));
    jest.setSystemTime(config.openaiQuotaRecovery.recoveryAt);
    const results = await Promise.allSettled(Array.from({ length: 50 }, () => business(manager, () => beginOpenAIQuotaAttempt(config.uuid))));
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
});

test('health checks cannot consume a recovery attempt', async () => {
    const { manager, config } = setup({ phase: 'waiting', version: 'old', recoveryAt: initial, updatedAt: new Date(initial).toISOString() });
    await expect(beginOpenAIQuotaAttempt(config.uuid, manager)).rejects.toMatchObject({ code: 'OPENAI_QUOTA_RECOVERY_WAIT' });
});

test.each(['isDisabled', 'isArchived'])('due recovery respects %s', async flag => {
    const { manager, config } = setup({ phase: 'waiting', version: 'old', recoveryAt: initial });
    config[flag] = true;
    await expect(business(manager, () => beginOpenAIQuotaAttempt(config.uuid))).rejects.toMatchObject({ code: 'OPENAI_QUOTA_RECOVERY_WAIT' });
    expect(config.openaiQuotaRecovery.version).toBe('old');
});

test('ordinary rate limits retain the existing policy and configured quota ignores Retry-After', async () => {
    const { manager, config } = setup();
    const normal = await beginOpenAIQuotaAttempt(config.uuid, manager);
    await finishOpenAIQuotaAttempt(normal, { response: { status: 429, data: { error: { code: 'rate_limit_exceeded' } } } });
    expect(config.openaiQuotaRecovery).toBeUndefined();
    const ticket = await beginOpenAIQuotaAttempt(config.uuid, manager);
    const error = exhausted('insufficient_quota');
    error.response.headers = { 'retry-after': '1' };
    await finishOpenAIQuotaAttempt(ticket, error);
    expect(config.scheduledRecoveryTime).toBe('2026-11-12T04:00:00.000Z');
});

test('daily attempts wait a full day, survive restart and return to monthly policy after success', async () => {
    const { manager, config } = setup({ phase: 'waiting', version: 'old', recoveryAt: initial, updatedAt: new Date(initial).toISOString() });
    for (let day = 0; day < 3; day++) {
        const ticket = await business(manager, () => beginOpenAIQuotaAttempt(config.uuid));
        jest.setSystemTime(Date.now() + 5000);
        await finishOpenAIQuotaAttempt(ticket, exhausted('credit_balance_exhausted'));
        const next = Date.now() + QUOTA_RETRY_MS;
        expect(config.openaiQuotaRecovery.recoveryAt).toBe(next);
        const restarted = setup(JSON.parse(JSON.stringify(config.openaiQuotaRecovery)));
        await expect(business(restarted.manager, () => beginOpenAIQuotaAttempt(config.uuid))).rejects.toMatchObject({ status: 429 });
        jest.setSystemTime(next);
    }
    const ticket = await business(manager, () => beginOpenAIQuotaAttempt(config.uuid));
    await finishOpenAIQuotaAttempt(ticket);
    expect(config.openaiQuotaRecovery.phase).toBe('normal');
    const next = await beginOpenAIQuotaAttempt(config.uuid, manager);
    await finishOpenAIQuotaAttempt(next, exhausted('insufficient_quota'));
    expect(config.openaiQuotaRecovery.recoveryAt).toBe(createQuotaWait(config).recoveryAt);
});

test('crashed attempt reopens in 24h and late successful result cannot overwrite new attempt', async () => {
    const { manager, config } = setup({ phase: 'waiting', version: 'old', recoveryAt: initial });
    const old = await business(manager, () => beginOpenAIQuotaAttempt(config.uuid));
    jest.setSystemTime(initial + QUOTA_RETRY_MS);
    const current = await business(manager, () => beginOpenAIQuotaAttempt(config.uuid));
    await finishOpenAIQuotaAttempt(old);
    expect(config.openaiQuotaRecovery.version).toBe(current.state.version);
    await finishOpenAIQuotaAttempt(current, exhausted('insufficient_quota'));
    expect(config.isHealthy).toBe(false);
});

test.each([401, 403, 502])('recovery error %s uses the expected wait policy', async status => {
    const { manager, config } = setup({ phase: 'waiting', version: 'old', recoveryAt: initial });
    const ticket = await business(manager, () => beginOpenAIQuotaAttempt(config.uuid));
    await finishOpenAIQuotaAttempt(ticket, Object.assign(new Error('failed'), { response: { status } }));
    expect(config.openaiQuotaRecovery.phase).toBe(status === 502 ? 'waiting' : 'blocked');
    expect(config.openaiQuotaRecovery.recoveryAt).toBe(status === 502 ? initial + QUOTA_RETRY_MS : null);
});

test.each([false, true])('only a completed business response confirms recovery (aborted=%s)', async aborted => {
    const { manager, config } = setup({ phase: 'waiting', version: 'old', recoveryAt: initial });
    await business(manager, async () => {
        const ticket = await beginOpenAIQuotaAttempt(config.uuid);
        await finishOpenAIQuotaAttempt(ticket);
        expect(config.openaiQuotaRecovery.phase).toBe('attempting');
        await completeOpenAIQuotaBusiness(requestContext.getStore(), { httpStatus: 200, clientAborted: aborted });
        expect(config.openaiQuotaRecovery.phase).toBe(aborted ? 'waiting' : 'normal');
    }, { runtimeRequest: {} });
});

test.each([false, true])('transport sends recovery request once on retryable error (stream=%s)', async stream => {
    const { manager, config } = setup({ phase: 'waiting', version: 'old', recoveryAt: initial });
    const request = jest.fn().mockRejectedValue(Object.assign(new Error('server error'), { response: { status: 503, data: {} } }));
    axios.create.mockReturnValue({ request });
    const service = new OpenAIResponsesApiService({ uuid: config.uuid, OPENAI_API_KEY: 'fixture-only', REQUEST_MAX_RETRIES: 3 });
    await business(manager, async () => {
        const consume = async () => {
            if (stream) for await (const event of service.streamApi('/responses', {})) { void event; }
            else await service.callApi('/responses', {});
        };
        await expect(consume()).rejects.toMatchObject({ openaiQuotaHandled: true });
    });
    expect(request).toHaveBeenCalledTimes(1);
});

test('stream interruption closes the attempt and waits 24 hours', async () => {
    const { manager, config } = setup({ phase: 'waiting', version: 'old', recoveryAt: initial });
    const request = jest.fn().mockResolvedValue({ status: 200,
        data: Readable.from(['data: {"type":"response.output_text.delta","delta":"x"}\n']) });
    axios.create.mockReturnValue({ request });
    const service = new OpenAIResponsesApiService({ uuid: config.uuid, OPENAI_API_KEY: 'fixture-only' });
    await business(manager, async () => {
        for await (const event of service.streamApi('/responses', {})) { void event; break; }
    });
    expect(config.openaiQuotaRecovery).toMatchObject({ phase: 'waiting', recoveryAt: initial + QUOTA_RETRY_MS });
});

describe('manual OpenAI usage refresh', () => {
    const selected = 'gpt-6-luna';
    function fixture() {
        const { manager, config } = setup(createQuotaWait({}));
        config.isHealthy = false;
        manager.markProviderHealthCheckSucceeded = jest.fn();
        const request = jest.fn().mockResolvedValueOnce({ data: { data:
            ['gpt-image-2', 'gpt-6-sol', 'gpt-unknown', selected].map(id => ({ id })) } });
        axios.create.mockReturnValue({ request });
        const adapter = new OpenAIResponsesApiService({ OPENAI_API_KEY: 'fixture' });
        return { manager, config, request, adapter };
    }
    test('completed text from the cheapest priced text model restores a blocked account', async () => {
        const { manager, config, request, adapter } = fixture();
        request.mockResolvedValueOnce({ data: { status: 'completed',
            output: [{ content: [{ type: 'output_text', text: 'OK' }] }] } });
        expect(await probeOpenAIKey(manager, config, adapter)).toEqual({ success: true, model: selected });
        expect(request.mock.calls[1][0]).toMatchObject({ method: 'post', url: '/responses',
            data: { model: selected, store: false, max_output_tokens: 512 } });
        expect(config).toMatchObject({ isHealthy: true, scheduledRecoveryTime: null, openaiQuotaRecovery: { phase: 'normal' } });
    });
    test.each([
        [exhausted('credit_balance_exhausted'), '额度已耗尽', true],
        [{ response: { status: 429, data: { error: { code: 'rate_limit_exceeded' } } } }, '临时限流', false]
    ])('upstream errors remain distinct and cannot recover the credential', async (error, message, changesQuota) => {
        const { manager, config, request, adapter } = fixture();
        const version = config.openaiQuotaRecovery.version;
        request.mockRejectedValueOnce(error);
        expect(await probeOpenAIKey(manager, config, adapter)).toMatchObject({ success: false, error: message });
        expect(config.isHealthy).toBe(false);
        expect(config.openaiQuotaRecovery.version !== version).toBe(changesQuota);
    });
    test('empty completed output cannot clear a quota cooldown', async () => {
        const { manager, config, request, adapter } = fixture();
        request.mockResolvedValueOnce({ data: { status: 'completed', output: [] } });
        expect(await probeOpenAIKey(manager, config, adapter)).toMatchObject({ success: false });
        expect(config.openaiQuotaRecovery.phase).toBe('blocked');
    });
});
