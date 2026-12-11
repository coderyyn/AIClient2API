import { parentPort, workerData } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { queryFinalOfficialKeyEvents } from '../plugins/request-audit/official-key-query.js';
import { officialKeyDayWindow, summarizeOfficialKeyRows } from './codex-official-key-summary.js';

let database;
let summary;
try {
    database = new Database(workerData.dbPath, { readonly: true, fileMustExist: true });
    database.pragma('query_only = ON');
    // One read transaction gives metadata, dedup and pricing a consistent WAL snapshot.
    summary = database.transaction(() => summarizeOfficialKeyRows(
        queryFinalOfficialKeyEvents(database, officialKeyDayWindow(workerData.now)), workerData.now))();
} catch (error) {
    // Native SqliteError is not a built-in Error constructor; normalize it so
    // worker_threads preserves its message as well as the SQLite error code.
    const failure = new Error(error?.message || 'Official Key scan failed');
    failure.code = error?.code || 'OFFICIAL_KEY_SCAN_FAILED';
    throw failure;
} finally {
    database?.close();
}
// Close the database before publishing, then let the short-lived thread exit.
const { available, requestCount, estimatedUsd, missingCostCount = 0 } = summary;
parentPort.postMessage({ available, requestCount, estimatedUsd, missingCostCount });
parentPort.close();
