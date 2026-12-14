import { isCurrentOpenAIQuotaTrial } from './openai-quota-recovery.js';
import { DYNAMIC_OFFICIAL_CATALOG_ENABLED } from '../runtime/application-capabilities.js';
import requestContext from '../utils/context.js';
import { getExactTextRoutingPrice } from '../plugins/api-potluck/cost-estimator.js';
import { officialOpenAIConfig, officialModelDenied, effectiveOfficialConfig,
    officialCredentialFingerprint, officialRoutingAuthorization, fetchRawOfficialModels } from './openai-official-direct.js';

const TYPE = 'openaiResponses-custom';
const TOKEN = Symbol('mixed-official-catalog');
const capabilities = new WeakMap();
const catalogs = new Map();
const TTL = 5000, LIMIT = 128, CONCURRENCY = 4;
let inFlight = 0;
const native = provider => !provider.MODEL_PROVIDER || provider.MODEL_PROVIDER === TYPE;
const available = provider => provider && provider.isHealthy === true && provider.quotaAvailable !== false && !provider.isDisabled && !provider.isArchived
    && !provider.needsRefresh && !(Date.parse(provider.scheduledRecoveryTime) > Date.now());
const noDynamic = model => !/^gpt-/.test(model) || /(?:luna|spark|image|audio|realtime|transcrib|tts|embedding|search|tool)/.test(model)
    || /-ultrafast$/.test(model);
// Supplemental eligibility is limited to the original and the final text request.
// A nested tool result is not a text request merely because tools[] is absent.
export function catalogTextOnly(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
    for (const key of ['tools','functions','attachments','images']) {
        if (body[key] != null && (!Array.isArray(body[key]) || body[key].length)) return false;
    }
    if (body.tool_choice != null && !['none','auto'].includes(body.tool_choice)
        || body.function_call != null || body.audio != null || body.image != null || body.file != null
        || body.image_url != null || body.input_image != null
        || body.modalities != null && (!Array.isArray(body.modalities) || body.modalities.some(x=>x!=='text'))) return false;
    const isText = (value,depth = 0) => {
        if (depth > 5) return false;
        if (typeof value === 'string') return true;
        if (Array.isArray(value)) return value.every(item => isText(item,depth+1));
        if (!value || typeof value !== 'object' || value.tool_call_id || value.function_call != null
            || value.tool_calls?.length || value.image_url != null || value.input_image != null
            || value.image != null || value.audio != null || value.file_id != null || value.input_file != null
            || value.file != null || value.refusal != null) return false;
        if (value.role && !['user','assistant','system','developer'].includes(value.role)) return false;
        if (['input_text','output_text','text'].includes(value.type)) return typeof value.text === 'string' && value.content == null;
        return (!value.type || value.type === 'message') && value.content != null && isText(value.content,depth+1);
    };
    return [body.input,body.messages,body.instructions].every(value=>value == null || isText(value));
}
export function assertCatalogDeadline(bound = null) {
    const current = Number(requestContext.get('providerQueueDeadlineAt'));
    const stop = Math.min(current > 0 ? current : Infinity, bound > 0 ? bound : Infinity);
    if (Date.now() >= stop) throw Object.assign(new Error('Official catalog eligibility deadline exceeded'), {
        status: 429, statusCode: 429, code: 'QUEUE_WAIT_TIMEOUT', queueTimedOut: true, terminalProviderQueue: true,
        skipRetry: true, shouldSwitchCredential: false, skipErrorCount: true, origin: 'local_provider_policy'
    });
}
function changed() {
    return Object.assign(new Error('Mixed official routing authorization changed'), { status: 503, statusCode: 503,
        code: 'PROVIDER_POLICY_CHANGED', origin: 'local_provider_policy', shouldSwitchCredential: false, skipRetry: true, skipErrorCount: true });
}
async function catalog(config, beforeSend) {
    if (!DYNAMIC_OFFICIAL_CATALOG_ENABLED) return null;
    const key = officialCredentialFingerprint(TYPE, config);
    let entry = catalogs.get(key);
    if (entry && entry.expires <= Date.now() && !entry.pending) { catalogs.delete(key); entry = null; }
    if (!entry) {
        if (inFlight >= CONCURRENCY) return null;
        if (catalogs.size >= LIMIT) {
            const victim = [...catalogs].find(([, value]) => !value.pending);
            if (!victim) return null;
            catalogs.delete(victim[0]);
        }
        entry = { pending: true, expires: 0 };
        inFlight++;
        entry.promise = fetchRawOfficialModels(config, TYPE, null, beforeSend).then(models => new Set(models.map(item => item.id)))
            .catch(() => { catalogs.delete(key); return null; })
            .finally(() => { inFlight--; entry.pending = false; entry.expires = Date.now() + TTL; });
        catalogs.set(key, entry);
    }
    const models = await entry.promise;
    return models ? { models, expires: entry.expires, fingerprint: key } : null;
}

export async function prepareMixedCatalogCandidates(manager, config, model, tier) {
    if (!DYNAMIC_OFFICIAL_CATALOG_ENABLED) return {};
    const authorize = officialRoutingAuthorization(config);
    const price = getExactTextRoutingPrice(model, tier);
    if (!authorize || noDynamic(model) || !price || config.GPT_MIXED_ROUTING_ENABLED !== true) return {};
    if (!await authorize()) throw changed();
    const deadline = Math.min(Number(requestContext.get('providerQueueDeadlineAt')) || Infinity, Date.now() + TTL);
    assertCatalogDeadline(deadline);
    const state = { manager, config, model, tier, price, authorize, entries: new Map(), deadline };
    capabilities.set(requestContext.getStore(), state);
    const candidates = (manager.providerStatus[TYPE] || []).map(item => item.config)
        .filter(provider => available(provider) && native(provider))
        .map(provider => effectiveOfficialConfig(config, provider))
        .filter(provider => officialOpenAIConfig(TYPE, provider) && !officialModelDenied(provider, model)
            && (!provider.supportedModels?.includes(model) || model === 'gpt-6.3-astra-fast'));
    // Bound global in-flight work and memory; each chunk merges requests for the
    // same effective credential/transport instead of querying a display catalog.
    for (let offset = 0; offset < Math.min(candidates.length, LIMIT) && Date.now() < deadline; offset += CONCURRENCY) {
        await Promise.all(candidates.slice(offset, offset + CONCURRENCY).map(async candidate => {
            if (!await authorize()) throw changed();
            assertCatalogDeadline(deadline);
            const snapshot = await catalog(candidate, () => {
                const live = manager._findProvider(TYPE, candidate.uuid)?.config;
                assertCatalogDeadline(deadline);
                return authorize.current() && config.GPT_MIXED_ROUTING_ENABLED === true
                    && manager.globalConfig?.GPT_MIXED_ROUTING_ENABLED !== false
                    && available(live) && native(live) && !officialModelDenied(live, model)
                    && officialCredentialFingerprint(TYPE, effectiveOfficialConfig(manager.globalConfig || config, live))
                        === officialCredentialFingerprint(TYPE, candidate);
            });
            const live = manager._findProvider(TYPE, candidate.uuid)?.config;
            assertCatalogDeadline(deadline);
            if (!snapshot || !available(live) || !native(live) || !await authorize()) return;
            const effective = effectiveOfficialConfig(manager.globalConfig || config, live);
            if (snapshot.fingerprint !== officialCredentialFingerprint(TYPE, effective) || officialModelDenied(effective, model)
                || !snapshot.models.has(price.baseModel)) return;
            state.entries.set(candidate.uuid, snapshot);
        }));
    }
    assertCatalogDeadline(deadline);
    return { [TOKEN]: state };
}

export function allowsMixedCatalogModel(type, provider, model, options = {}) {
    if (!DYNAMIC_OFFICIAL_CATALOG_ENABLED) return false;
    const state = capabilities.get(requestContext.getStore());
    if (type !== TYPE || !state || state !== options[TOKEN] || state.model !== model || noDynamic(model)) return false;
    const entry = state.entries.get(provider?.uuid);
    if (!entry || entry.expires <= Date.now() || !available(provider) || !native(provider)) return false;
    const current = effectiveOfficialConfig(state.manager.globalConfig || state.config, provider);
    return !officialModelDenied(current, model) && officialOpenAIConfig(TYPE, current)
        && entry.fingerprint === officialCredentialFingerprint(TYPE, current)
        && Boolean(getExactTextRoutingPrice(model, state.tier));
}

export function mixedCatalogSelection(type, provider, model, options) {
    if (!allowsMixedCatalogModel(type, provider, model, options)) return null;
    const state = capabilities.get(requestContext.getStore());
    return { ...state.entries.get(provider.uuid), authorize: state.authorize, deadline: state.deadline, tier: state.tier,
        baseModel: state.price.baseModel, priceModel: model };
}

// Called after every asynchronous gate, including quota claims and transport
// preparation, immediately before each native adapter send/retry.
export async function validateMixedCatalogSend(state, adapterConfig, body, client, endpoint, wire, quotaTicket = null) {
    const selected = state.catalog;
    if (!selected) return false;
    if (!DYNAMIC_OFFICIAL_CATALOG_ENABLED) throw changed();
    const verify = () => {
        assertCatalogDeadline(selected.deadline);
        if (wire.signal?.aborted || !catalogTextOnly(body) || wire.data && !catalogTextOnly(wire.data)) return false;
        const live = state.manager._findProvider(TYPE, state.selection.uuid)?.config;
        const effective = live && effectiveOfficialConfig(state.manager.globalConfig || state.config, live);
        const actual = adapterConfig && effectiveOfficialConfig({}, adapterConfig);
        return selected.expires > Date.now() && (available(live) || isCurrentOpenAIQuotaTrial(quotaTicket, state.manager, state.selection.uuid) && !live.isDisabled && !live.isArchived && !live.needsRefresh) && native(live) && !officialModelDenied(effective, state.selection.model)
            && officialOpenAIConfig(TYPE, effective) && officialCredentialFingerprint(TYPE, effective) === selected.fingerprint
            && actual && officialCredentialFingerprint(TYPE, actual) === selected.fingerprint
            && getExactTextRoutingPrice(state.selection.model, selected.tier)
            && ['/responses', '/chat/completions'].includes(endpoint) && wire.url === endpoint
            && !wire.auth && !wire.params && (wire.baseURL === undefined || officialOpenAIConfig(TYPE, { ...actual, OPENAI_BASE_URL: wire.baseURL }))
            && officialOpenAIConfig(TYPE, { ...actual, OPENAI_BASE_URL: client.defaults.baseURL })
            && client.defaults.headers?.Authorization === `Bearer ${adapterConfig.OPENAI_API_KEY}`
            && (wire.headers?.Authorization === undefined || wire.headers.Authorization === `Bearer ${adapterConfig.OPENAI_API_KEY}`)
            && body.model === selected.baseModel
            && (!/-fast$/.test(state.selection.model) || body.service_tier === 'priority')
            && (!['priority', 'fast'].includes(selected.tier) || body.service_tier === 'priority');
    };
    if (!verify() || !await selected.authorize() || !verify()) throw changed();
    wire.maxRedirects = 0;
    return verify;
}
