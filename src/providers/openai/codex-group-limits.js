import { isLunaModel, normalizeMixedModel } from '../../services/gpt-mixed-routing.js';
import { isImage26 } from './native-image.js';
import { isSupportedGptImageModel, resolveGptImageModelAlias } from '../../utils/constants.js';
import { resolveCodexOutboundModel } from './codex-model-capabilities.js';
import { resolveCodexImageHelperModel } from './codex-image-helper.js';
import requestContext from '../../utils/context.js';

export function resolveCodexLimitGroup(model, config = {}, globalConfig = {}, { finalModel = false } = {}) {
    const normalized = normalizeMixedModel(model).replace(/-(?:fast|ultrafast)$/i, '');
    if (isImage26(normalized)) return 'nonLuna';
    if (finalModel) return isLunaModel(normalized) ? 'luna' : 'nonLuna';
    const upstream = resolveGptImageModelAlias(normalized);
    const effective = isSupportedGptImageModel(upstream) && upstream !== 'gpt-image-2.5'
        ? resolveCodexImageHelperModel(globalConfig, config) : resolveCodexOutboundModel(upstream, config);
    return isLunaModel(effective) ? 'luna' : 'nonLuna';
}

export function codexGroupLimits(model, config = {}, globalConfig = {}, options = {}) {
    const limitGroup = resolveCodexLimitGroup(model, config, globalConfig, options);
    return { limitGroup, groupConcurrencyLimit: Number(config[`${limitGroup}ConcurrencyLimit`]) || 0,
        groupRpmLimit: Number(config[`${limitGroup}RpmLimit`]) || 0 };
}

export function codexCapacityError() {
    return Object.assign(new Error('All eligible providers are at concurrency capacity'), {
        status: 429, statusCode: 429, code: 'PROVIDER_CONCURRENCY_EXHAUSTED',
        origin: 'local_provider_rpm', skipErrorCount: true, shouldSwitchCredential: true,
        filterReasons: { concurrency_capacity: 1 }, details: { reason: 'PROVIDER_CONCURRENCY_EXHAUSTED' }
    });
}

export function recordCodexGroupRejection(candidate, reason, phase = 'selection') {
    if (!['luna', 'nonLuna'].includes(candidate.limitGroup)) return;
    const decision = { group: candidate.limitGroup, concurrencyLimit: candidate.groupConcurrencyLimit || 0,
        rpmLimit: candidate.groupRpmLimit || 0, allowed: false, blockedGroup: candidate.limitGroup };
    requestContext.get('runtimeRequest')?.setMetadata?.({ codexGroupLimit: decision });
    const audit = requestContext.get('requestAudit');
    if (audit) {
        audit.codexGroupRejections ||= [];
        if (audit.codexGroupRejections.length < 50) audit.codexGroupRejections.push({ ...decision,
            providerType: candidate.providerType, providerUuid: candidate.uuid, reason, phase });
    }
}
