import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { parseArgs, checkedPath, markdownReport } from '../scripts/ops/luna-capacity.js';

const cli = args => spawnSync(process.execPath, ['scripts/ops/luna-capacity.js', ...args], {
    cwd: resolve('.'), encoding: 'utf8', timeout: 30000, maxBuffer: 4 * 1024 * 1024, windowsHide: true
});

describe('Luna offline CLI boundaries', () => {
    test('reads explicit sanitized local example and deterministically replays full semantics', () => {
        const args = ['--events', 'tests/luna-capacity-events.jsonl', '--phase', 'phase1', '--trace'];
        const first = cli(args), second = cli(args);
        expect(first.status).toBe(0);
        expect(first.stderr).toBe('');
        expect(second.stdout).toBe(first.stdout);
        const bundle = JSON.parse(first.stdout), result = bundle.results[0];
        expect(bundle.input.mode).toBe('explicit-sanitized-events');
        expect(bundle.input.sha256).toMatch(/^[a-f0-9]{64}$/);
        expect(result.classes.luna).toMatchObject({ offered: 6, admitted: 6, completed: 4, failed: 2 });
        expect(result.classes.luna.failureReasons).toEqual({ client_cancelled: 1, http200_incomplete: 1 });
        expect(result.invariants).toMatchObject({ conservation: true, outstandingSlots: 0, violations: [] });
        expect(result.targetMet).toBe(false);
        const report = markdownReport(bundle);
        expect(report).toContain('完成4/6');
        expect(report).toContain('本次输入未满足');
        expect(report).not.toContain('排干后全部完整交付。实际吞吐');
        expect(report).not.toContain('每个合成场景持续');
    });

    test('explicit target check succeeds for healthy 600 Luna/min and fails on incomplete input', () => {
        const healthy = cli(['--scenario', 'baseline', '--phase', 'phase1', '--require-target']);
        expect(healthy.status).toBe(0);
        expect(JSON.parse(healthy.stdout).results[0].classes.luna.completed).toBe(18000);
        expect(markdownReport(JSON.parse(healthy.stdout))).toContain('排干后全部完整交付。实际吞吐');
        const incomplete = cli(['--events', 'tests/luna-capacity-events.jsonl', '--phase', 'phase1', '--require-target']);
        expect(incomplete.status).toBe(2);
        expect(JSON.parse(incomplete.stdout).results[0].targetMet).toBe(false);
    });

    test.each(['configs/usage-cache.json', '../tests/luna-capacity-events.jsonl',
        'https://example.invalid/luna-capacity-events.jsonl', '\\\\server\\luna-capacity-events.jsonl'])('refuses input outside explicit local sanitized scope: %s', path => {
        const result = cli(['--events', path]);
        expect(result.status).toBe(1);
        expect(result.stdout).toBe('');
    });

    test('outputs are isolated to the authorized ignored folder and named docs', () => {
        expect(() => checkedPath('scripts/ops/luna-capacity-results.json', 'out')).toThrow();
        expect(() => checkedPath('outputs/luna-local-20261215/luna-capacity-results.json', 'out')).not.toThrow();
        expect(() => checkedPath('docs/luna-capacity-results.md', 'report')).not.toThrow();
        expect(() => checkedPath('docs/AGENTS.md', 'report')).toThrow();
    });

    test('help and invalid flags perform no simulation', () => {
        expect(cli(['--help']).status).toBe(0);
        expect(() => parseArgs(['--scenario', 'unknown'])).toThrow();
        expect(() => parseArgs(['--phase'])).toThrow();
        expect(() => parseArgs(['--secret', 'x'])).toThrow();
    });
});
