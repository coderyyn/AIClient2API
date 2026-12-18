import Database from 'better-sqlite3';
import { queryFinalOfficialKeyEvents } from '../src/plugins/request-audit/official-key-query.js';
import { queryFinalOfficialKeyEvents as baseline } from './fixtures/codex-official-key-query-baseline.js';
import { summarizeOfficialKeyRows } from '../src/services/codex-official-key-summary.js';

const window = { since: '2026-12-17T16:00:00.000Z', until: '2026-12-18T12:00:00.000Z' };
const at = '2026-12-18T01:00:00.000Z';
const schema = `CREATE TABLE gpt_requests (
    event_id TEXT PRIMARY KEY, request_id TEXT NOT NULL, timestamp TEXT NOT NULL,
    provider TEXT, outcome TEXT, payload_json TEXT NOT NULL);
    CREATE INDEX idx_gpt_requests_time ON gpt_requests(timestamp DESC, request_id DESC);
    CREATE INDEX idx_gpt_requests_request ON gpt_requests(request_id);
    CREATE INDEX idx_gpt_requests_provider_time ON gpt_requests(provider, timestamp DESC, request_id DESC);`;
const payload = (extra = {}) => ({ request: { model: 'gpt-6-sol', billingModel: 'gpt-6-sol' },
    capture: { status: 'complete' }, usage: { promptTokens: 100, cachedTokens: 0,
        completionTokens: 10, reasoningTokens: 0, totalTokens: 110 }, ...extra });
const preSend = () => payload({ account: { attribution: 'none-before-selection' }, attempts: [],
    status: { outcome: 'failed' }, response: {}, usage: { promptTokens: 0, cachedTokens: 0,
        completionTokens: 0, reasoningTokens: 0, totalTokens: 0 },
    cost: { usd: 0, actualUsd: 0, estimatedUsd: 0, estimatedPriceTokens: 0, missingPriceTokens: 0 } });
function fixture(indexed = true) {
    const db = new Database(':memory:');
    db.exec(indexed ? schema : schema.slice(0, schema.indexOf('CREATE INDEX')));
    const statement = db.prepare('INSERT INTO gpt_requests VALUES (?,?,?,?,?,?)');
    let id = 0;
    const add = (requestId, provider = 'openaiResponses-custom', data = payload(), timestamp = at, outcome = 'success') =>
        statement.run(`synthetic-${++id}`, requestId, timestamp, provider, outcome,
            typeof data === 'string' ? data : JSON.stringify(data));
    return { db, add };
}
function run(query, db) {
    const result = query(db, window);
    return { hasData: result.hasData, incomplete: result.incomplete,
        rows: [...result.rows].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))) };
}
// Count actual SQLite JSON calls without replacing their semantics. The separate
// in-memory connection executes the native function, including native errors.
function observed(db) {
    const native = new Database(':memory:');
    const jsonType = native.prepare('SELECT json_type(?, ?) value');
    let calls = 0;
    db.function('observed_json_type', (json, path) => { calls++; return jsonType.get(json, path).value; });
    const plans = [];
    const handle = { prepare(sql) {
        const explain = db.prepare('EXPLAIN QUERY PLAN ' + sql);
        plans.push({ sql, plan: sql.includes('@since') ? explain.all(window) : explain.all() });
        return db.prepare(sql.replace(/\bjson_type\(/g, 'observed_json_type('));
    } };
    return { handle, plans, count: () => calls, close: () => native.close() };
}

test('baseline searches the whole day twice rather than indexed provider/time candidates', () => {
    const { db, add } = fixture();
    try {
        db.transaction(() => {
            for (let i = 0; i < 1000; i++) add('gemini-' + i, 'gemini-antigravity', payload(), at, 'failed');
            add('official');
        })();
        const observer = observed(db);
        try {
            expect(run(baseline, observer.handle).rows).toHaveLength(1);
            // SQLite 3.50 can push provider filters before JSON despite the
            // broad time scan. Do not confuse plan visits with JSON calls.
            const details = observer.plans.flatMap(item => item.plan.map(row => row.detail));
            expect(details).toContain('SEARCH current USING INDEX idx_gpt_requests_time (timestamp>? AND timestamp<?)');
            expect(details.filter(detail => detail === 'SEARCH current USING INDEX idx_gpt_requests_time (timestamp>? AND timestamp<?)')).toHaveLength(2);
        } finally { observer.close(); }
    } finally { db.close(); }
});

test('many unrelated failures do not cause JSON evaluation in the optimized projection', () => {
    const { db, add } = fixture();
    try {
        db.transaction(() => {
            for (let i = 0; i < 1000; i++) add('unrelated-' + i, 'gemini-antigravity', payload(), at, 'failed');
            add('official');
        })();
        const observer = observed(db);
        try {
            expect(run(queryFinalOfficialKeyEvents, observer.handle).rows).toHaveLength(1);
            expect(observer.count()).toBe(1); // Only the selected row's usageType.
        } finally { observer.close(); }
    } finally { db.close(); }
});

test.each([true, false])('equivalent final rows with indexed=%s, ties, late arrivals, cross-day and all-provider later', indexed => {
    const { db, add } = fixture(indexed);
    try {
        add('official-then-codex');
        add('official-then-codex', 'openai-codex-oauth');
        add('codex-then-official', 'openai-codex-oauth');
        add('codex-then-official');
        add('late', 'openai-custom', payload(), '2026-12-18T03:00:00.000Z');
        add('late', 'openai-codex-oauth', payload(), '2026-12-18T02:00:00.000Z');
        add('outside', 'openai-custom');
        add('outside', 'gemini-antigravity', payload(), '2026-12-19T01:00:00.000Z');
        add('before', 'openai-custom', payload(), '2026-12-17T15:59:59.999Z');
        add('since', 'openai-custom-', payload(), window.since);
        add('until', 'openaiResponses-custom-任意.后缀', payload(), window.until);
        add('wrong-suffix', 'openai-customized');
        add('wrong-case', 'Openai-custom-a');
        add('dot', 'openai-custom.foo');
        add('image', 'openai-custom', payload({ request: { model: 'gpt-image-2' } }));
        const actual = run(queryFinalOfficialKeyEvents, db);
        expect(actual).toEqual(run(baseline, db));
        expect(actual.rows).toHaveLength(5);
    } finally { db.close(); }
});

test.each([null, '', 'openai-custom', 'openaiResponses-custom-a'])('unknown identity/model remains incomplete: %p', provider => {
    const { db, add } = fixture();
    try {
        add('known');
        add('unknown', provider, payload({ request: {} }));
        const actual = run(queryFinalOfficialKeyEvents, db);
        expect(actual).toEqual(run(baseline, db));
        expect(actual).toMatchObject({ hasData: true, incomplete: true, rows: [] });
    } finally { db.close(); }
});

test('cross-provider hasData distinguishes absent data from observed Gemini zero', () => {
    expect(queryFinalOfficialKeyEvents(null, window)).toEqual({ hasData: false, rows: [] });
    const { db, add } = fixture();
    try {
        expect(run(queryFinalOfficialKeyEvents, db)).toEqual(run(baseline, db));
        add('only-gemini', 'gemini-antigravity');
        expect(run(queryFinalOfficialKeyEvents, db)).toEqual({ hasData: true, incomplete: false, rows: [] });
        expect(run(queryFinalOfficialKeyEvents, db)).toEqual(run(baseline, db));
    } finally { db.close(); }
});

test.each([null, '', 'gemini-antigravity', 'openai-custom'])('proven pre-send rejection cannot replace a billed row (%p)', provider => {
    const { db, add } = fixture();
    try {
        add('paid');
        add('paid', provider, preSend(), at, 'failed');
        add('other-rejection', provider, preSend(), at, 'failed');
        expect(run(queryFinalOfficialKeyEvents, db)).toEqual(run(baseline, db));
        expect(run(queryFinalOfficialKeyEvents, db).rows).toHaveLength(1);
    } finally { db.close(); }
});

test.each([
    p => { p.usage.extra = 1; }, p => { p.usage.totalTokens = '0'; },
    p => { delete p.account.attribution; }, p => { p.attempts = {}; },
    p => { p.attempts = Array(50).fill({ status: 'not_sent' }); },
    p => { p.runtime = { stages: { upstreamStarted: 1 } }; },
    p => { p.failure = { source: 'upstream' }; }, p => { p.cost.unknown = {}; }
])('unproven rejection metadata remains incomplete', mutate => {
    const { db, add } = fixture();
    try {
        const rejected = preSend(); mutate(rejected);
        add('known'); add('unknown', null, rejected, at, 'failed');
        expect(run(queryFinalOfficialKeyEvents, db)).toEqual(run(baseline, db));
        expect(run(queryFinalOfficialKeyEvents, db).incomplete).toBe(true);
    } finally { db.close(); }
});

test('scalar projection preserves attempt pricing time, nested usage, missing price and unknown usage', () => {
    const { db, add } = fixture();
    try {
        const pricedAt = '2027-03-01T07:59:59.999Z';
        add('priced', 'openai-custom-a', payload({ request: { model: 'route:GPT-6-sol', billingModel: 'gpt-6.2-sol-ultrafast' },
            attempts: [{ startedAt: '2026-12-17T15:00:00.000Z' }, { startedAt: pricedAt }],
            usage: { promptTokens: 1000, completionTokens: 100, totalTokens: 1100, requestCount: 2,
                input_tokens_details: { image_tokens: 10, cache_write_tokens: 5,
                    cached_tokens_details: { image_tokens: 3 } } } }));
        const priced = run(queryFinalOfficialKeyEvents, db);
        expect(priced).toEqual(run(baseline, db));
        expect(priced.rows[0]).toMatchObject({ pricedAt, cacheWriteTokens: 5, imageInputTokens: 10,
            cachedImageInputTokens: 3, usageRequestCount: 2 });
        add('no-price', 'openai-custom', payload({ request: { model: 'gpt-synthetic-no-price' } }));
        add('no-usage', 'openai-custom', payload({ usage: null }));
        const actual = run(queryFinalOfficialKeyEvents, db), old = run(baseline, db);
        expect(actual).toEqual(old);
        const summary = summarizeOfficialKeyRows(actual, Date.parse(window.until));
        expect(summary).toEqual(summarizeOfficialKeyRows(old, Date.parse(window.until)));
        expect(summary).toMatchObject({ requestCount: 3, estimatedUsd: null, missingCostCount: 2 });
    } finally { db.close(); }
});

test('deterministic mixed receipt histories equal the frozen implementation', () => {
    const { db, add } = fixture();
    try {
        const providers = ['openai-custom', 'openaiResponses-custom-a', 'openai-codex-oauth', 'gemini-antigravity', 'openai-custom-', 'openai-custom.'];
        let seed = 709;
        const random = n => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % n; };
        db.transaction(() => {
            for (let i = 0; i < 500; i++) for (let j = 0, n = 1 + random(5); j < n; j++) {
                const rejected = random(4) === 0;
                const data = rejected ? preSend() : payload({ usage: { promptTokens: i + 1,
                    completionTokens: j, totalTokens: i + j + 1 }, request: { model: random(6) ? 'gpt-6-sol' : 'gpt-image-2' } });
                const timestamp = [at, window.since, window.until, '2026-12-17T15:59:59.999Z', '2026-12-19T00:00:00.000Z'][random(5)];
                add('mixed-' + i, providers[random(providers.length)], data, timestamp, rejected ? 'failed' : 'success');
            }
        })();
        const actual = run(queryFinalOfficialKeyEvents, db);
        expect(actual.rows.length).toBeGreaterThan(10);
        expect(actual).toEqual(run(baseline, db));
    } finally { db.close(); }
});

test('provider seeks use equality/time ranges and suffix discovery advances one distinct name per seek', () => {
    const { db, add } = fixture();
    try {
        add('official', 'openai-custom-suffix');
        const observer = observed(db);
        try {
            expect(run(queryFinalOfficialKeyEvents, observer.handle)).toEqual(run(baseline, db));
            const plans = observer.plans.filter(item => item.sql.includes('candidates AS MATERIALIZED'));
            expect(plans).toHaveLength(2);
            for (const { sql, plan } of plans) {
                const details = plan.map(row => row.detail);
                expect(details).toContain('SEARCH current USING COVERING INDEX idx_gpt_requests_provider_time (provider=? AND timestamp>? AND timestamp<?)');
                expect(details).toContain('SEARCH current USING INTEGER PRIMARY KEY (rowid=?)');
                expect(details).toContain('SEARCH later USING INDEX idx_gpt_requests_request (request_id=?)');
                expect(details.some(detail => /SEARCH current USING INDEX idx_gpt_requests_time/.test(detail))).toBe(false);
                expect(sql).toContain('ORDER BY provider LIMIT 1');
                expect(sql).toContain('provider > suffixes.provider');
            }
        } finally { observer.close(); }
    } finally { db.close(); }
});

test('more than 1000 distinct historical suffixes terminate without leaking other days', () => {
    const { db, add } = fixture();
    try {
        db.transaction(() => {
            for (let i = 0; i < 2048; i++) add('past-' + i, 'openai-custom-' + i,
                payload(), '2026-12-16T01:00:00.000Z');
            add('today', 'openai-custom-2049');
        })();
        expect(run(queryFinalOfficialKeyEvents, db)).toEqual(run(baseline, db));
        expect(run(queryFinalOfficialKeyEvents, db).rows).toHaveLength(1);
    } finally { db.close(); }
});

test('query-only transaction remains read-only and noncandidate malformed JSON is not parsed', () => {
    const { db, add } = fixture();
    try {
        add('official');
        add('unrelated-corrupt', 'gemini-antigravity', '{invalid', at, 'failed');
        const changes = db.prepare('SELECT total_changes() n').get().n;
        const schemaBefore = db.prepare('SELECT sql FROM sqlite_schema ORDER BY name').all();
        db.pragma('query_only = ON'); db.exec('BEGIN');
        try {
            expect(run(queryFinalOfficialKeyEvents, db).rows).toHaveLength(1);
            expect(run(queryFinalOfficialKeyEvents, db)).toEqual(run(baseline, db));
        } finally { db.exec('ROLLBACK'); }
        expect(db.prepare('SELECT total_changes() n').get().n).toBe(changes);
        expect(db.prepare('SELECT sql FROM sqlite_schema ORDER BY name').all()).toEqual(schemaBefore);
    } finally { db.close(); }
});

test('malformed JSON in a relevant candidate or its cross-provider later receipt still errors', () => {
    for (const mode of ['candidate', 'later']) {
        const { db, add } = fixture();
        try {
            add('official');
            add(mode === 'later' ? 'official' : 'bad', mode === 'later' ? 'gemini-antigravity' : 'openai-custom',
                '{invalid', at, 'failed');
            expect(() => run(baseline, db)).toThrow(/malformed JSON/);
            expect(() => run(queryFinalOfficialKeyEvents, db)).toThrow(/malformed JSON/);
        } finally { db.close(); }
    }
});
