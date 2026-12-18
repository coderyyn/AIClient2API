import { describe, expect, test } from '@jest/globals';
import { AxiosHeaders } from 'axios';
import { codexRetryHintMs } from '../src/providers/openai/codex-retry-hints.js';

describe('codexRetryHintMs', () => {
    test('rounds fractional seconds up to milliseconds', () => {
        expect(codexRetryHintMs([{ 'Retry-After': '0.0001' }])).toBe(1);
    });

    test.each([
        ['retry-after', '1.25', 1250], ['RETRY-AFTER-MS', '2.01', 3],
        ['retry_after', 0.01, 10], ['retryAfter', '1.0001', 1001],
        ['retryAfterMs', 12, 12], ['retry_after_ms', '0', 0],
        ['retry-after', '1e-9999', 1], ['retry-after', '1e9999', Number.MAX_SAFE_INTEGER],
        ['retry-after-ms', '9007199254740990.1', Number.MAX_SAFE_INTEGER],
        ['retry-after', Number.MAX_VALUE, Number.MAX_SAFE_INTEGER],
        ['retry-after-ms', '9007199254740990', 9007199254740990],
    ])('parses %s=%s', (key, value, expected) => {
        expect(codexRetryHintMs([{ [key]: value }])).toBe(expected);
    });

    test.each([-1, '-0.1', true, false, [], ['1'], {}, null, undefined, '', ' ',
        'NaN', 'Infinity', Infinity, NaN, '0x10', '1 second', '2026-12-17', '12/17/2026',
        'Wed, 31 Feb 2027 00:00:00 GMT', 'Thu, 17 Dec 2026 25:00:00 GMT'])('rejects invalid hint %p', (value) => {
        expect(codexRetryHintMs([{ 'retry-after': value }], 0)).toBeNull();
    });

    test('accepts HTTP date forms in UTC and clamps expired dates to zero', () => {
        const now = Date.UTC(1994, 10, 6, 8, 49, 36, 1);
        for (const value of ['Sun, 06 Nov 1994 08:49:37 GMT',
            'Sunday, 06-Nov-94 08:49:37 GMT', 'Sun Nov  6 08:49:37 1994']) {
            expect(codexRetryHintMs([{ 'retry-after': value }], now)).toBe(999);
            expect(codexRetryHintMs([{ 'retry-after': value }], now + 2000)).toBe(0);
        }
    });

    test('takes the maximum across aliases, case variants, sources and one headers layer', () => {
        expect(codexRetryHintMs([
            { 'Retry-After': '1', 'retry-after': '2', retryAfterMs: 3000,
                headers: { 'retry-after-ms': 4000 } },
            { retry_after: 5 },
        ])).toBe(5000);
    });

    test('supports real AxiosHeaders and WHATWG Headers without mutation', () => {
        const axios = new AxiosHeaders({ 'ReTrY-AfTeR': '1.2' });
        expect(codexRetryHintMs([axios])).toBe(1200);
        expect(codexRetryHintMs([{ headers: axios }])).toBe(1200);
        expect(axios.get('retry-after')).toBe('1.2');
        expect(codexRetryHintMs([new Headers({ 'retry-after-ms': '12' })])).toBe(12);
    });

    test('ignores inherited hints, nested headers, arbitrary fields and quota resets', () => {
        const source = Object.create({ 'retry-after': 9, headers: { 'retry-after': 9 } });
        Object.defineProperty(source, 'message', { get() { throw new Error('must not read'); } });
        source.response = { headers: { 'retry-after': 9 } };
        source.error = { retryAfter: 9 };
        source.reset_at = 9999999999;
        expect(codexRetryHintMs([source, { headers: { headers: { 'retry-after': 9 } } }])).toBeNull();
    });

    test('returns null for missing sources and ignores array containers', () => {
        expect(codexRetryHintMs([])).toBeNull();
        expect(codexRetryHintMs(null)).toBeNull();
        const array = [];
        array['retry-after'] = 10;
        expect(codexRetryHintMs([null, false, '1', array, { headers: array }])).toBeNull();
    });
});
