import { describe, expect, test } from '@jest/globals';
import { getCredentialSwitchMaxRetries, getMaxUpstreamAttempts } from '../src/utils/common.js';

describe('Codex bounded retry budget for all models', () => {
    test('does not amplify Sol or Astra defaults beyond three attempts and two credential switches', () => {
        for (const model of [
            'gpt-5.6-sol',
            'gpt-5.6-sol-fast',
            'gpt-5.6-sol-ultrafast',
            'gpt-6-astra',
            'gpt-6-astra-fast',
            'gpt-6-astra-ultrafast'
        ]) {
            expect(getMaxUpstreamAttempts({}, null, model)).toBe(3);
            expect(getCredentialSwitchMaxRetries({}, model)).toBe(2);
        }
    });

    test('keeps three attempts and accepts an explicit higher credential switch cap for other models', () => {
        for (const model of ['gpt-5.6-luna', 'gpt-5.6-terra', 'gpt-5.4-mini']) {
            expect(getMaxUpstreamAttempts({}, null, model)).toBe(3);
            expect(getCredentialSwitchMaxRetries({ CREDENTIAL_SWITCH_MAX_RETRIES: 5 }, model)).toBe(5);
        }
    });

    test('explicit settings can override the bounded defaults for Sol and Astra', () => {
        for (const model of ['gpt-5.6-sol', 'gpt-6-astra']) {
            expect(getMaxUpstreamAttempts({ MAX_UPSTREAM_ATTEMPTS_PER_REQUEST: 8 }, null, model)).toBe(8);
            expect(getCredentialSwitchMaxRetries({ CREDENTIAL_SWITCH_MAX_RETRIES: 7 }, model)).toBe(7);
        }
    });
    test('explicit environment settings override loaded configuration defaults', () => {
        const previous = process.env.CREDENTIAL_SWITCH_MAX_RETRIES;
        process.env.CREDENTIAL_SWITCH_MAX_RETRIES = '9';
        try { expect(getCredentialSwitchMaxRetries({ CREDENTIAL_SWITCH_MAX_RETRIES: 2 }, 'gpt-6-astra')).toBe(9); }
        finally {
            if (previous === undefined) delete process.env.CREDENTIAL_SWITCH_MAX_RETRIES;
            else process.env.CREDENTIAL_SWITCH_MAX_RETRIES = previous;
        }
    });
    test('legacy model-specific environment aliases remain explicit overrides only', () => {
        const previous = process.env.CODEX_HIGH_RETRY_CREDENTIAL_SWITCH_MAX_RETRIES;
        process.env.CODEX_HIGH_RETRY_CREDENTIAL_SWITCH_MAX_RETRIES = '8';
        try {
            expect(getCredentialSwitchMaxRetries({}, 'gpt-6-astra')).toBe(8);
            expect(getCredentialSwitchMaxRetries({}, 'gpt-6-luna')).toBe(2);
        } finally {
            if (previous === undefined) delete process.env.CODEX_HIGH_RETRY_CREDENTIAL_SWITCH_MAX_RETRIES;
            else process.env.CODEX_HIGH_RETRY_CREDENTIAL_SWITCH_MAX_RETRIES = previous;
        }
    });
});
