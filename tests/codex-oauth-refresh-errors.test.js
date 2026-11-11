import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

const mockPost = jest.fn();

jest.mock('axios', () => ({
    __esModule: true,
    default: { create: jest.fn(() => ({ post: mockPost })) }
}));

jest.mock('open', () => ({ __esModule: true, default: jest.fn() }));

jest.mock('../src/utils/logger.js', () => ({
    __esModule: true,
    default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }
}));

jest.mock('../src/services/ui-manager.js', () => ({ broadcastEvent: jest.fn() }));

jest.mock('../src/services/service-manager.js', () => ({
    autoLinkProviderConfigs: jest.fn(),
    replaceProviderCredentialPath: jest.fn()
}));

jest.mock('../src/core/config-manager.js', () => ({ CONFIG: {} }));

jest.mock('../src/utils/tls-sidecar.js', () => ({
    getTLSSidecar: jest.fn(() => ({ isReady: jest.fn(() => false), wrapAxiosConfig: jest.fn() }))
}));

import { refreshCodexTokensWithRetry } from '../src/auth/codex-oauth.js';

function oauthError(error, description = 'rejected') {
    return Object.assign(new Error(description), {
        response: { status: 400, data: { error, error_description: description } }
    });
}

function fakeIdToken() {
    const payload = Buffer.from(JSON.stringify({
        email: 'user@example.com',
        'https://api.openai.com/auth': { chatgpt_account_id: 'acct_1' }
    })).toString('base64url');
    return `header.${payload}.sig`;
}

describe('Codex OAuth refresh', () => {
    let journal;
    let config;
    beforeEach(async () => { mockPost.mockReset(); journal = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-refresh-test-')); config = { CODEX_REFRESH_JOURNAL_DIR: journal }; });
    afterEach(async () => { jest.useRealTimers(); await fs.rm(journal, { recursive: true }); });

    test.each(['invalid_grant', 'refresh_token_reused', 'refresh_token_expired', 'refresh_token_invalidated'])(
        'does not retry a terminal refresh error: %s',
        async code => {
            mockPost.mockRejectedValue(oauthError(code, 'Refresh token is no longer valid'));

            await expect(refreshCodexTokensWithRetry('rt_1', config, 3)).rejects.toMatchObject({ refreshErrorCode: code });
            expect(mockPost).toHaveBeenCalledTimes(1);
        }
    );

    test('blocks a lost response and subsequent refresh across calls', async () => {
        mockPost.mockRejectedValue(Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }));
        await expect(refreshCodexTokensWithRetry('rt_1', config)).rejects.toMatchObject({ code: 'CODEX_REFRESH_OUTCOME_UNKNOWN' });
        await expect(refreshCodexTokensWithRetry('rt_1', config)).rejects.toMatchObject({ code: 'CODEX_REFRESH_OUTCOME_UNKNOWN' });
        expect(mockPost).toHaveBeenCalledTimes(1);
    });
    test('only one concurrent exchange claims the generation', async () => {
        mockPost.mockRejectedValue(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }));
        const results = await Promise.allSettled([refreshCodexTokensWithRetry('rt_1', config), refreshCodexTokensWithRetry('rt_1', config)]);
        expect(results.every(result => result.status === 'rejected')).toBe(true);
        expect(mockPost).toHaveBeenCalledTimes(1);
    });
    test('retries proven pre-send failures and then succeeds', async () => {
        mockPost
            .mockRejectedValueOnce(Object.assign(new Error('socket hang up'), { code: 'ENOTFOUND' }))
            .mockResolvedValueOnce({ data: { id_token: fakeIdToken(), access_token: 'at', refresh_token: 'rt_2', expires_in: 3600 } });

        const pending = refreshCodexTokensWithRetry('rt_1', config, 3);

        const tokens = await pending;

        expect(mockPost).toHaveBeenCalledTimes(2);
        expect(tokens.access_token).toBe('at');
    });

    test('sends the Codex client scope and JSON accept header on refresh', async () => {
        mockPost.mockResolvedValue({ data: { id_token: fakeIdToken(), access_token: 'at', expires_in: 3600 } });

        await refreshCodexTokensWithRetry('rt_1', config, 1);

        const [, body, options] = mockPost.mock.calls[0];
        const params = new URLSearchParams(body);
        expect(params.get('grant_type')).toBe('refresh_token');
        expect(params.get('scope')).toBe('openid profile email');
        expect(options.headers.Accept).toBe('application/json');
    });
});
