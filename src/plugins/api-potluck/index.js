/**
 * API 大锅饭插件 - 标准插件格式
 * 
 * 功能：
 * 1. API Key 管理（创建、删除、启用/禁用）
 * 2. 每日配额限制
 * 3. 用量统计
 * 4. 管理 API 接口
 */

import { hashSecret } from '../request-audit/audit-event.js';
import { CODEX_STREAM_SETTLEMENT } from '../../utils/codex-stream-settlement.js';
import { getExactTextRoutingPrice } from './cost-estimator.js';
import { getRequestAttempts } from '../../utils/request-attempts.js';
import {
    createKey,
    listKeys,
    getKey,
    deleteKey,
    updateKeyLimit,
    resetKeyUsage,
    resetKeyTokenStats,
    toggleKey,
    updateKeyName,
    updateKeyRouting,
    updateKeyConcurrency,
    validateKey,
    incrementUsage,
    getStats,
    resetAllTokenStats,
    KEY_PREFIX,
    setConfigGetter,
    flushPendingChanges,
    resolveKeyIdByHash,
    setKeyStoreSyncPublisher, publishInitialKeyConfig,
    setMonthlyUsdPublisher,
    republishAllMonthlyUsd,
    getBeijingMonthKey,
    applyKeyStoreSyncEvent,
    getKeyRoutingRevision,
    getKeyConfigSyncState,
    buildPotluckProjectionDraft, applyPotluckProjectionSql, publishPotluckProjection,
    finalizePotluckProjection, potluckMutationQueue
} from './key-manager.js';
import {
    beginUsageHistoryEventBatch,
    closeUsageHistoryStore,
    commitUsageHistoryEventBatch,
    rollbackUsageHistoryEventBatch,
    recordRequestRateEvent,
    getPotluckProjectionStore, loadPotluckQuotaReceipt
} from './usage-history-store.js';
import { assertUsageProjectionEvent } from '../../runtime/usage-projection-migration.js';

import {
    extractPotluckKey,
    isPotluckRequest,
    sendPotluckError
} from './middleware.js';

import logger from '../../utils/logger.js';
import { emptyUsage, extractUsage, mergeAttemptUsage, billedAttemptMetadata, fromWireUsage } from '../../utils/usage-normalizer.js';
import requestContext from '../../utils/context.js';

import { handlePotluckApiRoutes, handlePotluckUserApiRoutes } from './api-routes.js';

const pendingUsage = new Map();
const localQuotaReservations = new Map();
let serviceManagerModulePromise = null;
const quotaMetrics = {
    mode: 'local-only',
    localDegradedRequests: 0,
    localRejected: 0,
    coordinationErrors: 0,
    finalizeErrors: 0,
    lateReleasedEvents: 0
};

// A partial stream can consume a quota slot without being a successful
// request. The durable bridge emits the wire enum only from a server Symbol.
function completionPolicy(response, projected = false) {
    const status = Number(response.httpStatus || response.statusCode || 0);
    const decision = projected ? response.codexStreamSettlement : response[CODEX_STREAM_SETTLEMENT];
    const explicit = decision === 'settle' || decision === 'release';
    const successful = status >= 200 && status < 400 && response.clientAborted !== true
        && response.errorClass == null && decision !== 'release'
        && !(explicit && ['failed', 'incomplete', 'unknown'].includes(response.streamTerminal));
    return { successful, settle: explicit ? decision === 'settle' : successful, explicit };
}

function getBeijingDateKey() {
    return new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().split('T')[0];
}

async function getPotluckCoordination() {
    if (!serviceManagerModulePromise) {
        serviceManagerModulePromise = import('../../services/service-manager.js')
            .catch(error => {
                serviceManagerModulePromise = null;
                throw error;
            });
    }
    // Plugin init can precede pool creation; only cache the module, never its current manager.
    const serviceManager = await serviceManagerModulePromise;
    return serviceManager.getProviderPoolManager()?.coordination || null;
}

function distributedQuotaEnabled() {
    return process.env.POTLUCK_DISTRIBUTED_QUOTA_ENABLED !== 'false';
}

let monthlyUsdReaderOverride = null;

async function readSharedMonthlyUsd(keyId, monthKey) {
    if (monthlyUsdReaderOverride) return monthlyUsdReaderOverride(keyId, monthKey);
    if (!distributedQuotaEnabled()) return 0;
    const coordination = await getPotluckCoordination();
    if (!coordination?.getPotluckMonthlyUsd) return 0;
    return coordination.getPotluckMonthlyUsd(keyId, monthKey);
}

function getMonthlyBudgetResetAt(monthKey) {
    const [year, month] = String(monthKey).split('-').map(Number);
    const nextYear = month >= 12 ? year + 1 : year;
    const nextMonth = month >= 12 ? 1 : month + 1;
    return `${nextYear}-${String(nextMonth).padStart(2, '0')}-01T00:00:00+08:00`;
}

/**
 * 每月金额上限：本地 usageHistory（control/单进程）与共享存储（execution worker）取较大值。
 * 共享存储读取失败时退回本地值，不因协调故障拒绝请求。
 */
async function checkMonthlyBudget(keyData) {
    const limit = Number(keyData?.monthlyUsdLimit || 0);
    if (!(limit > 0)) return { exceeded: false };
    const monthKey = getBeijingMonthKey();
    let used = Number(keyData.monthlyUsd || 0);
    try {
        used = Math.max(used, Number(await readSharedMonthlyUsd(keyData.id, monthKey)) || 0);
    } catch (error) {
        quotaMetrics.coordinationErrors += 1;
        logger.warn(`[API Potluck] Monthly budget lookup failed; using local value: ${error.message}`);
    }
    return {
        exceeded: used >= limit,
        used,
        limit,
        monthKey,
        resetAt: getMonthlyBudgetResetAt(monthKey)
    };
}

function quotaFailureMode() {
    return process.env.POTLUCK_DISTRIBUTED_QUOTA_FAILURE_MODE === 'fail-closed'
        ? 'fail-closed'
        : 'local-degraded';
}

function localQuotaReserve(apiKey, keyData, requestId) {
    const limit = Number(keyData?.dailyLimit || 0);
    if (limit <= 0) return { acquired: true, mode: 'local-unlimited', reservationId: null };
    const dateKey = getBeijingDateKey();
    const existing = localQuotaReservations.get(requestId);
    if (existing) return { acquired: true, mode: 'local-degraded', reservationId: null, idempotent: true };
    const stateKey = `${apiKey}:${dateKey}`;
    const pending = [...localQuotaReservations.values()]
        .filter(item => item.stateKey === stateKey).length;
    const current = Number(keyData.todayUsage || 0);
    if (current + pending >= limit) {
        return { acquired: false, reason: 'quota_exceeded', mode: 'local-degraded', admitted: current, reserved: pending, limit };
    }
    localQuotaReservations.set(requestId, { apiKey, stateKey, dateKey });
    return { acquired: true, mode: 'local-degraded', reservationId: null, admitted: current, reserved: pending + 1, limit };
}

function releaseLocalQuota(requestId) {
    if (!requestId) return false;
    return localQuotaReservations.delete(requestId);
}

function getTrackedRequestIds(hookContext = {}) {
    return [...new Set([
        hookContext._monitorRequestId, hookContext.requestId
    ].filter(Boolean))];
}

// The terminal attempt can be newer than the original hook's provider.
// Keep the reporting evidence separate from customer counters and routing.
function pricingProvider(context) {
    const attempts = Array.isArray(context.requestAttempts)
        ? context.requestAttempts : getRequestAttempts(context.processedRequestBody);
    return attempts.findLast(attempt => attempt?.status === 'success')?.providerType;
}

// Both local and projected usage must agree with the effective upstream
// service tier. Only a server-selected official catalog route may extend
// the legacy pricing aliases beyond Codex and Astra.
export function usageBillingModel(context) {
    const { toProvider, model, usagePricingModel } = context;
    if (toProvider === 'openai-codex-oauth' || /^gpt-6\.3-astra(?:-fast)?$/.test(usagePricingModel || model)) {
        return usagePricingModel || model;
    }
    const route = context._modelRouting?.gptMixed;
    if (toProvider === 'openaiResponses-custom' && route?.selectedProviderType === toProvider
        && route.catalogQualified === true && route.selectedProviderUuid && route.selectedProviderUuid === context.providerUuid
        && usagePricingModel) {
        const price = getExactTextRoutingPrice(usagePricingModel);
        if (price && price.baseModel === String(model || '').replace(/-(?:ultra)?fast$/, '')) return price.billingModel;
    }
    return model;
}
function getPendingUsageForHookContext(hookContext = {}) {
    if (hookContext._runtimeUsage) return fromWireUsage(hookContext._runtimeUsage);
    for (const requestId of getTrackedRequestIds(hookContext)) {
        const usage = pendingUsage.get(requestId);
        if (usage) {
            return usage.usage;
        }
    }

    return emptyUsage();
}

function createUsageProjection() {
    const store = getPotluckProjectionStore();
    const epoch = process.env.USAGE_PROJECTION_PRODUCER_EPOCH;
    return {
        store,
        async prepare(items, { signal }) {
            const release = await potluckMutationQueue.acquire(signal);
            try {
                const entries = [];
                for (const item of items) {
                    signal?.throwIfAborted();
                    assertUsageProjectionEvent(store.db, item, epoch);
                    const context = item.args?.[0] || {};
                    const apiKey = context.potluckApiKey || resolveKeyIdByHash(context.potluckKeyHash);
                    if (!apiKey) continue;
                    if (!['onContentGenerated', 'onRequestCompleted'].includes(item.hookName)) {
                        throw new Error('Unsupported Potluck projection hook');
                    }
                    const content = item.hookName === 'onContentGenerated';
                    const response = context.response || {};
                    const { successful, settle, explicit } = completionPolicy(response, true);
                    let charge = content || settle;
                    const reservation = context.potluckQuotaReservationId;
                    if (!reservation && context.potluckQuotaMode === 'distributed-strict') {
                        throw Object.assign(new Error('Potluck strict quota reservation identity missing; retained pending'), { code: 'POTLUCK_QUOTA_RESERVATION_MISSING' });
                    }
                    let quotaStatus = 'local';
                    if (reservation) {
                        const receipt = loadPotluckQuotaReceipt(reservation);
                        let state = receipt;
                        if (!state) {
                            const coordination = await getPotluckCoordination();
                            const method = charge ? 'settlePotluckDailyQuota' : 'releasePotluckDailyQuota';
                            if (!coordination?.[method]) throw new Error('Potluck quota coordination unavailable');
                            state = await coordination[method](reservation);
                        }
                        quotaStatus = state?.status;
                        if (quotaStatus === 'missing' || quotaStatus === 'expired-history') {
                            const reservationDay = /^(\d{4}-\d{2}-\d{2}):/.exec(reservation)?.[1];
                            const billingDay = new Date(Date.parse(item.createdAt) + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
                            if (reservationDay && reservationDay === billingDay && reservationDay < getBeijingDateKey()) quotaStatus = 'expired-history';
                            else throw Object.assign(new Error('Potluck quota reservation missing; settlement unverified, retained pending'), { code: 'POTLUCK_QUOTA_RESERVATION_MISSING' });
                        } else if (charge && quotaStatus === 'released' && (explicit ||
                            (content && context.isStream === true && context.toProvider?.startsWith('openai-codex-oauth')))) {
                            // A pre-upgrade cancellation may already have released this
                            // reservation. Never resurrect it or poison unrelated events.
                            charge = false;
                            quotaMetrics.lateReleasedEvents += 1;
                            logger.warn('[API Potluck] Late Codex stream event after quota release; preserving release');
                        } else if (!['settled', 'already-settled', 'released'].includes(quotaStatus)
                            || (charge && quotaStatus === 'released')) {
                            throw Object.assign(new Error('Potluck quota settlement state conflicts; retained pending'), { code: 'POTLUCK_QUOTA_STATE_CONFLICT' });
                        }
                    }
                    signal?.throwIfAborted();
                    entries.push({
                        apiKey, eventId: item.eventId, content, successful, quotaStatus, reservationId: reservation,
                        streamCharge: explicit || (charge === false && content) ? charge : undefined,
                        requestId: context.requestId || context._monitorRequestId,
                        timestamp: item.createdAt, usage: getPendingUsageForHookContext(context),
                        pName: context.toProvider || 'unknown',
                        mName: usageBillingModel(context) || 'unknown',
                        context: { ...context, pricingProvider: pricingProvider(context) }, trackedRequestIds: getTrackedRequestIds(context)
                    });
                }
                return { entries, release };
            } catch (error) { release(); throw error; }
        },
        buildDraft(_items, prepared) { return buildPotluckProjectionDraft(prepared.entries); },
        applySql: applyPotluckProjectionSql,
        publish(draft) {
            publishPotluckProjection(draft);
            for (const entry of draft.cleanupEntries) {
                for (const requestId of entry.trackedRequestIds) pendingUsage.delete(requestId);
                releaseLocalQuota(entry.requestId);
            }
        },
        finalize: finalizePotluckProjection,
        finish(prepared) { prepared.release(); }
    };
}

/**
 * 插件定义
 */
const apiPotluckPlugin = {
    name: 'api-potluck',
    version: '1.0.2',
    description: 'API 大锅饭 - Key 管理和用量统计插件<br>管理端：<a href="potluck.html" target="_blank">potluck.html</a><br>用户端：<a href="potluck-user.html" target="_blank">potluck-user.html</a>',
    
    // 插件类型：认证插件
    type: 'auth',
    
    // 优先级：数字越小越先执行，默认认证插件优先级为 9999
    _priority: 10,

    beginUsageProjectionBatch() {
        beginUsageHistoryEventBatch();
    },

    commitUsageProjectionBatch() {
        commitUsageHistoryEventBatch();
    },

    rollbackUsageProjectionBatch() {
        rollbackUsageHistoryEventBatch();
    },

    /**
     * 初始化钩子
     * @param {Object} config - 服务器配置
     */
    async init(config) {
        if (process.env.USAGE_PROJECTION_ENABLED === 'true' && process.env.RUNTIME_WORKER_ROLE !== 'execution') {
            this.usageProjection = createUsageProjection();
        }
        setKeyStoreSyncPublisher(config?._potluckKeyConfigEventSink || config?._potluckKeyRoutingEventSink, {
            epoch: config?._potluckKeyConfigEpoch
        });
        setConfigGetter(() => ({
            persistInterval: config?.API_POTLUCK_PERSIST_INTERVAL ?? 30_000,
            maxDirtyAge: config?.API_POTLUCK_MAX_DIRTY_AGE ?? 60_000,
            defaultDailyLimit: config?.API_POTLUCK_DEFAULT_DAILY_LIMIT ?? 500,
            defaultMonthlyUsdLimit: config?.API_POTLUCK_DEFAULT_MONTHLY_USD_LIMIT ?? 100
        }));
        // 只有持有 usageHistory 的进程（control / 单进程）才能发布本月总额；execution worker 的本地值恒为 0，不能写。
        if (process.env.RUNTIME_WORKER_ROLE !== 'execution') {
            setMonthlyUsdPublisher(async (keyId, monthKey, usd) => {
                if (!distributedQuotaEnabled()) return;
                const coordination = await getPotluckCoordination();
                await coordination?.setPotluckMonthlyUsd?.(keyId, monthKey, usd);
            });
            republishAllMonthlyUsd();
            if (process.env.RUNTIME_MULTI_WORKER_ENABLED === 'true' && config?._potluckKeyConfigEventSink) {
                publishInitialKeyConfig();
            }
        }
        logger.info('[API Potluck Plugin] Initializing...');
    },

    applyKeyRoutingSync(event) {
        return applyKeyStoreSyncEvent(event);
    },

    applyKeyConfigSync(event) {
        return applyKeyStoreSyncEvent(event);
    },

    getKeyRoutingRevision() {
        return getKeyRoutingRevision();
    },

    getKeyConfigSyncState() {
        return getKeyConfigSyncState();
    },

    /**
     * 销毁钩子
     */
    async destroy() {
        const persisted = await flushPendingChanges({ shutdown: true });
        if (!persisted) {
            throw new Error('API Potluck shutdown failed: pending changes could not be persisted after 2 attempts');
        }
        closeUsageHistoryStore();
        logger.info('[API Potluck Plugin] Destroying...');
    },

    /**
     * 静态文件路径
     */
    staticPaths: ['potluck.html', 'potluck-user.html'],

    /**
     * 路由定义
     */
    routes: [
        {
            method: '*',
            path: '/api/potluckuser',
            public: true,
            handler: handlePotluckUserApiRoutes
        },
        {
            method: '*',
            path: '/api/potluck',
            handler: handlePotluckApiRoutes
        }
    ],

    /**
     * 认证方法 - 处理 Potluck Key 认证
     * @param {http.IncomingMessage} req - HTTP 请求
     * @param {http.ServerResponse} res - HTTP 响应
     * @param {URL} requestUrl - 解析后的 URL
     * @param {Object} config - 服务器配置
     * @returns {Promise<{handled: boolean, authorized: boolean|null, error?: Object, data?: Object}>}
     */
    async authenticate(req, res, requestUrl, config) {
        const apiKey = extractPotluckKey(req, requestUrl);
        
        if (!apiKey) {
            // 不是 potluck 请求，返回 null 让其他认证插件处理
            return { handled: false, authorized: null };
        }

        // 验证 Key
        const validation = await validateKey(apiKey);
        
        const validationQuotaExceeded = !validation.valid && validation.reason === 'quota_exceeded';
        if (!validation.valid && !validationQuotaExceeded) {
            const errorMessages = {
                'invalid_format': 'Invalid API key format',
                'not_found': 'API key not found',
                'disabled': 'API key has been disabled',
                'quota_exceeded': 'Quota exceeded for this API key'
            };

            const statusCodes = {
                'invalid_format': 401,
                'not_found': 401,
                'disabled': 403,
                'quota_exceeded': 429
            };

            const error = {
                statusCode: statusCodes[validation.reason] || 401,
                message: errorMessages[validation.reason] || 'Authentication failed',
                code: validation.reason,
                keyData: validation.keyData
            };

            // 发送错误响应
            sendPotluckError(res, error);
            return { handled: true, authorized: false, error };
        }

        if (validationQuotaExceeded && !distributedQuotaEnabled()) {
            const error = {
                statusCode: 429,
                message: 'Quota exceeded for this API key',
                code: 'quota_exceeded',
                keyData: validation.keyData
            };
            sendPotluckError(res, error);
            return { handled: true, authorized: false, error };
        }

        const monthlyBudget = await checkMonthlyBudget(validation.keyData);
        if (monthlyBudget.exceeded) {
            const error = {
                statusCode: 429,
                message: `Monthly budget of $${monthlyBudget.limit.toFixed(2)} exceeded for this API key; resets at ${monthlyBudget.resetAt} (UTC+8)`,
                code: 'monthly_budget_exceeded',
                keyData: validation.keyData,
                monthlyBudget: {
                    usedUsd: Math.round(monthlyBudget.used * 100) / 100,
                    limitUsd: monthlyBudget.limit,
                    month: monthlyBudget.monthKey,
                    resetAt: monthlyBudget.resetAt
                }
            };
            sendPotluckError(res, error);
            return { handled: true, authorized: false, error };
        }

        const requestId = requestContext.get('requestId') || req.headers?.['x-request-id'] || null;
        let quota = { acquired: true, mode: 'local-unlimited', reservationId: null };
        if (distributedQuotaEnabled() && validation.keyData.dailyLimit > 0) {
            const coordination = await getPotluckCoordination();
            if (coordination?.reservePotluckDailyQuota) {
                try {
                    quota = await coordination.reservePotluckDailyQuota(
                        validation.keyData.id,
                        validation.keyData.dailyLimit,
                        getBeijingDateKey(),
                        requestId || `anonymous:${Date.now()}`,
                        {
                            ttlMs: Number(process.env.POTLUCK_DISTRIBUTED_QUOTA_RESERVATION_TTL_MS || 24 * 60 * 60 * 1000),
                            baseline: validation.keyData.todayUsage
                        }
                    );
                    quota.mode = 'distributed-strict';
                    quotaMetrics.mode = quota.mode;
                } catch (quotaError) {
                    quotaMetrics.coordinationErrors += 1;
                    if (quotaFailureMode() === 'fail-closed') {
                        return {
                            handled: true,
                            authorized: false,
                            error: { statusCode: 503, message: 'Distributed quota coordination unavailable', code: 'quota_coordination_unavailable' }
                        };
                    }
                    quota = localQuotaReserve(apiKey, validation.keyData, requestId || `anonymous:${Date.now()}`);
                    quota.mode = 'local-degraded';
                    quotaMetrics.mode = quota.mode;
                    quotaMetrics.localDegradedRequests += 1;
                    logger.warn(`[API Potluck] Distributed quota unavailable; using local degraded mode: ${quotaError.message}`);
                }
            } else {
                quota = localQuotaReserve(apiKey, validation.keyData, requestId || `anonymous:${Date.now()}`);
                quotaMetrics.mode = quota.mode;
            }
            res.setHeader?.('X-Potluck-Quota-Mode', quota.mode || 'local-only');
            if (!quota.acquired) {
                if (quota.mode === 'local-degraded') quotaMetrics.localRejected += 1;
                const error = {
                    statusCode: 429,
                    message: 'Quota exceeded for this API key',
                    code: 'quota_exceeded',
                    keyData: {
                        ...validation.keyData,
                        todayUsage: quota.admitted,
                        quotaReserved: quota.reserved,
                        quotaMode: quota.mode
                    }
                };
                sendPotluckError(res, error);
                return {
                    handled: true,
                    authorized: false,
                    error
                };
            }
        }

        // 认证成功，返回数据供后续使用
        logger.info(`[API Potluck Plugin] Authorized with key hash: ${hashSecret(apiKey)}`);
        res.setHeader?.('X-Potluck-Quota-Mode', quota.mode || 'local-only');
        return {
            handled: false,
            authorized: true,
            data: {
                potluckApiKey: apiKey,
                potluckKeyData: validation.keyData,
                potluckQuotaReservationId: quota.reservationId,
                potluckQuotaMode: quota.mode
            }
        };
    },

    /**
     * 钩子函数
     */
    hooks: {
        async onUnaryResponse({ requestId, nativeResponse, clientResponse, usageAttempt }) {
            if (!requestId) return;
            pendingUsage.set(requestId, mergeAttemptUsage(
                pendingUsage.get(requestId),
                extractUsage(nativeResponse, clientResponse), usageAttempt
            ));
        },

        async onStreamChunk({ requestId, nativeChunk, chunkToSend, usageAttempt }) {
            if (!requestId) return;
            pendingUsage.set(requestId, mergeAttemptUsage(
                pendingUsage.get(requestId),
                extractUsage(nativeChunk, chunkToSend), usageAttempt
            ));
        },

        /**
         * 内容生成后钩子 - 记录用量
         * @param {Object} hookContext - 钩子上下文，包含请求和模型信息
         */
        async onContentGenerated(hookContext) {
            const trackedRequestIds = getTrackedRequestIds(hookContext);
            hookContext = { ...hookContext, ...billedAttemptMetadata(pendingUsage.get(trackedRequestIds[0])) };

            const potluckApiKey = hookContext.potluckApiKey || resolveKeyIdByHash(hookContext.potluckKeyHash);
            if (potluckApiKey) {
                try {
                    const coordination = await getPotluckCoordination();
                    if (hookContext.potluckQuotaReservationId && coordination?.settlePotluckDailyQuota) {
                        await coordination.settlePotluckDailyQuota(hookContext.potluckQuotaReservationId);
                    } else {
                        releaseLocalQuota(hookContext.requestId || hookContext._monitorRequestId);
                    }
                    const usage = getPendingUsageForHookContext(hookContext);

                    // 传入提供商和模型信息，以及请求 ID 用于防重
                    await incrementUsage(
                        potluckApiKey,
                        hookContext.toProvider, 
                        usageBillingModel(hookContext),
                        usage,
                        trackedRequestIds[0] || null,
                        {
                            pricingProvider: pricingProvider(hookContext),
                            pricingTimestamp: hookContext.timestamp,
                            providerUuid: hookContext.providerUuid,
                            providerName: hookContext.providerName,
                            accountEmail: hookContext.accountEmail,
                            accountIdentity: hookContext.accountIdentity,
                            timestamp: new Date().toISOString(),
                            runtimeEventId: hookContext._runtimeEventId || null
                        }
                    );

                } catch (e) {
                    logger.error('[API Potluck Plugin] Failed to record usage:', e.message);
                    if (hookContext._runtimeEventId) throw e;
                }
            }

            for (const requestId of trackedRequestIds) {
                pendingUsage.delete(requestId);
            }
        },

        async onRequestCompleted(hookContext = {}) {
            const reservationId = hookContext.potluckQuotaReservationId;
            const requestId = hookContext.requestId || hookContext._monitorRequestId;
            const response = hookContext.response || {};
            const { successful, settle } = completionPolicy(response, Boolean(hookContext._runtimeEventId));
            try {
                const apiKey = hookContext.potluckApiKey || resolveKeyIdByHash(hookContext.potluckKeyHash);
                if (apiKey && hookContext._runtimeEventId) {
                    recordRequestRateEvent(apiKey, {
                        timestamp: hookContext.timestamp || new Date().toISOString(),
                        successful,
                        totalTokens: hookContext.usage?.totalTokens || hookContext.totalTokens || 0
                    }, hookContext._runtimeEventId || requestId || null);
                }
            } catch (error) {
                logger.warn(`[API Potluck] Failed to record request rate: ${error.message}`);
            }
            try {
                const coordination = await getPotluckCoordination();
                if (reservationId && coordination?.[settle ? 'settlePotluckDailyQuota' : 'releasePotluckDailyQuota']) {
                    await coordination[settle ? 'settlePotluckDailyQuota' : 'releasePotluckDailyQuota'](reservationId);
                } else if (!settle) {
                    releaseLocalQuota(requestId);
                }
            } catch (error) {
                quotaMetrics.finalizeErrors += 1;
                logger.warn(`[API Potluck] Failed to finalize quota reservation: ${error.message}`);
            } finally {
                // Failed unary requests do not emit onContentGenerated. Drop
                // only this completed request's observed attempt usage.
                for (const trackedRequestId of getTrackedRequestIds(hookContext)) pendingUsage.delete(trackedRequestId);
            }
        }

    },

    __setMonthlyUsdReaderForTest(reader) {
        monthlyUsdReaderOverride = typeof reader === 'function' ? reader : null;
    },

    getRuntimeMetrics() {
        return {
            ...quotaMetrics,
            localReservations: localQuotaReservations.size,
            pendingUsage: pendingUsage.size
        };
    },

    // 导出内部函数供外部使用（可选）
    exports: {
        createKey,
        listKeys,
        getKey,
        deleteKey,
        updateKeyLimit,
        resetKeyUsage,
        resetKeyTokenStats,
        toggleKey,
        updateKeyName,
        updateKeyRouting,
        updateKeyConcurrency,
        validateKey,
        incrementUsage,
        getStats,
        resetAllTokenStats,
        KEY_PREFIX,
        extractPotluckKey,
        isPotluckRequest,
        resolveKeyIdByHash
    }
};

export default apiPotluckPlugin;

// 也导出命名导出，方便直接引用
export {
    createKey,
    listKeys,
    getKey,
    deleteKey,
    updateKeyLimit,
    resetKeyUsage,
    resetKeyTokenStats,
    toggleKey,
    updateKeyName,
    updateKeyRouting,
    updateKeyConcurrency,
    validateKey,
    incrementUsage,
    getStats,
    resetAllTokenStats,
    KEY_PREFIX,
    extractPotluckKey,
    isPotluckRequest,
    resolveKeyIdByHash
};
