import Database from 'better-sqlite3';
import { workerData } from 'node:worker_threads';
const database = new Database(workerData.dbPath, { readonly: true, fileMustExist: true });
database.exec('BEGIN');
database.prepare('SELECT COUNT(*) FROM gpt_requests').get();
const state = new Int32Array(workerData.state);
Atomics.store(state, 1, database.readonly ? 1 : 0);
Atomics.store(state, 0, 1);
// Simulate a worker stuck after opening a read transaction. The timeout must
// terminate this isolate and release its SQLite/WAL read lock.
while (true) { /* intentionally terminated by the owning test */ }
