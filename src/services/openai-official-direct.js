import { createHash } from 'node:crypto';
import axios from 'axios';
import { resolveProxyPoolEntry, proxyRouteHash } from '../utils/proxy-pool-store.js';
import deepmerge from '../vendor/deepmerge/index.js';
import requestContext from '../utils/context.js';
import { resolveKeyRoutingAssignment } from './codex-key-routing.js';
export const OFFICIAL_DIRECT_NO_OUTPUT_FAILURE = Symbol('official-direct-no-output-failure');
const TYPES = new Set(['openaiResponses-custom', 'openai-custom']);
// Neither JSON fields nor retry options can manufacture this capability.
const grants = new WeakMap();
const mixedOutputProgress = new WeakMap();
const SELECTION = Symbol('official-direct-selection');
const BYPASS_UUIDS = Symbol('official-direct-bypass-uuids');
const catalogs = new Map();
const CATALOG_TTL = 5000;
const CATALOG_LIMIT = 128;
const digest = value => createHash('sha256').update(String(value)).digest('hex');
const grant = () => grants.get(requestContext.getStore());
const baseModel = model => model === 'gpt-6.3-astra-fast' ? 'gpt-6.3-astra' : model;
const BOUND_FIELDS = ['uuid', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'supportedModels', 'notSupportedModels',
  'PROXY_ID', 'PROXY_POOLS_FILE_PATH', 'PROXY_URL', 'PROXY_ENABLED_PROVIDERS', 'TLS_SIDECAR_ENABLED', 'TLS_SIDECAR_ENABLED_PROVIDERS',
  'TLS_SIDECAR_PROXY_URL', 'ipNodeProxy', 'USE_SYSTEM_PROXY_OPENAI', '_runtimeGeneration'];
const EFFECTIVE_FIELDS = [...BOUND_FIELDS, 'isHealthy', 'isDisabled', 'isArchived', 'needsRefresh',
  'scheduledRecoveryTime', 'quotaAvailable', 'openaiQuotaRecovery'];
const project = config => ({ ...Object.fromEntries(EFFECTIVE_FIELDS.filter(key => Object.hasOwn(config || {}, key)).map(key => [key, config[key]])),
  ...(config?._runtimeState?.generation ? { _runtimeGeneration: config._runtimeState.generation } : {}) });
const effective = (config, candidate) => deepmerge(project(config), project(candidate));
const nativeCandidate = (type, candidate) => !candidate?.MODEL_PROVIDER || candidate.MODEL_PROVIDER === type;
const supportedModels = config => Array.isArray(config?.supportedModels) ? config.supportedModels.filter(id => typeof id === 'string').map(id => id.trim()).filter(Boolean) : [];
export function officialOpenAIConfig(type, config = {}) {
  if (!TYPES.has(type) || typeof config.OPENAI_API_KEY !== 'string' || !config.OPENAI_API_KEY.trim()) return false;
  // Responses really defaults to this endpoint; Chat has no such default.
  const url = type === 'openaiResponses-custom' ? config.OPENAI_BASE_URL || 'https://api.openai.com/v1' : config.OPENAI_BASE_URL;
  // Check the original spelling too: URL normalization hides ports and dot paths.
  if (typeof url !== 'string') return false;
  const canonical = /^(https:\/\/api\.openai\.com(?::443)?)(\/v1\/?)$/i.exec(url);
  return Boolean(canonical && ['/v1', '/v1/'].includes(canonical[2]));
}
export function officialModelDenied(config, model) {
  return Array.isArray(config?.notSupportedModels) && config.notSupportedModels.some(id => id === model || id === String(model || '').replace(/-(?:fast|ultrafast)$/i, ''));
}
function healthy(config) {
  return config?.isHealthy === true && !config.isDisabled && !config.isArchived && !config.needsRefresh && !(Date.parse(config.scheduledRecoveryTime) > Date.now()) && config.quotaAvailable !== false && (!config.openaiQuotaRecovery || config.openaiQuotaRecovery.phase === 'normal');
}
function fingerprint(type, config) {
  config = project(config);
  let route = null;
  if (config.PROXY_ID) {
    try { const entry = resolveProxyPoolEntry(config); route = entry ? proxyRouteHash(entry) : 'missing'; }
    catch { throw policyChanged(); }
  }
  const binding = requestContext.get('ipNodeProxy') || config.ipNodeProxy;
  let assigned = null;
  try { if (typeof binding?.getProxyUrl === 'function') assigned = digest(binding.getProxyUrl(type, config.uuid) || ''); }
  catch { throw policyChanged(); }
  return digest(JSON.stringify([type, ...BOUND_FIELDS.map(key => config[key]), route, assigned]));
}
function authorizationStillBound(state) {
  return state.config.potluckKeyData?.id === state.callerKeyId && state.config.potluckKeyData?.enabled === true && resolveKeyRoutingAssignment(state.config.potluckKeyData).routingMode === 'pool' && digest(state.config.potluckApiKey) === state.caller;
}
function policyChanged() {
  return Object.assign(new Error('Official OpenAI route is no longer available'), {
    status: 503,
    statusCode: 503,
    code: 'OFFICIAL_OPENAI_ROUTE_CHANGED',
    origin: 'local_provider_policy',
    skipRetry: true,
    shouldSwitchCredential: false,
    skipErrorCount: true
  });
}
export function captureOfficialDirectEntry(config, source, checkAuthorization) {
  const store = requestContext.getStore();
  grants.delete(store);
  mixedOutputProgress.delete(store);
  if (!config.potluckApiKey || !config.potluckKeyData?.id || config.potluckKeyData.enabled !== true || resolveKeyRoutingAssignment(config.potluckKeyData).routingMode !== 'pool' || typeof checkAuthorization !== 'function') return;
  grants.set(store, {
    config,
    source: {
      ...source
    },
    initialProvider: config.MODEL_PROVIDER,
    caller: digest(config.potluckApiKey),
    callerKeyId: config.potluckKeyData.id,
    checkAuthorization,
    prepared: false,
    selectionAttempted: false,
    selection: null
  });
}
export function prepareOfficialDirectRequest(config, model, path, isImage = false, manager = null) {
  const state = grant();
  if (!state || state.prepared) return;
  state.prepared = true;
  if (!authorizationStillBound(state) || path !== state.source.normalizedPath || isImage || !['/v1/responses', '/v1/chat/completions'].includes(path)) return;
  const colon = String(model || '').indexOf(':');
  const first = colon > 0 ? model.slice(0, colon) : null;
  const prefix = TYPES.has(first) && (config.providerPools?.[first] || manager?.providerStatus?.[first]) ? first : null;
  const {
    header,
    path: pathProvider
  } = state.source;
  const explicit = [header, pathProvider, prefix].filter(Boolean);
  const type = explicit[0];
  if (!TYPES.has(type) || explicit.some(value => value !== type) || config.MODEL_PROVIDER !== state.initialProvider || (header || pathProvider) && config.MODEL_PROVIDER !== type) return;
  const name = prefix ? model.slice(colon + 1) : model;
  if (typeof name !== 'string' || !name || /\s/.test(name) || /^gpt-image/i.test(name)) return;
  state.type = type;
  state.model = name;
  if (!state.checkAuthorization()) throw policyChanged();
}
export function revokeOfficialDirectRequest() {
  const state = grant();
  if (state) {
    state.type = null;
    state.model = null;
  }
}
export function withoutOfficialDirectSelection(options) {
  const result = {
    ...options
  };
  delete result[SELECTION];
  delete result[BYPASS_UUIDS];
  return result;
}
export function assertOfficialDirectReselection() {
  if (grant()?.selection) throw policyChanged();
}
export function officialDirectSelectionOptions(config, type, model) {
  const state = grant();
  assertOfficialDirectReselection();
  if (!state || state.config !== config || state.type !== type || state.model !== model || state.selectionAttempted) return {};
  state.selectionAttempted = true;
  return {
    [SELECTION]: state
  };
}
export function deniesOfficialDirectModel(type, candidate, model, globalConfig = {}) {
  const state = grant();
  return state?.type === type && officialOpenAIConfig(type, effective(state.config, candidate)) && officialModelDenied(effective(state.config, candidate), model);
}
function eligibleOfficialCandidate(state, type, candidate, model) {
  const merged = effective(state.config, candidate);
  return nativeCandidate(type, candidate) && officialOpenAIConfig(type, merged)
    && healthy(merged) && !officialModelDenied(merged, model);
}
export function allowsOfficialDirectModel(type, candidate, model, options = {}, globalConfig = {}) {
  const state = grant();
  if (!state || !authorizationStillBound(state) || options[SELECTION] !== state || state.selection
      || state.type !== type || state.model !== model || options[BYPASS_UUIDS] !== state.candidateFingerprints) return false;
  const initialFingerprint = state.candidateFingerprints?.get(candidate.uuid);
  return Boolean(initialFingerprint && eligibleOfficialCandidate(state, type, candidate, model)
    && initialFingerprint === fingerprint(type, effective(state.config, candidate)));
}

// Run the normal selector (and its local/Redis capacity and lease checks), but
// open only the original primary type. No mixed or model fallback sees the token.
export function officialDirectAttemptOptions(manager, type, model, options) {
  const state = grant();
  if (!state || !authorizationStillBound(state) || options[SELECTION] !== state || state.selection || state.type !== type || state.model !== model) return null;
  const allowed = (manager.providerStatus[type] || []).filter(p => eligibleOfficialCandidate(state, type, p.config, model) && supportedModels(p.config).length > 0 && !supportedModels(p.config).includes(model));
  if (!allowed.length) return null;
  // Preserve the scheduler across all primary credentials. Only canonical
  // official credentials gain eligibility; compatible keys keep their lists.
  state.candidateFingerprints = new Map(allowed.map(p => [p.config.uuid, fingerprint(type, effective(state.config, p.config))]));
  return { ...options, disableProviderFallback: true, [BYPASS_UUIDS]: state.candidateFingerprints };
}
export function isOfficialDirectBypassSelection(options, uuid) {
  return options[BYPASS_UUIDS]?.has(uuid) === true;
}
export function officialDirectSelectionFingerprint(options, uuid) {
  return options[BYPASS_UUIDS]?.get(uuid);
}
export function bindOfficialDirectSelection(manager, type, model, selected, options, serviceConfig, required = false, expectedFingerprint = null) {
  const state = grant();
  if (!required) return false;
  if (!state || !expectedFingerprint || state.candidateFingerprints?.get(selected.uuid) !== expectedFingerprint
      || expectedFingerprint !== fingerprint(type, serviceConfig)) throw policyChanged();
  if (options[SELECTION] !== state || !authorizationStillBound(state) || !eligibleOfficialCandidate(state, type, selected, model) || !supportedModels(selected).length || supportedModels(selected).includes(model)) {
    throw policyChanged();
  }
  if (!officialOpenAIConfig(type, serviceConfig)) throw policyChanged();
  state.selection = {
    manager,
    type,
    model,
    uuid: selected.uuid,
    fingerprint: fingerprint(type, serviceConfig),
    sent: false
  };
  return true;
}
export function assertOfficialDirectAdapter(service, type, config) {
  const state = grant();
  if (!state?.selection) return;
  const native = type === 'openaiResponses-custom' ? service?.openAIResponsesApiService : service?.openAIApiService;
  if (!native || native.config?.MODEL_PROVIDER !== type || native.apiKey !== config.OPENAI_API_KEY
      || !officialOpenAIConfig(type, { ...project(config), OPENAI_BASE_URL: native.baseUrl })) throw policyChanged();
}
export function stopOfficialDirectRetry(error, diagnostic = null) {
  const mixed = mixedOutputProgress.get(requestContext.getStore());
  if (mixed) mixed.failed = true;
  if (!grant()?.selection) return false;
  grant().selection.failed = true;
  error.skipRetry = true;
  error.shouldSwitchCredential = false;
  if ((diagnostic?.code || error.response?.data?.error?.code) === 'model_not_found' && Number(error.response?.status) === 404) error.skipErrorCount = true;
  return true;
}
// Trusted native output only; no body/underscore field can claim billable progress.
export function observeOfficialDirectOutput(value) {
  const selection = grant()?.selection || mixedOutputProgress.get(requestContext.getStore());
  if (!selection || !value || selection.outputObserved) return;
  const nonempty = item => typeof item === 'string' ? item.length > 0 : Array.isArray(item) && item.length > 0;
  const response = value.response || value;
  const tool = item => item && /(?:function_call|tool_call|web_search_call|computer_call|code_interpreter_call|file_search_call|mcp_call|image_generation_call)/.test(item.type || '');
  const content = item => item && (nonempty(item.text) || nonempty(item.refusal)
    || nonempty(item.tool_calls) || Boolean(item.function_call) || tool(item)
    || (Array.isArray(item.content) ? item.content.some(content) : nonempty(item.content)));
  selection.outputObserved = Boolean(
    (value.type === 'response.output_text.delta' || value.type === 'response.refusal.delta') && nonempty(value.delta)
    || tool(value.item) || (Array.isArray(response.output) && response.output.some(content))
    || response.choices?.some(choice => content(choice.delta) || content(choice.message))
    || Object.values(response.usage || {}).some(amount => typeof amount === 'number' && amount > 0));
}
export function officialDirectFailureWithoutOutput(store = requestContext.getStore()) {
  const selection = grants.get(store)?.selection || mixedOutputProgress.get(store);
  return Boolean(selection?.failed && !selection.outputObserved);
}

export async function validateOfficialDirectSend(config, body, axiosInstance, endpoint, wire = {}) {
  const state = grant();
  const selected = state?.selection;
  if (!selected) return false;
  const current = selected.manager._findProvider(selected.type, selected.uuid)?.config;
  const live = current && effective(selected.manager.globalConfig, current);
  if (selected.sent || config.MODEL_PROVIDER !== selected.type || config.uuid !== selected.uuid || body.model !== baseModel(selected.model) || !['/responses', '/chat/completions'].includes(endpoint) || wire.baseURL !== undefined && !officialOpenAIConfig(selected.type, {
    ...project(config),
    OPENAI_BASE_URL: wire.baseURL
  }) || wire.url !== undefined && wire.url !== endpoint || wire.auth || wire.params || wire.headers?.Authorization !== undefined && wire.headers.Authorization !== `Bearer ${config.OPENAI_API_KEY}` || !nativeCandidate(selected.type, current) || !healthy(live) || !officialOpenAIConfig(selected.type, live) || officialModelDenied(live, selected.model) || fingerprint(selected.type, live) !== selected.fingerprint || fingerprint(selected.type, config) !== selected.fingerprint || !officialOpenAIConfig(selected.type, {
    ...project(config),
    OPENAI_BASE_URL: axiosInstance.defaults.baseURL
  }) || axiosInstance.defaults.headers?.Authorization !== `Bearer ${config.OPENAI_API_KEY}` || !authorizationStillBound(state) || !(await state.checkAuthorization())) throw policyChanged();
  // Authorization may be asynchronous. Re-read after it, then claim atomically
  // with no await between the final policy check and the native send.
  const finalCurrent = selected.manager._findProvider(selected.type, selected.uuid)?.config;
  const finalLive = finalCurrent && effective(selected.manager.globalConfig, finalCurrent);
  if (selected.sent || !authorizationStillBound(state) || !nativeCandidate(selected.type, finalCurrent) || !healthy(finalLive) || fingerprint(selected.type, finalLive) !== selected.fingerprint) throw policyChanged();
  selected.sent = true;
  return true;
}
async function catalogTransport(config, type) {
  try {
    const { getRequiredProxyConfigForProvider, getProxyConfigForProvider, isProxyEnabledForProvider, isTLSSidecarEnabledForProvider } = await import('../utils/proxy-utils.js');
    // This client cannot honor sidecar routing without rewriting the target.
    if (isTLSSidecarEnabledForProvider(config, type)) throw policyChanged();
    const binding = requestContext.get('ipNodeProxy') || config.ipNodeProxy;
    // The ordinary resolver catches binding failures. A catalog must fail closed.
    if (typeof binding?.getProxyUrl === 'function') binding.getProxyUrl(type, config.uuid);
    getRequiredProxyConfigForProvider(config, type);
    const proxy = getProxyConfigForProvider(config, type);
    if (isProxyEnabledForProvider(config, type) && !proxy) throw policyChanged();
    return { proxy: false, ...(proxy ? { httpAgent: proxy.httpAgent, httpsAgent: proxy.httpsAgent } : {}) };
  } catch {
    throw policyChanged();
  }
}

export async function getOfficialDirectModelList(config, manager) {
  const state = grant();
  if (!state || state.config !== config || !manager || state.source.normalizedPath !== '/v1/models') return null;
  const explicit = [state.source.header, state.source.path].filter(Boolean);
  const type = explicit[0];
  if (!TYPES.has(type) || explicit.some(value => value !== type) || config.MODEL_PROVIDER !== type || state.initialProvider !== type) return null;
  if (!authorizationStillBound(state) || !await state.checkAuthorization()) throw policyChanged();
  const entries = (manager.providerStatus[type] || []).filter(p => healthy(p.config));
  const official = entries.filter(p => nativeCandidate(type, p.config) && officialOpenAIConfig(type, effective(config, p.config)));
  if (!official.length) return null;
  const candidateFingerprints = new Map(official.map(p => [p.config.uuid, fingerprint(type, effective(config, p.config))]));
  // Selection has no model and does not consume quota/usage. Keep its scheduler.
  const picked = await manager.selectProvider(type, null, {
    skipUsageCount: true,
    allowedProviderUuids: official.map(p => p.config.uuid)
  });
  if (!picked) throw policyChanged();
  const merged = effective(config, picked);
  const selectedFingerprint = candidateFingerprints.get(picked.uuid);
  const authorization = await state.checkAuthorization();
  const beforeSend = manager._findProvider(type, picked.uuid)?.config;
  if (!authorization || !authorizationStillBound(state) || !nativeCandidate(type, picked)
      || !selectedFingerprint || fingerprint(type, merged) !== selectedFingerprint || !healthy(merged) || !officialOpenAIConfig(type, merged) || !nativeCandidate(type, beforeSend) || !healthy(beforeSend) || fingerprint(type, effective(manager.globalConfig, beforeSend)) !== selectedFingerprint) {
    throw policyChanged();
  }
  const transport = await catalogTransport(merged, type);
  const transportAuthorized = await state.checkAuthorization();
  const transportCurrent = manager._findProvider(type, picked.uuid)?.config;
  if (!transportAuthorized || !authorizationStillBound(state) || !nativeCandidate(type, transportCurrent) || !healthy(transportCurrent)
      || fingerprint(type, effective(manager.globalConfig, transportCurrent)) !== selectedFingerprint) throw policyChanged();
  const key = digest(JSON.stringify([state.caller, selectedFingerprint, manager.providerConfigRevision || '', config.potluckKeyData.configSyncEpoch, config.potluckKeyData.configSyncRevision]));
  let entry = catalogs.get(key);
  if (entry && !entry.pending && entry.expires <= Date.now()) {
    catalogs.delete(key);
    entry = null;
  }
  if (!entry) {
    if (catalogs.size >= CATALOG_LIMIT) {
      const expired = [...catalogs].find(([, value]) => !value.pending);
      if (!expired) throw policyChanged();
      catalogs.delete(expired[0]);
    }
    entry = {
      expires: Date.now() + CATALOG_TTL,
      pending: true
    };
    // Dedicated client: no adapter retry, shared mutable response, redirect,
    // sidecar rewrite or raw upstream error crosses this boundary.
    entry.promise = fetchRawOfficialModels(merged, type, transport).catch(() => {
      catalogs.delete(key);
      throw Object.assign(new Error('Official OpenAI model catalog is unavailable'), {
        status: 502,
        statusCode: 502,
        code: 'OFFICIAL_OPENAI_CATALOG_UNAVAILABLE',
        skipRetry: true
      });
    }).finally(() => {
      entry.pending = false;
      entry.expires = Date.now() + CATALOG_TTL;
    });
    catalogs.set(key, entry);
  }
  const models = await entry.promise;
  const current = manager._findProvider(type, picked.uuid)?.config;
  if (!nativeCandidate(type, current) || !healthy(current) || fingerprint(type, effective(manager.globalConfig, current)) !== selectedFingerprint || !authorizationStillBound(state) || !(await state.checkAuthorization())) throw policyChanged();
  const result = models.filter(item => !officialModelDenied(merged, item.id) && item.id !== 'gpt-6.3-astra-ultrafast' && (item.id !== 'gpt-6.3-astra-fast' || models.some(base => base.id === 'gpt-6.3-astra'))).map(item => ({
    ...item
  }));
  if (result.some(item => item.id === 'gpt-6.3-astra') && !officialModelDenied(merged, 'gpt-6.3-astra-fast') && !result.some(item => item.id === 'gpt-6.3-astra-fast')) {
    result.push({
      id: 'gpt-6.3-astra-fast',
      object: 'model',
      created: 0,
      owned_by: 'openai'
    });
  }
  // Preserve compatible keys' prior configured capabilities, clearly outside
  // the selected official account's real catalog. Never query another account.
  for (const provider of (manager.providerStatus[type] || []).filter(p => healthy(p.config) && !officialOpenAIConfig(type, effective(config, p.config)))) {
    for (const id of supportedModels(provider.config)) {
      if (!officialModelDenied(provider.config, id) && !result.some(item => item.id === id)) {
        result.push({
          id,
          object: 'model',
          created: 0,
          owned_by: type,
          catalog_source: 'configured_compatible_credential'
        });
      }
    }
  }
  return {
    object: 'list',
    data: result,
    catalog_scope: 'selected_official_credential'
  };
}


// Internal routing capability. It is derived from the same authenticated entry
// as explicit direct requests, never from body/config flags or a model list UI.
export function officialRoutingAuthorization(config) {
  const state = grant();
  if (!state || state.config !== config || !authorizationStillBound(state)) return null;
  const authorize = async () => authorizationStillBound(state) && Boolean(await state.checkAuthorization()) && authorizationStillBound(state);
  authorize.current = () => {
    if (!authorizationStillBound(state)) return false;
    const result = state.checkAuthorization();
    if (result && typeof result.then === 'function') { result.catch?.(() => {}); return false; }
    return result === true && authorizationStillBound(state);
  };
  return authorize;
}
export const effectiveOfficialConfig = effective;
export const officialCredentialFingerprint = (type, config) => fingerprint(type, project(config));
export async function fetchRawOfficialModels(config, type, resolvedTransport = null, beforeSend = null) {
  if (!nativeCandidate(type, config) || !officialOpenAIConfig(type, config)) throw policyChanged();
  const transport = resolvedTransport || await catalogTransport(config, type);
  if (beforeSend && !beforeSend()) throw policyChanged();
  const response = await axios.request({ method: 'get', url: 'https://api.openai.com/v1/models',
    headers: { Authorization: `Bearer ${config.OPENAI_API_KEY}` }, timeout: 5000,
    maxRedirects: 0, signal: AbortSignal.timeout(5000), maxContentLength: 2 * 1024 * 1024, ...transport });
  if (!Array.isArray(response.data?.data)) throw policyChanged();
  return response.data.data.filter(item => typeof item?.id === 'string' && item.id.length <= 256).map(item => ({
    id: item.id, object: 'model', created: Number(item.created) || 0, owned_by: 'openai'
  }));
}


export function captureMixedOfficialOutput() {
  const store = requestContext.getStore();
  if (!mixedOutputProgress.has(store)) mixedOutputProgress.set(store, { failed: false, outputObserved: false });
}


export function hasMixedOfficialOutput() {
  return mixedOutputProgress.get(requestContext.getStore())?.outputObserved === true;
}
