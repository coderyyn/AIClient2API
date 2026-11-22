import assert from 'node:assert/strict';
import { setPriority } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import Database from 'better-sqlite3';
import { aggregateAuditEvents } from '../usage-ledger/daily-usage-ledger.mjs';
import { compactLocalRejection } from '../../src/plugins/request-audit/compact-local-rejection.js';
import { GptRequestStore } from '../../src/plugins/request-audit/gpt-request-store.js';

// Read one closed Shanghai business day. Each minute releases its WAL reader.
const [source, day, mode] = process.argv.slice(2);
const start = Date.parse(day + 'T00:00:00+08:00');
if (!source || !/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(start) || start + 86400000 > Date.now()
    || (mode && mode !== '--luna-retention')) {
    throw new Error('Usage: replay-compact-audit.mjs AUDIT.sqlite YYYY-MM-DD [--luna-retention] (closed day)');
}
const db = new Database(source, { readonly: true, fileMustExist: true });
db.pragma('query_only=ON');
if (process.platform === 'linux') setPriority(0, 15);
const read = db.prepare('SELECT payload_json FROM gpt_requests WHERE timestamp >= ? AND timestamp < ? ORDER BY timestamp, request_id');
const totals = { day, rows: 0, compact: 0, successes: 0, rejected429: 0, originalBytes: 0, convertedBytes: 0 };
const seenSuccess = new Set();
const range = { from: day, to: day };
const began = Date.now();
let projection, lookup;
if (mode) Object.assign(totals, { exceptions: 0, samples: 0 });
for (let minute = 0; minute < 1440; minute++) {
    if (mode && minute % 60 === 0) {
        projection = await new GptRequestStore({ dbPath: ':memory:', lunaRetention: true,
            clock: () => start + minute * 60000 }).init();
        lookup = projection.db.prepare('SELECT payload_json FROM gpt_requests WHERE event_id=?').pluck();
    }
    const t = start + minute * 60000;
    const rows = read.all(new Date(t).toISOString(), new Date(t + 60000).toISOString());
    const before = [], after = [];
    for (const { payload_json: json } of rows) {
        const event = JSON.parse(json);
        let compact;
        if (projection) {
            projection.append(event);
            const stored = lookup.get(event.eventId || 'request:' + event.requestId);
            assert(stored, 'Missing SQLite event at minute ' + minute);
            compact = JSON.parse(stored);
            if (isDeepStrictEqual(compact,event)) compact = event;
        } else {
            compact = compactLocalRejection(event);
        }
        totals.rows++;
        totals.originalBytes += Buffer.byteLength(json);
        totals.convertedBytes += Buffer.byteLength(compact === event ? json : JSON.stringify(compact));
        if (event !== compact) {
            totals.compact++;
            // These are the dimensions of the counts, lookup and billing contract.
            for (const field of ['timestamp','eventId','requestId','beijingDate','potluckKey','status','usage','cost']) {
                assert(isDeepStrictEqual(compact[field], event[field]), 'Mismatch in ' + field);
            }
            const { pricingStartedAt, ...models } = compact.request;
            const { pricingStartedAt: previous, ...originalModels } = event.request;
            assert.deepEqual(models, originalModels);
            assert.equal(pricingStartedAt, compact.detailLevel === 'luna-exception-summary'
                ? previous || event.attempts?.at(-1)?.startedAt : previous);
        }
        if (event.status?.httpStatus === 429) totals.rejected429++;
        if (event.status?.outcome === 'success') totals.successes++;
        if (event.requestId && (!event.status?.outcome || event.status.outcome === 'success')) {
            const identity = JSON.stringify([event.potluckKey?.hash, event.requestId]);
            if (seenSuccess.has(identity)) continue;
            // The ledger ignores missing-usage rows before claiming a request ID.
            if (aggregateAuditEvents([event], range).includedRequestCount) seenSuccess.add(identity);
        }
        before.push(event);
        after.push(compact);
    }
    assert(isDeepStrictEqual(aggregateAuditEvents(before, range), aggregateAuditEvents(after, range)), 'Ledger mismatch at minute ' + minute);
    if (projection && (minute + 1) % 60 === 0) {
        const count = projection.db.prepare('SELECT count(*) AS n, sum(sample) AS samples FROM luna_exceptions').get();
        totals.exceptions += count.n;
        totals.samples += count.samples || 0;
        projection.close();
    }
    if ((minute + 1) % 120 === 0) console.log(JSON.stringify({ minutes: minute + 1, rows: totals.rows }));
}
db.close();
if (!totals.rows) throw new Error('No audit rows for this day');
console.log(JSON.stringify({ ...totals, seconds: (Date.now() - began) / 1000 }));
