import path from 'node:path';
import { existsSync } from 'node:fs';
import { CaptureSessionStore } from './capture-session.js';
import logger from '../../utils/logger.js';

let store;
let settings;
let activeKeys = new Set();
let deadline = 0;

export function useCaptureSession(session) {
    activeKeys = new Set(session?.enabled ? session.keyHashes : []);
    deadline = Number(session?.expiresAt || 0);
}

function openStore() {
    if (!settings) throw Object.assign(new Error('请求采集尚未初始化'), { statusCode: 503 });
    store ??= new CaptureSessionStore(settings);
    return store;
}

export function initCaptureRuntime(config) {
    settings = {
        dbPath: config.GPT_REQUEST_AUDIT_DB_PATH || path.resolve('configs/request-audit/gpt-requests.sqlite'),
        rawDir: config.REQUEST_AUDIT_RAW_CAPTURE_DIR || path.resolve('configs/request-audit-raw')
    };
    if (existsSync(settings.dbPath)) {
        try {
            useCaptureSession(openStore().status());
        } catch (error) {
            // Normal serving and the existing JSONL audit fallback can still start.
            logger.warn('[Request Audit] Cannot restore capture session (' + (error.code || error.name) + ')');
        }
    }
}

export function registerAuditCapture(config, event) {
    if (!activeKeys.has(event.keyHash) || Date.now() >= deadline) return null;
    const writer = openStore();
    const handle = writer.register(event);
    return handle ? { handle, store: writer } : null;
}

export function captureController(onStart, legacy) {
    return {
        status: () => openStore().status(),
        async findRequest(requestId, timestamp, metadataOnly = false) {
            const row = openStore().detailByRequestId(requestId, metadataOnly);
            if (row) return row;
            const old = await legacy?.(requestId, timestamp);
            return old && metadataOnly ? { available: !old.expired } : old;
        },
        list: (id, opts) => openStore().list(id, opts),
        detail: (id, requestId) => openStore().detail(id, requestId),
        async start(options) {
            const session = await openStore().start(options);
            useCaptureSession(session);
            await onStart(session);
            return session;
        }
    };
}

export function cleanCaptureSessions() {
    return store?.cleanup();
}

export async function closeCaptureRuntime() {
    useCaptureSession(null);
    await store?.close();
    store = null;
    settings = null;
}
