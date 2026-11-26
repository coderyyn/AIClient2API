import { randomUUID } from 'node:crypto';
import requestContext from '../utils/context.js';
import { getNextQuotaResetTime } from '../utils/quota-reset-time.js';

export const OPENAI_QUOTA_PROVIDER = 'openaiResponses-custom';
export const QUOTA_RETRY_MS = 24 * 60 * 60 * 1000;
export const QUOTA_EXHAUSTED_CODES = new Set(['insufficient_quota', 'credit_balance_exhausted', 'usage_limit_reached']);

export function isOpenAIQuotaRecoveryPending(providerType, config) {
    return providerType === OPENAI_QUOTA_PROVIDER && Boolean(config?.openaiQuotaRecovery)
        && config.openaiQuotaRecovery.phase !== 'normal';
}

export function createQuotaWait(config, now = Date.now(), retry = false) {
    const recoveryAt = retry ? now + QUOTA_RETRY_MS
        : getNextQuotaResetTime(config.quotaResetDay, config.quotaResetTimezone, now);
    return { phase: recoveryAt === null ? 'blocked' : 'waiting', version: randomUUID(),
        updatedAt: new Date(now).toISOString(), recoveryAt, reason: 'quota_exhausted' };
}

function unavailable() {
    return Object.assign(new Error('OpenAI quota recovery is waiting for its next business attempt'), {
        status: 429, statusCode: 429, code: 'OPENAI_QUOTA_RECOVERY_WAIT',
        origin: 'local_provider_policy', shouldSwitchCredential: true, skipErrorCount: true,
        retryAfterMs: 1000
    });
}

// Redis stores a revisioned tombstone after recovery, so a stale config cannot
// reintroduce the old cooldown. Standalone mode uses the canonical pool object.
async function snapshot(manager, config) {
    if (!manager.coordination) return config.openaiQuotaRecovery || null;
    let state = await manager.coordination.getOpenAIQuotaState(config.uuid);
    if (!state && config.openaiQuotaRecovery) {
        await manager.coordination.compareOpenAIQuotaState(config.uuid, null, config.openaiQuotaRecovery);
        state = await manager.coordination.getOpenAIQuotaState(config.uuid);
    }
    return state;
}

function mirror(manager, config, state) {
    if (!state) return;
    if (Number(state.revision || 0) < Number(config.openaiQuotaRecovery?.revision || 0)) return;
    config.openaiQuotaRecovery = state;
    config.lastHealthStateTime = state.updatedAt;
    const waiting = state.phase !== 'normal';
    config.isHealthy = !waiting || (state.phase === 'waiting' && state.recoveryAt !== null && state.recoveryAt <= Date.now());
    config.scheduledRecoveryTime = waiting && state.recoveryAt !== null ? new Date(state.recoveryAt).toISOString() : null;
    if (waiting) {
        config.lastErrorTime = state.updatedAt;
        config.lastErrorMessage = state.reason === 'quota_exhausted'
            ? 'OpenAI quota exhausted; waiting for a scheduled business attempt'
            : 'OpenAI quota recovery attempt did not succeed';
    } else {
        config.errorCount = 0;
        config.lastErrorTime = null;
        config.lastErrorMessage = null;
        config.lastSuccessTime = state.updatedAt;
    }
    manager._debouncedSave?.(OPENAI_QUOTA_PROVIDER);
}

async function compare(manager, config, expected, state) {
    state.revision = Number(expected?.revision || 0) + 1;
    const changed = manager.coordination
        ? await manager.coordination.compareOpenAIQuotaState(config.uuid, expected?.version || null, state)
        : (config.openaiQuotaRecovery?.version || null) === (expected?.version || null);
    if (changed) mirror(manager, config, state);
    else mirror(manager, config, await snapshot(manager, config));
    return changed;
}

export async function beginOpenAIQuotaAttempt(uuid, manager) {
    if (!uuid) return null;
    manager ||= requestContext.get('gptMixedState')?.manager;
    if (!manager) {
        const services = await import('./service-manager.js');
        manager = services.getProviderPoolManager();
    }
    const config = manager?._findProvider?.(OPENAI_QUOTA_PROVIDER, uuid)?.config
        || manager?.providerStatus?.[OPENAI_QUOTA_PROVIDER]?.find(item => item.config?.uuid === uuid)?.config;
    if (!config) return null;
    if (config.isDisabled || config.isArchived) throw unavailable();
    const state = await snapshot(manager, config);
    const ticket = { manager, config, state, trial: false, settled: false };
    if (!state || state.phase === 'normal') return ticket;
    const now = Date.now();
    if (state.phase === 'blocked' || state.recoveryAt === null || state.recoveryAt > now) throw unavailable();
    // Health checks and model discovery must not consume the business attempt.
    if (!requestContext.get('providerLeaseScope')?.keyRef) throw unavailable();
    const attempts = requestContext.get('openaiQuotaAttempted') || new Set();
    if (attempts.has(uuid)) throw unavailable();
    const claimed = { phase: 'attempting', version: randomUUID(), updatedAt: new Date(now).toISOString(),
        recoveryAt: now + QUOTA_RETRY_MS, reason: 'business_attempt' };
    if (!await compare(manager, config, state, claimed)) throw unavailable();
    attempts.add(uuid);
    requestContext.set('openaiQuotaAttempted', attempts);
    ticket.state = claimed;
    ticket.trial = true;
    if (requestContext.get('runtimeRequest')) {
        const tickets = requestContext.get('openaiQuotaTickets') || [];
        tickets.push(ticket);
        requestContext.set('openaiQuotaTickets', tickets);
        ticket.deferBusinessCompletion = true;
    }
    return ticket;
}

export async function finishOpenAIQuotaAttempt(ticket, error = null) {
    if (!ticket || ticket.settled) return;
    if (!error && ticket.deferBusinessCompletion && !ticket.businessCompleted) {
        ticket.upstreamCompleted = true;
        return;
    }
    ticket.settled = true;
    const { manager, config, state, trial } = ticket;
    const detail = error?._safeUpstreamErrorDiagnostic || error?.response?.data?.error || {};
    const exhausted = QUOTA_EXHAUSTED_CODES.has(String(detail.code || detail.type || error?.code || '').toLowerCase())
        || detail.type === 'insufficient_quota';
    if (!trial && !exhausted) return;
    const now = Date.now();
    let next;
    if (!error) {
        next = { phase: 'normal', version: randomUUID(), updatedAt: new Date(now).toISOString(), recoveryAt: null };
    } else {
        next = createQuotaWait(config, now, trial);
        const status = Number(error.response?.status || error.status || error.statusCode);
        if (status === 401 || status === 403) {
            next.phase = 'blocked';
            next.recoveryAt = null;
            next.reason = 'credential_rejected';
        } else if (!exhausted) next.reason = 'attempt_unconfirmed';
        error.openaiQuotaHandled = true;
        error.credentialMarkedUnhealthy = true;
        error.skipErrorCount = true;
        error.shouldSwitchCredential ??= true;
    }
    await compare(manager, config, state, next);
}

// A manual generation probe may confirm recovery before the scheduled business retry.
export async function probeOpenAIKey(manager, config, adapter) {
    const previous = await snapshot(manager, config);
    const identity = [config.OPENAI_API_KEY, config.OPENAI_BASE_URL, config.lastHealthStateTime];
    const stillCurrent = () => {
        const live = manager._findProvider(OPENAI_QUOTA_PROVIDER, config.uuid)?.config;
        return live === config && !live.isDisabled && !live.isArchived &&
            identity[0] === live.OPENAI_API_KEY && identity[1] === live.OPENAI_BASE_URL &&
            identity[2] === live.lastHealthStateTime;
    };
    let model;
    try {
        const { getModelPricing } = await import('../plugins/api-potluck/cost-estimator.js');
        const catalog = await adapter.listModels();
        const candidates = (catalog?.data || []).map(entry => entry.id)
            .filter(id => typeof id === 'string' && /^gpt-/.test(id) && !/image|audio|realtime|transcrib|tts/.test(id))
            .map(id => ({ id, price: getModelPricing(id) }))
            .filter(({ price }) => price?.provider === 'openai' && Number.isFinite(price.input) && Number.isFinite(price.output));
        // Estimate the fixed short prompt and a 512-token budget, which leaves room
        // for default reasoning tokens before the visible reply.
        const cost = price => 4 * price.input + 512 * price.output;
        candidates.sort((a, b) => cost(a.price) - cost(b.price) || a.id.localeCompare(b.id));
        model = candidates[0]?.id;
        if (!model) return { success: false, error: '没有可用于探测的已知价格文本模型' };
        if (!stillCurrent()) return { success: false, error: '凭据状态已变化' };
        await adapter.probeTextGeneration(model);
    } catch (err) {
        const detail = err.response?.data?.error || {};
        const status = err.response?.status || err.status;
        const exhausted = QUOTA_EXHAUSTED_CODES.has(detail.code) || QUOTA_EXHAUSTED_CODES.has(detail.type);
        if (stillCurrent() && exhausted) {
            await compare(manager, config, previous, createQuotaWait(config));
        } else if (stillCurrent() && status === 401) {
            const blocked = { ...createQuotaWait(config), phase: 'blocked', recoveryAt: null, reason: 'credential_rejected' };
            await compare(manager, config, previous, blocked);
        }
        const error = exhausted ? '额度已耗尽' : status === 429 ? '临时限流' :
            status === 401 ? '凭据认证失败' : status === 403 ? '上游拒绝访问' : '未取得有效生成结果';
        return { success: false, model, error };
    }
    const recovered = stillCurrent() && await compare(manager, config, previous, {
        phase: 'normal', version: randomUUID(), updatedAt: new Date().toISOString(), recoveryAt: null
    });
    if (!recovered) return { success: false, model, error: '凭据状态已变化' };
    manager.markProviderHealthCheckSucceeded(OPENAI_QUOTA_PROVIDER, config, model);
    return { success: true, model };
}

export async function completeOpenAIQuotaBusiness(store, response, errorClass) {
    for (const ticket of store.openaiQuotaTickets || []) {
        ticket.businessCompleted = true;
        const successful = ticket.upstreamCompleted && response.httpStatus >= 200 && response.httpStatus < 300
            && !response.clientAborted && !errorClass && !store.requestAudit?.terminal?.failure;
        await finishOpenAIQuotaAttempt(ticket, successful ? null : new Error('Business request did not complete successfully'));
    }
}
