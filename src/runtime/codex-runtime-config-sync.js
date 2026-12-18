/**
 * Codex 运行时全局开关在 control worker 与 execution worker 之间的同步。
 * 管理后台只写 control worker 的 CONFIG；execution worker 的 Codex adapter 在构造时
 * 捕获全局配置，因此需要显式下发并清理 adapter 缓存，否则开关要重启才生效。
 */

import { normalizeLunaRetryConfig } from './luna-retry-config.js';

export const CODEX_RUNTIME_CONFIG_SYNC_TYPE = 'codex_runtime_config_sync';
export const CODEX_RUNTIME_CONFIG_KEYS = Object.freeze([
    'CODEX_CLOAKING_ENABLED',
    'CODEX_IMAGE_HELPER_MODEL',
    'CODEX_CHAT_SCHEMA_STRICT_ENABLED',
    'CODEX_CHAT_SCHEMA_PHASE_ENABLED',
    'CODEX_CHAT_SCHEMA_KEY_HASHES',
    'CODEX_CHAT_SCHEMA_ENFORCE_KEY_HASHES',
    'GPT_MIXED_ROUTING_ENABLED',
    'CODEX_POTLUCK_STICKY_PROVIDER_ENABLED',
    'CREDENTIAL_SWITCH_MAX_RETRIES',
    'MAX_UPSTREAM_ATTEMPTS_PER_REQUEST',
    'CODEX_HIGH_RETRY_MAX_UPSTREAM_ATTEMPTS',
    'CODEX_HIGH_RETRY_CREDENTIAL_SWITCH_MAX_RETRIES',
    'lunaRetry',
]);

const CODEX_ADAPTER_KEY_PREFIX = 'openai-codex-oauth';

let lastPublishedRevision = 0;
let lastAppliedRevision = 0;

export function buildCodexRuntimeConfigEvent(config = {}) {
    lastPublishedRevision = Math.max(lastPublishedRevision + 1, Date.now());
    const values = {};
    for (const key of CODEX_RUNTIME_CONFIG_KEYS) {
        if (key === 'lunaRetry' && !Object.hasOwn(config,key)) continue;
        if (config[key] !== undefined) values[key] = key === 'lunaRetry'
            ? normalizeLunaRetryConfig(config[key]) ?? null : config[key];
    }
    const event = { type: CODEX_RUNTIME_CONFIG_SYNC_TYPE, revision: lastPublishedRevision, config: values };
    // JSON IPC omits undefined. Only a full config with an explicit undefined
    // field authorizes resetting the rollout; old/partial events do not.
    if (Object.hasOwn(config, 'CODEX_CHAT_SCHEMA_KEY_HASHES') && config.CODEX_CHAT_SCHEMA_KEY_HASHES === undefined) {
        event.resetChatSchemaKeyHashes = true;
    }
    if (Object.hasOwn(config, 'lunaRetry') && config.lunaRetry === undefined) event.resetLunaRetry = true;
    return event;
}

/**
 * 应用 control worker 下发的开关值。revision 必须严格递增，旧事件被拒绝。
 */
export function applyCodexRuntimeConfigEvent(event, config, serviceInstances = {}) {
    if (!event || event.type !== CODEX_RUNTIME_CONFIG_SYNC_TYPE) {
        return { applied: false, revision: lastAppliedRevision };
    }
    const revision = Number(event.revision);
    if (!Number.isFinite(revision) || revision <= lastAppliedRevision) {
        return { applied: false, revision: lastAppliedRevision };
    }
    for (const key of CODEX_RUNTIME_CONFIG_KEYS) {
        if (key === 'lunaRetry' && !Object.hasOwn(event.config || {},key)) continue;
        if (event.config && event.config[key] !== undefined) config[key] = key === 'lunaRetry'
            ? normalizeLunaRetryConfig(event.config[key]) : event.config[key];
    }
    if (event.resetChatSchemaKeyHashes === true
        && !Object.hasOwn(event.config || {}, 'CODEX_CHAT_SCHEMA_KEY_HASHES')) {
        delete config.CODEX_CHAT_SCHEMA_KEY_HASHES;
    }
    if (event.resetLunaRetry === true && !Object.hasOwn(event.config || {}, 'lunaRetry')) delete config.lunaRetry;
    let invalidated = 0;
    for (const key of Object.keys(serviceInstances)) {
        if (key.startsWith(CODEX_ADAPTER_KEY_PREFIX)) {
            delete serviceInstances[key];
            invalidated += 1;
        }
    }
    lastAppliedRevision = revision;
    return { applied: true, revision, invalidated };
}

export function resetCodexRuntimeConfigSyncForTests() {
    lastPublishedRevision = 0;
    lastAppliedRevision = 0;
}
