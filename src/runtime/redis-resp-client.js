import net from 'net';
import tls from 'tls';
import { createHash } from 'crypto';

function encodeCommand(parts) {
    const values = parts.map(part => Buffer.from(String(part)));
    const chunks = [Buffer.from(`*${values.length}\r\n`)];
    for (const value of values) chunks.push(Buffer.from(`$${value.length}\r\n`), value, Buffer.from('\r\n'));
    return Buffer.concat(chunks);
}

function readLine(buffer, offset) {
    const end = buffer.indexOf('\r\n', offset);
    if (end < 0) return null;
    return { value: buffer.toString('utf8', offset, end), next: end + 2 };
}

function parseResp(buffer, offset = 0) {
    if (offset >= buffer.length) return null;
    const prefix = String.fromCharCode(buffer[offset]);
    const line = readLine(buffer, offset + 1);
    if (!line) return null;
    if (prefix === '+') return { value: line.value, next: line.next };
    if (prefix === '-') {
        const error = new Error(line.value);
        error.redis = true;
        return { error, next: line.next };
    }
    if (prefix === ':') return { value: Number(line.value), next: line.next };
    if (prefix === '$') {
        const length = Number(line.value);
        if (length === -1) return { value: null, next: line.next };
        const end = line.next + length;
        if (buffer.length < end + 2) return null;
        return { value: buffer.toString('utf8', line.next, end), next: end + 2 };
    }
    if (prefix === '*') {
        const length = Number(line.value);
        if (length === -1) return { value: null, next: line.next };
        const values = [];
        let next = line.next;
        for (let index = 0; index < length; index++) {
            const parsed = parseResp(buffer, next);
            if (!parsed) return null;
            if (parsed.error) throw parsed.error;
            values.push(parsed.value);
            next = parsed.next;
        }
        return { value: values, next };
    }
    throw new Error(`Unsupported Redis response prefix: ${prefix}`);
}

export function redisUnavailable(error) {
    error.redisUnavailable = true;
    return error;
}

export class RedisRespClient {
    constructor(options = {}) {
        this.host = options.host || '127.0.0.1';
        this.port = Number(options.port || 6379);
        this.password = options.password || null;
        this.database = Number(options.database || 0);
        this.useTls = options.tls === true;
        this.connectTimeoutMs = Number(options.connectTimeoutMs || 2000);
        this.commandTimeoutMs = Number(options.commandTimeoutMs || 5000);
        this.connection = null;
        this.scriptHashes = new Map();
    }

    async connect() {
        const current = this.connection;
        if (current && !current.socket.destroyed && !current.socket.readableEnded && !current.socket.writableEnded) {
            // Do not expose the socket before AUTH and SELECT have both completed.
            return current.ready;
        }
        if (current) this._disconnect(current, new Error('Redis connection ended'));
        const socket = this.useTls
            ? tls.connect({ host: this.host, port: this.port })
            : net.createConnection({ host: this.host, port: this.port });
        const connection = { socket, pending: [], buffer: Buffer.alloc(0) };
        this.connection = connection;
        connection.ready = new Promise((resolve, reject) => {
            connection.rejectReady = reject;
            connection.timer = setTimeout(() => {
                this._disconnect(connection, new Error('Redis connection timeout'));
            }, this.connectTimeoutMs);
            socket.setNoDelay(true);
            socket.on('data', chunk => this._onData(connection, chunk));
            socket.on('error', error => this._disconnect(connection, error));
            socket.on('end', () => this._disconnect(connection, new Error('Redis connection ended')));
            socket.on('close', () => this._disconnect(connection, new Error('Redis connection closed')));
            socket.once(this.useTls ? 'secureConnect' : 'connect', async () => {
                if (connection.closed) return;
                clearTimeout(connection.timer);
                try {
                    if (this.password) await this._send(connection, ['AUTH', this.password], this.commandTimeoutMs);
                    if (this.database) await this._send(connection, ['SELECT', this.database], this.commandTimeoutMs);
                    resolve(connection);
                } catch (error) {
                    this._disconnect(connection, error);
                }
            });
        });
        return connection.ready;
    }

    // RESP replies have no command identifier. Once a connection ends or a
    // write has an uncertain outcome, its unread bytes and remaining commands
    // retire together. Late callbacks only refer to their own socket.
    _disconnect(connection, error) {
        if (connection.closed) return;
        connection.closed = true;
        if (this.connection === connection) this.connection = null;
        clearTimeout(connection.timer);
        const failure = redisUnavailable(error);
        connection.rejectReady(failure);
        connection.buffer = Buffer.alloc(0);
        for (const pending of connection.pending.splice(0)) pending.reject(failure);
        if (!connection.socket.destroyed) connection.socket.destroy();
    }

    _onData(connection, chunk) {
        if (connection.closed) return;
        connection.buffer = Buffer.concat([connection.buffer, chunk]);
        while (connection.pending.length > 0) {
            let parsed;
            try { parsed = parseResp(connection.buffer); } catch (error) {
                this._disconnect(connection, error);
                return;
            }
            if (!parsed) break;
            connection.buffer = connection.buffer.subarray(parsed.next);
            const pending = connection.pending.shift();
            if (parsed.error) pending.reject(parsed.error);
            else pending.resolve(parsed.value);
        }
        if (!connection.pending.length && connection.buffer.length) {
            this._disconnect(connection, new Error('Unexpected Redis response without a command'));
        }
    }

    async command(parts, options = {}) {
        const started = Date.now();
        const budget = Math.max(1, Number(options.timeoutMs ?? this.commandTimeoutMs) || this.commandTimeoutMs);
        let connection, timer;
        try {
            connection = await Promise.race([this.connect(), new Promise((_, reject) => {
                timer = setTimeout(() => reject(redisUnavailable(new Error('Redis connection budget exhausted'))), budget);
            })]);
        } finally { clearTimeout(timer); }
        const remaining = budget - (Date.now() - started);
        if (remaining <= 0) throw redisUnavailable(new Error('Redis command budget exhausted'));
        return this._send(connection, parts, remaining);
    }

    _send(connection, parts, timeoutMs) {
        if (connection.closed || connection.socket.destroyed || connection !== this.connection) {
            throw redisUnavailable(new Error('Redis socket is unavailable'));
        }
        const bytes = encodeCommand(parts);
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this._disconnect(connection, new Error(`Redis command timeout after ${timeoutMs}ms`));
            }, timeoutMs);
            connection.pending.push({
                resolve(value) { clearTimeout(timer); resolve(value); },
                reject(error) { clearTimeout(timer); reject(error); }
            });
            try {
                connection.socket.write(bytes, error => {
                    if (error) this._disconnect(connection, error);
                });
            } catch (error) {
                this._disconnect(connection, error);
            }
        });
    }

    async commandPipeline(commands, options = {}) {
        if (!Array.isArray(commands) || commands.length === 0) return [];
        // Stream producers need a receipt for every XADD even if a sibling
        // failed. Preserve fail-fast semantics for all other callers.
        return Promise.all(commands.map(parts => {
            const reply = this.command(parts, options);
            return options.returnErrors ? reply.catch(error => error) : reply;
        }));
    }

    async evalScript(name, script, keys = [], args = [], options = {}) {
        const started = Date.now();
        const hash = this.scriptHashes.get(name) || createHash('sha1').update(script).digest('hex');
        this.scriptHashes.set(name, hash);
        try {
            return await this.command(['EVALSHA', hash, keys.length, ...keys, ...args], options);
        } catch (error) {
            if (!/NOSCRIPT/i.test(error.message)) throw error;
            const remaining = (options.timeoutMs ?? this.commandTimeoutMs) - (Date.now() - started);
            if (remaining <= 0) throw redisUnavailable(new Error('Redis script budget exhausted'));
            return this.command(['EVAL', script, keys.length, ...keys, ...args], { ...options, timeoutMs: remaining });
        }
    }

    async close() {
        const connection = this.connection;
        if (!connection) return;
        const closed = connection.socket.destroyed ? null :
            new Promise(resolve => connection.socket.once('close', resolve));
        this._disconnect(connection, new Error('Redis connection closed by client'));
        await closed;
    }
}
