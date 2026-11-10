import { describe, expect, test } from '@jest/globals';
import { getNextQuotaResetTime } from '../src/utils/quota-reset-time.js';

const iso = value => value === null ? null : new Date(value).toISOString();
describe('monthly reset at local noon on the following calendar day', () => {
    test.each([
        [11, '2026-11-10T04:00:00Z', '2026-11-12T04:00:00.000Z'],
        [11, '2026-11-11T16:00:00Z', '2026-11-12T04:00:00.000Z'],
        [11, '2026-11-12T03:59:59.999Z', '2026-11-12T04:00:00.000Z'],
        [11, '2026-11-12T04:00:00Z', '2026-12-12T04:00:00.000Z'],
        [11, '2026-11-12T04:00:00.001Z', '2026-12-12T04:00:00.000Z'],
        [14, '2026-12-20T00:00:00Z', '2027-01-15T04:00:00.000Z'],
        [31, '2026-11-05T00:00:00Z', '2026-12-01T04:00:00.000Z'],
        [31, '2026-12-01T03:59:59Z', '2026-12-01T04:00:00.000Z'],
        [31, '2026-12-01T04:00:00Z', '2027-01-01T04:00:00.000Z'],
        [31, '2027-01-01T00:00:00Z', '2027-01-01T04:00:00.000Z'],
        [30, '2027-02-01T00:00:00Z', '2027-03-01T04:00:00.000Z'],
        [31, '2028-02-01T05:00:00Z', '2028-03-01T04:00:00.000Z'],
        [28, '2028-02-01T00:00:00Z', '2028-02-29T04:00:00.000Z']
    ])('day %s at %s returns %s', (day, now, expected) => {
        expect(iso(getNextQuotaResetTime(day, 'Asia/Shanghai', Date.parse(now)))).toBe(expected);
    });
    test.each([
        ['UTC', 11, '2026-11-10T00:00:00Z', '2026-11-12T12:00:00.000Z'],
        ['America/New_York', 7, '2026-03-07T00:00:00Z', '2026-03-08T16:00:00.000Z'],
        ['America/New_York', 31, '2026-10-30T00:00:00Z', '2026-11-01T17:00:00.000Z']
    ])('uses calendar noon across timezone/DST %s', (zone, day, now, expected) => {
        expect(iso(getNextQuotaResetTime(day, zone, Date.parse(now)))).toBe(expected);
    });
    test('defaults to Shanghai and rejects invalid input', () => {
        expect(iso(getNextQuotaResetTime(11, undefined, Date.parse('2026-11-10T00:00:00Z')))).toBe('2026-11-12T04:00:00.000Z');
        for (const day of [0,32,1.5,'abc',null,undefined,'']) expect(getNextQuotaResetTime(day)).toBeNull();
        expect(getNextQuotaResetTime(11, 'Not/AZone')).toBeNull();
        expect(getNextQuotaResetTime(11, 'UTC', NaN)).toBeNull();
    });
});
