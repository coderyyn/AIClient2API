import { describe, expect, jest, test } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCodexFrames } from '../src/utils/codex-sse.js';

jest.mock('google-auth-library', () => ({
    OAuth2Client: jest.fn().mockImplementation(function OAuth2Client() {
        this.on = jest.fn();
        this.setCredentials = jest.fn();
    })
}));
jest.mock('open', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('../src/auth/oauth-handlers.js', () => ({ handleGeminiAntigravityOAuth: jest.fn() }));
jest.mock('../src/services/service-manager.js', () => ({ getProviderPoolManager: jest.fn(() => null) }));
jest.mock('../src/utils/proxy-utils.js', () => ({
    configureTLSSidecar: jest.fn(options => options),
    getRequiredProxyConfigForProvider: jest.fn(() => null),
    isTLSSidecarEnabledForProvider: jest.fn(() => false)
}));

import { cleanJsonSchemaProperties } from '../src/converters/utils.js';
import { AntigravityApiService } from '../src/providers/gemini/antigravity-core.js';

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const readSource = relativePath => fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');

describe('selective upstream compatibility fixes', () => {
    test('sanitizes Gemini enum values to strings and removes empty enum', () => {
        expect(cleanJsonSchemaProperties({
            type: 'OBJECT',
            properties: {
                status: { type: 'string', enum: ['ready', 1, false] },
                empty: { type: 'string', enum: [1, false] }
            }
        })).toEqual({
            type: 'OBJECT',
            properties: {
                status: { type: 'STRING', enum: ['ready'] },
                empty: { type: 'STRING' }
            }
        });
    });

    test('defaults to the legacy Antigravity user agent', () => {
        const service = new AntigravityApiService({
            MODEL_PROVIDER: 'gemini-antigravity',
            ANTIGRAVITY_BASE_URL: 'http://127.0.0.1:1',
            PROJECT_ID: 'test-project'
        });

        expect(service.userAgent).toBe('antigravity/2.9.1 darwin/arm64');
    });

    test('lets ANTIGRAVITY_USER_AGENT override the default user agent', () => {
        const service = new AntigravityApiService({
            MODEL_PROVIDER: 'gemini-antigravity',
            ANTIGRAVITY_BASE_URL: 'http://127.0.0.1:1',
            ANTIGRAVITY_USER_AGENT: 'antigravity/cli/1.3.1 (aidev_client; os_type=darwin)',
            PROJECT_ID: 'test-project'
        });

        expect(service.userAgent).toBe('antigravity/cli/1.3.1 (aidev_client; os_type=darwin)');
    });

    test('filters SSE comments and normalizes prefixes in Grok Web and Codex parsers', () => {
        const grokSource = readSource('src/providers/grok/grok-core.js');
        const frames = createCodexFrames();

        expect(grokSource).toContain("if (!trimmed || trimmed.startsWith(':')) continue;");
        expect(grokSource).toContain("trimmed.startsWith('data:') ? trimmed.slice(5).trim() : trimmed");
        const wire = ': keepalive\nevent: response.created\nid: 1\nretry: 1000\n'
            + 'data:{"type":"response.created"}\n: ping\ndata: {"type":"response.completed"}';
        expect([...frames.push(wire, true)].map(frame => frame.event)).toEqual([
            { type:'response.created' }, { type:'response.completed' }
        ]);
    });

    test('keeps Responses termination separate while always ending ordinary OpenAI streams', () => {
        const commonSource = readSource('src/utils/common.js');
        expect(commonSource).toContain("await writeWithBackpressure(res, 'data: [DONE]\\n\\n');");
        expect(commonSource).toContain('OpenAI Responses 以 response.completed/response.incomplete');
        expect(commonSource).not.toContain("event: done\\n");
    });
});
