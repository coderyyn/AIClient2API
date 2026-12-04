import axios from 'axios';
import { Readable } from 'node:stream';
import { ClaudeConverter } from '../src/converters/strategies/ClaudeConverter.js';
import { OpenAIConverter } from '../src/converters/strategies/OpenAIConverter.js';
import { describe, expect, jest, test } from '@jest/globals';

jest.mock('../src/auth/oauth-handlers.js', () => ({
    refreshGrokCliTokensWithRetry: jest.fn()
}));

jest.mock('../src/services/service-manager.js', () => ({
    getProviderPoolManager: jest.fn(() => null)
}));

jest.mock('../src/providers/adapter.js', () => ({
    serviceInstances: {}
}));

jest.mock('../src/utils/proxy-utils.js', () => ({
    configureTLSSidecar: jest.fn(config => config)
}));

import { GrokCliApiService } from '../src/providers/grok/grok-cli-core.js';
import { formatGrokCliUsage } from '../src/services/usage-service.js';

describe('Grok CLI upstream usage support', () => {
    test('ignores SSE comments and accepts data prefixes without a space', () => {
        const service = new GrokCliApiService({
            MODEL_PROVIDER: 'grok-cli-oauth'
        });

        expect(service.parseSSELine(': keepalive')).toBeNull();
        expect(service.parseSSELine('event: message')).toBeNull();
        expect(service.parseSSELine('data:{"type":"message"}')).toEqual({ type: 'message' });
    });

    test('formats the billing response as quota rather than credential status', () => {
        const formatted = formatGrokCliUsage({
            account: 'grok@example.com',
            summary: {
                weeklyLimitPercent: 37.5,
                periodEnd: '2026-08-01T00:00:00.000Z',
                grokAccountTier: 'SuperGrok',
                products: [
                    { product: 'Grok 4', usagePercent: 42 }
                ]
            }
        });

        expect(formatted.summary).toMatchObject({
            usedPercent: 37.5,
            plan: 'SuperGrok',
            unit: 'percent',
            resetAt: '2026-08-01T00:00:00.000Z'
        });
        expect(formatted.items).toEqual(expect.arrayContaining([
            expect.objectContaining({
                id: 'Grok 4',
                used: 42,
                limit: 100,
                unit: 'percent'
            })
        ]));
    });

    test('deduplicates built-in tools that share the same xAI tool name', async () => {
        const service = new GrokCliApiService({
            MODEL_PROVIDER: 'grok-cli-oauth',
            GROK_CLI_ENABLE_BUILTIN_TOOLS: false
        });

        const request = await service.prepareRequestBody('grok-3-mini', {
            tools: [
                { type: 'web_search' },
                { type: 'web_search_preview' }
            ]
        }, false);

        expect(request.tools).toHaveLength(1);
        expect(request.tools[0].type).toBe('web_search');
    });
});

describe('Grok 4.7 wire requests', () => {
    const messages = [{ role: 'user', content: 'OK' }];
    for (const protocol of ['chat', 'responses', 'claude']) {
        test.each([true, false])(`${protocol}, streaming=%s`, async stream => {
            const service = new GrokCliApiService({});
            service.isInitialized = true;
            service.expiresAt = new Date(Date.now() + 86400000);
            const model = 'grok-4.7-latest';
            const request = protocol === 'responses' ? { input: 'OK', reasoning: { effort: 'xhigh' } }
                : protocol === 'chat' ? new OpenAIConverter().toOpenAIResponsesRequest({ model, messages, reasoning_effort: 'xhigh' })
                : new ClaudeConverter().toOpenAIResponsesRequest({ model, messages, thinking: { type: 'adaptive' }, output_config: { effort: 'max' } });
            const event = 'data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n';
            const spy = jest.spyOn(axios, 'request').mockResolvedValue({ data: stream ? Readable.from([event]) : event });
            try {
                if (stream) {
                    const events = [];
                    for await (const chunk of service.generateContentStream(model, request)) events.push(chunk);
                    expect(events.at(-1).type).toBe('response.completed');
                } else expect((await service.generateContent(model, request)).status).toBe('completed');
                expect(spy).toHaveBeenCalledWith(expect.objectContaining({
                    url: 'https://api.x.ai/v1/responses',
                    headers: expect.objectContaining({ 'x-grok-client-version': '1.0.46' }),
                    data: expect.objectContaining({model: 'grok-4.7', reasoning: expect.objectContaining({effort: 'xhigh'})})
                }));
            } finally { spy.mockRestore(); }
        });
    }
    test.each([
        ['grok-4.7', { effort: 'medium' }, 'high', 'medium'],
        ['grok-4.7', {}, 'high', 'high'],
        ['grok-4.7', { effort: 'auto' }, 'high', undefined],
        ['grok-4.7', {}, 'unknown', undefined],
        ['grok-4.5', {}, 'max', 'high'],
        ['grok-4.7', {}, 'max', 'xhigh']
    ])('%s merges reasoning %j and top-level %s', async (model, nested, top, expected) => {
        const service = new GrokCliApiService({});
        const body = await service.prepareRequestBody(model, {
            input: 'OK', reasoning: { summary: 'auto', ...nested }, reasoning_effort: top
        }, true);
        expect(body).not.toHaveProperty('reasoning_effort');
        expect(body.reasoning).toEqual(expected === undefined
            ? { summary: 'auto' } : { summary: 'auto', effort: expected });
    });

    test('drops null content from replayed reasoning items only', async () => {
        const service = new GrokCliApiService({});
        const encrypted = { type: 'reasoning', id: 'rs_2', summary: [], content: [{ type: 'reasoning_text', text: 'x' }], encrypted_content: 'enc' };
        const call = { type: 'function_call', call_id: 'c1', name: 'run', arguments: '{}', content: null };
        const body = await service.prepareRequestBody('grok-4.7', {
            input: [
                { role: 'user', content: [{ type: 'input_text', text: 'OK' }] },
                { type: 'reasoning', id: 'rs_1', summary: [], content: null, encrypted_content: 'enc' },
                encrypted,
                call
            ]
        }, true);
        expect(body.input[1]).toEqual({ type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'enc' });
        expect(body.input[1]).not.toHaveProperty('content');
        expect(body.input[2]).toEqual(encrypted);
        expect(body.input[3]).toEqual(call);
    });

    test.each([['grok-4.5','xhigh','high'],['grok-4.6','xhigh','xhigh'],['grok-4.7','minimal','low'],['grok-4.7','none','low']])('%s %s -> %s', async (model, effort, expected) => {
        const service = new GrokCliApiService({});
        expect(service.resolveModel(model)).toBe(model);
        expect((await service.prepareRequestBody(model,{input:'OK',reasoning:{effort}},true)).reasoning.effort).toBe(expected);
    });
});

describe('Grok billing fields', () => {
    test.each([
        [undefined, 'SUBSCRIPTION_TIER_SUPERGROK', 'SuperGrok'],
        [7, 'SUBSCRIPTION_TIER_SUPERGROK', 'SuperGrok Plus'],
        [undefined, 'NEW_ACTIVE_TIER', 'NEW_ACTIVE_TIER'],
        [5, 'SUBSCRIPTION_TIER_SUPERGROK', 'SuperGrok Heavy']
    ])('claim %s, subscription %s', async (tier, raw, plan) => {
        const service = new GrokCliApiService({});
        service.isInitialized = true;
        service.accessToken = 'x.' + Buffer.from(JSON.stringify({tier})).toString('base64url') + '.x';
        const data = { subscriptions: [{status:'SUBSCRIPTION_STATUS_ACTIVE',tier:raw}], config:{creditUsagePercent:0} };
        const spy = jest.spyOn(axios,'request').mockResolvedValueOnce({data}).mockResolvedValueOnce({data:{config:{monthlyLimit:{val:100},used:{val:25}}}});
        try {
            const formatted = formatGrokCliUsage(await service.getUsageLimits());
            expect(formatted.summary).toMatchObject({plan,usedPercent:0,weeklyRemainingPercent:100,monthlyRemainingPercent:75});
            expect(formatted.items.find(item => item.id === 'monthly_limit').displayValue).toBe('$0.25 / $1.00 · 剩余 75.0%');
        } finally { spy.mockRestore(); }
    });
    test.each([
        ['USAGE_PERIOD_TYPE_WEEKLY', '本周', '本月已用'],
        ['USAGE_PERIOD_TYPE_MONTHLY', '本月', '月度账单已用'],
        ['future_period', '本周期', '本月已用'],
        [undefined, '本周期', '本月已用']
    ])('labels credits period %s separately from the monthly bill', (periodType, periodLabel, billingLabel) => {
        const {summary, items} = formatGrokCliUsage({
            summary: { periodType, weeklyLimitPercent: 0, monthlyUsed: 0, monthlyLimit: 0, monthlyResetAt: '2030-01-01T00:00:00Z' }
        });
        expect(summary).toMatchObject({ periodLabel, label: periodLabel + '已用', monthlyLimitUnset: true, monthlyRemainingPercent: null });
        expect(items.map(item => item.label)).toEqual([billingLabel]);
        expect(items[0]).toMatchObject({displayValue: '未设置月度额度', resetAt: null});
    });

    test('only CLI proxy requests receive the versioned proxy identity', () => {
        const service = new GrokCliApiService({GROK_CLI_BASE_URL:'https://cli-chat-proxy.grok.com/v1',GROK_CLI_CLIENT_VERSION:'test-version'});
        expect(service.buildHeaders()).toMatchObject({'x-grok-client-version':'test-version','x-grok-client-identifier':'grok-pager',
            'x-grok-client-mode':'interactive','user-agent':expect.stringContaining('grok-shell/test-version')});
        expect(new GrokCliApiService({}).buildHeaders()['x-grok-client-identifier']).toBeUndefined();
    });
    test('missing usage and credential expiration do not supply quota or reset', () => {
        const {summary} = formatGrokCliUsage({expiresAt:'2030-01-01T00:00:00Z'});
        expect(summary).toMatchObject({usedPercent:null,resetAt:null,weeklyRemainingPercent:null});
    });
    test('expired subscription cache retains the last success on failure', async () => {
        const service = new GrokCliApiService({});
        const subscriptions = [{tier:'SuperGrok'}];
        await service.getSubscriptionsForUsage({subscriptions});
        const spy = jest.spyOn(axios,'request').mockRejectedValue(new Error('unavailable'));
        try {
            await service.getSubscriptionsForUsage();
            expect(spy).not.toHaveBeenCalled();
            service.subscriptionsSyncedAt -= 16 * 60_000;
            expect((await service.getSubscriptionsForUsage()).subscriptions).toEqual(subscriptions);
            expect(service.subscriptionsStale).toBe(true);
        } finally { spy.mockRestore(); }
    });
});
