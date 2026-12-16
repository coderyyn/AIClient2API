import fs from 'node:fs';
import { createGunzip } from 'node:zlib';
import { RequestAuditStore } from './audit-store.js';

// This reader runs only in the dashboard worker. Use bounded positional reads so
// normal traffic, projection and the analyzer never wait on this worker's I/O.
const BLOCK = 256 * 1024;
const START_TAIL = 4 * 1024 * 1024;
const MAX_LINE = 1024 * 1024;
const identity = stat => String(stat.dev) + ':' + String(stat.ino);
const cursor = (pos = 0) => ({ pos, pending: null, skipping: false });

function openSource(file) {
    const fd = fs.openSync(file.path, 'r');
    try {
        if (identity(fs.fstatSync(fd, { bigint: true })) !== file.id) throw new Error('Audit file moved');
        return fd;
    } catch (error) {
        fs.closeSync(fd);
        throw error;
    }
}

function read(fd, offset, length) {
    const buffer = Buffer.allocUnsafe(length);
    const bytes = fs.readSync(fd, buffer, 0, length, offset);
    if (bytes !== length) throw new Error('Audit file changed');
    return buffer;
}

async function* inflate(file) {
    const source = fs.createReadStream(file.path, { fd: openSource(file), autoClose: true });
    const gzip = createGunzip({ chunkSize: 64 * 1024 });
    source.on('error', error => gzip.destroy(error));
    try {
        source.pipe(gzip);
        for await (const data of gzip) yield data;
    } finally {
        source.destroy();
        gzip.destroy();
    }
}

export async function readRecord({ file, position, length }) {
    let bytes;
    if (file.compressed) {
        bytes = Buffer.allocUnsafe(length);
        let pos = 0;
        for await (const data of inflate(file)) {
            if (pos + data.length > position) {
                data.copy(bytes, Math.max(0, pos - position), Math.max(0, position - pos));
            }
            pos += data.length;
            if (pos >= position + length) break;
        }
        if (pos < position + length) throw new Error('Audit archive changed');
    } else {
        const fd = openSource(file);
        try { bytes = read(fd, position, length); } finally { fs.closeSync(fd); }
    }
    return JSON.parse(bytes.toString('utf8'));
}

function consume(file, state, buffer, accept) {
    const base = state.pos - (state.pending?.length || 0);
    state.pos += buffer.length;
    if (state.pending) buffer = Buffer.concat([state.pending, buffer]);
    let start = 0, next;
    while ((next = buffer.indexOf(10, start)) !== -1) {
        const length = next - start;
        if (state.skipping) state.skipping = false;
        else if (length > MAX_LINE) file.skipped++;
        else if (length) {
            let event;
            try { event = JSON.parse(buffer.toString('utf8', start, next)); }
            catch { file.skipped++; }
            if (event && !accept(event, { file, position: base + start, length })) file.skipped++;
        }
        start = next + 1;
    }
    if (!state.skipping && buffer.length - start > MAX_LINE) {
        file.skipped++;
        state.skipping = true;
    }
    state.pending = !state.skipping && start < buffer.length ? Buffer.from(buffer.subarray(start)) : null;
}

// Populate the most recent fragment first even when opening a large active file.
// The boundary is a whole line so late events in the prefix are still processed.
function prepare(file, fd) {
    file.tail = cursor();
    if (file.size <= START_TAIL) return;
    const offset = file.size - START_TAIL;
    const first = read(fd, offset, BLOCK).indexOf(10);
    if (first < 0) return;
    file.prefixEnd = offset + first + 1;
    file.prefix = cursor();
    file.tail.pos = file.prefixEnd;
}

function remaining(file) {
    if (file.compressed) return file.finished ? 0 : Math.max(1, file.size);
    return Math.max(0, file.size - (file.tail?.pos || 0)) + (file.prefixEnd ? file.prefixEnd - file.prefix.pos : 0);
}

export class DashboardReader {
    constructor({ dir, archiveDir, maxBytes = 32 * 1024 * 1024, maxScanMs = 450 } = {}) {
        this.store = new RequestAuditStore({ dir, archiveDir });
        this.maxBytes = maxBytes;
        this.maxScanMs = maxScanMs;
        this.files = new Map();
    }

    async discover(since, invalidate) {
        const paths = await this.store.listFiles({ since: new Date(since) });
        const seen = new Map();
        let changed = false;
        for (const name of paths) {
            const stat = fs.lstatSync(name, { bigint: true, throwIfNoEntry: false });
            if (!stat?.isFile()) continue;
            const id = identity(stat);
            const size = Number(stat.size), mtime = Number(stat.mtimeMs);
            // Writes are stamped by the audit writer. Last modification bounds
            // the latest possible audit time, including delayed projections.
            if (mtime + 2000 < since) continue;
            let file = this.files.get(id);
            // Some maintenance tools truncate and refill without renaming. An
            // offset alone then looks valid even though the content changed.
            let replaced = false;
            if (file?.marker && size > file.size) {
                const fd = openSource({id,path:name});
                try { replaced = !read(fd,file.size-file.marker.length,file.marker.length).equals(file.marker); }
                finally { fs.closeSync(fd); }
            }
            if (file && (replaced || size < file.size || (size === file.size && file.modified !== stat.mtimeNs)
                || (file.compressed && size !== file.size))) {
                invalidate(file);
                changed = true;
                await file.stream?.return();
                file = null;
            }
            file ||= { id, compressed: name.endsWith('.gz'), skipped: 0 };
            if (size !== file.size) file.marker = null;
            Object.assign(file, { path:name, size, mtime, modified:stat.mtimeNs });
            seen.set(id, file);
        }
        for (const [id, file] of this.files) {
            if (!seen.has(id)) {
                invalidate(file);
                changed = true;
                await file.stream?.return();
            }
        }
        // A removed row may have been the canonical copy of a replay in a
        // surviving file. Rebuild from the remaining files in bounded slices.
        if (changed) {
            for (const [id, file] of seen) {
                invalidate(file);
                await file.stream?.return();
                const {path,size,mtime,modified,compressed} = file;
                seen.set(id,{id,path,size,mtime,modified,compressed,skipped:0});
            }
        }
        this.files = seen;
        return [...seen.values()].sort((a,b) => b.mtime - a.mtime);
    }

    async scan(since, accept, invalidate) {
        const started = performance.now();
        const files = await this.discover(since, invalidate);
        let scannedBytes = 0, readError = false;
        const room = () => scannedBytes < this.maxBytes && performance.now() - started < this.maxScanMs;
        // Refresh all live tails before continuing cold history. Gzip archives
        // are immutable; keep at most one decoder paused between slices.
        for (const phase of ['tail', 'prefix', 'archive']) {
            for (const file of files) {
                if (!room()) break;
                if (!remaining(file) || file.compressed !== (phase === 'archive')) continue;
                if (phase === 'prefix' && !file.prefix) continue;
                let fd;
                try {
                    if (file.compressed) {
                        file.tail ||= cursor();
                        file.stream ||= inflate(file);
                        while (room()) {
                            const { value, done } = await file.stream.next();
                            if (done) { file.finished = true; file.stream = null; break; }
                            scannedBytes += value.length;
                            consume(file, file.tail, value, accept);
                        }
                    } else {
                        fd = openSource(file);
                        if (!file.marker && file.size) {
                            const len = Math.min(64, file.size);
                            file.marker = read(fd, file.size-len, len);
                        }
                        if (!file.tail) prepare(file, fd);
                        const state = file[phase], end = phase === 'tail' ? file.size : file.prefixEnd;
                        while (room() && state.pos < end) {
                            const length = Math.min(BLOCK, end - state.pos, this.maxBytes - scannedBytes);
                            const buffer = read(fd, state.pos, length);
                            scannedBytes += length;
                            consume(file, state, buffer, accept);
                        }
                    }
                } catch (error) {
                    if (error.code === 'ENOENT' || error.message === 'Audit file moved') readError = true;
                    else if (file.compressed && ['Z_DATA_ERROR', 'Z_BUF_ERROR'].includes(error.code)) {
                        file.skipped++;
                        file.finished = true;
                        file.stream = null;
                    } else throw error;
                } finally {
                    if (fd !== undefined) fs.closeSync(fd);
                }
            }
        }
        const backlogBytes = files.reduce((n,file) => n + remaining(file), 0);
        const skippedLines = files.reduce((n,file) => n + file.skipped, 0);
        const pendingLine = files.some(file => file.tail?.pending || file.tail?.skipping);
        return { scannedBytes, backlogBytes, skippedLines, pendingLine, updating: backlogBytes > 0 || readError };
    }
}
