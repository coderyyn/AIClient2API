import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { NativeQualityStore } from '../src/services/native-quality-store.js';
import { NativeQualityMonitor, qualityFormalTarget } from '../src/services/native-quality-monitor.js';
import { qualityOperator } from '../src/services/native-quality-operator.js';
import { qualityHttpOnce, parseQualityWire, qualityRequest, readQualityIdentity, discoverQualityIdentities, qualityProviderAllowed, NativeQualityTransport } from '../src/services/native-quality-transport.js';
import { QUALITY_BANK_HASH, QUALITY_MODEL, QUALITY_POLICY, QUALITY_TRANSPORT_LIMITS, QUALITY_WINDOW_MS as W, qualityWindow, qualityHash, qualityHistory, qualityRetention, strictQualityNumbers, inspectQualityNumbers, loadQualityBank, scoreQualitySamples } from '../src/services/native-quality-policy.js';
import { qualityCardHtml, qualityPanelHtml } from '../static/app/native-quality-monitor.js';
import { beginRequestAttempt, finishRequestAttempt } from '../src/utils/request-attempts.js';
import requestContext from '../src/utils/context.js';

const temporary = fs.mkdtempSync(path.join(process.env.NATIVE_QUALITY_TEST_TEMP || os.tmpdir(), 'native-quality-fixtures-'));
const originalCwd = process.cwd();
process.chdir(temporary);
fs.mkdirSync(path.join(temporary, 'configs'));
fs.writeFileSync(path.join(temporary, 'configs', 'usage-cache.json'), JSON.stringify({ timestamp: new Date().toISOString(), providers: {
    'openai-codex-oauth': { instances: ['synthetic-one', 'synthetic-two', 'synthetic-a'].map(uuid => ({ uuid, usageObservedAt: new Date().toISOString(), usage: {
        summary: { plan: 'pro' }, items: [{ id: 'primary_window', windowKind: 'short', scope: 'general', percent: 0 },
            { id: 'secondary_window', windowKind: 'weekly', scope: 'general', percent: 0 }] } })) }
} }));
const stores = [];
const store = () => { const value = new NativeQualityStore(fs.mkdtempSync(path.join(temporary, 'store-'))); stores.push(value); return value; };
const slot = qualityWindow(Date.now());
const env = { RUNTIME_WORKER_ROLE: 'control', RUNTIME_MULTI_WORKER_ENABLED: 'true', NATIVE_QUALITY_MONITOR_TARGET: os.hostname(),
    NATIVE_QUALITY_MONITOR_RELEASE: '1'.repeat(40), RUNTIME_DEPLOYMENT_EPOCH: 'synthetic-release' };
const identity = (suffix = 'a') => ({ id: qualityHash(suffix), accountHash: qualityHash(`account-${suffix}`), subjectHash: qualityHash(`subject-${suffix}`),
    credentialHash: qualityHash(`token-${suffix}`), generation: `generation-${suffix}`, segment: qualityHash('segment'), uuid: `synthetic-${suffix}`,
    uuids: [`synthetic-${suffix}`], config: { uuid: `synthetic-${suffix}`, concurrencyLimit: 2 } });
const observation = (window, kind = 'matched', prediction = QUALITY_MODEL) => ({ window, at: window + 1000, kind, prediction });
const text = count => Array.from({ length: count }, (_, i) => i % 355 + 1).join(' ');
const complete = (count = 294, extra = {}) => ({ type: 'response.completed', response: { model: QUALITY_MODEL, status: 'completed',
    output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: text(count) }] }], ...extra } });
const wire = event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

test('explicit SSE authentication quota and rate denials are terminal without raw messages', () => {
    for (const type of ['error', 'response.error', 'response.failed', 'response.completed']) {
        for (const error of [{ type: 'authentication_error' }, { type: 'permission_error' }, { code: 'invalid_api_key' },
            { code: 'rate_limit_exceeded' }, { code: 'insufficient_quota' }, ...[401, 403, 429].map(status => ({ status }))]) {
            const denial = { ...error, message: 'private-upstream-message' };
            const event = type.startsWith('response.') ? { type, response: { model: QUALITY_MODEL, status: 'failed', error: denial } }
                : { type, error: denial };
            assert.throws(() => parseQualityWire(wire(event)), failure => {
                assert.equal(failure.code, 'TRANSPORT_REJECTED');
                assert.doesNotMatch(JSON.stringify(failure), /private-upstream-message/); return true;
            });
        }
    }
    assert.throws(() => parseQualityWire(wire({ type: 'response.failed', response: { error: { code: 'server_error' } } })), { code: 'INVALID_TERMINAL' });
});

test('automatic attempt ledger survives reopen and rejects skipped stale or excessive sends', () => {
    const db = store(); db.bindOwner('ledger', slot); db.preclaim('synthetic-ledger', slot, ['1', '2', '3'], 'ledger', slot);
    db.claimResult('synthetic-ledger', slot, '1', 'dispatching', 1);
    db.claimResult('synthetic-ledger', slot, '1', 'dispatch_failed', 1);
    assert.throws(() => db.claimResult('synthetic-ledger', slot, '1', 'dispatching', 3), /DUPLICATE_SEND/);
    const folder = db.directory; db.close(); const reopened = new NativeQualityStore(folder); stores.push(reopened);
    assert.throws(() => reopened.claimResult('synthetic-ledger', slot, '1', 'dispatching', 1), /DUPLICATE_SEND/);
    for (let attempt = 2; attempt <= 4; attempt++) {
        reopened.claimResult('synthetic-ledger', slot, '1', 'dispatching', attempt);
        assert.throws(() => reopened.claimResult('synthetic-ledger', slot, '1', 'dispatch_failed', attempt - 1), /DUPLICATE_SEND/);
        reopened.claimResult('synthetic-ledger', slot, '1', 'dispatch_failed', attempt);
    }
    assert.throws(() => reopened.claimResult('synthetic-ledger', slot, '1', 'dispatching', 4), /DUPLICATE_SEND/);
    assert.throws(() => reopened.claimResult('synthetic-ledger', slot, '1', 'dispatching', 5), /INVALID_BUDGET/);
});

test('followup structured denials take precedence over corrupt truncated and post-terminal SSE without blocking transient errors', () => {
    for (const code of ['usage_limit_reached', 'subscription_sharing_usage_limit_exceeded', 'insufficient_quota', 'credit_balance_exhausted',
        'invalid_grant', 'token_invalidated', 'token_revoked', 'refresh_token_reused', 'deactivated_workspace', 'account_deactivated', 'account_banned', 'account_disabled', 'organization_deactivated', 'verification_required']) {
        const denial = wire({ type: 'response.failed', response: { error: { code, message: 'private-followup-denial' } } });
        for (const input of [denial, 'data: {broken}\n\n' + denial, denial.trimEnd(), wire(complete()) + denial.trimEnd()]) {
            assert.throws(() => parseQualityWire(input), failure => {
                assert.equal(failure.code, 'TRANSPORT_REJECTED'); assert.doesNotMatch(JSON.stringify(failure), /private-followup-denial/); return true;
            });
        }
    }
    for (const code of ['server_is_overloaded', 'service_unavailable_error', 'server_error']) {
        assert.throws(() => parseQualityWire(wire({ type: 'response.failed', response: { error: { code } } })), { code: 'INVALID_TERMINAL' });
    }
    assert.throws(() => parseQualityWire(wire({ type: 'response.failed', response: { error: { code: 'server_error', message: 'invalid_grant usage_limit_reached' } } })), { code: 'INVALID_TERMINAL' });
});

test('followup closing known unsent questions preserves dispatched unknown positions and owner gate', () => {
    const db = store(); db.bindOwner('close-owner', slot); db.preclaim('close-id', slot, ['1', '2', '3'], 'close-owner', slot);
    db.claimResult('close-id', slot, '2', 'dispatching', 1);
    assert.throws(() => db.closeUnsentClaims('close-id', slot, ['1', '3'], 'other-owner', slot), /OWNER_LOST/);
    db.closeUnsentClaims('close-id', slot, ['2', '3'], 'close-owner', slot);
    assert.deepEqual(db.db.prepare('SELECT status FROM claims ORDER BY challenge').all().map(row => row.status), ['reserved_unknown', 'dispatching', 'missing']);
    assert.throws(() => db.claimResult('close-id', slot, '2', 'dispatching', 1), /DUPLICATE_SEND/);
});
test.after(() => {
    for (const entry of stores) if (entry.db.open) entry.close();
    process.chdir(originalCwd);
    // The isolated verification driver removes this owned fixture tree using
    // native PowerShell after checking its resolved absolute path.
});

test('C4 strict number guard rejects malformed, out of range and count failures', () => {
    for (const count of [265, 280, 294, 308, 323]) assert.ok(strictQualityNumbers(text(count), 294));
    for (const value of [text(264), text(324), `Answer: ${text(294)}`, text(294) + ' 1000', '-' + text(294), text(294) + '.', '0 0 ' + text(294), '[1,2]']) assert.equal(strictQualityNumbers(value, 294), null);
});

test('v2 accepts only finite lossless numeric formats and exposes bounded failure evidence', () => {
    const full = text(294).replace(/[0-9]/g, c => String.fromCharCode(0xFF10 + Number(c))).replaceAll(' ', '、');
    for (const [value, format] of [[text(294), 'plain'], [full, 'plain'], [`[${full}]`, 'array'],
        [`\`\`\`\n${full}\n\`\`\``, 'fence'], [`\`\`\`json\n[${full}]\n\`\`\``, 'fence_array'],
        [text(294).replaceAll(' ', '；\n'), 'plain']]) {
        const result = inspectQualityNumbers(value, 294);
        assert.equal(result.normalizedText, text(294)); assert.equal(result.format, format); assert.equal(result.observedCount, 294);
    }
    for (const value of ['1,,2', '1, ,2', '1;', ';1', '[1,2', '[[1,2]]', '1. 2.', '1.0 2', '1e2 2', '+1 2', '-1 2',
        '1/2', '1:2', '2026-12-14', '01 2', '① 2', '1\v2', '1\f2', 'answer 1 2', '1 2 end', '```js\n1 2\n```', '```\n1 2',
        '```\n1 2\n```\n```\n1 2\n```', '1\u00002', '1 2\ufffd']) assert.equal(strictQualityNumbers(value, 2), null, JSON.stringify(value));
    assert.equal(inspectQualityNumbers('1 356', 2).detail, 'NUMBER_RANGE_LIMIT');
    assert.equal(inspectQualityNumbers('1 0', 2).detail, 'NUMBER_RANGE_LIMIT');
    assert.equal(inspectQualityNumbers(text(264), 294).detail, 'NUMBER_COUNT');
    assert.equal(inspectQualityNumbers('1\ufffd', 1).detail, 'OUTPUT_ENCODING');
    for (const expected of [294,311,329]) for (const count of [Math.ceil(expected * .9), Math.floor(expected * 1.1)]) assert.ok(strictQualityNumbers(text(count), expected));
    const start = performance.now();
    assert.equal(inspectQualityNumbers(' '.repeat(1000000) + 'bad', 294).detail, 'NUMBER_FORMAT');
    assert.ok(performance.now() - start < 2000, 'large malformed input must not cause pathological regex backtracking');
    assert.equal(QUALITY_TRANSPORT_LIMITS.clientTimeoutMs, 90000);
});

test('v3 only removes bounded isolated 0/356–999 after full lexical validation, preserving order and duplicates', () => {
    for (const [expected, limit] of [[294, 2], [311, 3], [329, 3]]) {
        const raw = text(expected).split(' ');
        const positions = limit === 2 ? [0, expected - 1] : [0, 150, expected - 1];
        positions.forEach((position, i) => { raw[position] = ['0', '356', '999'][i]; });
        raw[10] = raw[11]; // A legitimate repeated value stays in the scored sequence.
        const result = inspectQualityNumbers(raw.join(' '), expected);
        assert.deepEqual(result.numbers, raw.map(Number).filter(n => n >= 1 && n <= 355));
        assert.equal(result.normalizedText, raw.filter(n => Number(n) >= 1 && Number(n) <= 355).join(' '));
        assert.equal(result.observedCount, expected); assert.equal(result.effectiveCount, expected - limit); assert.equal(result.removedCount, limit);
        const over = [...raw]; over[40] = '400';
        assert.equal(inspectQualityNumbers(over.join(' '), expected).detail, 'NUMBER_RANGE_LIMIT');
        const adjacent = text(expected).split(' '); adjacent[0] = '0'; adjacent[1] = '999';
        assert.equal(inspectQualityNumbers(adjacent.join(' '), expected).detail, 'NUMBER_RANGE_ADJACENT');
        const adjacentEnd = text(expected).split(' '); adjacentEnd[expected - 2] = '356'; adjacentEnd[expected - 1] = '999';
        assert.equal(inspectQualityNumbers(adjacentEnd.join(' '), expected).detail, 'NUMBER_RANGE_ADJACENT');
        for (const bad of ['1000', '9999', '-1', '1.0', '00', 'private-output', '', '+356', '3e2']) {
            const malformed = [...raw]; malformed[12] = bad;
            const inspected = inspectQualityNumbers(malformed.join(','), expected);
            assert.equal(inspected.numbers, undefined, bad);
            assert.equal(inspected.detail, /^\d{4}$/.test(bad) ? 'NUMBER_RANGE' : 'NUMBER_FORMAT', bad);
        }
    }
    const allLexical = inspectQualityNumbers(`999 ${text(294)} private-output`, 294);
    assert.equal(allLexical.detail, 'NUMBER_FORMAT'); assert.equal(allLexical.observedCount, undefined);
});

test('v3 enforces both raw and effective count bounds, including their exact edges', () => {
    for (const expected of [294, 311, 329]) {
        const low = Math.ceil(expected * .9), high = Math.floor(expected * 1.1);
        const lowRaw = text(low).split(' '); lowRaw[0] = '0';
        const below = inspectQualityNumbers(lowRaw.join(' '), expected);
        assert.equal(below.detail, 'NUMBER_COUNT'); assert.equal(below.observedCount, low); assert.equal(below.effectiveCount, low - 1);
        const above = inspectQualityNumbers(`0 ${text(high)}`, expected);
        assert.equal(above.detail, 'NUMBER_COUNT'); assert.equal(above.observedCount, high + 1); assert.equal(above.effectiveCount, high);
        const atLow = inspectQualityNumbers(`0 ${text(low)}`, expected);
        assert.equal(atLow.effectiveCount, low); assert.ok(atLow.numbers);
        const atHigh = inspectQualityNumbers(`0 ${text(high - 1)}`, expected);
        assert.equal(atHigh.observedCount, high); assert.ok(atHigh.numbers);
    }
});

test('v3 exact long-sequence guards reject constants and full short cycles, without broad similarity or arithmetic bans', () => {
    const repeat = (count, period) => Array.from({ length: count }, (_, i) => i % period + 1);
    assert.equal(inspectQualityNumbers(Array(294).fill(1).join(' '), 294).detail, 'NUMBER_CONSTANT');
    for (let period = 2; period <= 8; period++) {
        const numbers = repeat(294, period);
        assert.equal(inspectQualityNumbers(numbers.join(' '), 294).detail, 'NUMBER_PERIODIC');
        numbers[200] = 355;
        assert.ok(inspectQualityNumbers(numbers.join(' '), 294).numbers, 'one differing value is not an exact full cycle');
    }
    assert.ok(inspectQualityNumbers(repeat(294, 9).join(' '), 294).numbers);
    assert.ok(inspectQualityNumbers(text(294), 294).numbers, 'arithmetic sequences remain allowed');
    assert.ok(inspectQualityNumbers('1 1 1 1 1 1', 6).numbers, 'short local sequences are outside the exact guard');
    assert.equal(inspectQualityNumbers(`0 ${Array(294).fill(1).join(' ')}`, 294).detail, 'NUMBER_CONSTANT');
});

test('v3 scorer sees exactly manually filtered values, and rejects any pair of identical normalized long outputs', async () => {
    const bank = await loadQualityBank();
    const samples = [294, 311, 329].map((count, index) => ({ challengeId: `modeltrace-${index + 1}`, text: text(count), wireComplete: true,
        model: QUALITY_MODEL, bankHash: QUALITY_BANK_HASH, policy: QUALITY_POLICY }));
    const raw = samples.map(sample => ({ ...sample, text: `0 ${sample.text} 999` }));
    assert.deepEqual(scoreQualitySamples(raw, bank), scoreQualitySamples(samples, bank));
    for (const pair of [[0, 1], [0, 2], [1, 2]]) {
        const repeated = samples.map(s => ({ ...s }));
        repeated[pair[0]].text = `0 ${text(300)}`;
        repeated[pair[1]].text = `\x60\x60\x60json\n[${text(300).replaceAll(' ', '，')}]\n\x60\x60\x60`;
        assert.deepEqual(scoreQualitySamples(repeated, bank), { kind: 'invalid', reason: 'DUPLICATE_OUTPUTS' });
    }
    const almost = samples.map(s => ({ ...s, text: text(300) }));
    almost[1].text += ' 7'; almost[2].text += ' 8';
    assert.notEqual(scoreQualitySamples(almost, bank).kind, 'invalid');
});

test('normalization and scorer use exactly the same three number sequences', async () => {
    const bank = await loadQualityBank();
    const samples = [294,311,329].map((count, index) => ({ challengeId: `modeltrace-${index+1}`, text: text(count), wireComplete: true, model: QUALITY_MODEL, bankHash: QUALITY_BANK_HASH, policy: QUALITY_POLICY }));
    const decorated = samples.map(sample => ({ ...sample, text: '```json\n[' + sample.text.replaceAll(' ', '，') + ']\n```' }));
    assert.deepEqual(scoreQualitySamples(decorated, bank), scoreQualitySamples(samples, bank));
});
test('C4 only original complete Sol wire terminals, no synthesis or refusal', () => {
    assert.equal(parseQualityWire(wire(complete())).wireComplete, true);
    assert.equal(parseQualityWire(wire(complete()).replaceAll('\n', '\r\n')).model, QUALITY_MODEL);
    for (const value of [wire(complete()).trimEnd(), wire(complete(294, { model: 'other' })), wire(complete(294, { status: 'incomplete' })),
        wire(complete(294, { incomplete_details: { reason: 'max_output_tokens' } })), wire({ type: 'response.output_text.done', text: text(294) }),
        wire({ type: 'response.failed' }), wire(complete()) + wire(complete()), wire(complete(294, { output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'refusal', refusal: 'no' }] }] }))]) {
        assert.throws(() => parseQualityWire(value));
    }
});
test('C4 pinned built-in bank and three uniform samples mandatory', async () => {
    const bank = await loadQualityBank();
    assert.equal(bank.models.length, 16);
    assert.equal(scoreQualitySamples([], bank).kind, 'missing');
    const samples = [294, 311, 329].map((n, i) => ({ challengeId: `modeltrace-${i + 1}`, text: text(n), wireComplete: true, model: QUALITY_MODEL, bankHash: QUALITY_BANK_HASH, policy: QUALITY_POLICY }));
    const result = scoreQualitySamples(samples, bank);
    assert.ok(['matched', 'mismatch', 'low_confidence'].includes(result.kind));
    assert.equal(result.top3.length, 3);
    assert.equal(result.top3[0].model, result.prediction);
    assert.ok(result.top3.every((r, i) => !i || r.probability <= result.top3[i - 1].probability));
    for (const change of [{ wireComplete: false }, { model: null }, { policy: 'other' }, { bankHash: 'other' }, { text: '1 2' }]) {
        assert.equal(scoreQualitySamples([{ ...samples[0], ...change }, ...samples.slice(1)], bank).kind, 'invalid');
    }
    assert.equal(scoreQualitySamples([samples[0], samples[0], samples[2]], bank).kind, 'missing');
});
test('C4 real scorer uses only the leading probability and distinguishes synthetic Sol/other/unknown', () => {
    const syntheticBank = beta => ({ models: [{ id: QUALITY_MODEL }, { id: 'synthetic-other' }],
        robust: { hellinger: { feature_mean: Array(355).fill(0), feature_scale: Array(355).fill(1), centroids: [Array(355).fill(1), Array(355).fill(-1)] } },
        calibration: { '3': { beta } } });
    const samples = [294, 311, 329].map((n, i) => ({ challengeId: `modeltrace-${i + 1}`, text: text(n), wireComplete: true, model: QUALITY_MODEL, bankHash: QUALITY_BANK_HASH, policy: QUALITY_POLICY }));
    assert.equal(scoreQualitySamples(samples, syntheticBank(100)).kind, 'matched');
    const other = syntheticBank(100); other.models.reverse();
    assert.equal(scoreQualitySamples(samples, other).kind, 'mismatch');
    const low = scoreQualitySamples(samples, syntheticBank(.01));
    assert.equal(low.kind, 'low_confidence');
    assert.equal(low.prediction, QUALITY_MODEL);
    assert.equal(low.top3[0].probability, low.probability);
    const close = syntheticBank(.3);
    const sol = scoreQualitySamples(samples, close);
    assert.ok(sol.probability > .6 && sol.margin < .90);
    assert.equal(sol.kind, 'matched');
    close.models.reverse();
    assert.equal(scoreQualitySamples(samples, close).kind, 'mismatch');
});
test('C4 contradictory wire model, tool/refusal item and altered final text are invalid', () => {
    for (const prefix of [
        { type: 'response.created', response: { model: 'synthetic-other' } },
        { type: 'response.output_item.added', item: { type: 'function_call' } },
        { type: 'response.content_part.added', part: { type: 'refusal' } },
        { type: 'response.output_text.delta', delta: 'altered' }
    ]) assert.throws(() => parseQualityWire(wire(prefix) + wire(complete())));
    assert.equal(parseQualityWire(wire({ type: 'response.output_text.delta', delta: text(294) }) + wire(complete())).wireComplete, true);
    for (const output of [[null], [{ type: 'message', role: 'assistant', status: 'completed', content: [null] }]]) {
        assert.throws(() => parseQualityWire(wire(complete(294, { output }))), error => error.code === 'INVALID_OUTPUT' && error.diagnostic.detail === 'WIRE_OUTPUT_SHAPE');
    }
    assert.throws(() => parseQualityWire('data: null\n\n'), { code: 'INVALID_WIRE' });
});

test('SSE rejects contradictory text completions, tools, nested refusals and premature DONE', () => {
    const end = wire(complete());
    const prefixes = [
        wire({ type: 'response.output_text.done', text: 'different' }),
        wire({ type: 'response.function_call_arguments.delta', item_id: 'tool', output_index: 0, delta: '{}' }),
        wire({ type: 'response.mcp_call_arguments.delta', item_id: 'tool', output_index: 0, delta: '{}' }),
        wire({ type: 'response.web_search_call.completed', output_index: 0 }),
        wire({ type: 'response.output_item.done', output_index: 0, item: { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'refusal', refusal: 'synthetic' }] } }),
        wire({ type: 'response.content_part.done', output_index: 0, content_index: 0, part: { type: 'refusal', refusal: 'synthetic' } }),
        'data: [DONE]\n\n',
        wire({ type: 'response.output_text.done', output_index: 99, content_index: 0, text: text(294) }),
        wire({ type: 'response.output_text.done', text: text(294) }) + wire({ type: 'response.output_text.done', text: text(294) }),
        wire({ type: 'response.output_text.done', text: text(294) }) + wire({ type: 'response.output_text.delta', delta: text(294) })
    ];
    for (const prefix of prefixes) assert.throws(() => parseQualityWire(prefix + end));
    assert.equal(parseQualityWire(end + 'data: [DONE]\n\n').wireComplete, true);
    assert.equal(parseQualityWire(wire({ type: 'response.output_text.done', text: text(294) }) + end).wireComplete, true);
});

test('lifecycle snapshots cannot hide a refusal or a tool behind a numeric terminal', () => {
    const prefix = output => wire({ type: 'response.in_progress', response: { id: 'sample', model: QUALITY_MODEL, status: 'in_progress', output } });
    const end = wire(complete(294, { id: 'sample' }));
    for (const item of [
        { type: 'message', role: 'assistant', status: 'completed', content: [{type: 'refusal', refusal: 'synthetic'}] },
        { type: 'function_call', name: 'synthetic' }
    ]) assert.throws(() => parseQualityWire(prefix([item]) + end), { code: 'INVALID_OUTPUT' });
    assert.equal(parseQualityWire(prefix([]) + end).text, text(294));
});

test('indexed SSE deltas cover the entire answer in receive order', () => {
    const parts = [text(147) + ' ', text(147)];
    const end = wire(complete(294, { output: [{ id: 'm', type: 'message', role: 'assistant', status: 'completed',
        content: parts.map(text => ({type: 'output_text', text})) }] }));
    const [first, second] = parts.map((delta, content_index) => wire({ type: 'response.output_text.delta', item_id: 'm', output_index: 0, content_index, delta }));
    assert.equal(parseQualityWire(first + second + end).text, parts.join(''));
    assert.equal(parseQualityWire(end).text, parts.join(''));
    for (const partial of [first, second, second + first]) {
        assert.throws(() => parseQualityWire(partial + end), { code: 'INVALID_OUTPUT' });
    }
});

test('realistic indexed SSE keeps reasoning and validates text done, part done and item done without requiring deltas', () => {
    const finalText = text(294);
    const reasoning = { id: 'r', type: 'reasoning', summary: [{ type: 'summary_text', text: 'synthetic summary' }] };
    const message = { id: 'm', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: finalText, annotations: [] }] };
    const end = wire(complete(294, { output: [reasoning, message] }));
    const binding = { item_id: 'm', output_index: 1, content_index: 0 };
    const events = [
        { type: 'response.created', response: { model: QUALITY_MODEL, status: 'in_progress' } },
        { type: 'response.output_item.added', output_index: 0, item: { id: 'r', type: 'reasoning', summary: [] } },
        { type: 'response.reasoning_summary_text.delta', item_id: 'r', output_index: 0, summary_index: 0, delta: 'synthetic summary' },
        { type: 'response.output_item.done', output_index: 0, item: reasoning },
        { type: 'response.output_item.added', output_index: 1, item: { id: 'm', type: 'message', role: 'assistant', status: 'in_progress', content: [] } },
        { type: 'response.content_part.added', ...binding, part: { type: 'output_text', text: '', annotations: [] } },
        { type: 'response.output_text.delta', ...binding, delta: finalText.slice(0, 20) },
        { type: 'response.output_text.delta', ...binding, delta: finalText.slice(20) },
        { type: 'response.output_text.done', ...binding, text: finalText },
        { type: 'response.content_part.done', ...binding, part: message.content[0] },
        { type: 'response.output_item.done', output_index: 1, item: message }
    ];
    assert.equal(parseQualityWire(events.map(wire).join('') + end + 'data: [DONE]\n\n').text, finalText);
    assert.equal(parseQualityWire(events.filter(event => event.type !== 'response.output_text.delta').map(wire).join('') + end).text, finalText);
    assert.equal(parseQualityWire(end).text, finalText);
    const badPart = events.map(event => event.type === 'response.content_part.done' ? { ...event, part: { type: 'output_text', text: 'different' } } : event);
    assert.throws(() => parseQualityWire(badPart.map(wire).join('') + end));
    const badItem = events.map(event => event.type === 'response.output_item.done' && event.item.type === 'message' ? { ...event, item: { ...message, content: [{ type: 'output_text', text: 'different' }] } } : event);
    assert.throws(() => parseQualityWire(badItem.map(wire).join('') + end));
});

test('multiple text parts require unambiguous matching and cannot join digits or independent answers', () => {
    const make = parts => ({ id: 'm', type: 'message', role: 'assistant', status: 'completed', content: parts.map(value => ({ type: 'output_text', text: value })) });
    const parts = ['1 2 ', '3 4'];
    const end = wire(complete(4, { output: [{ id: 'r', type: 'reasoning', summary: [] }, make(parts)] }));
    const events = parts.map((part, index) => wire({ type: 'response.output_text.done', output_index: 1, content_index: index, item_id: 'm', text: part })).join('');
    assert.equal(parseQualityWire(events + end).text, '1 2 3 4');
    assert.equal(parseQualityWire(end).text, '1 2 3 4');
    assert.throws(() => parseQualityWire(wire({ type: 'response.output_text.done', text: '1 2 3 4' }) + end));
    assert.throws(() => parseQualityWire(wire({ type: 'response.output_text.delta', output_index: 1, content_index: 1, delta: parts[0] })
        + wire({ type: 'response.output_text.delta', output_index: 1, content_index: 0, delta: parts[1] }) + end));
    assert.throws(() => parseQualityWire(wire(complete(1, { output: [make(['1', '2'])] }))));
    assert.throws(() => parseQualityWire(wire(complete(1, { output: [make(['1', '', '2'])] }))));
    assert.equal(parseQualityWire(wire(complete(4, { output: [make(['1 2 ', '', '3 4'])] }))).text, '1 2 3 4');
    assert.throws(() => parseQualityWire(wire(complete(1, { output: [make(Array(10000).fill(''))] }))));
    assert.throws(() => parseQualityWire(wire(complete(4, { output: [make(['1 2 ']), { ...make(['3 4']), id: 'm2' }] }))));
    assert.throws(() => parseQualityWire(wire(complete(4, { output: [make(['1 2 ']), { ...make(['1 2 ']), id: 'm2' }] }))));
});
test('C5 durable claims before send and cross-process duplicates denied', () => {
    const db = store(); db.bindOwner('owner', slot);
    assert.equal(db.claimWindow(slot, 'owner', slot), true);
    assert.equal(db.preclaim('identity', slot, ['1', '2', '3'], 'owner', slot), true);
    assert.equal(db.preclaim('identity', slot, ['1', '2', '3'], 'owner', slot), false);
    const source = `import {NativeQualityStore} from ${JSON.stringify(new URL('../src/services/native-quality-store.js', import.meta.url).href)};
        const db=new NativeQualityStore(${JSON.stringify(db.directory)}); console.log(JSON.stringify({owner:db.bindOwner('other',${slot}),claim:db.preclaim('identity',${slot},['1','2','3'],'owner',${slot})})); db.close();`;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', source], { encoding: 'utf8', env: { ...process.env, HTTP_PROXY: '', HTTPS_PROXY: '' } });
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout), { owner: false, claim: false });
    assert.equal(db.summary(slot).reservedUnknown, 3);
    assert.equal(db.claimWindow(slot, 'owner', slot), false);
});
test('C5 ownership expires, old writer fenced; unknown attempt is never replenished', () => {
    const db = store(); db.bindOwner('old', slot, 10); db.preclaim('a', slot, ['1', '2', '3'], 'old', slot);
    assert.equal(db.bindOwner('new', slot + 11), true);
    assert.throws(() => db.preclaim('b', slot, ['1', '2', '3'], 'old', slot + 12), /OWNER_LOST/);
    assert.equal(db.preclaim('a', slot, ['1', '2', '3'], 'new', slot + 12), false);
});
test('C5 operator default disabled, target/version bound, candidate cannot enable', () => {
    const db = store(); let time = slot + 1000;
    const monitor = new NativeQualityMonitor({ store: db, env, now: () => time }).start();
    assert.equal(monitor.enabled(), false);
    assert.throws(() => qualityOperator(db, 'enable', { env, now: time, target: os.hostname(), release: env.NATIVE_QUALITY_MONITOR_RELEASE }), /FORMAL_ACTIVATION_DENIED/);
    const options = { env, now: time, target: os.hostname(), release: env.NATIVE_QUALITY_MONITOR_RELEASE, legacyQuiesced: true };
    assert.throws(() => qualityOperator(db, 'enable', { ...options, env: { ...env, NATIVE_QUALITY_MONITOR_CANDIDATE: 'true' } }), /FORMAL_ACTIVATION_DENIED/);
    assert.equal(qualityOperator(db, 'enable', options).effectiveFrom, slot + W);
    assert.equal(monitor.enabled(), true);
    qualityOperator(db, 'pause', options);
    assert.equal(monitor.enabled(), false);
    const masterEnv = { ...env }; delete masterEnv.RUNTIME_WORKER_ROLE; delete masterEnv.RUNTIME_MULTI_WORKER_ENABLED;
    assert.equal(qualityOperator(db, 'enable', { ...options, env: masterEnv }).enabled, true, 'plain container CLI binds the actual control process');
    qualityOperator(db, 'pause', options);
    clearInterval(monitor.timer); db.releaseOwner(monitor.token);
});
test('C5 copied enabled state or restart does not grant runtime authority', () => {
    const db = store(); const first = new NativeQualityMonitor({ store: db, env }).start();
    db.set('control', { enabled: true, nonce: 'copied', effectiveFrom: slot });
    assert.equal(first.enabled(), false);
    clearInterval(first.timer); db.releaseOwner(first.token);
    const restarted = new NativeQualityMonitor({ store: db, env }).start();
    assert.equal(restarted.enabled(), false);
    assert.notEqual(first.binding.nonce, restarted.binding.nonce);
    clearInterval(restarted.timer); db.releaseOwner(restarted.token);
});
test('C2 read-only synthetic OAuth identity, expiry and conflict rejection', async () => {
    const file = path.join(temporary, 'synthetic-credential.json');
    const token = jwt => `synthetic.${Buffer.from(JSON.stringify(jwt)).toString('base64url')}.synthetic`;
    const jwt = { sub: 'synthetic-subject', exp: Date.now() / 1000 + 3600, 'https://api.openai.com/auth': { chatgpt_account_id: 'synthetic-account' } };
    const creds = { access_token: token(jwt), account_id: 'synthetic-account', expired: new Date(Date.now() + 3600000).toISOString(),
        subscription_active_until: '2001-01-01T00:00:00Z' };
    fs.writeFileSync(file, JSON.stringify(creds));
    const c = { uuid: 'synthetic-one', isHealthy: true, lastKnownCodexPlan: 'pro', CODEX_OAUTH_CREDS_FILE_PATH: file };
    const got = await readQualityIdentity(c);
    assert.equal(got.credentials.access_token, creds.access_token);
    assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify(creds));
    assert.equal(qualityProviderAllowed({ ...c, notSupportedModels: [QUALITY_MODEL] }), false);
    assert.equal(qualityProviderAllowed({ ...c, isDisabled: true }), false);
    assert.equal(qualityProviderAllowed({ ...c, CODEX_BASE_URL: 'https://elsewhere.invalid' }), false);
    const manager = { providerStatus: { 'openai-codex-oauth': [{ config: c }, { config: { ...c } }] } };
    assert.equal((await discoverQualityIdentities(manager)).identities.length, 1);
    manager.providerStatus['openai-codex-oauth'][1].config.uuid = 'synthetic-two';
    assert.equal((await discoverQualityIdentities(manager)).identities.length, 0, 'different UUIDs cannot prove a shared account capacity owner');
    manager.providerStatus['openai-codex-oauth'][1].config._runtimeState = { generation: 'other-generation' };
    assert.equal((await discoverQualityIdentities(manager)).identities.length, 0);
    fs.writeFileSync(file, JSON.stringify({ ...creds, access_token: token({ ...jwt, exp: 1 }) }));
    await assert.rejects(readQualityIdentity(c), /IDENTITY_UNPROVEN/);
});
test('C2 dedicated preparation pins Sol without mutating Luna-only account', () => {
    const item = identity(); item.config = { ...item.config, codexGpt6Model: 'gpt-6-luna', identity: 'fixed', identityVersion: '0.175.0' };
    item.credentials = { access_token: 'synthetic-token', account_id: 'synthetic-account' };
    const before = JSON.stringify(item.config);
    const request = qualityRequest(item, { prompt: 'synthetic-numeric-challenge' }, { url: 'http://127.0.0.1:9' });
    assert.equal(request.body.model, QUALITY_MODEL);
    assert.equal(request.body.max_output_tokens, undefined);
    assert.equal(request.headers['x-codex-routing-hint'], 'model=gpt-6-sol');
    assert.equal(JSON.stringify(item.config), before);
});
test('C1 real loopback HTTP 307 never follows redirect or replays', async () => {
    let sends = 0;
    const server = http.createServer((req, res) => { sends++; req.resume(); res.writeHead(307, { Location: '/again' }); res.end(); });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
        await assert.rejects(qualityHttpOnce(`http://127.0.0.1:${server.address().port}`, { headers: {}, body: {} }), /TRANSPORT_REJECTED/);
        assert.equal(sends, 1);
    } finally { await new Promise(resolve => server.close(resolve)); }
});
test('one HTTP attempt classifies transient failures without replaying a rejection', async () => {
    let status=503, calls=0;
    const server=http.createServer((req,res)=>{
        calls++;req.resume();
        res.writeHead(status,{'X-Aiclient-Quality-Transport':'once-v1'});
        res.end(status===200 ? Buffer.alloc(16777217) : 'synthetic');
    });
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    try {
        const url=`http://127.0.0.1:${server.address().port}`;
        for(const code of [408,502,503,401,403,429,200]){
            status=code;
            const reason = code === 200 ? 'RESPONSE_TOO_LARGE' : [408,502,503].includes(code) ? 'TRANSPORT_ERROR' : 'TRANSPORT_REJECTED';
            await assert.rejects(qualityHttpOnce(url,{headers:{},body:{}}),{code:reason});
        }
        assert.equal(calls,7);
    } finally { await new Promise(resolve=>server.close(resolve)); }
});
test('C1 real loopback incomplete body is rejected; original complete stream accepted', async () => {
    let broken = false, sends = 0;
    const server = http.createServer((req, res) => {
        sends++; req.resume(); res.writeHead(200, { 'X-Aiclient-Quality-Transport': 'once-v1' });
        if (broken) { res.write(wire(complete())); setImmediate(() => res.destroy()); }
        else res.end(wire(complete()));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
        const url = `http://127.0.0.1:${server.address().port}`;
        assert.equal(parseQualityWire(await qualityHttpOnce(url, { headers: {}, body: {} })).wireComplete, true);
        broken = true;
        await assert.rejects(qualityHttpOnce(url, { headers: {}, body: {} }), /TRANSPORT_ERROR|INCOMPLETE_WIRE/);
        assert.equal(sends, 2);
    } finally { await new Promise(resolve => server.close(resolve)); }
});
test('C1 external sidecar URL blocked before creating a request', () => {
    assert.throws(() => qualityHttpOnce('https://elsewhere.invalid', {}), /SIDECAR_REQUIRED/);
});

test('HTTP total deadline and cancellation retain their causes with one request and no replay', async () => {
    let sends = 0, dispatches = 0;
    const sockets = new Set();
    const server = http.createServer((req, res) => { sends++; req.resume(); res.writeHead(200, { 'X-Aiclient-Quality-Transport': 'once-v1' }); res.write('data: '); });
    server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}`;
    try {
        await assert.rejects(qualityHttpOnce(url, { headers: {}, body: {}, timeoutMs: 50, onDispatch: () => dispatches++ }), { code: 'TIMEOUT' });
        const controller = new AbortController();
        const pending = qualityHttpOnce(url, { headers: {}, body: {}, signal: controller.signal, timeoutMs: 1000, onDispatch: () => dispatches++ });
        const timer = setTimeout(() => controller.abort(), 50);
        try { await assert.rejects(pending, { code: 'CANCELLED' }); } finally { clearTimeout(timer); }
        await assert.rejects(qualityHttpOnce(url, { headers: {}, body: {}, signal: AbortSignal.abort(), onDispatch: () => dispatches++ }));
        assert.equal(sends, 2); assert.equal(dispatches, 2);
    } finally { for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); }
});

test('transport validates full wire then normalizes and returns only finite diagnostics', async () => {
    const item = identity(); item.credentials = { access_token: 'synthetic', account_id: 'synthetic' };
    let sends = 0;
    const event = complete(); event.response.output[0].content[0].text = `[${text(294).replaceAll(' ', '，')}]`;
    const transport = new NativeQualityTransport({ sidecar: { getBaseUrl: () => 'http://127.0.0.1:9' }, send: async () => { sends++; return wire(event); } });
    transport.verify = async () => ({ proxy: { url: 'http://127.0.0.1:9' }, privatePipe: false });
    const got = await transport.execute(item, { id: 'modeltrace-1', prompt: 'synthetic', expectedCount: 294 }, new AbortController().signal, async () => {});
    assert.equal(got.text, text(294)); assert.equal(got.diagnostic.format, 'array'); assert.equal(got.diagnostic.observedCount, 294);
    event.response.output[0].content[0].text = text(264);
    await assert.rejects(transport.execute(item, { id: 'modeltrace-1', prompt: 'synthetic', expectedCount: 294 }, new AbortController().signal, async () => {}), error => {
        assert.equal(error.code, 'INVALID_OUTPUT'); assert.equal(error.diagnostic.detail, 'NUMBER_COUNT');
        assert.equal(error.diagnostic.observedCount, 264); assert.ok(Number.isSafeInteger(error.diagnostic.transportMs));
        assert.doesNotMatch(JSON.stringify(error.diagnostic), /text|synthetic/); return true;
    });
    assert.equal(sends, 2);
});

function harness({ fail = false, block = false, accounts = 3 } = {}) {
    const db = store(); let time = slot + 1000, sends = 0, active = 0, maximum = 0, released = 0;
    const seen = new Set(), items = Array.from({ length: accounts }, (_, i) => identity(String(i)));
    const manager = { coordination: { acquireNativeQuality: async c => ({ leaseId: c.uuid }), renewNativeQuality: async () => true,
        release: async () => { released++; } } };
    let release;
    const barrier = block ? new Promise(resolve => { release = resolve; }) : Promise.resolve();
    const transport = { verify: async () => ({ proxy: { url: 'http://127.0.0.1:9' } }), execute: async (item, challenge, signal, before, dispatch) => {
        assert.equal(db.db.prepare('SELECT COUNT(*) count FROM claims WHERE identity=?').get(item.id).count, 3);
        assert.equal(seen.has(item.id), false); seen.add(item.id); active++; maximum = Math.max(maximum, active); sends++;
        try { await before(); dispatch(); await barrier; signal.throwIfAborted(); if (fail) throw new Error('synthetic-upstream-failure');
            return { challengeId: challenge.id }; }
        finally { active--; seen.delete(item.id); }
    } };
    const monitor = new NativeQualityMonitor({ store: db, manager, env, now: () => time, fleetReady: () => true, transport,
        loadBank: async () => ({}), discover: async () => ({ identities: items, failures: [], conflicts: [] }), score: () => ({ kind: 'matched', prediction: QUALITY_MODEL }) }).start();
    db.set('control', { enabled: true, nonce: monitor.binding.nonce, effectiveFrom: slot + W });
    return { db, monitor, items, advance: () => {
        // Model the real five-second scheduler heartbeat while advancing a fake
        // clock; jumping 3h without renewal correctly loses the 180s owner lease.
        for (let elapsed = 0; elapsed < W; elapsed += 60000) { time += 60000; assert.equal(db.renewOwner(monitor.token, time), true); }
    }, stats: () => ({ sends, maximum, released }), release };
}
test('C3/C5 per-identity serial, bounded global concurrency, same budget manual/auto', async () => {
    const h = harness({ accounts: 5 });
    assert.equal((await h.monitor.tick()).outcome, 'next_window'); h.advance();
    assert.equal((await h.monitor.tick({ manual: true })).outcome, 'finished');
    assert.deepEqual(h.stats(), { sends: 15, maximum: 4, released: 15 });
    assert.equal((await h.monitor.tick()).outcome, 'window_already_claimed');
    assert.equal(h.db.summary(slot + W).identities.length, 5);
    await h.monitor.stop();
});
test('C1 unclassified pre-dispatch failures do not retry, all reservations remain spent', async () => {
    const h = harness({ fail: true, accounts: 2 }); h.advance(); await h.monitor.tick();
    assert.equal(h.stats().sends, 2);
    assert.equal(h.db.db.prepare('SELECT COUNT(*) count FROM claims').get().count, 6);
    assert.equal(h.db.summary(slot + W).reservedUnknown, 0);
    await h.monitor.stop();
});
test('only an explicit pre-admission busy result waits, then each challenge sends once', async () => {
    const h = harness({ accounts: 1 }); h.advance();
    let visited = 0;
    h.monitor.manager.coordination.acquireNativeQuality = async (candidate, options) => {
        assert.equal(options.reportBusy, true);
        assert.equal(candidate.uuid, h.items[0].uuid);
        return ++visited === 1 ? { busy: true } : { leaseId: 'lease-' + visited };
    };
    try {
        await h.monitor.tick();
        assert.equal(visited, 4);
        assert.equal(h.stats().sends, 3);
        assert.equal(h.stats().released, 3);
        assert.equal((await h.monitor.tick()).outcome, 'window_already_claimed');
    } finally { await h.monitor.stop(); }
});
test('pausing a busy monitor cancels the wait without a lease or a send', async () => {
    const h = harness({ accounts: 1 }); h.advance();
    let visited = 0;
    h.monitor.manager.coordination.acquireNativeQuality = async () => { visited++; return { busy: true }; };
    try {
        const running = h.monitor.tick();
        await new Promise(resolve => setImmediate(resolve));
        await h.monitor.pause();
        await running;
        assert.equal(visited, 1);
        assert.equal(h.stats().sends, 0);
        assert.equal(h.stats().released, 0);
        assert.equal(h.db.db.prepare("SELECT COUNT(*) n FROM claims WHERE status='cancelled'").get().n, 1);
    } finally { await h.monitor.stop(); }
});
test('unknown admission or RPM denial never loops or sends; only known failure codes persist', async () => {
    for (const why of ['private-test-sentinel', 'COORDINATION_UNAVAILABLE', null]) {
        const h = harness({ accounts: 1 }); h.advance();
        let visited = 0;
        h.monitor.manager.coordination.acquireNativeQuality = async () => {
            visited++;
            if (!why) return null;
            throw Object.assign(new Error('private-test-sentinel'), { code: why });
        };
        try {
            await h.monitor.tick();
            assert.equal(visited, 1);
            assert.equal(h.stats().sends, 0);
            assert.equal(h.stats().released, 0);
            const stored = h.db.db.prepare('SELECT result FROM observations').get().result;
            assert.doesNotMatch(stored, /private-test-sentinel/);
            assert.equal(JSON.parse(stored).reason, !why ? 'CAPACITY_UNAVAILABLE' :
                why === 'COORDINATION_UNAVAILABLE' ? why : undefined);
        } finally { await h.monitor.stop(); }
    }
});
test('C5 pause stops admission, cancels current send and releases before completion', async () => {
    const h = harness({ block: true, accounts: 2 }); h.advance();
    const running = h.monitor.tick(); await new Promise(resolve => setImmediate(resolve));
    assert.equal((await h.monitor.tick()).outcome, 'overlap_rejected');
    const pause = h.monitor.pause(); h.release(); await pause; await running;
    assert.equal(h.monitor.enabled(), false);
    assert.equal(h.stats().sends, 2);
    assert.equal(h.stats().released, 2);
    await h.monitor.stop();
});
test('C5 ambiguous durable preclaim error causes zero physical sends', async () => {
    const h = harness({ accounts: 1 }); h.advance(); h.db.preclaim = () => { throw new Error('synthetic-unknown-write'); };
    await h.monitor.tick(); assert.equal(h.stats().sends, 0); await h.monitor.stop();
});
test('C3 missing coordination/explicit candidate opt-out produces no sends', async () => {
    const h = harness(); h.advance(); h.monitor.fleetReady = () => false;
    assert.equal((await h.monitor.tick()).outcome, 'coordination_unavailable');
    h.monitor.env = { ...env, NATIVE_QUALITY_MONITOR_CANDIDATE: 'true' };
    assert.equal((await h.monitor.tick()).outcome, 'disabled'); assert.equal(h.stats().sends, 0);
    await h.monitor.stop();
});
test('C2 strong transport gate refuses unavailable sidecar or identity/proxy drift before send', async () => {
    let sends = 0;
    const item = identity();
    item.config = { ...item.config, isHealthy: true, lastKnownCodexPlan: 'pro', _runtimeState: { generation: item.generation } };
    const manager = { providerStatus: { 'openai-codex-oauth': [{ config: item.config }] } };
    const transport = new NativeQualityTransport({ manager, sidecar: { isReady: () => false }, readIdentity: async () => ({ ...item, id: 'changed' }), send: async () => { sends++; } });
    await assert.rejects(transport.verify(item), /IDENTITY_DRIFT/);
    transport.readIdentity = async () => item;
    await assert.rejects(transport.verify(item), /VERIFIED_PROXY_REQUIRED/);
    assert.equal(sends, 0);
});
test('C5 restart skips the abandoned window and retains ambiguous reservations as unknown', () => {
    const db = store(); db.bindOwner('crashed', slot, 10); db.claimWindow(slot, 'crashed', slot); db.preclaim('a', slot, ['1','2','3'], 'crashed', slot);
    const monitor = new NativeQualityMonitor({ store: db, env, now: () => slot + 180001 }).start();
    assert.equal(db.db.prepare('SELECT status FROM windows WHERE slot=?').get(slot).status, 'abandoned_unknown');
    assert.equal(db.summary(slot).reservedUnknown, 3);
    assert.equal(monitor.enabled(), false);
    clearInterval(monitor.timer); db.releaseOwner(monitor.token);
});
test('C6 generation-bound business deltas idempotent and cutoff freezes at first mismatch', () => {
    const db = store(), item = identity(); db.register(item, slot);
    db.observation(item.id, slot, slot + 1000, { kind: 'matched', prediction: QUALITY_MODEL, probability: .61 });
    db.observation(item.id, slot + W, slot + W + 1000, { kind: 'matched', prediction: QUALITY_MODEL, probability: .61 });
    db.observation(item.id, slot + 2 * W, slot + 2 * W + 1000, { kind: 'mismatch', prediction: 'other', probability: .61 });
    const monitor = new NativeQualityMonitor({ store: db });
    const attempt = { attemptId: 'synthetic-event', providerType: 'openai-codex-oauth', providerUuid: item.uuid, qualityGeneration: item.generation,
        qualitySegment: item.segment, outboundModel: QUALITY_MODEL, status: 'success', completedAt: new Date(slot + W + 2000).toISOString(), qualityUsage: { input: 100, output: 20, cached: 50 } };
    const message = { eventId: 'synthetic-envelope', hookName: 'onRequestCompleted', createdAt: new Date(slot + 3 * W).toISOString(), args: [{ requestAttempts: [attempt] }] };
    monitor.observeRuntimeMessage(message); monitor.observeRuntimeMessage(message);
    monitor.observeRuntimeMessage({ ...message, eventId: 'other-envelope' });
    monitor.observeRuntimeMessage({ ...message, eventId: 'stale-envelope', args: [{ requestAttempts: [{ ...attempt, attemptId: 'stale', qualityGeneration: 'stale' }] }] });
    monitor.observeRuntimeMessage({ ...message, eventId: 'other-channel', args: [{ requestAttempts: [{ ...attempt, attemptId: 'other', providerType: 'other' }] }] });
    const result = db.summary(slot + 3 * W).identities[0];
    assert.equal(result.exposure.requests, 1); assert.equal(result.exposure.input, 100); assert.equal(result.exposure.cached, 50);
    assert.equal(result.exposure.cutoff, slot + 2 * W + 1000); assert.equal(result.exposure.coverage, 'unknown');
    assert.equal(db.db.prepare('SELECT COUNT(*) count FROM business').get().count, 1);
});
test('C6 immutable request incarnation captured before a later config change', () => {
    requestContext.run({ providerRuntimeBindings: new Map([['openai-codex-oauth/synthetic', 'original-generation']]) }, () => {
        const attempt = beginRequestAttempt({}, { providerType: 'openai-codex-oauth', providerUuid: 'synthetic' });
        requestContext.get('providerRuntimeBindings').set('openai-codex-oauth/synthetic', 'next-generation');
        finishRequestAttempt(attempt, { status: 'success' });
        assert.equal(attempt.qualityGeneration, 'original-generation');
    });
});
test('two adjacent baseline/confirmation/recovery, gaps break streaks and recurrence retained', () => {
    const records = [observation(slot), observation(slot + W)];
    assert.equal(qualityHistory(records).state, 'normal');
    records.push(observation(slot + 2 * W, 'mismatch', 'other'));
    const first = qualityHistory(records).firstAnomalyAt;
    assert.equal(qualityHistory(records).state, 'pending');
    records.push(observation(slot + 3 * W, 'mismatch', 'other'));
    assert.equal(qualityHistory(records).state, 'anomalous');
    records.push(observation(slot + 4 * W), observation(slot + 5 * W));
    assert.equal(qualityHistory(records).state, 'recovered');
    records.push(observation(slot + 6 * W, 'missing'), observation(slot + 7 * W, 'mismatch', 'other'));
    assert.equal(qualityHistory(records).state, 'pending');
    records.push(observation(slot + 8 * W, 'mismatch', 'other'));
    assert.equal(qualityHistory(records).recurrences, 1); assert.equal(qualityHistory(records).firstAnomalyAt, first);
    records.push(observation(slot + 9 * W, 'missing'), observation(slot + 10 * W, 'mismatch', 'other'), observation(slot + 11 * W, 'mismatch', 'other'));
    assert.equal(qualityHistory(records).recurrences, 1, 'missing alone is not a confirmed recovery');
    assert.equal(qualityHistory([observation(slot), observation(slot + 2 * W)]).baselineAt, null);
});
test('matured 24h/72h/7d denominators retain exited/unknown and recovered first anomaly', () => {
    const start = slot - 70 * W;
    const records = Array.from({ length: 66 }, (_, i) => observation(start + i * W));
    const normal = { records, history: qualityHistory(records) };
    const exitedRecords = records.slice(0, 2), exited = { records: exitedRecords, history: qualityHistory(exitedRecords) };
    const recoveredRecords = records.slice();
    recoveredRecords[3] = observation(start + 3 * W, 'mismatch', 'other');
    recoveredRecords[4] = observation(start + 4 * W, 'mismatch', 'other');
    const recovered = { records: recoveredRecords, history: qualityHistory(recoveredRecords) };
    assert.equal(recovered.history.firstAnomalyAt, recoveredRecords[3].at);
    assert.equal(recovered.history.confirmedAt, recoveredRecords[4].at);
    assert.equal(recovered.history.recoveredAt, recoveredRecords[6].at);
    assert.equal(recovered.history.recoveryCount, 1);
    assert.equal(recovered.history.uninterrupted, false);

    // An unrelated cached summary cannot turn all-matching observations into an anomaly.
    for (const row of qualityRetention([{ records, history: recovered.history }], slot)) {
        assert.equal(row.retained, 1);
        assert.equal(row.anomalous, 0);
    }
    const excluded = { records, history: qualityHistory(records, { cohort: 'excluded' }) };
    for (const row of qualityRetention([normal, exited, recovered, excluded], slot)) {
        assert.equal(row.matured, 3); assert.equal(row.retained, 1); assert.equal(row.anomalous, 1); assert.equal(row.unknown, 1);
    }
});
test('durable whitelist excludes raw text, email, credentials, addresses and arbitrary errors', () => {
    const db = store(), item = identity(); db.register(item, slot);
    db.observation(item.id, slot, slot, { kind: 'error', text: 'synthetic-raw', email: 'synthetic@example.invalid', proxy: 'http://127.0.0.1:9', token: 'synthetic-secret' });
    const stored = db.db.prepare('SELECT result FROM observations').get().result;
    assert.doesNotMatch(stored, /synthetic-raw|example|127\.0|synthetic-secret/);
    assert.throws(() => db.annotate(item.uuid, { cohort: 'watch', label: '<script>' }), /INVALID_ANNOTATION/);
    db.annotate(item.uuid, { cohort: 'watch', label: '合成观察', priorFluctuation: true });
    assert.equal(db.summary(slot).identities[0].history.annotation.priorFluctuation, true);
});
test('UI Chinese states, accessible tables and escaped annotations preserve account actions', () => {
    const db = store(), item = identity(); db.register(item, slot);
    const snapshot = db.summary(slot);
    const html = qualityCardHtml({ ...snapshot.identities[0], history: { ...snapshot.identities[0].history, annotation: { label: '<script>' } } });
    assert.match(html, /&lt;script&gt;/); assert.doesNotMatch(html, /<script>/);
    assert.match(html, /质量指纹/); assert.match(html, /<summary>/); assert.match(html, /近期质量观测/);
    assert.match(qualityPanelHtml({ enabled: false, ...snapshot }), /data-quality-action="trigger" disabled/);
    assert.match(qualityPanelHtml(snapshot), /覆盖未知/);
});

test('C6 contiguous per-source sequence plus quiescent watermark certifies only its observed range', () => {
    const db = store();
    db.set('coverageSession', { startedAt: slot });
    const heartbeat = { workerId: 'synthetic-worker', boot: 'synthetic-boot', sequence: 0, pending: 0, startedAt: slot,
        at: slot + 100, inFlight: 0, pendingHooks: 0, spooled: 0, dropped: 0, pendingEvicted: 0, pendingExpired: 0 };
    db.recordFleetWatermarks([heartbeat], slot + 100);
    const stamp = { workerId: heartbeat.workerId, boot: heartbeat.boot, sequence: 1, startedAt: slot, at: slot + 200 };
    db.recordBusiness([], { id: 'synthetic-source-1', at: slot + 200, stamp });
    db.recordFleetWatermarks([{ ...heartbeat, sequence: 1, at: slot + 500 }], slot + 500);
    assert.equal(db.businessCoverageFor(slot + 100, slot + 400, slot + 500), true);
    assert.equal(db.businessCoverageFor(slot, slot + 400, slot + 500), false, 'no backdated coverage');
    db.recordFleetWatermarks([{ ...heartbeat, sequence: 1, at: slot + 600, inFlight: 1 }], slot + 600);
    assert.equal(db.businessCoverageFor(slot + 100, slot + 400, slot + 600), false);
    db.recordFleetWatermarks([{ ...heartbeat, sequence: 2, at: slot + 700 }], slot + 700);
    assert.equal(db.businessCoverageFor(slot + 100, slot + 400, slot + 700), false, 'missing completion cannot be hidden by heartbeat');
});
test('C6 source gaps, source restart, stale heartbeat and manual labels cannot manufacture coverage', () => {
    const db = store(); db.set('coverageSession', { startedAt: slot });
    const heartbeat = { workerId: 'synthetic-worker', boot: 'synthetic-boot', sequence: 0, pending: 0, startedAt: slot,
        at: slot + 100, inFlight: 0, pendingHooks: 0, spooled: 0, dropped: 0, pendingEvicted: 0, pendingExpired: 0 };
    db.recordFleetWatermarks([heartbeat], slot + 100);
    db.recordBusiness([], { id: 'synthetic-gap-3', at: slot + 300, stamp: { ...heartbeat, sequence: 3 } });
    db.recordFleetWatermarks([{ ...heartbeat, sequence: 3, at: slot + 500 }], slot + 500);
    assert.equal(db.businessCoverageFor(slot + 100, slot + 400, slot + 500), false);
    assert.equal(db.businessCoverageFor(slot + 300, slot + 400, slot + 500), true);
    assert.equal(db.businessCoverageFor(slot + 300, slot + 400, slot + 20000), false);
    db.recordFleetWatermarks([{ ...heartbeat, boot: 'new-synthetic-boot', at: slot + 600 }], slot + 600);
    assert.equal(db.businessCoverageFor(slot + 300, slot + 400, slot + 600), false);
});
test('controller recovers a crashed owner only after expiry, leaving old claims spent and scheduling disabled', async () => {
    const { startNativeQualityMonitor, getNativeQualityMonitor, stopNativeQualityMonitor } = await import('../src/services/native-quality-monitor.js');
    const seed = store(), path = seed.directory, begin = Date.now();
    assert.equal(seed.bindOwner('crashed-control', begin, 350), true);
    seed.claimWindow(slot, 'crashed-control', begin);
    seed.preclaim('same', slot, ['1','2','3'], 'crashed-control', begin);
    seed.set('control', { enabled: true, nonce: 'old-process', effectiveFrom: slot });
    const environment = { ...env, NATIVE_QUALITY_MONITOR_STORE: path };
    try {
        assert.equal(startNativeQualityMonitor({env:environment, manager:{}}), null);
        assert.equal(getNativeQualityMonitor(), null);
        const until = Date.now() + 4000;
        while (!getNativeQualityMonitor() && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 60));
        const resumed=getNativeQualityMonitor();
        assert.ok(resumed);
        assert.equal(resumed.enabled(),false);
        assert.equal(seed.db.prepare('SELECT status FROM windows WHERE slot=?').get(slot).status,'abandoned_unknown');
        assert.equal(seed.db.prepare('SELECT count(*) n FROM claims').get().n,3);
        assert.equal((await resumed.tick()).outcome,'disabled');
    } finally { await stopNativeQualityMonitor(); }
});
test('pending startup is cancelled by shutdown and cannot acquire a released store later', async () => {
    const { startNativeQualityMonitor, getNativeQualityMonitor, stopNativeQualityMonitor } = await import('../src/services/native-quality-monitor.js');
    const seed=store();seed.bindOwner('busy',Date.now(),250);
    startNativeQualityMonitor({env:{...env,NATIVE_QUALITY_MONITOR_STORE:seed.directory},manager:{}});
    await stopNativeQualityMonitor();seed.releaseOwner('busy');
    await new Promise(resolve=>setTimeout(resolve,400));
    assert.equal(getNativeQualityMonitor(),null);
    assert.equal(seed.db.prepare('SELECT count(*) n FROM owner').get().n,0);
});
test('subscription dates do not block fresh observations, stale quota and identity drift still do',async()=>{
    const {qualityUsageAllowed} = await import('../src/services/native-quality-transport.js');
    const c={uuid:'sample',isHealthy:true};
    const cache=props=>({timestamp:new Date().toISOString(),providers:{'openai-codex-oauth':{instances:[{uuid:c.uuid,usageObservedAt:new Date().toISOString(),usage:{summary:{plan:'pro'}},...props}]}}});
    assert.equal(qualityUsageAllowed(c,cache({}),'one'),true);
    for(const props of [{subscriptionExpired:true},{subscriptionStatus:'expired'},{subscription_active_until:'2020-01-01T00:00:00Z'}]){
        assert.equal(qualityUsageAllowed(c,cache(props),'one'),true);
    }
    for(const props of [{staleUsage:true},{success:false},{lastRefreshError:'subscription_downgrade'},{codexAccountId:'two'}]){
        assert.equal(qualityUsageAllowed(c,cache(props),'one'),false);
    }
    assert.equal(qualityUsageAllowed(c,null,'one'),false);
    const stale=cache({});stale.providers['openai-codex-oauth'].staleUsage=true;
    assert.equal(qualityUsageAllowed(c,stale,'one'),false);
});
test('Sol admission uses fresh account limits and login evidence, not product or Luna routing', async () => {
    const { qualityEligibilityReason } = await import('../src/services/native-quality-transport.js');
    const now = Date.now(), at = new Date(now).toISOString();
    const config = { uuid: 'test', isHealthy: true, codexAllowNonLuna: false, codexAccountId: 'one' };
    const items = [{ id:'primary_window', percent:10 }, { id:'secondary_window', percent:30 }];
    const check = (cfg = {}, extra = {}, fields = {}) => qualityEligibilityReason({}, { ...config, ...cfg }, {
        timestamp: at, providers: { 'openai-codex-oauth': { instances: [{
            uuid: 'test', usageObservedAt: at, success: true, codexAccountId: 'one', subscription_active_until: '2019-03-10',
            usage: { summary: { plan: 'new-tier' }, items, ...fields }, ...extra
        }] } }
    }, 'one', now);
    assert.equal(check(), null);
    assert.equal(check({}, {}, { summary:{plan:'free'} }), null);
    assert.equal(check({}, {subscription_active_until:null}), null);
    assert.equal(check({isArchived:true}), 'DISABLED');
    assert.equal(check({isDisabled:true}), 'DISABLED');
    assert.equal(check({needsRefresh:true}), 'AUTH_REQUIRED');
    assert.equal(check({notSupportedModels:['gpt-6-sol']}), 'SOL_DISABLED');
    assert.equal(check({lastErrorMessage:'HTTP 401 unauthorized'}), 'AUTH_REQUIRED');
    assert.equal(check({lastErrorMessage:'HTTP 401 unauthorized',httpStatus:401,lastErrorTime:new Date(now-2000).toISOString(),lastSuccessTime:at}), null);
    assert.equal(check({httpStatus:403,lastErrorTime:at,lastSuccessTime:new Date(now-2000).toISOString()}), 'AUTH_REQUIRED');
    assert.equal(check({}, {httpStatus:403}), 'AUTH_REQUIRED');
    assert.equal(check({}, {codexAccountId:'different'}), 'IDENTITY_DRIFT');
    assert.equal(check({}, {usageObservedAt:new Date(now - 3600001).toISOString()}), 'QUOTA_STALE');
    assert.equal(check({}, {staleUsage:true}), 'QUOTA_STALE');
    assert.equal(check({}, {success:false}), 'QUOTA_STALE');
    assert.equal(check({}, {lastRefreshError:'timeout'}), 'QUOTA_STALE');
    assert.equal(check({}, {}, {items:[]}), 'QUOTA_UNKNOWN');
    assert.equal(check({}, {}, {items:[items[1]]}), 'QUOTA_UNKNOWN');
    assert.equal(check({codexGeneralMax5hPercent:0,codexGeneralMaxWeeklyPercent:0}, {}, {items:[items[1]]}), 'QUOTA_UNKNOWN');
    assert.equal(check({}, {}, {items:items.map(row=>({...row,percent:0}))}),null);
    assert.equal(check({}, {}, {items:[items[1]],summary:{quotaApplicability:{general:{short:{status:'not_applicable'}}}}}), null);
    assert.equal(check({}, {}, {raw:{rate_limit:{allowed:false}}}), 'QUOTA_EXHAUSTED');
    assert.equal(check({}, {}, {raw:{rate_limit:{primary_window:{},secondary_window:{used_percent:0}}}}), 'QUOTA_UNKNOWN');
    assert.equal(check({}, {}, {raw:{additional_rate_limits:[{limit_name:'gpt-6-sol',rate_limit:{allowed:false,primary_window:{used_percent:0}}}]}}), 'QUOTA_EXHAUSTED');
    assert.equal(check({codexGeneralMaxWeeklyPercent:30}), 'QUOTA_EXHAUSTED');
    for (const i of [0,1]) {
        for (const percent of [null, '', -1, 'na', 100]) {
            const updated = items.map((row,j) => i===j ? {...row,percent} : row);
            assert.equal(check({}, {}, {items:updated}), percent===100 ? 'QUOTA_EXHAUSTED' : 'QUOTA_UNKNOWN');
        }
    }
});
test('changed capacity after lease stops the physical send without refund or repeat',async()=>{
    const h=harness({accounts:1});h.advance();
    let admitted, sent=0;
    h.monitor.manager.coordination.acquireNativeQuality=async c=>{admitted=c;return {leaseId:'first'};};
    h.monitor.transport.verify=async(item)=>({proxy:{url:'http://127.0.0.1:9'},fresh:{config:{...item.config,rpmLimit:admitted?1:100}}});
    h.monitor.transport.execute=async(_i,_q,_s,guard)=>{await guard();sent++;};
    try {
        await h.monitor.tick();
        assert.equal(admitted.rpmLimit,100);
        assert.equal(sent,0);
        assert.equal(h.stats().released,1);
        assert.equal((await h.monitor.tick()).outcome,'window_already_claimed');
    } finally {await h.monitor.stop();}
});

test('UUID conflict rejects every participant including duplicate-first order',async()=>{
    for (const seq of ['aa','aab','aba','baa','abb','bab','bba']) {
        const entries=Array.from(seq,name=>({config:{uuid:'synthetic-one',isHealthy:true,name}}));
        const result=await discoverQualityIdentities({providerStatus:{'openai-codex-oauth':entries}},async cfg=>({
            ...identity(cfg.name),uuid:cfg.uuid,uuids:[cfg.uuid]}));
        assert.equal(result.identities.length,seq==='aa'?1:0,seq);
    }
});
test('incomplete challenge exhausts its own retries and leaves the entire slot spent',async()=>{
    const h=harness({accounts:1});h.advance();
    const item=h.items[0];item.config={...item.config,identity:'fixed',identityVersion:'0.175.0',session:'off'};
    item.credentials={access_token:'synthetic-token',account_id:'synthetic-account'};
    let calls=0;
    const t=new NativeQualityTransport({manager:h.monitor.manager,sidecar:{getBaseUrl:()=> 'http://127.0.0.1:1'},
        send:async(_url,{onDispatch})=>{onDispatch();calls++;return wire(complete(3));}});
    t.verify=async()=>({fresh:item,proxy:{url:'http://127.0.0.1:9'}});
    h.monitor.transport=t;
    h.monitor.waitForRetry=async()=>{};
    try{
        await h.monitor.tick();assert.equal(calls,4);
        assert.equal(h.db.db.prepare("SELECT count(*) n FROM claims WHERE status='invalid'").get().n,1);
        assert.equal(h.db.db.prepare("SELECT count(*) n FROM claims WHERE status='missing'").get().n,2);
        assert.equal((await h.monitor.tick()).outcome,'window_already_claimed');
    }finally{await h.monitor.stop();}
});

test('refreshing a different account cannot renew stale quota evidence',async()=>{
    const {qualityUsageAllowed}=await import('../src/services/native-quality-transport.js');
    const now=Date.UTC(2026,10,25), fresh=new Date(now).toISOString(), old=new Date(now-3600001).toISOString();
    const entry=(uuid,usageObservedAt)=>({uuid,usageObservedAt,usage:{summary:{plan:'pro'}}});
    for(const stale of [old, new Date(now+1).toISOString(), 'bad',null]) {
        const cache={timestamp:fresh,providers:{'openai-codex-oauth':{instances:[entry('a',stale),entry('b',fresh)]}}};
        assert.equal(qualityUsageAllowed({uuid:'a'},cache,null,now),false);
        assert.equal(qualityUsageAllowed({uuid:'b'},cache,null,now),true);
        delete cache.providers['openai-codex-oauth'].instances[0].usageObservedAt;
        assert.equal(qualityUsageAllowed({uuid:'a'},cache,null,now),false);
        cache.providers['openai-codex-oauth'].instances[0].lastSuccessfulUsageAt=fresh;
        assert.equal(qualityUsageAllowed({uuid:'a'},cache,null,now),true);
    }
});


test('denial scan ignores nonscalar structured statuses without throwing during transport errors', () => {
    for (const status of [{toString:null,valueOf:null}, [], {code:401}, null]) {
        const event = wire({type:'response.failed', response:{error:{status,code:'server_error'}}});
        assert.throws(()=>parseQualityWire(event),{code:'INVALID_TERMINAL'});
    }
});
