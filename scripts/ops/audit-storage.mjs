import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { compactLocalRejection } from '../../src/plugins/request-audit/compact-local-rejection.js';

const quote = name => '"' + name.replaceAll('"', '""') + '"';

export function measureUsage(source) {
    const db = new Database(source, { readonly: true, fileMustExist: true });
    try {
        db.exec('BEGIN');
        const objects = db.prepare(`
            SELECT d.name, coalesce(s.tbl_name,d.name) AS owner, coalesce(s.type,'table') AS type, pgsize AS bytes
            FROM dbstat AS d LEFT JOIN sqlite_schema AS s ON s.name=d.name
            WHERE d.aggregate=1 ORDER BY pgsize DESC
        `).all();
        const owners = new Map();
        for (const object of objects) {
            const table = owners.get(object.owner) || { name: object.owner, tableBytes: 0, indexBytes: 0 };
            table[object.type === 'index' ? 'indexBytes' : 'tableBytes'] += object.bytes;
            owners.set(object.owner, table);
        }
        const tables = Array.from(owners.values()).sort((a,b) => (b.tableBytes+b.indexBytes) - (a.tableBytes+a.indexBytes));
        const freeBytes = db.pragma('freelist_count', { simple: true }) * db.pragma('page_size', { simple: true });
        return { tables, objects, freeBytes };
    } finally {
        db.close();
    }
}

function orderedRows(db, name) {
    const info = db.pragma('table_xinfo(' + quote(name) + ')');
    const columns = info.filter(c => !c.hidden).map(c => c.name);
    const withoutRowid = db.prepare('SELECT wr FROM pragma_table_list WHERE schema=? AND name=?').get('main', name).wr;
    const order = withoutRowid ? info.filter(c => c.pk).sort((a,b) => a.pk-b.pk).map(c => quote(c.name)).join(',') : '_rowid_';
    if (!withoutRowid) {
        assert(!columns.some(c => ['_rowid_', '__source_rowid'].includes(c.toLowerCase())), 'Shadowed rowid in ' + name);
    }
    const select = (withoutRowid ? '' : '_rowid_ AS __source_rowid,') + columns.map(quote).join(',');
    return { select, order, insertColumns: withoutRowid ? columns : ['_rowid_', ...columns] };
}

function convertedPayload(row, hasAttempts) {
    if (row.http_status !== 429n || row.provider || row.credential_hash || row.upstream_response_model) return;
    const event = JSON.parse(row.payload_json);
    if (row.event_id !== event.eventId || row.request_id !== event.requestId || row.timestamp !== event.timestamp
        || row.outcome !== event.status?.outcome) return;
    const compact = compactLocalRejection(event);
    if (compact !== event && !hasAttempts.get(row.request_id)) return JSON.stringify(compact);
}

// Source must be a closed snapshot on isolated storage. Never replace an existing database.
export function rebuildAudit(source, parent) {
    source = fs.realpathSync(source);
    if (['/app/configs/', '/root/ai_client_configs/'].some(prefix => source.startsWith(prefix))
        || fs.existsSync(source + '-wal') && fs.statSync(source + '-wal').size > 0) {
        throw new Error('Supply an offline, checkpointed audit snapshot');
    }
    const sourceBytes = fs.statSync(source).size;
    const space = fs.statfsSync(parent);
    if (space.bavail * space.bsize < 2 * sourceBytes) throw new Error('Insufficient candidate and index-build space');
    const dir = fs.mkdtempSync(path.join(parent, 'audit-rebuild-'));
    const partial = path.join(dir, 'incomplete.sqlite');
    const candidate = path.join(dir, 'verified.sqlite');
    const started = Date.now();
    const src = new Database(source, { readonly: true, fileMustExist: true });
    let dst;
    let changed = 0;
    try {
        src.exec('BEGIN');
        const schemaSql = "SELECT type,name,sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' ORDER BY rowid";
        const schema = src.prepare(schemaSql).all();
        const tables = schema.filter(s => s.type === 'table');
        assert(tables.some(s => s.name === 'gpt_requests'), 'Missing audit table');
        const hasAttempts = src.prepare('SELECT 1 FROM gpt_request_attempts WHERE request_id=? LIMIT 1');
        dst = new Database(partial);
        dst.pragma('foreign_keys=OFF');
        for (const p of ['page_size','auto_vacuum','application_id','user_version']) {
            dst.pragma(p + '=' + src.pragma(p, { simple: true }));
        }
        dst.pragma("encoding='" + src.pragma('encoding', { simple: true }) + "'");
        dst.transaction(() => {
            for (const table of tables) {
                assert(!/^CREATE VIRTUAL TABLE/i.test(table.sql), 'Unsupported virtual table');
                dst.exec(table.sql);
                const { select, order, insertColumns } = orderedRows(src, table.name);
                const name = quote(table.name);
                const columns = insertColumns.map(quote).join(',');
                const placeholders = insertColumns.map(() => '?').join(',');
                const insert = dst.prepare('INSERT INTO ' + name + '(' + columns + ') VALUES(' + placeholders + ')');
                for (const row of src.prepare('SELECT ' + select + ' FROM ' + name + ' ORDER BY ' + order).safeIntegers().iterate()) {
                    if (table.name === 'gpt_requests') {
                        const json = convertedPayload(row, hasAttempts);
                        if (json !== undefined) { row.payload_json = json; changed++; }
                    }
                    insert.run(...Object.values(row));
                }
            }
            if (src.prepare("SELECT 1 FROM sqlite_schema WHERE name='sqlite_sequence'").get()) {
                dst.exec('DELETE FROM sqlite_sequence');
                const insert = dst.prepare('INSERT INTO sqlite_sequence(name,seq) VALUES(?,?)');
                for (const row of src.prepare('SELECT name,seq FROM sqlite_sequence').safeIntegers().iterate()) insert.run(row.name,row.seq);
            }
            for (const entry of schema.filter(s => s.type !== 'table')) dst.exec(entry.sql);
        })();
        const buildSeconds = (Date.now() - started) / 1000;
        const normalizedSchema = db => db.prepare(schemaSql.replace('ORDER BY rowid', 'ORDER BY type,name')).all();
        assert.deepEqual(normalizedSchema(dst), normalizedSchema(src));
        for (const table of tables) {
            const { select, order } = orderedRows(src, table.name);
            const sql = 'SELECT ' + select + ' FROM ' + quote(table.name) + ' ORDER BY ' + order;
            const copied = dst.prepare(sql).safeIntegers().iterate();
            for (const row of src.prepare(sql).safeIntegers().iterate()) {
                if (table.name === 'gpt_requests') row.payload_json = convertedPayload(row, hasAttempts) ?? row.payload_json;
                if (!sameRow(row, copied.next().value)) throw new Error('Verification mismatch in ' + table.name);
            }
            assert(copied.next().done, 'Unexpected extra rows in ' + table.name);
        }
        if (src.prepare("SELECT 1 FROM sqlite_schema WHERE name='sqlite_sequence'").get()) {
            const sequences = db => db.prepare('SELECT name,seq FROM sqlite_sequence ORDER BY name').safeIntegers().all();
            assert.deepEqual(sequences(dst), sequences(src));
        }
        assert.deepEqual(dst.pragma('integrity_check'), [{ integrity_check: 'ok' }]);
        assert.equal(dst.pragma('foreign_key_check').length, 0);
        if (src.pragma('journal_mode', { simple: true }) === 'wal') dst.pragma('journal_mode=WAL');
        dst.close();
        fs.renameSync(partial, candidate);
        const candidateBytes = fs.statSync(candidate).size;
        return { candidate, sourceBytes, candidateBytes, savedBytes: sourceBytes - candidateBytes, changed,
            buildSeconds, verifiedSeconds: (Date.now() - started) / 1000 };
    } finally {
        if (dst?.open) dst.close();
        src.close();
    }
}

function sameRow(a, b) {
    return b && Object.keys(a).every(key => Buffer.isBuffer(a[key]) ? a[key].equals(b[key]) : a[key] === b[key]);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const [command, source, parent] = process.argv.slice(2);
    if (command === 'usage' && source) console.log(JSON.stringify(measureUsage(source), null, 2));
    else if (command === 'rebuild' && source && parent) console.log(JSON.stringify(rebuildAudit(source, parent), null, 2));
    else throw new Error('Usage: audit-storage.mjs usage USAGE.sqlite | rebuild OFFLINE-AUDIT.sqlite DESTINATION-DIRECTORY');
}
