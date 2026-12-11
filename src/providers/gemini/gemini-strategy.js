import { API_ACTIONS, extractSystemPromptFromRequestBody, MODEL_PROTOCOL_PREFIX } from '../../utils/common.js';
import logger from '../../utils/logger.js';
import { ProviderStrategy } from '../../utils/provider-strategy.js';
import { applySystemPromptReplacements } from '../../converters/utils.js';

const GEMINI_RETRYABLE_FINISH_REASONS = new Set([
    'MALFORMED_FUNCTION_CALL', 'UNEXPECTED_TOOL_CALL', 'MALFORMED_RESPONSE',
    'TOO_MANY_TOOL_CALLS', 'MISSING_THOUGHT_SIGNATURE'
]);
const GEMINI_FILTER_FINISH_REASONS = new Set([
    'SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'MODEL_ARMOR',
    'IMAGE_SAFETY', 'IMAGE_PROHIBITED_CONTENT', 'IMAGE_RECITATION'
]);

/**
 * Gemini provider strategy implementation.
 */
class GeminiStrategy extends ProviderStrategy {
    extractModelAndStreamInfo(req, requestBody) {
        const requestUrl = new URL(req.url, `http://${req.headers.host}`);
        const urlPattern = new RegExp(`/v1beta/models/(.+?):(${API_ACTIONS.GENERATE_CONTENT}|${API_ACTIONS.STREAM_GENERATE_CONTENT})`);
        const urlMatch = requestUrl.pathname.match(urlPattern);
        const [, urlmodel, action] = urlMatch;
        const model = urlmodel;
        const isStream = action === API_ACTIONS.STREAM_GENERATE_CONTENT;
        return { model, isStream };
    }

    extractResponseText(response) {
        if (response.candidates && response.candidates.length > 0) {
            const candidate = response.candidates[0];
            if (candidate.content && candidate.content.parts && candidate.content.parts.length > 0) {
                return candidate.content.parts.map(part => part.text).join('');
            }
        }
        return '';
    }

    classifyResponseFailure(response) {
        // Some Gemini transports wrap the protocol response in a `response` field.
        const candidates = response?.candidates || response?.response?.candidates;
        if (!Array.isArray(candidates)) return null;
        for (const candidate of candidates) {
            const reason = candidate?.finishReason;
            // CLI transports can retain this non-terminal marker on intermediate frames.
            if (!reason || (typeof reason === 'string' && (!reason.trim() || reason.trim() === 'FINISH_REASON_UNSPECIFIED'))) continue;
            if (GEMINI_RETRYABLE_FINISH_REASONS.has(reason)) return { code: reason };
            if (GEMINI_FILTER_FINISH_REASONS.has(reason)) return { code: reason, retryable: false, status: 400 };
            // Explicit NO_IMAGE is a generation outcome, not an account fault.
            // Do not retry it across credentials or imply a safety rejection.
            if (reason === 'NO_IMAGE') return { code: reason, retryable: false, status: 400 };
            if (reason && !['STOP', 'MAX_TOKENS', 'TOOL_CALLS'].includes(reason)) {
                return { code: reason, retryable: false, status: 502 };
            }
        }
        return null;
    }

    extractPromptText(requestBody) {
        if (requestBody.contents && requestBody.contents.length > 0) {
            const lastContent = requestBody.contents[requestBody.contents.length - 1];
            if (lastContent.parts && lastContent.parts.length > 0) {
                return lastContent.parts.map(part => part.text).join('');
            }
        }
        return '';
    }

    async applySystemPromptFromFile(config, requestBody) {
        if (!config.SYSTEM_PROMPT_FILE_PATH) {
            return requestBody;
        }

        const filePromptContent = config.SYSTEM_PROMPT_CONTENT;
        if (filePromptContent === null) {
            return requestBody;
        }

        const existingSystemText = extractSystemPromptFromRequestBody(requestBody, MODEL_PROTOCOL_PREFIX.GEMINI);

        const newSystemText = config.SYSTEM_PROMPT_MODE === 'append' && existingSystemText
            ? `${existingSystemText}\n${filePromptContent}`
            : filePromptContent;

        // Apply system prompt replacements
        const finalSystemText = applySystemPromptReplacements(newSystemText, config.SYSTEM_PROMPT_REPLACEMENTS);

        requestBody.systemInstruction = { parts: [{ text: finalSystemText }] };
        if (requestBody.system_instruction) {
            delete requestBody.system_instruction;
        }
        logger.info(`[System Prompt] Applied system prompt from ${config.SYSTEM_PROMPT_FILE_PATH} in '${config.SYSTEM_PROMPT_MODE}' mode for provider 'gemini'.`);

        return requestBody;
    }

    async manageSystemPrompt(requestBody) {
        const incomingSystemText = extractSystemPromptFromRequestBody(requestBody, MODEL_PROTOCOL_PREFIX.GEMINI);
        await this._updateSystemPromptFile(incomingSystemText, MODEL_PROTOCOL_PREFIX.GEMINI);
    }
}

export { GeminiStrategy };

