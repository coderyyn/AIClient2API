import logger from '../../utils/logger.js';
import { extractUsage, mergeAttemptUsage, fromWireUsage } from '../../utils/usage-normalizer.js';
import { handleModelUsageStatsRoutes } from './api-routes.js';
import {
    finalizeRequest,
    getAccountKey,
    getStats,
    recordStreamChunkUsage,
    recordUnaryUsage,
    resetStats,
    resetTokenStats,
    setConfigGetter,
    shutdownStatsPersistence,
    initializeModelUsageProjection,
    normalizeModelUsageProjection,
    buildModelUsageProjectionDraft,
    applyModelUsageProjectionSql,
    publishModelUsageProjection,
    modelUsageMutationQueue
} from './stats-manager.js';
import {
    beginModelUsageEventBatch,
    commitModelUsageEventBatch,
    rollbackModelUsageEventBatch,
    getModelUsageProjectionStore
} from './sqlite-store.js';
import { assertUsageProjectionEvent } from '../../runtime/usage-projection-migration.js';

const pendingAttempts = new Map();
const PENDING_ATTEMPT_TTL_MS = 10 * 60_000;
let pendingCleanupTimer;
let lastPendingCleanupAt = 0;

function cleanPendingAttempts() {
    const now = Date.now();
    // Avoid an O(pending requests) sweep for every SSE chunk.
    if (pendingAttempts.size > 0 && now - lastPendingCleanupAt < 60_000) return;
    lastPendingCleanupAt = now;
    const cutoff = now - PENDING_ATTEMPT_TTL_MS;
    for (const [id, state] of pendingAttempts) {
        if (state.updatedAt <= cutoff) pendingAttempts.delete(id);
    }
    if (pendingAttempts.size === 0) {
        clearInterval(pendingCleanupTimer);
        pendingCleanupTimer = null;
    }
}

function getMeteredAttempts(config) {
    cleanPendingAttempts();
    const requestId = config.requestId || config._monitorRequestId;
    return config._runtimeUsageAttempts || pendingAttempts.get(requestId)?.usageAttempts;
}

async function finalizeAttempts(config, attempts) {
    const requestId = config.requestId || config._monitorRequestId;
    // Tokens belong to each attempt; request counts belong to distinct request
    // dimensions. A retry on the same account/model must not count twice.
    const counted = new Set();
    const countOnce = key => {
        const count = counted.has(key) ? 0 : 1;
        counted.add(key);
        return count;
    };
    for (const attempt of [...attempts].sort((a, b) => a.sequence - b.sequence)) {
        if (attempt.status === 'not_sent') continue;
        if (attempt.status !== 'success' && !Object.values(attempt.usage || {}).some(value => Number(value) > 0)) continue;
        const account = getAccountKey(attempt.toProvider, attempt.providerUuid, attempt.accountIdentity, attempt.accountEmail, attempt.providerName);
        const metadata = {
            requestId: `${requestId}:attempt:${attempt.attemptId}`,
            model: attempt.model, provider: attempt.toProvider,
            providerUuid: attempt.providerUuid, providerName: attempt.providerName,
            accountIdentity: attempt.accountIdentity, accountEmail: attempt.accountEmail,
            fromProvider: attempt.fromProvider, isStream: attempt.isStream ?? true,
            requestCounts: {
                global: countOnce('global'),
                provider: countOnce(`provider:${attempt.toProvider}`),
                model: countOnce(`model:${attempt.toProvider}:${attempt.model}`),
                dailyModel: countOnce(`dailyModel:${attempt.model}`),
                account: countOnce(`account:${account}`),
                accountModel: countOnce(`accountModel:${account}:${attempt.model}`)
            },
            // Stable across content/completion hooks and durable delivery replay.
            runtimeEventId: config._runtimeEventId ? `model-usage-attempt:${attempt.attemptId}` : null
        };
        recordUnaryUsage({ ...metadata, nativeResponse: { usage: attempt.usage } });
        await finalizeRequest(metadata);
    }
    pendingAttempts.delete(requestId);
    cleanPendingAttempts();
}

function createUsageProjection() {
    const store = getModelUsageProjectionStore();
    initializeModelUsageProjection();
    const epoch = process.env.USAGE_PROJECTION_PRODUCER_EPOCH;
    return {
        store,
        async prepare(items, { signal }) {
            const release = await modelUsageMutationQueue.acquire(signal);
            try {
                const entries = [];
                const cleanupAttempts = new Set();
                for (const item of items) {
                    signal?.throwIfAborted();
                    assertUsageProjectionEvent(store.db, item, epoch);
                    const config = item.args?.[0] || {};
                    const requestId = config.requestId || config._monitorRequestId;
                    if (!requestId) throw new Error('Model usage projection request identity missing');
                    if (!['onContentGenerated', 'onRequestCompleted'].includes(item.hookName)) throw new Error('Unsupported model usage projection hook');
                    const attempts = config._runtimeUsageAttempts || pendingAttempts.get(requestId)?.usageAttempts;
                    if (Array.isArray(attempts)) {
                        if (item.hookName === 'onContentGenerated' && config._requestAuditLifecycle === true) continue;
                        const counted = new Set();
                        const countOnce = key => { const n = counted.has(key) ? 0 : 1; counted.add(key); return n; };
                        for (const attempt of [...attempts].sort((a, b) => a.sequence - b.sequence)) {
                            if (attempt.status === 'not_sent') continue;
                            if (attempt.status !== 'success' && !Object.values(attempt.usage || {}).some(value => Number(value) > 0)) continue;
                            if (!attempt.attemptId) throw new Error('Model usage projection attempt identity missing');
                            const account = getAccountKey(attempt.toProvider, attempt.providerUuid, attempt.accountIdentity, attempt.accountEmail, attempt.providerName);
                            entries.push(normalizeModelUsageProjection({
                                requestId: `${requestId}:attempt:${attempt.attemptId}`,
                                eventId: `model-usage-attempt:${attempt.attemptId}`,
                                model: attempt.model, provider: attempt.toProvider,
                                providerUuid: attempt.providerUuid, providerName: attempt.providerName,
                                accountIdentity: attempt.accountIdentity, accountEmail: attempt.accountEmail,
                                timestamp: item.createdAt,
                                requestCounts: {
                                    global: countOnce('global'), provider: countOnce(`provider:${attempt.toProvider}`),
                                    model: countOnce(`model:${attempt.toProvider}:${attempt.model}`),
                                    dailyModel: countOnce(`dailyModel:${attempt.model}`), account: countOnce(`account:${account}`),
                                    accountModel: countOnce(`accountModel:${account}:${attempt.model}`)
                                }
                            }, extractUsage({ usage: attempt.usage })));
                        }
                        cleanupAttempts.add(requestId);
                    } else if (item.hookName === 'onContentGenerated') {
                        const entry = normalizeModelUsageProjection({
                            requestId, eventId: item.eventId, model: config.model, provider: config.toProvider,
                            providerUuid: config.providerUuid, providerName: config.providerName,
                            accountIdentity: config.accountIdentity, accountEmail: config.accountEmail,
                            timestamp: item.createdAt
                        }, config._runtimeUsage ? fromWireUsage(config._runtimeUsage) : null);
                        if (entry) entries.push(entry);
                    }
                }
                signal?.throwIfAborted();
                return { entries, cleanupAttempts, release };
            } catch (error) { release(); throw error; }
        },
        buildDraft(_items, prepared) {
            const draft = buildModelUsageProjectionDraft(prepared.entries);
            draft.cleanupAttempts = prepared.cleanupAttempts;
            return draft;
        },
        applySql: applyModelUsageProjectionSql,
        publish(draft) {
            publishModelUsageProjection(draft);
            for (const requestId of draft.cleanupAttempts) pendingAttempts.delete(requestId);
            cleanPendingAttempts();
        },
        finish(prepared) { prepared.release(); }
    };
}

const modelUsageStatsPlugin = {
    name: 'model-usage-stats',
    version: '1.0.0',
    description: '模型用量统计插件<br>接口：<code>/api/model-usage-stats</code><br>页面：<a href="model-usage-stats.html" target="_blank">model-usage-stats.html</a>',
    type: 'middleware',
    _builtin: true,
    _priority: 9000,

    beginUsageProjectionBatch() {
        beginModelUsageEventBatch();
    },

    commitUsageProjectionBatch() {
        commitModelUsageEventBatch();
    },

    rollbackUsageProjectionBatch() {
        rollbackModelUsageEventBatch();
    },

    async init(config) {
        setConfigGetter(() => ({
            persistDebounceMs: config.MODEL_USAGE_STATS_PERSIST_DEBOUNCE_MS,
            persistInterval: config.MODEL_USAGE_STATS_PERSIST_INTERVAL,
            maxDirtyAgeMs: config.MODEL_USAGE_STATS_MAX_DIRTY_AGE_MS
        }));
        if (process.env.USAGE_PROJECTION_ENABLED === 'true' && process.env.RUNTIME_WORKER_ROLE !== 'execution') {
            this.usageProjection = createUsageProjection();
        }
        logger.info('[Model Usage Stats] Initialized');
    },

    async destroy() {
        clearInterval(pendingCleanupTimer);
        pendingCleanupTimer = null;
        pendingAttempts.clear();
        const persisted = await shutdownStatsPersistence();
        if (!persisted) {
            throw new Error('Failed to flush model usage stats during shutdown');
        }
        logger.info('[Model Usage Stats] Destroyed');
    },

    async middleware(req, res, requestUrl, config) {
        const aiPaths = ['/v1/chat/completions', '/v1/responses', '/v1/messages', '/v1beta/models'];
        const isAiPath = aiPaths.some(path => requestUrl.pathname.includes(path));

        if (isAiPath && req.method === 'POST' && !config._monitorRequestId) {
            config._monitorRequestId = Date.now() + Math.random().toString(36).substring(2, 10);
        }

        return { handled: false };
    },

    routes: [
        {
            method: '*',
            path: '/api/model-usage-stats',
            handler: handleModelUsageStatsRoutes
        }
    ],

    staticPaths: ['model-usage-stats.html'],

    hooks: {
        async onUnaryResponse({ requestId, model, fromProvider, toProvider, providerUuid, providerName, accountIdentity, accountEmail, nativeResponse, clientResponse, usageAttempt }) {
            if (usageAttempt?.attemptId) {
                await modelUsageStatsPlugin.hooks.onStreamChunk({ requestId, nativeChunk: nativeResponse, chunkToSend: clientResponse, usageAttempt });
                return;
            }
            recordUnaryUsage({
                requestId,
                model,
                provider: toProvider,
                providerUuid,
                providerName,
                accountIdentity,
                accountEmail,
                fromProvider,
                nativeResponse,
                clientResponse
            });
        },

        async onStreamChunk({ requestId, model, fromProvider, toProvider, providerUuid, providerName, accountIdentity, accountEmail, nativeChunk, chunkToSend, usageAttempt }) {
            if (usageAttempt?.attemptId) {
                cleanPendingAttempts();
                pendingAttempts.set(requestId, {
                    ...mergeAttemptUsage(pendingAttempts.get(requestId), extractUsage(nativeChunk, chunkToSend), usageAttempt), updatedAt: Date.now()
                });
                if (!pendingCleanupTimer) {
                    pendingCleanupTimer = setInterval(cleanPendingAttempts, 60_000);
                    pendingCleanupTimer.unref?.();
                }
                return;
            }
            recordStreamChunkUsage({
                requestId,
                model,
                provider: toProvider,
                providerUuid,
                providerName,
                accountIdentity,
                accountEmail,
                fromProvider,
                nativeChunk,
                clientChunk: chunkToSend
            });
        },

        async onContentGenerated(config) {
            const attempts = getMeteredAttempts(config);
            if (Array.isArray(attempts)) {
                // Wait for the terminal lifecycle event; this also covers
                // failed/cancelled requests and avoids settling twice.
                if (config._requestAuditLifecycle === true) return;
                await finalizeAttempts(config, attempts);
                return;
            }
            if (config._runtimeUsage) {
                recordUnaryUsage({
                    requestId: config._monitorRequestId,
                    model: config.model,
                    provider: config.toProvider,
                    providerUuid: config.providerUuid,
                    providerName: config.providerName,
                    accountIdentity: config.accountIdentity,
                    accountEmail: config.accountEmail,
                    fromProvider: config.fromProvider,
                    nativeResponse: { usage: fromWireUsage(config._runtimeUsage) }
                });
            }
            await finalizeRequest({
                requestId: config._monitorRequestId,
                model: config.model,
                provider: config.toProvider,
                providerUuid: config.providerUuid,
                providerName: config.providerName,
                accountIdentity: config.accountIdentity,
                accountEmail: config.accountEmail,
                fromProvider: config.fromProvider,
                isStream: config.isStream,
                runtimeEventId: config._runtimeEventId || null
            });
        },

        async onRequestCompleted(config) {
            const attempts = getMeteredAttempts(config);
            if (Array.isArray(attempts)) await finalizeAttempts(config, attempts);
        }
    },

    exports: {
        getStats,
        resetStats,
        resetTokenStats
    }
};

export default modelUsageStatsPlugin;
export {
    getStats,
    resetStats,
    resetTokenStats
};
