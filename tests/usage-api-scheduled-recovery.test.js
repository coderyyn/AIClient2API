import { beforeEach, describe, expect, jest, test } from '@jest/globals';

// Never supplement synthetic test pools with the developer's local accounts.
jest.mock('fs', () => ({
    ...jest.requireActual('fs'),
    existsSync: jest.fn(file => /(?:^|[\\/])provider_pools\.json$/.test(String(file))
        ? false : jest.requireActual('fs').existsSync(file))
}));

jest.mock('../src/providers/adapter.js', () => ({
    serviceInstances: {},
    getServiceAdapter: jest.fn()
}));

jest.mock('../src/services/usage-service.js', () => ({
    usageService: {
        getFormattedUsage: jest.fn()
    }
}));

import { serviceInstances, getServiceAdapter } from '../src/providers/adapter.js';
import { usageService } from '../src/services/usage-service.js';
import { handleManualOpenAIRefresh, getAllProvidersUsage } from '../src/ui-modules/usage-api.js';

beforeEach(() => {
    jest.clearAllMocks();
});

describe('usage api scheduled recovery handling', () => {
    test('excludes skipped providers from refresh error counts', async () => {
        getServiceAdapter.mockReturnValue({});
        usageService.getFormattedUsage.mockResolvedValue({ summary: { plan: 'Pro' }, items: [] });
        const usage = await getAllProvidersUsage({}, {
            providerPools: {
                'openai-codex-oauth': [
                    { uuid: 'active-codex', isHealthy: true },
                    { uuid: 'disabled-codex', isDisabled: true, isHealthy: false }
                ]
            }
        });

        expect(usage.providers['openai-codex-oauth']).toMatchObject({
            totalCount: 2,
            refreshableCount: 1,
            successCount: 1,
            errorCount: 0
        });
    });

    test('returns refresh diagnostics split by plan, applicability, and error class', async () => {
        getServiceAdapter
            .mockReturnValueOnce({})
            .mockReturnValueOnce({});
        usageService.getFormattedUsage
            .mockResolvedValueOnce({
                summary: {
                    plan: 'Pro',
                    quotaApplicability: { general: { short: { status: 'not_applicable' } } }
                },
                items: []
            })
            .mockRejectedValueOnce(new Error('Request failed with status code 401'));

        const usage = await getAllProvidersUsage({}, {
            providerPools: {
                'openai-codex-oauth': [
                    { uuid: 'pro-codex', isHealthy: true },
                    { uuid: 'plus-codex', isHealthy: true }
                ]
            }
        });

        expect(usage.diagnostics).toMatchObject({
            plans: { Pro: 1 },
            windows: { not_applicable: 1 },
            errors: { auth_401: 1 }
        });
    });
    test('syncs the detected Antigravity plan back to the provider pool', async () => {
        const provider = {
            uuid: 'ultra-antigravity',
            customName: 'Ultra Antigravity',
            lastKnownAntigravityPlan: 'FREE',
            isHealthy: true
        };
        const syncAntigravityPlan = jest.fn();
        getServiceAdapter.mockReturnValue({});
        usageService.getFormattedUsage.mockResolvedValue({
            summary: { plan: 'Ultra' },
            items: []
        });

        const usage = await getAllProvidersUsage({}, {
            providerPools: {
                'gemini-antigravity': [provider]
            },
            syncAntigravityPlan
        });

        expect(usage.providers['gemini-antigravity'].instances[0]).toMatchObject({
            success: true,
            usage: { summary: { plan: 'Ultra' } }
        });
        expect(syncAntigravityPlan).toHaveBeenCalledWith(
            'gemini-antigravity',
            provider,
            'Ultra'
        );
    });

    test('keeps periodic Antigravity quotas observational without removing model cooldowns', async () => {
        const provider = {
            uuid: 'pro-antigravity-quota',
            customName: 'Pro Antigravity quota',
            lastKnownAntigravityPlan: 'Pro',
            isHealthy: true,
            antigravityGeminiMax5hPercent: 80,
            antigravityGeminiMaxWeeklyPercent: 90,
            antigravityThirdPartyMax5hPercent: 80,
            antigravityThirdPartyMaxWeeklyPercent: 90,
            antigravityQuotaHealth: {
                families: {},
                models: {
                    'gemini-3.1-flash-image': {
                        isHealthy: false,
                        scheduledRecoveryTime: '2099-01-02T00:00:00.000Z',
                        source: 'upstream_429'
                    }
                }
            }
        };
        const syncAntigravityQuotaHealth = jest.fn();
        getServiceAdapter.mockReturnValue({});
        usageService.getFormattedUsage.mockResolvedValue({
            summary: { plan: 'Google AI Pro' },
            items: [
                { id: 'quota-group:gemini-5h', percent: 80, resetAt: '2099-01-01T00:00:00.000Z' },
                { id: 'quota-group:gemini-weekly', percent: 20, resetAt: '2099-01-03T00:00:00.000Z' },
                { id: 'quota-group:3p-5h', percent: 10, resetAt: '2099-01-01T00:00:00.000Z' },
                { id: 'quota-group:3p-weekly', percent: 10, resetAt: '2099-01-03T00:00:00.000Z' }
            ]
        });

        const usage = await getAllProvidersUsage({}, {
            providerPools: { 'gemini-antigravity': [provider] },
            syncAntigravityQuotaHealth
        });

        const quotaHealth = usage.providers['gemini-antigravity'].instances[0].antigravityQuotaHealth;
        expect(quotaHealth.families).toEqual({});
        expect(quotaHealth.models['gemini-3.1-flash-image']).toMatchObject({
            isHealthy: false,
            source: 'upstream_429'
        });
        expect(syncAntigravityQuotaHealth).toHaveBeenCalledWith(
            'gemini-antigravity',
            provider,
            quotaHealth
        );
    });

    test('removes expired Antigravity model cooldowns from refreshed usage responses', async () => {
        const provider = {
            uuid: 'expired-antigravity-quota',
            customName: 'Expired Antigravity quota',
            isHealthy: true,
            antigravityQuotaHealth: {
                families: {},
                models: {
                    'gemini-expired': {
                        isHealthy: false,
                        scheduledRecoveryTime: '2026-08-27T00:00:00.000Z',
                        source: 'upstream_429'
                    },
                    'gemini-future': {
                        isHealthy: false,
                        scheduledRecoveryTime: '2099-01-02T00:00:00.000Z',
                        source: 'upstream_429'
                    }
                }
            }
        };
        getServiceAdapter.mockReturnValue({});
        usageService.getFormattedUsage.mockResolvedValue({
            summary: { plan: 'Google AI Pro' },
            items: []
        });

        const usage = await getAllProvidersUsage({}, {
            providerPools: { 'gemini-antigravity': [provider] },
            syncAntigravityQuotaHealth: jest.fn()
        });

        const models = usage.providers['gemini-antigravity'].instances[0].antigravityQuotaHealth.models;
        expect(models).not.toHaveProperty('gemini-expired');
        expect(models).toHaveProperty('gemini-future');
    });

    test('skips disabled providers without surfacing refresh errors', async () => {
        const usage = await getAllProvidersUsage({}, {
            providerPools: {
                'gemini-cli-oauth': [
                    {
                        uuid: 'disabled-gemini',
                        customName: 'Disabled Gemini',
                        isDisabled: true,
                        isHealthy: true
                    }
                ]
            }
        });

        expect(getServiceAdapter).not.toHaveBeenCalled();
        expect(usageService.getFormattedUsage).not.toHaveBeenCalled();
        expect(usage.providers['gemini-cli-oauth']).toMatchObject({
            totalCount: 1,
            successCount: 0,
            errorCount: 0
        });
        expect(usage.providers['gemini-cli-oauth'].instances[0]).toMatchObject({
            uuid: 'disabled-gemini',
            success: false,
            skipped: true,
            error: null,
            skipReason: 'disabled'
        });
    });

    test('skips Codex usage refresh while a provider is waiting for scheduled recovery', async () => {
        const usage = await getAllProvidersUsage({}, {
            providerPools: {
                'openai-codex-oauth': [
                    {
                        uuid: 'cooling-codex',
                        customName: 'Cooling Codex',
                        isHealthy: false,
                        scheduledRecoveryTime: '2099-01-01T00:00:00.000Z'
                    }
                ]
            }
        });

        expect(getServiceAdapter).not.toHaveBeenCalled();
        expect(usageService.getFormattedUsage).not.toHaveBeenCalled();
        expect(usage.providers['openai-codex-oauth'].instances[0]).toMatchObject({
            uuid: 'cooling-codex',
            success: false,
            error: 'Provider is waiting for scheduled recovery until 2099-01-01T00:00:00.000Z'
        });
    });

    test('syncs exhausted general quota with the latest exhausted window reset time', async () => {
        const provider = {
            uuid: 'general-quota-exhausted',
            customName: 'General Quota Exhausted',
            isHealthy: true
        };
        const syncCodexQuotaHealth = jest.fn();
        getServiceAdapter.mockReturnValue({});
        usageService.getFormattedUsage.mockResolvedValue({
            summary: { plan: 'Pro' },
            items: [
                {
                    id: 'primary_window',
                    scope: 'general',
                    windowKind: 'short',
                    percent: 100,
                    resetAt: '2099-01-01T00:00:00.000Z'
                },
                {
                    id: 'secondary_window',
                    scope: 'general',
                    windowKind: 'weekly',
                    percent: 100,
                    resetAt: '2099-01-08T00:00:00.000Z'
                }
            ]
        });

        const usage = await getAllProvidersUsage({}, {
            providerPools: {
                'openai-codex-oauth': [provider]
            },
            syncCodexQuotaHealth
        });

        const quotaHealth = usage.providers['openai-codex-oauth'].instances[0].codexQuotaHealth;
        expect(quotaHealth.general).toMatchObject({
            isHealthy: false,
            scheduledRecoveryTime: '2099-01-08T00:00:00.000Z'
        });
        expect(syncCodexQuotaHealth).toHaveBeenCalledWith(
            'openai-codex-oauth',
            provider,
            quotaHealth
        );
    });

    test('keeps Pro weekly-only general quota restricted when weekly usage is exhausted', async () => {
        const provider = {
            uuid: 'pro-weekly-only-exhausted',
            customName: 'Pro Weekly Only Exhausted',
            isHealthy: true
        };
        getServiceAdapter.mockReturnValue({});
        usageService.getFormattedUsage.mockResolvedValue({
            summary: {
                plan: 'Pro',
                quotaApplicability: {
                    general: {
                        short: { status: 'not_applicable' },
                        weekly: { status: 'healthy' }
                    }
                }
            },
            items: [{
                id: 'primary_window',
                scope: 'general',
                windowKind: 'weekly',
                percent: 100,
                resetAt: '2099-01-08T00:00:00.000Z'
            }]
        });

        const usage = await getAllProvidersUsage({}, {
            providerPools: { 'openai-codex-oauth': [provider] },
            syncCodexQuotaHealth: jest.fn()
        });

        const instance = usage.providers['openai-codex-oauth'].instances[0];
        expect(instance.isHealthy).toBe(true);
        expect(instance.codexQuotaHealth.general).toMatchObject({
            isHealthy: false,
            applicability: 'not_applicable',
            activeWindow: 'weekly',
            reasonCode: 'CODEX_QUOTA_EXHAUSTED',
            scheduledRecoveryTime: '2099-01-08T00:00:00.000Z'
        });
    });

    test('keeps Pro weekly-only general quota healthy when weekly usage is below the limit', async () => {
        const provider = {
            uuid: 'pro-weekly-only-healthy',
            customName: 'Pro Weekly Only Healthy',
            isHealthy: true
        };
        getServiceAdapter.mockReturnValue({});
        usageService.getFormattedUsage.mockResolvedValue({
            summary: {
                plan: 'Pro',
                quotaApplicability: {
                    general: {
                        short: { status: 'not_applicable' },
                        weekly: { status: 'healthy' }
                    }
                }
            },
            items: [{
                id: 'primary_window',
                scope: 'general',
                windowKind: 'weekly',
                percent: 40,
                resetAt: '2099-01-08T00:00:00.000Z'
            }]
        });

        const usage = await getAllProvidersUsage({}, {
            providerPools: { 'openai-codex-oauth': [provider] },
            syncCodexQuotaHealth: jest.fn()
        });

        expect(usage.providers['openai-codex-oauth'].instances[0].codexQuotaHealth.general).toMatchObject({
            isHealthy: true,
            applicability: 'not_applicable',
            activeWindow: 'weekly',
            reasonCode: null
        });
    });

    test('keeps exhausted general quota blocked when reset time is unavailable', async () => {
        const provider = {
            uuid: 'general-quota-no-reset',
            customName: 'General Quota No Reset',
            isHealthy: true
        };
        getServiceAdapter.mockReturnValue({});
        usageService.getFormattedUsage.mockResolvedValue({
            summary: { plan: 'Pro' },
            items: [{
                id: 'secondary_window',
                scope: 'general',
                windowKind: 'weekly',
                percent: 100,
                resetAt: null
            }]
        });

        const usage = await getAllProvidersUsage({}, {
            providerPools: {
                'openai-codex-oauth': [provider]
            },
            syncCodexQuotaHealth: jest.fn()
        });

        expect(usage.providers['openai-codex-oauth'].instances[0].codexQuotaHealth.general).toMatchObject({
            isHealthy: false,
            scheduledRecoveryTime: null
        });
    });

    test('keeps general quota blocked when any exhausted window lacks a valid future reset', async () => {
        const provider = {
            uuid: 'general-quota-partial-reset',
            customName: 'General Quota Partial Reset',
            isHealthy: true
        };
        getServiceAdapter.mockReturnValue({});
        usageService.getFormattedUsage.mockResolvedValue({
            summary: { plan: 'Pro' },
            items: [
                {
                    id: 'primary_window',
                    scope: 'general',
                    percent: 100,
                    resetAt: '2099-01-01T00:00:00.000Z'
                },
                {
                    id: 'secondary_window',
                    scope: 'general',
                    percent: 100,
                    resetAt: null
                }
            ]
        });

        const usage = await getAllProvidersUsage({}, {
            providerPools: {
                'openai-codex-oauth': [provider]
            },
            syncCodexQuotaHealth: jest.fn()
        });

        expect(usage.providers['openai-codex-oauth'].instances[0].codexQuotaHealth.general).toMatchObject({
            isHealthy: false,
            scheduledRecoveryTime: null
        });
    });

    test('fresh usage below the limit clears the general quota cooldown', async () => {
        const provider = {
            uuid: 'general-quota-recovered',
            customName: 'General Quota Recovered',
            isHealthy: true,
            codexQuotaHealth: {
                general: {
                    isHealthy: false,
                    lastErrorTime: '2026-07-24T00:00:00.000Z',
                    lastErrorMessage: '通用额度已用 100.0%',
                    scheduledRecoveryTime: '2099-01-01T00:00:00.000Z'
                }
            }
        };
        const syncCodexQuotaHealth = jest.fn();
        getServiceAdapter.mockReturnValue({});
        usageService.getFormattedUsage.mockResolvedValue({
            summary: { plan: 'Pro' },
            items: [
                {
                    id: 'primary_window',
                    scope: 'general',
                    percent: 20,
                    resetAt: '2099-01-01T00:00:00.000Z'
                },
                {
                    id: 'secondary_window',
                    scope: 'general',
                    percent: 30,
                    resetAt: '2099-01-08T00:00:00.000Z'
                }
            ]
        });

        const usage = await getAllProvidersUsage({}, {
            providerPools: {
                'openai-codex-oauth': [provider]
            },
            syncCodexQuotaHealth
        });

        const quotaHealth = usage.providers['openai-codex-oauth'].instances[0].codexQuotaHealth;
        expect(quotaHealth.general).toMatchObject({
            isHealthy: true,
            lastErrorTime: null,
            lastErrorMessage: null,
            scheduledRecoveryTime: null
        });
        expect(syncCodexQuotaHealth).toHaveBeenCalledWith(
            'openai-codex-oauth',
            provider,
            quotaHealth
        );
    });
});


test('archived credential never queries usage even when its adapter already exists', async () => {
    serviceInstances['openai-codex-oautharchived-test'] = {};
    try {
        const usage = await getAllProvidersUsage({}, { providerPools: {
            'openai-codex-oauth': [{ uuid: 'archived-test', isArchived: true, isDisabled: false }]
        } });
        expect(usageService.getFormattedUsage).not.toHaveBeenCalled();
        expect(getServiceAdapter).not.toHaveBeenCalled();
        expect(usage.providers['openai-codex-oauth']).toMatchObject({ totalCount: 0, archivedCount: 1, refreshableCount: 0 });
        expect(usage.providers['openai-codex-oauth'].instances[0]).toMatchObject({ skipped: true, skipReason: 'archived' });
    } finally {
        delete serviceInstances['openai-codex-oautharchived-test'];
    }
});


test('OpenAI Key usage is available without constructing an upstream adapter', async () => {
    const data = await getAllProvidersUsage({}, { providerPools: {
        'openaiResponses-custom': [{ uuid: 'project-key', accountEmail: 'test@example.com',
            customName: 'test@example.com（200刀）', quotaResetDay: 8, OPENAI_API_KEY: 'private-fixture' }]
    } });
    const provider = data.providers['openaiResponses-custom'];
    expect(provider.instances[0]).toMatchObject({ success: true,
        usage: { source: 'local', summary: { localUsage: true, balanceStatus: 'unsupported', quotaResetDay: 8 } } });
    expect(JSON.stringify(provider)).not.toContain('private-fixture');
    expect(getServiceAdapter).not.toHaveBeenCalled();
    expect(usageService.getFormattedUsage).not.toHaveBeenCalled();
});

test('manual OpenAI refresh shares in-flight probes and skips disabled and archived keys', async () => {
    const type = 'openaiResponses-custom';
    const configs = [{ uuid: 'active', isHealthy: false }, { uuid: 'off', isDisabled: true }, { uuid: 'old', isArchived: true }];
    const manager = { providerStatus: { [type]: configs.map(config => ({ config })) },
        providerPools: { [type]: configs }, _findProvider: () => ({ config: configs[0] }),
        markProviderHealthCheckSucceeded: jest.fn() };
    const upstream = { listModels: jest.fn(async () => ({ data: [{ id: 'gpt-6-luna' }] })),
        probeTextGeneration: jest.fn(async () => {}) };
    getServiceAdapter.mockReturnValue({ openAIResponsesApiService: upstream });
    const response = () => ({ writeHead: jest.fn(), end: jest.fn() });
    const one = response(), two = response();
    await getAllProvidersUsage({}, manager);
    expect(upstream.listModels).not.toHaveBeenCalled();
    await Promise.all([one, two].map(res => handleManualOpenAIRefresh({}, res, {}, manager)));
    expect(upstream.probeTextGeneration).toHaveBeenCalledTimes(1);
    for (const res of [one, two]) {
        expect(JSON.parse(res.end.mock.calls[0][0])).toMatchObject({ successCount: 1, skippedCount: 2, refreshErrors: [] });
    }
});
