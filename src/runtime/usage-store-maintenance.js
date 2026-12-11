// Additive metadata and triggers deliberately survive rollback to an older JS
// writer. The counter tracks dedupe rows, never the cumulative/raw event count.
export function installUsageStoreMetadata(db) {
    const triggers = {
        runtime_usage_dedupe_insert_v1: `CREATE TRIGGER runtime_usage_dedupe_insert_v1 AFTER INSERT ON runtime_usage_event_dedupe BEGIN
            UPDATE runtime_usage_store_meta SET value = value + 1 WHERE name = 'dedupe_count'; END`,
        runtime_usage_dedupe_delete_v1: `CREATE TRIGGER runtime_usage_dedupe_delete_v1 AFTER DELETE ON runtime_usage_event_dedupe BEGIN
            UPDATE runtime_usage_store_meta SET value = value - 1 WHERE name = 'dedupe_count'; END`,
        runtime_usage_raw_dedupe_v1: `CREATE TRIGGER runtime_usage_raw_dedupe_v1 AFTER INSERT ON runtime_usage_events BEGIN
            INSERT OR IGNORE INTO runtime_usage_event_dedupe(event_id, created_at) VALUES (NEW.event_id, NEW.created_at); END`
    };
    let rebuilt = false;
    let countRebuildMs = 0;
    db.transaction(() => {
        db.exec('CREATE TABLE IF NOT EXISTS runtime_usage_store_meta(name TEXT PRIMARY KEY, value INTEGER NOT NULL)');
        const normalize = s => String(s || '').replace(/\s+/g, ' ').trim();
        const schema = db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=?");
        const healthy = Object.entries(triggers).every(([name, sql]) => normalize(schema.get(name)?.sql) === normalize(sql));
        const metadataComplete = db.prepare(`SELECT COUNT(*) AS n FROM runtime_usage_store_meta WHERE name IN
            ('dedupe_count','dedupe_backfill_version','dedupe_backfill_cursor','dedupe_backfill_high')`).get().n === 4;
        if (!healthy || !metadataComplete) {
            for (const [name, sql] of Object.entries(triggers)) {
                db.exec(`DROP TRIGGER IF EXISTS ${name}`);
                db.exec(sql);
            }
            const countStartedAt = performance.now();
            db.prepare(`INSERT OR REPLACE INTO runtime_usage_store_meta(name,value)
                SELECT 'dedupe_count',COUNT(*) FROM runtime_usage_event_dedupe`).run();
            countRebuildMs = performance.now() - countStartedAt;
            db.exec(`INSERT OR REPLACE INTO runtime_usage_store_meta(name,value) VALUES
                ('dedupe_backfill_version',0),('dedupe_backfill_cursor',0);
                INSERT OR REPLACE INTO runtime_usage_store_meta(name,value)
                SELECT 'dedupe_backfill_high',COALESCE(MAX(sequence),0) FROM runtime_usage_events`);
            rebuilt = true;
        }
    })();
    const read = db.prepare('SELECT value FROM runtime_usage_store_meta WHERE name=?');
    const write = db.prepare('INSERT OR REPLACE INTO runtime_usage_store_meta(name,value) VALUES (?,?)');
    const select = db.prepare('SELECT sequence,event_id,created_at FROM runtime_usage_events WHERE sequence>? AND sequence<=? ORDER BY sequence LIMIT ?');
    const insert = db.prepare('INSERT OR IGNORE INTO runtime_usage_event_dedupe(event_id,created_at) VALUES (?,?)');
    const batch = db.transaction(limit => {
        if (read.get('dedupe_backfill_version')?.value === 1) return {done:true,rows:0};
        const high = read.get('dedupe_backfill_high')?.value || 0;
        const rows = select.all(read.get('dedupe_backfill_cursor')?.value || 0, high, limit);
        for (const row of rows) insert.run(row.event_id, row.created_at);
        // Cursor and inserted rows are one atomic commit. A crash can only
        // replay an idempotent batch, never skip an uncommitted range.
        write.run('dedupe_backfill_cursor', rows.at(-1)?.sequence ?? high);
        const done = rows.length < limit || rows.at(-1)?.sequence >= high;
        if (done) write.run('dedupe_backfill_version',1);
        return {done,rows:rows.length};
    });
    return {rebuilt, countRebuildMs, count:()=>Number(read.get('dedupe_count')?.value || 0), backfillBatch:batch};
}
