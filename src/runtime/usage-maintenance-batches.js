// Candidate statements finish (.all), releasing their read snapshot before any
// writer acquisition. Never use an iterator across the asynchronous retry gap.
export function createUsageMaintenanceBatches(db, size = 250) {
    const scanPrune = db.prepare(`SELECT d.rowid AS row_id,d.event_id,d.created_at,
        NOT EXISTS(SELECT 1 FROM runtime_usage_events e WHERE e.event_id=d.event_id) AS no_raw
        FROM runtime_usage_event_dedupe d WHERE d.rowid>? AND d.rowid<=? ORDER BY d.rowid LIMIT ?`);
    const removeDedupe = db.prepare(`DELETE FROM runtime_usage_event_dedupe
        WHERE rowid=? AND event_id=? AND created_at=? AND created_at<?
        AND NOT EXISTS(SELECT 1 FROM runtime_usage_events WHERE event_id=?)`);
    const scanCompact = db.prepare(`SELECT sequence,event_id,created_at,projected_at FROM runtime_usage_events
        WHERE projected_at IS NOT NULL AND NOT EXISTS(SELECT 1 FROM runtime_usage_projections p
            WHERE p.event_id=runtime_usage_events.event_id AND p.status!='completed') ORDER BY sequence LIMIT ?`);
    const eligible = db.prepare(`SELECT 1 FROM runtime_usage_events e
        WHERE sequence=? AND event_id=? AND created_at=? AND projected_at=?
        AND NOT EXISTS(SELECT 1 FROM runtime_usage_projections p
            WHERE p.event_id=e.event_id AND p.status!='completed')`);
    const raw = db.prepare('DELETE FROM runtime_usage_events WHERE sequence=? AND event_id=?');
    const markers = ['potluck_applied_events','model_usage_applied_events']
        .map(table => db.prepare(`DELETE FROM ${table} WHERE event_id=?`));
    return {
        scanPrune: (cursor, high) => scanPrune.all(cursor, high, size),
        pruneCandidates: (rows, before) => rows.filter(row => row.created_at < before && row.no_raw),
        prune: db.transaction((rows, before) => {
            let deleted = 0;
            for (const row of rows) deleted += removeDedupe.run(row.row_id,row.event_id,row.created_at,before,row.event_id).changes;
            return deleted;
        }),
        scanCompact: () => scanCompact.all(size),
        compact: db.transaction(rows => {
            let deleted = 0;
            for (const row of rows) {
                if (!eligible.get(row.sequence,row.event_id,row.created_at,row.projected_at)) continue;
                for (const statement of markers) statement.run(row.event_id);
                deleted += raw.run(row.sequence,row.event_id).changes;
            }
            return deleted;
        })
    };
}
