import { getExactTextRoutingPrice } from '../plugins/api-potluck/cost-estimator.js';
import crypto from 'node:crypto';
import requestContext from './context.js';

const ATTEMPTS_KEY = '_requestAuditAttempts';
// Keep elapsed time independent of wall-clock corrections and off the wire.
const attemptStartTimes = new WeakMap();

export function beginRequestAttempt(requestBody = {}, fields = {}) {
    if (!requestBody || typeof requestBody !== 'object') return null;
    if (!Array.isArray(requestBody[ATTEMPTS_KEY])) {
        Object.defineProperty(requestBody, ATTEMPTS_KEY, { value: [], writable: true, enumerable: false });
    }
    const attempt = {
        attemptId: crypto.randomUUID(),
        startedAt: new Date().toISOString(),
        status: 'started',
        ...fields
    };
    if (!Object.hasOwn(fields, 'startedAt')) attemptStartTimes.set(attempt, performance.now());
    if (attempt.providerType === 'openai-codex-oauth' && !Object.hasOwn(fields, 'qualityGeneration')) {
        const generation = requestContext.get('providerRuntimeBindings')?.get(`openai-codex-oauth/${attempt.providerUuid}`);
        if (generation) attempt.qualityGeneration = generation;
    }
    requestBody[ATTEMPTS_KEY].push(attempt);
    const auditLifecycle = requestContext.get('requestAudit');
    if (auditLifecycle && typeof auditLifecycle === 'object') {
        auditLifecycle.attempts ||= [];
        auditLifecycle.attempts.push(attempt);
    }
    try { requestContext.get('lunaRetryObserver')?.('begin', attempt); } catch { /* Advisory observer. */ }
    return attempt;
}

export function finishRequestAttempt(attempt, fields = {}) {
    if (!attempt) return null;
    const completedAt = new Date().toISOString();
    const started = attemptStartTimes.get(attempt);
    // An externally supplied or restored start time has no local clock origin.
    const durationMs = Math.max(0, started === undefined
        ? Date.parse(completedAt) - Date.parse(attempt.startedAt)
        : Math.round(performance.now() - started));
    Object.assign(attempt, { completedAt, durationMs, ...fields });
    try { requestContext.get('lunaRetryObserver')?.('finish', attempt); } catch { /* Advisory observer. */ }
    return attempt;
}

export function getRequestAttempts(requestBody = {}) {
    return Array.isArray(requestBody?.[ATTEMPTS_KEY]) ? requestBody[ATTEMPTS_KEY] : [];
}

export function tieredCodexBillingModel(outboundModel, tier, exactOfficialCatalog = false) {
    if (exactOfficialCatalog && ['default', 'auto', 'priority', 'fast', 'ultrafast'].includes(tier)) {
        return getExactTextRoutingPrice(outboundModel, tier)?.billingModel || null;
    }
    if (!/^gpt-6\.(?:2-(?:astra|sol)|3-astra)$/.test(outboundModel)) return null;
    if (tier === 'ultrafast') return `${outboundModel}-ultrafast`;
    return ['priority', 'fast'].includes(tier) ? `${outboundModel}-fast` : outboundModel;
}

export function getSuccessfulOutboundModel(requestBody = {}, { requireOverride = false } = {}) {
    const attempt = [...getRequestAttempts(requestBody)]
        .reverse()
        .find(item => item.status === 'success' && (!requireOverride || item.modelOverrideApplied === true));
    return attempt?.upstreamResponseModel || attempt?.outboundModel || null;
}
