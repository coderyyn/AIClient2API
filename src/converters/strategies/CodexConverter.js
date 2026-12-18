import { CODEX_FINGERPRINT_CONTEXT_KEY } from '../../providers/openai/codex-fingerprint.js';
import requestContext from '../../utils/context.js';
import { CODEX_OUTPUT_INDICES } from '../../utils/codex-sse.js';
import { assertGpt63Speed, isGpt63Model } from '../../providers/openai/codex-model-capabilities.js';
import { isImage26 } from '../../providers/openai/native-image.js';
import { chatCompletionIssue, collectChatText, mapChatJsonSchema, resolveCodexChatOutput } from '../../runtime/codex-chat-schema.js';
/**
 * Codex 转换器
 * 处理 OpenAI 协议与 Codex 协议之间的转换
 */

import { v4 as uuidv4 } from 'uuid';
import crypto from 'crypto';
import { BaseConverter } from '../BaseConverter.js';
import { MODEL_PROTOCOL_PREFIX } from '../../utils/common.js';
import {
    generateResponseCreated,
    generateResponseInProgress,
    generateOutputItemAdded,
    generateContentPartAdded,
    generateOutputTextDone,
    generateContentPartDone,
    generateOutputItemDone,
    generateResponseCompleted
} from '../../providers/openai/openai-responses-core.mjs';

/**
 * Resolve Codex speed model suffixes into the base model and service tier.
 * An explicitly supplied non-default service tier takes precedence over the
 * suffix. The suffix is still removed so it is never sent upstream.
 */
// Unary incomplete responses are deliverable only when they contain real text.
function isTextIncompleteResponse(root) {
    return root?.type === 'response.incomplete' && root.response?.status === 'incomplete'
        && Array.isArray(root.response.output) && root.response.output.some(item => item?.type === 'message'
            && Array.isArray(item.content) && item.content.some(part => part?.type === 'output_text'
                && typeof part.text === 'string' && part.text.length > 0));
}

function sanitizeCodexToolParameters(schema) {
    if (Array.isArray(schema)) {
        return schema.map(item => sanitizeCodexToolParameters(item));
    }
    if (!schema || typeof schema !== 'object') {
        return schema;
    }

    const sanitized = {};
    for (const [key, value] of Object.entries(schema)) {
        if (key === '$schema' || key === '$id') continue;
        sanitized[key] = sanitizeCodexToolParameters(value);
    }

    if (sanitized.type === 'object' && (sanitized.properties === undefined || sanitized.properties === null)) {
        sanitized.properties = {};
    }

    return sanitized;
}

function resolveCodexSpeedModel(model, serviceTier) {
    assertGpt63Speed(model, serviceTier);
    const suppliedTier = typeof serviceTier === 'string' && serviceTier.trim()
        ? serviceTier.trim()
        : 'default';

    if (typeof model !== 'string') {
        return { model, serviceTier: suppliedTier };
    }

    if (model.endsWith('-ultrafast')) {
        return {
            model: model.slice(0, -'-ultrafast'.length),
            serviceTier: suppliedTier === 'default' ? 'ultrafast' : suppliedTier
        };
    }

    if (model.endsWith('-fast')) {
        return {
            model: model.slice(0, -'-fast'.length),
            serviceTier: suppliedTier === 'default' ? 'priority' : suppliedTier
        };
    }

    return { model, serviceTier: suppliedTier };
}

// 原生 Responses 工具类型：转发给 Codex 时原样保留，不改写为 function 工具。
const CODEX_PASSTHROUGH_TOOL_TYPES = new Set([
    'namespace', 'custom', 'local_shell', 'web_search', 'web_search_preview', 'file_search',
    'mcp', 'tool_search', 'computer_use_preview', 'code_interpreter', 'clock'
]);
// 客户端可额外请求、且 Codex 后端接受的 include 项（对齐 CPA）。
const CODEX_PASSTHROUGH_INCLUDE = new Set(['web_search_call.action.sources']);

function toolExtensions(...sources) {
    const result = {};
    for (const source of sources) for (const key of ['namespace', 'encrypted_function_args']) {
        if (source && Object.hasOwn(source, key)) result[key] = source[key];
    }
    return result;
}

export class CodexConverter extends BaseConverter {
    constructor() {
        super('codex');
        this.streamParams = new Map(); // 用于存储流式状态，key 为响应 ID 或临时标识
        this.requestStates = new Map(); // 用于存储请求特定的状态（如工具映射），key 为 requestId
        this.chatStreams = new Map();
        // Small terminal tombstones suppress repeated terminal events without retaining payloads.
        this.chatStreamTerminals = new Set();
    }

    // Called by releaseStreamState in the HTTP finally path, including cancellation.
    releaseOpenAIStreamState(requestId) {
        this.clearChatStream(requestId);
    }

    clearChatStream(requestId) {
        requestId = requestId || (this.chatStreams.size === 1
            ? this.chatStreams.keys().next().value : 'openai_stream_current');
        this.chatStreams.delete(requestId);
        this.streamParams.delete(requestId);
        this.requestStates.delete(requestId === 'openai_stream_current' ? 'default' : requestId);
        this.chatStreamTerminals.delete(requestId);
    }

    _chatStreamKey(chunk, requestId) {
        if (requestId) return requestId;
        const responseId = chunk.response?.id || chunk.response_id;
        if (responseId) {
            if (chunk.type !== 'response.created' && !this.chatStreams.has(responseId)
                && this.chatStreams.size === 1 && this.chatStreams.has('openai_stream_current')) {
                return 'openai_stream_current';
            }
            return responseId;
        }
        const itemId = chunk.item_id || chunk.item?.id;
        const matching = [...this.chatStreams].filter(([, state]) =>
            itemId && state.refusalItems.some(item => item.id === itemId));
        if (matching.length === 1) return matching[0][0];
        if (this.chatStreams.size === 1) return this.chatStreams.keys().next().value;
        // Without any correlation metadata concurrent streams cannot be safely merged.
        return this.chatStreams.size > 1 ? null : 'openai_stream_current';
    }

    _chatRefusal(state, event, text, incremental = false, terminalSlot = null) {
        const id = event.item_id || event.item?.id;
        const index = event.output_index;
        const partIndex = event.content_index ?? 0;
        let item = terminalSlot || state.doneSlots.get(event.item)
            || (id ? state.refusalItems.find(value => value.id === id) : null);
        if (!item && index !== undefined) item = state.refusalItems.find(value =>
            value.index === index && (!id || !value.id || value.id === id));
        if (!item) {
            let candidates = state.refusalItems.filter(value =>
                (!id || !value.id) && (index === undefined || value.index === undefined));
            // A previous done may have the same prefix as the current message.
            // Prefer an open slot over extending an already completed item.
            const open = candidates.filter(value => !value.closed);
            if (open.length) candidates = open;
            if (candidates.length === 1) item = candidates[0];
            else if (candidates.length > 1 && !incremental && typeof text === 'string' && text) {
                // A done snapshot may carry only the complementary alias.
                // Do not invent a third message if two prefixes are plausible.
                const matches = candidates.filter(value => value.parts.has(partIndex)
                    && text.startsWith(value.parts.get(partIndex)));
                if (matches.length !== 1) return '';
                item = matches[0];
            }
        }
        if (!item) {
            item = { id, index, parts: new Map() };
            state.refusalItems.push(item);
        }
        if (id) item.id = id;
        if (index !== undefined) item.index = index;
        if (!terminalSlot && event.type === 'response.output_item.done' && event.item?.type === 'message') {
            state.doneSlots.set(event.item, item);
            item.closed = true;
        }
        if (typeof text !== 'string' || !text) return '';
        const previous = item.parts.get(partIndex) || '';
        const suffix = incremental ? text : text.startsWith(previous) ? text.slice(previous.length) : '';
        if (suffix) item.parts.set(partIndex, previous + suffix);
        return suffix;
    }

    _getReqState(requestId) {
        const id = requestId || 'default';
        if (!this.requestStates.has(id)) {
            this.requestStates.set(id, {
                toolNameMap: new Map(),
                reverseToolNameMap: new Map()
            });
        }
        return this.requestStates.get(id);
    }

    /**
     * 提取 Codex 图片生成输出，供不同客户端协议复用。
     */
    codexImageGenerationToImageData(item) {
        if (!item || item.type !== 'image_generation_call') {
            return null;
        }

        const rawResult = typeof item.result === 'string' ? item.result.trim() : '';
        if (!rawResult) {
            return null;
        }

        const format = typeof item.output_format === 'string' && item.output_format.trim()
            ? item.output_format.trim().toLowerCase()
            : 'png';
        const mimeType = format.includes('/') ? format : `image/${format}`;
        const dataUrlMatch = rawResult.match(/^data:([^;,]+);base64,(.*)$/s);
        const data = dataUrlMatch ? dataUrlMatch[2] : rawResult;
        const resolvedMimeType = dataUrlMatch ? dataUrlMatch[1] : mimeType;

        return {
            mimeType: resolvedMimeType,
            data,
            dataUrl: rawResult.startsWith('data:')
                ? rawResult
                : `data:${resolvedMimeType};base64,${data}`
        };
    }

    codexImageGenerationToMarkdown(item, index = 0) {
        const imageData = this.codexImageGenerationToImageData(item);
        if (!imageData) {
            return '';
        }

        const alt = item.revised_prompt ? `generated image ${index + 1}` : 'generated image';

        return `![${alt}](${imageData.dataUrl})`;
    }

    codexImageGenerationToGeminiPart(item) {
        const imageData = this.codexImageGenerationToImageData(item);
        if (!imageData) {
            return null;
        }

        return {
            inlineData: {
                mimeType: imageData.mimeType,
                data: imageData.data
            }
        };
    }

    /**
     * Codex 内置图片生成工具不是 function tool，必须保留原始 type 和参数结构。
     */
    normalizeCodexBuiltinTool(tool) {
        if (!tool || tool.type !== 'image_generation') {
            return null;
        }

        return {
            ...tool,
            type: 'image_generation',
            output_format: 'png'
        };
    }

    /**
     * 转换请求
     */
    convertRequest(data, targetProtocol) {
        throw new Error(`Unsupported target protocol: ${targetProtocol}`);
    }

    /**
     * 转换响应
     */
    convertResponse(data, targetProtocol, model, requestId) {
        const id = requestId || data?.response?.id || 'default';
        const result = (() => {
            switch (targetProtocol) {
                case MODEL_PROTOCOL_PREFIX.OPENAI:
                    return this.toOpenAIResponse(data, model, id);
                case MODEL_PROTOCOL_PREFIX.OPENAI_RESPONSES:
                    return this.toOpenAIResponsesResponse(data, model, id);
                case MODEL_PROTOCOL_PREFIX.GEMINI:
                    return this.toGeminiResponse(data, model, id);
                case MODEL_PROTOCOL_PREFIX.CLAUDE:
                    return this.toClaudeResponse(data, model, id);
                case MODEL_PROTOCOL_PREFIX.CODEX:
                    return data; // Codex to Codex
                default:
                    throw new Error(`Unsupported target protocol: ${targetProtocol}`);
            }
        })();
        
        // 非流式清理状态
        this.requestStates.delete(id);
        return result;
    }

    /**
     * 转换流式响应块
     */
    convertStreamChunk(chunk, targetProtocol, model, requestId) {
        switch (targetProtocol) {
            case MODEL_PROTOCOL_PREFIX.OPENAI:
                return this.toOpenAIStreamChunk(chunk, model, requestId);
            case MODEL_PROTOCOL_PREFIX.OPENAI_RESPONSES:
                return this.toOpenAIResponsesStreamChunk(chunk, model, requestId);
            case MODEL_PROTOCOL_PREFIX.GEMINI:
                return this.toGeminiStreamChunk(chunk, model, requestId);
            case MODEL_PROTOCOL_PREFIX.CLAUDE:
                return this.toClaudeStreamChunk(chunk, model, requestId);
            case MODEL_PROTOCOL_PREFIX.CODEX:
                return chunk; // Codex to Codex
            default:
                throw new Error(`Unsupported target protocol: ${targetProtocol}`);
        }
    }

    /**
     * 转换模型列表
     */
    convertModelList(data, targetProtocol) {
        return data;
    }

    getCachedInputTokens(usage) {
        if (usage == null) return 0;
        return usage.input_tokens_details?.cached_tokens ??
            usage.prompt_tokens_details?.cached_tokens ??
            usage.cache_read_input_tokens ??
            usage.cached_tokens ??
            usage.cachedContentTokenCount ??
            0;
    }

    safeParseToolArguments(argumentsValue) {
        if (argumentsValue === null || argumentsValue === undefined || argumentsValue === '') {
            return {};
        }
        if (typeof argumentsValue !== 'string') {
            return argumentsValue;
        }
        try {
            return JSON.parse(argumentsValue);
        } catch {
            return { _raw_arguments: argumentsValue };
        }
    }

    /**
     * OpenAI Responses → Codex 请求转换
     */
    toOpenAIResponsesToCodexRequest(responsesRequest, requestId) {
        this._getReqState(requestId).preserveToolFields = responsesRequest[CODEX_FINGERPRINT_CONTEXT_KEY]?.preserveToolFields === true;
        let codexRequest = { ...responsesRequest };
        
        // 构建工具名称映射
        this.buildToolNameMap(responsesRequest.tools || [], requestId);
        if (Array.isArray(responsesRequest.tools)) {
            codexRequest.tools = this.convertTools(responsesRequest.tools, requestId);
        }
    
        // 保留监控相关字段
        if (responsesRequest._monitorRequestId) {
            codexRequest._monitorRequestId = responsesRequest._monitorRequestId;
        }
        if (responsesRequest._requestBaseUrl) {
            codexRequest._requestBaseUrl = responsesRequest._requestBaseUrl;
        }

        // 处理 input 字段，如果它是字符串，则转换为消息数组
        if (codexRequest.input && typeof codexRequest.input === 'string') {
            const inputText = codexRequest.input;
            codexRequest.input = [{
                type: "message",
                role: "user",
                content: [{
                    type: "input_text",
                    text: inputText
                }]
            }];
        }
    
        // 设置Codex特定的字段
        codexRequest.stream = true;
        codexRequest.store = false;
        codexRequest.parallel_tool_calls = true;
        // 始终请求加密推理内容；客户端显式请求的联网搜索来源一并保留（对齐 CPA）。
        const clientInclude = Array.isArray(responsesRequest.include) ? responsesRequest.include : [];
        codexRequest.include = [
            'reasoning.encrypted_content',
            ...clientInclude.filter(entry => CODEX_PASSTHROUGH_INCLUDE.has(entry))
        ];
        const resolvedSpeed = resolveCodexSpeedModel(
            responsesRequest.model,
            responsesRequest.service_tier
        );
        codexRequest.model = resolvedSpeed.model;
        codexRequest.service_tier = resolvedSpeed.serviceTier;
        if (!["default", "priority", "fast", "ultrafast"].includes(codexRequest.service_tier)) {
            delete codexRequest.service_tier;
        }
    
        // 删除Codex不支持的字段
        delete codexRequest.max_output_tokens;
        delete codexRequest.max_completion_tokens;
        delete codexRequest.temperature;
        delete codexRequest.top_p;
        delete codexRequest.user;
        
        // 添加 reasoning 配置
        codexRequest.reasoning = {
          ...(isGpt63Model(resolvedSpeed.model) ? responsesRequest.reasoning : {}),
          "effort": responsesRequest.reasoning_effort || responsesRequest.reasoning?.effort,
          "summary": responsesRequest.reasoning?.summary || "auto"
        };
        
    
        // 确保 input 数组中的每个项都有 type: "message"，并将系统角色转换为开发者角色
        if (codexRequest.input && Array.isArray(codexRequest.input)) {
            codexRequest.input = codexRequest.input.filter(item => {
                // 如果 instructions 已存在，过滤掉 input 中的 system/developer 消息以避免重复
                if (codexRequest.instructions && (!item.type || item.type === 'message')
                    && (item.role === 'system' || item.role === 'developer')) {
                    return false;
                }
                return true;
            }).map(item => {
                // 仅为省略 type 的消息补全类型，保留工具声明及搜索项。
                if (!item.type) {
                    item = { type: "message", ...item };
                }
                
                // 将系统角色转换为开发者角色
                if (item.type === 'message' && item.role === 'system') {
                    item = { ...item, role: 'developer' };
                }

                // 历史中的 function_call 名称与缩短后的工具定义保持一致（多轮回放时上游按名匹配）。
                if (item.type === 'function_call' && item.name) {
                    const shortName = this._getReqState(requestId).toolNameMap.get(item.name);
                    if (shortName && shortName !== item.name) {
                        item = { ...item, name: shortName };
                    }
                }

                return item;
            });
        }
        // 确保 text.format 是对象而非字符串
        if (codexRequest.text?.format && typeof codexRequest.text.format === 'string') {
            const fmt = codexRequest.text.format;
            if (fmt === 'json_object') {
                delete codexRequest.text.format;
            } else {
                codexRequest.text.format = { type: fmt };
            }
        }
        if (codexRequest.text && Object.keys(codexRequest.text).length === 0) {
            delete codexRequest.text;
        }
    
        return codexRequest;
    }

    /**
     * OpenAI → Codex 请求转换
     */
    toOpenAIRequestToCodexRequest(data, requestId) {
        this._getReqState(requestId).preserveToolFields = data[CODEX_FINGERPRINT_CONTEXT_KEY]?.preserveToolFields === true;
        if (isImage26(data.model)) {
            return { ...data, messages: data.messages, input: data.input };
        }

        // 构建工具名称映射
        this.buildToolNameMap(data.tools || [], requestId);

        const resolvedSpeed = resolveCodexSpeedModel(data.model, data.service_tier);
        const codexRequest = {
            model: resolvedSpeed.model,
            instructions: this.buildInstructions(data),
            input: this.convertMessages((data.messages || []).filter(m => m.role !== 'system' && m.role !== 'developer'), requestId),
            stream: true,
            store: false,
            metadata: data.metadata || {},
            reasoning: {
                ...(isGpt63Model(resolvedSpeed.model) ? data.reasoning : {}),
                effort: data.reasoning_effort || data.reasoning?.effort,
                summary: data.reasoning?.summary || 'auto'
            },
            parallel_tool_calls: true,
            include: ['reasoning.encrypted_content']
        };

        if (data[CODEX_FINGERPRINT_CONTEXT_KEY]) codexRequest[CODEX_FINGERPRINT_CONTEXT_KEY] = data[CODEX_FINGERPRINT_CONTEXT_KEY];
        if (this._getReqState(requestId).preserveToolFields) {
            for (const key of ['request_country', 'guardian_credits_requested', 'prompt_cache_key', 'client_metadata']) {
                if (Object.hasOwn(data, key)) codexRequest[key] = data[key];
            }
        }
        // 保留监控和图片相关字段
        if (data._monitorRequestId) {
            codexRequest._monitorRequestId = data._monitorRequestId;
        }
        if (data._requestBaseUrl) {
            codexRequest._requestBaseUrl = data._requestBaseUrl;
        }
        if (data._imageSize) {
            codexRequest._imageSize = data._imageSize;
        }

        codexRequest.service_tier = resolvedSpeed.serviceTier;
        if (!["default", "priority", "fast", "ultrafast"].includes(codexRequest.service_tier)) {
            delete codexRequest.service_tier;
        }

        // 处理 OpenAI Responses 特有的 instructions 和 input 字段（如果存在）
        if (data.instructions && !codexRequest.instructions) {
            codexRequest.instructions = data.instructions;
        }

        if (data.input && codexRequest.input.length === 0) {
             // 如果是 OpenAI Responses 格式的 input
             let input = data.input;
             if (typeof input === 'string') {
                 input = [{
                     type: 'message',
                     role: 'user',
                     content: input
                 }];
             }

             if (Array.isArray(input)) {
                 for (const item of input) {
                    if (item.type === 'message' && item.role !== 'system' && item.role !== 'developer') {
                        codexRequest.input.push({
                            type: 'message',
                            role: item.role === 'system' ? 'developer' : item.role,
                            content: Array.isArray(item.content) ? item.content.map(c => ({
                                type: item.role === 'assistant' ? 'output_text' : 'input_text',
                                text: c.text
                            })) : [{
                                type: item.role === 'assistant' ? 'output_text' : 'input_text',
                                text: item.content
                            }]
                        });
                    }
                }
             }
        }

        if (data.tools && data.tools.length > 0) {
            codexRequest.tools = this.convertTools(data.tools, requestId);
        }

        if (data.tool_choice) {
            codexRequest.tool_choice = this.convertToolChoice(data.tool_choice, requestId);
        }

        if (data.response_format || data.text?.verbosity) {
            const textObj = {};
            if (data.response_format) {
                const converted = this.convertResponseFormat(data.response_format);
                if (converted) {
                    textObj.format = converted;
                }
            }
            if (data.text?.verbosity) {
                textObj.verbosity = data.text.verbosity;
            }
            if (Object.keys(textObj).length > 0) {
                codexRequest.text = textObj;
            }
        }

        // 不再向 input 头部注入 "EXECUTE ACCORDING TO THE FOLLOWING INSTRUCTIONS!!!"：
        // 原生 Codex 与 CPA 都不会发送该内容，保留它会让请求带上可识别的非原生痕迹。
        return codexRequest;
    }

    /**
     * 构建指令
     */
    buildInstructions(data) {
        // 首先检查显式的 instructions 字段 (OpenAI Responses)
        if (data.instructions) return data.instructions;

        const systemMessages = (data.messages || []).filter(m => m.role === 'system' || m.role === 'developer');
        if (systemMessages.length > 0) {
            return systemMessages.map(m => {
                if (typeof m.content === 'string') {
                    return m.content;
                } else if (Array.isArray(m.content)) {
                    const textPart = m.content.find(part => part.type === 'text');
                    return textPart ? textPart.text : '';
                }
                return '';
            }).join('\n').trim();
        }
        return '';
    }

    /**
     * 转换消息
     */
    convertMessages(messages, requestId) {
        const input = [];
        const state = this._getReqState(requestId);

        for (const msg of messages) {
            const role = msg.role;

            if (role === 'tool' || role === 'tool_result') {
                input.push({
                    type: 'function_call_output',
                    call_id: msg.tool_call_id || msg.tool_use_id,
                    output: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content)
                });
            } else {
                const codexMsg = {
                    type: 'message',
                    role: role === 'system' ? 'developer' : (role === 'model' ? 'assistant' : role),
                    content: this.convertMessageContent(msg.content, role)
                };
                
                if (codexMsg.content.length > 0) {
                    input.push(codexMsg);
                }

                if ((role === 'assistant' || role === 'model') && msg.tool_calls) {
                    for (const toolCall of msg.tool_calls) {
                        if (toolCall.type === 'function' || toolCall.function) {
                            const func = toolCall.function || toolCall;
                            const originalName = func.name;
                            const shortName = state.toolNameMap.get(originalName) || this.shortenToolName(originalName);
                            input.push({
                                type: 'function_call',
                                call_id: toolCall.id,
                                ...(state.preserveToolFields ? toolExtensions(func, toolCall) : {}),
                                name: shortName,
                                arguments: typeof func.arguments === 'string' ? func.arguments : JSON.stringify(func.arguments)
                            });
                        }
                    }
                }
                
                // 处理 Claude 格式的 tool_use
                if (role === 'assistant' && Array.isArray(msg.content)) {
                    for (const part of msg.content) {
                        if (part.type === 'tool_use') {
                            const originalName = part.name;
                            const shortName = state.toolNameMap.get(originalName) || this.shortenToolName(originalName);
                            input.push({
                                type: 'function_call',
                                call_id: part.id,
                                name: shortName,
                                arguments: typeof part.input === 'string' ? part.input : JSON.stringify(part.input)
                            });
                        }
                    }
                }
            }
        }

        return input;
    }

    /**
     * 转换消息内容
     */
    convertMessageContent(content, role) {
        if (!content) return [];

        const isAssistant = role === 'assistant' || role === 'model';

        if (typeof content === 'string') {
            return [{
                type: isAssistant ? 'output_text' : 'input_text',
                text: content
            }];
        }

        if (Array.isArray(content)) {
            return content.map(part => {
                if (typeof part === 'string') {
                    return {
                        type: isAssistant ? 'output_text' : 'input_text',
                        text: part
                    };
                }
                if (part.type === 'text') {
                    return {
                        type: isAssistant ? 'output_text' : 'input_text',
                        text: part.text
                    };
                } else if ((part.type === 'image_url' || part.type === 'image') && !isAssistant) {
                    let url = '';
                    if (part.image_url) {
                        url = typeof part.image_url === 'string' ? part.image_url : part.image_url.url;
                    } else if (part.source && part.source.type === 'base64') {
                        url = `data:${part.source.media_type};base64,${part.source.data}`;
                    }
                    return url ? {
                        type: 'input_image',
                        image_url: url
                    } : null;
                }
                return null;
            }).filter(Boolean);
        }

        return [];
    }

    // Chat declarations and forced selectors use the same name precedence.
    resolveFunctionToolName(tool) {
        const nested = tool.function?.name;
        if (typeof nested === 'string' && nested.trim()) return nested;
        return typeof tool.name === 'string' && tool.name.trim() ? tool.name : undefined;
    }

    /** 构建工具名称映射 */
    buildToolNameMap(tools, requestId) {
        const state = this._getReqState(requestId);
        state.toolNameMap.clear();
        // The request and response factories own separate converter instances.
        // Publish a fresh map per conversion so another request cannot clear it.
        state.reverseToolNameMap = new Map();
        requestContext.set('codexReverseToolNames', state.reverseToolNameMap);

        const names = [];
        for (const t of tools) {
            if (this.normalizeCodexBuiltinTool(t)) {
                continue;
            }
            if (CODEX_PASSTHROUGH_TOOL_TYPES.has(t.type)) {
                continue;
            }
            const name = this.resolveFunctionToolName(t);
            if (name) names.push(name);
        }

        if (names.length === 0) return;

        const limit = 64;
        const used = new Set();

        const baseCandidate = (n) => {
            n = this.normalizeToolName(n);
            if (n.length <= limit) return n;
            if (n.startsWith('mcp__')) {
                const idx = n.lastIndexOf('__');
                if (idx > 0) {
                    let cand = 'mcp__' + n.slice(idx + 2);
                    return cand.length > limit ? cand.slice(0, limit) : cand;
                }
            }
            return n.slice(0, limit);
        };

        for (const n of names) {
            let cand = baseCandidate(n);
            let uniq = cand;
            if (used.has(uniq)) {
                for (let i = 1; ; i++) {
                    const suffix = '_' + i;
                    const allowed = limit - suffix.length;
                    const base = cand.slice(0, Math.max(0, allowed));
                    const tmp = base + suffix;
                    if (!used.has(tmp)) {
                        uniq = tmp;
                        break;
                    }
                }
            }
            used.add(uniq);
            state.toolNameMap.set(n, uniq);
            state.reverseToolNameMap.set(uniq, n);
        }
    }

    /**
     * 转换工具
     */
    convertTools(tools, requestId) {
        const state = this._getReqState(requestId);
        return tools.map(tool => {
            const builtinTool = this.normalizeCodexBuiltinTool(tool);
            if (builtinTool) {
                return builtinTool;
            }

            // 处理 Claude 的 web_search
            if (tool.type === "web_search_20250305") {
                return { type: "web_search" };
            }

            // 原生 Responses 工具（namespace/custom/local_shell 等）原样透传，不能改写成 function。
            if (CODEX_PASSTHROUGH_TOOL_TYPES.has(tool.type)) {
                return tool;
            }

            if (tool.type !== 'function' && !tool.name) {
                return tool;
            }

            const func = tool.function || tool;
            const originalName = this.resolveFunctionToolName(tool);
            const shortName = state.toolNameMap.get(originalName) || this.shortenToolName(originalName);

            const result = {
                type: 'function',
                ...(state.preserveToolFields ? toolExtensions(func, tool) : {}),
                name: shortName,
                description: func.description,
                parameters: sanitizeCodexToolParameters(func.parameters || func.input_schema || { type: 'object', properties: {} }),
                strict: func.strict !== undefined ? func.strict : false
            };

            return result;
        });
    }

    /**
     * 转换 tool_choice
     */
    convertToolChoice(toolChoice, requestId) {
        if (typeof toolChoice === 'string') {
            return toolChoice;
        }

        if (toolChoice.type === 'function') {
            const state = this._getReqState(requestId);
            const name = this.resolveFunctionToolName(toolChoice);
            if (!name) {
                throw Object.assign(new Error('tool_choice.function requires a non-empty name'), {
                    status: 400,
                    statusCode: 400,
                    code: 'INVALID_TOOL_CHOICE',
                    origin: 'local_provider_policy',
                    skipRetry: true,
                    skipErrorCount: true,
                    shouldSwitchCredential: false
                });
            }
            const shortName = state.toolNameMap.get(name) || this.shortenToolName(name);
            return {
                type: 'function',
                name: shortName
            };
        }

        return toolChoice;
    }

    /**
     * 规范化上游工具名称。
     */
    normalizeToolName(name) {
        const mapped = name === 'image_gen.imagegen' ? 'image_gen__imagegen' : name;
        return String(mapped || '').replace(/[^a-zA-Z0-9_-]/g, '_');
    }

    /**
     * 缩短工具名称
     */
    shortenToolName(name) {
        name = this.normalizeToolName(name);
        const limit = 64;
        if (name.length <= limit) return name;
        if (name.startsWith('mcp__')) {
            const idx = name.lastIndexOf('__');
            if (idx > 0) {
                let cand = 'mcp__' + name.slice(idx + 2);
                if (cand.length <= limit) return cand;
            }
        }
        const suffix = '_' + crypto.createHash('sha256').update(name).digest('hex').slice(0, 16);
        return name.slice(0, limit - suffix.length) + suffix;
    }

    /**
     * 获取原始工具名称
     */
    getOriginalToolName(shortName, requestId) {
        const names = requestContext.get('codexReverseToolNames');
        if (names) return names.get(shortName) || shortName;
        const own = this.requestStates.get(requestId || 'default');
        return own?.reverseToolNameMap.get(shortName)
            || this.requestStates.get('default')?.reverseToolNameMap.get(shortName)
            || shortName;
    }

    /**
     * 还原单个输出项上被缩短的 function 工具名；未缩短时返回原对象。
     */
    restoreToolNameOnItem(item, requestId) {
        if (!item || item.type !== 'function_call' || !item.name) return item;
        const original = this.getOriginalToolName(item.name, requestId);
        return original === item.name ? item : { ...item, name: original };
    }

    restoreResponsesOutputToolNames(output, requestId) {
        if (!Array.isArray(output)) return [];
        return output.map(item => this.restoreToolNameOnItem(item, requestId));
    }

    /**
     * 流式透传时仅还原工具名，其余事件原样返回。
     */
    restoreToolNamesInResponsesEvent(chunk, requestId) {
        if (!chunk || typeof chunk !== 'object') return chunk;
        if (chunk.item?.type === 'function_call') {
            const item = this.restoreToolNameOnItem(chunk.item, requestId);
            return item === chunk.item ? chunk : { ...chunk, item };
        }
        const output = chunk.response?.output;
        if (Array.isArray(output)) {
            const restored = this.restoreResponsesOutputToolNames(output, requestId);
            return restored.every((item, index) => item === output[index])
                ? chunk
                : { ...chunk, response: { ...chunk.response, output: restored } };
        }
        return chunk;
    }

    /**
     * 转换响应格式
     */
    convertResponseFormat(responseFormat) {
        if (!responseFormat) return null;

        // 如果是字符串（可能是图像接口透传过来的 'url' 或 'b64_json'），忽略它
        // 因为 Codex 的 text.format 期望的是一个对象（如 {type: "text"}）
        if (typeof responseFormat === 'string') {
            return null;
        }

        if (responseFormat.type === 'json_schema') {
            return mapChatJsonSchema(responseFormat);
        } else if (responseFormat.type === 'json_object') {
            return null;
        }
        return responseFormat;
    }

    /**
     * Codex → OpenAI 响应转换（非流式）
     */
    toOpenAIResponse(rawJSON, model, requestId) {
        const root = typeof rawJSON === 'string' ? JSON.parse(rawJSON) : rawJSON;
        if (root.type !== 'response.completed' && !isTextIncompleteResponse(root)) {
            return null;
        }

        const response = root.response;
        const unixTimestamp = response.created_at || Math.floor(Date.now() / 1000);

        const openaiResponse = {
            id: response.id || `chatcmpl-${Date.now()}`,
            object: 'chat.completion',
            created: unixTimestamp,
            model: response.model || model,
            choices: [{
                index: 0,
                message: {
                    role: 'assistant',
                    content: null,
                    reasoning_content: null,
                    tool_calls: null
                },
                finish_reason: null,
                native_finish_reason: null
            }],
            usage: {
                prompt_tokens: response.usage?.input_tokens || 0,
                completion_tokens: response.usage?.output_tokens || 0,
                total_tokens: response.usage?.total_tokens || 0,
                prompt_tokens_details: {
                    cached_tokens: this.getCachedInputTokens(response.usage)
                }
            }
        };

        if (response.usage?.output_tokens_details?.reasoning_tokens) {
            openaiResponse.usage.completion_tokens_details = {
                reasoning_tokens: response.usage.output_tokens_details.reasoning_tokens
            };
        }

        const selection = resolveCodexChatOutput(root);
        const output = Array.isArray(response.output) ? response.output : [];
        let reasoningText = '';
        const toolCalls = [];
        const imageMarkdownParts = [];

        for (const item of output) {
            switch (item?.type) {
                case 'reasoning':
                    if (Array.isArray(item.summary)) {
                        const summaryItem = item.summary.find(s => s?.type === 'summary_text');
                        if (summaryItem) reasoningText = summaryItem.text;
                    }
                    break;
                case 'function_call':
                    toolCalls.push({
                        id: item.call_id || `call_${Date.now()}_${toolCalls.length}`,
                        ...(this._getReqState(requestId).preserveToolFields ? toolExtensions(item) : {}),
                        type: 'function',
                        function: {
                            name: this.getOriginalToolName(item.name),
                            arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments)
                        }
                    });
                    break;
                case 'image_generation_call': {
                    const imageMarkdown = this.codexImageGenerationToMarkdown(item, imageMarkdownParts.length);
                    if (imageMarkdown) imageMarkdownParts.push(imageMarkdown);
                    break;
                }
            }
        }

        const {content, refusal} = collectChatText(response.output, selection, toolCalls.length > 0 || imageMarkdownParts.length > 0);
        const contentText = imageMarkdownParts.length ? [content, ...imageMarkdownParts].filter(Boolean).join('\n\n') : content;
        if (contentText) openaiResponse.choices[0].message.content = contentText;
        if (refusal) openaiResponse.choices[0].message.refusal = refusal;
        if (reasoningText) openaiResponse.choices[0].message.reasoning_content = reasoningText;
        if (toolCalls.length > 0) openaiResponse.choices[0].message.tool_calls = toolCalls;

        const issue = chatCompletionIssue(response, root);
        if (root.type === 'response.completed' && issue) {
            openaiResponse.choices[0].finish_reason = issue === 'unknown' ? null : issue;
            openaiResponse.choices[0].native_finish_reason = response.incomplete_details?.reason
                ?? response.finish_reason ?? root.finish_reason ?? null;
        } else if (response.status === 'completed') {
            openaiResponse.choices[0].finish_reason = toolCalls.length > 0 ? 'tool_calls' : 'stop';
            openaiResponse.choices[0].native_finish_reason = 'stop';
        } else if (isTextIncompleteResponse(root)) {
            const reason = response.incomplete_details?.reason;
            openaiResponse.choices[0].finish_reason = reason === 'max_output_tokens' ? 'length'
                : reason === 'content_filter' ? 'content_filter' : null;
            openaiResponse.choices[0].native_finish_reason = reason || null;
        }

        return openaiResponse;
    }

    /**
     * Codex → OpenAI Responses 响应转换
     */
    toOpenAIResponsesResponse(rawJSON, model, requestId) {
        const root = typeof rawJSON === 'string' ? JSON.parse(rawJSON) : rawJSON;
        if (root.type !== 'response.completed' && !isTextIncompleteResponse(root)) {
            return null;
        }

        // 与流式透传保持一致：原样返回上游 response（保留 call_id、web_search_call、reasoning
        // encrypted_content、annotations、compaction 等），仅还原被缩短的工具名并补齐 usage 字段。
        const upstream = root.response || {};
        const usage = upstream.usage || {};
        return {
            ...upstream,
            id: upstream.id || `resp_${uuidv4().replace(/-/g, '')}`,
            object: 'response',
            created_at: upstream.created_at || Math.floor(Date.now() / 1000),
            model: upstream.model || model,
            status: upstream.status || 'completed',
            output: this.restoreResponsesOutputToolNames(upstream.output, requestId),
            incomplete_details: upstream.incomplete_details || null,
            usage: {
                ...usage,
                input_tokens: usage.input_tokens || 0,
                output_tokens: usage.output_tokens || 0,
                total_tokens: usage.total_tokens || 0,
                input_tokens_details: {
                    ...(usage.input_tokens_details || {}),
                    cached_tokens: this.getCachedInputTokens(usage)
                },
                output_tokens_details: {
                    ...(usage.output_tokens_details || {}),
                    reasoning_tokens: usage.output_tokens_details?.reasoning_tokens || 0
                }
            }
        };
    }

    /**
     * Codex → Gemini 响应转换
     */
    toGeminiResponse(rawJSON, model) {
        const root = typeof rawJSON === 'string' ? JSON.parse(rawJSON) : rawJSON;
        if (root.type !== 'response.completed') {
            return null;
        }

        const response = root.response;
        const parts = [];

        if (response.output && Array.isArray(response.output)) {
            for (const item of response.output) {
                if (item.type === 'reasoning') {
                    let reasoningText = '';
                    if (Array.isArray(item.summary)) {
                        const summaryItem = item.summary.find(s => s.type === 'summary_text');
                        if (summaryItem) reasoningText = summaryItem.text;
                    }
                    if (reasoningText) {
                        parts.push({ text: reasoningText, thought: true });
                    }
                } else if (item.type === 'message') {
                    let contentText = '';
                    if (Array.isArray(item.content)) {
                        const contentItem = item.content.find(c => c.type === 'output_text');
                        if (contentItem) contentText = contentItem.text;
                    }
                    if (contentText) {
                        parts.push({ text: contentText });
                    }
                } else if (item.type === 'function_call') {
                    parts.push({
                        functionCall: {
                            name: this.getOriginalToolName(item.name),
                            args: this.safeParseToolArguments(item.arguments)
                        }
                    });
                } else if (item.type === 'image_generation_call') {
                    const imagePart = this.codexImageGenerationToGeminiPart(item);
                    if (imagePart) {
                        parts.push(imagePart);
                    }
                }
            }
        }

        return {
            candidates: [{
                content: {
                    role: "model",
                    parts: parts
                },
                finishReason: "STOP"
            }],
            usageMetadata: {
                promptTokenCount: response.usage?.input_tokens || 0,
                candidatesTokenCount: response.usage?.output_tokens || 0,
                totalTokenCount: response.usage?.total_tokens || 0,
                cachedContentTokenCount: this.getCachedInputTokens(response.usage)
            },
            modelVersion: response.model || model,
            responseId: response.id
        };
    }

    /**
     * Codex → Claude 响应转换
     */
    toClaudeResponse(rawJSON, model) {
        const root = typeof rawJSON === 'string' ? JSON.parse(rawJSON) : rawJSON;
        if (root.type !== 'response.completed') {
            return null;
        }

        const response = root.response;
        const content = [];
        let stopReason = "end_turn";

        if (response.output && Array.isArray(response.output)) {
            for (const item of response.output) {
                if (item.type === 'reasoning') {
                    let reasoningText = '';
                    if (Array.isArray(item.summary)) {
                        const summaryItem = item.summary.find(s => s.type === 'summary_text');
                        if (summaryItem) reasoningText = summaryItem.text;
                    }
                    if (reasoningText) {
                        content.push({ type: "thinking", thinking: reasoningText });
                    }
                } else if (item.type === 'message') {
                    let contentText = '';
                    if (Array.isArray(item.content)) {
                        const contentItem = item.content.find(c => c.type === 'output_text');
                        if (contentItem) contentText = contentItem.text;
                    }
                    if (contentText) {
                        content.push({ type: "text", text: contentText });
                    }
                } else if (item.type === 'function_call') {
                    stopReason = "tool_use";
                    content.push({
                        type: "tool_use",
                        id: item.call_id || `call_${uuidv4().replace(/-/g, '')}`,
                        name: this.getOriginalToolName(item.name),
                        input: this.safeParseToolArguments(item.arguments)
                    });
                } else if (item.type === 'image_generation_call') {
                    const imageMarkdown = this.codexImageGenerationToMarkdown(item, content.length);
                    if (imageMarkdown) {
                        content.push({ type: "text", text: imageMarkdown });
                    }
                }
            }
        }

        return {
            id: response.id || `msg_${uuidv4().replace(/-/g, '')}`,
            type: "message",
            role: "assistant",
            model: response.model || model,
            content: content,
            stop_reason: stopReason,
            usage: {
                input_tokens: response.usage?.input_tokens || 0,
                output_tokens: response.usage?.output_tokens || 0,
                cache_read_input_tokens: this.getCachedInputTokens(response.usage)
            }
        };
    }

    /**
     * Codex → OpenAI 流式响应块转换
     */
    toOpenAIStreamChunk(chunk, model, requestId) {
        const type = chunk.type;
        // 使用 requestId 作为 key，避免并发请求混淆
        const stateKey = this._chatStreamKey(chunk, requestId);
        if (stateKey === null) return null;
        if (type === 'response.created') this.chatStreamTerminals.delete(stateKey);
        if (this.chatStreamTerminals.has(stateKey)) {
            if (stateKey !== 'openai_stream_current' || chunk.response?.id ||
                ['response.completed', 'response.incomplete', 'response.failed', 'error'].includes(type)) return null;
            // A new anonymous delta after a terminal starts a separate legacy stream.
            this.chatStreamTerminals.delete(stateKey);
        }
        
        if (!this.chatStreams.has(stateKey)) {
            this.chatStreams.set(stateKey, {
                model: model,
                createdAt: Math.floor(Date.now() / 1000),
                responseID: chunk.response?.id || `chatcmpl-${Date.now()}`,
                functionCallIndex: 0,  // 初始值为 0，第一个 function_call 的 index 为 0
                isFirstChunk: true,  // 标记是否是第一个内容 chunk
                emittedImageGenerationItems: new Set(),
                refusalItems: [],
                doneSlots: new WeakMap()
            });
        }
        const state = this.chatStreams.get(stateKey);
        const close = () => {
            this.clearChatStream(stateKey);
            if (!requestId) this.requestStates.delete('default');
            this.chatStreamTerminals.add(stateKey);
            if (!requestId && chunk.response?.id) this.chatStreamTerminals.add(chunk.response.id);
            while (this.chatStreamTerminals.size > 256) {
                this.chatStreamTerminals.delete(this.chatStreamTerminals.values().next().value);
            }
        };

        // 构建模板时使用当前状态中的值
        const buildTemplate = () => ({
            id: state.responseID,
            object: 'chat.completion.chunk',
            created: state.createdAt,
            model: state.model,
            choices: [{
                index: 0,
                delta: {
                    role: 'assistant',
                    content: null,
                    reasoning_content: null,
                    tool_calls: null
                },
                finish_reason: null,
                native_finish_reason: null
            }]
        });

        if (Number.isInteger(chunk.output_index)) {
            state.lastOutputIndex = Math.max(state.lastOutputIndex ?? -1, chunk.output_index);
        }
        const refusalChunks = [];
        const emitRefusal = (event, text, incremental = false, terminalSlot = null) => {
            const suffix = this._chatRefusal(state, event, text, incremental, terminalSlot);
            if (!suffix) return;
            const template = buildTemplate();
            template.choices[0].delta.refusal = suffix;
            state.isFirstChunk = false;
            refusalChunks.push(template);
        };
        const emitItemRefusals = (item, outputIndex, slot) => {
            if (item?.type !== 'message' || !Array.isArray(item.content)) return;
            item.content.forEach((part, contentIndex) => {
                if (part?.type === 'refusal') emitRefusal({ type, item, output_index: outputIndex, content_index: contentIndex }, part.refusal, false, slot);
            });
        };
        const emitTerminalRefusals = output => {
            if (!Array.isArray(output)) return;
            // The terminal output may be a compacted array reconstructed from
            // sparse output_index values. Reserve all exact IDs first. Then
            // align the remaining messages in their original order, once each.
            const original = output[CODEX_OUTPUT_INDICES];
            const remaining = new Set(state.refusalItems.filter(slot => slot.parts.size).sort((a,b) =>
                (a.index ?? Infinity) - (b.index ?? Infinity)));
            const compacted = !original && state.lastOutputIndex >= output.length;
            const messages = output.map((item, index) => ({item, index: original ? original[index] : index}))
                .filter(({item}) => item?.type === 'message'
                    && Array.isArray(item.content)
                    && item.content.some(part => part?.type === 'refusal' && part.refusal));
            for (const entry of messages) {
                // Repaired outputs can contain the exact objects received by
                // output_item.done. Reserve their slots even with no ID/index.
                entry.slot = state.doneSlots.get(entry.item)
                    || (entry.item.id && [...remaining].find(slot => slot.id === entry.item.id));
                if (entry.slot) remaining.delete(entry.slot);
            }
            for (const {item, index, slot} of messages) {
                const available = [...remaining].filter(value => !item.id || !value.id);
                const compatible = value => compacted || index === undefined || value.index === undefined;
                const match = slot || (!compacted && index !== undefined && available.find(value => value.index === index))
                    || available.find(value => compatible(value) &&
                        [...value.parts].some(([i,text]) => item.content?.[i]?.refusal?.startsWith?.(text)))
                    || available.find(compatible);
                if (match) remaining.delete(match);
                emitItemRefusals(item, index, match || { id:item.id, index, parts:new Map() });
            }
        };
        if (type === 'response.failed' || type === 'error') {
            close();
            return null;
        }
        if (type === 'response.refusal.delta' || type === 'response.refusal.done') {
            emitRefusal(chunk, type.endsWith('.delta') ? chunk.delta : chunk.refusal, type.endsWith('.delta'));
            return refusalChunks[0] || null;
        }
        if (type === 'response.output_item.added' && chunk.item?.type === 'message') {
            this._chatRefusal(state, chunk, '');
            return null;
        }
        if (type === 'response.content_part.done' && chunk.part?.type === 'refusal') {
            emitRefusal(chunk, chunk.part.refusal);
            return refusalChunks[0] || null;
        }
        if (type === 'response.output_item.done' && chunk.item?.type === 'message') {
            emitItemRefusals(chunk.item, chunk.output_index);
            return refusalChunks.length > 1 ? refusalChunks : refusalChunks[0] || null;
        }
        if (type === 'response.incomplete') {
            emitTerminalRefusals(chunk.response?.output);
            close();
            // Keep the existing incomplete behavior: no fabricated successful finish/usage.
            return refusalChunks.length > 1 ? refusalChunks : refusalChunks[0] || null;
        }

        if (type === 'response.created') {
            // 更新状态中的 responseID
            state.responseID = chunk.response.id;
            state.createdAt = chunk.response.created_at || state.createdAt;
            state.model = chunk.response.model || state.model;
            // 重置 functionCallIndex，确保每个新请求从 0 开始
            state.functionCallIndex = 0;
            state.isFirstChunk = true;
            state.emittedImageGenerationItems = new Set();
            state.refusalItems = [];
            state.lastOutputIndex = -1;
            state.doneSlots = new WeakMap();
            // response.created 不发送 chunk，等待第一个内容 chunk
            return null;
        }

        if (type === 'response.reasoning_summary_text.delta') {
            const results = [];
            // 如果是第一个内容 chunk，先发送带 role 的 chunk
            if (state.isFirstChunk) {
                const firstTemplate = buildTemplate();
                firstTemplate.choices[0].delta = {
                    role: 'assistant',
                    content: null,
                    reasoning_content: chunk.delta,
                    tool_calls: null
                };
                results.push(firstTemplate);
                state.isFirstChunk = false;
            } else {
                const template = buildTemplate();
                template.choices[0].delta = {
                    role: 'assistant',
                    content: null,
                    reasoning_content: chunk.delta,
                    tool_calls: null
                };
                results.push(template);
            }
            return results.length === 1 ? results[0] : results;
        }

        if (type === 'response.reasoning_summary_text.done') {
            const template = buildTemplate();
            template.choices[0].delta = {
                role: 'assistant',
                content: null,
                reasoning_content: '\n\n',
                tool_calls: null
            };
            return template;
        }

        if (type === 'response.output_text.delta') {
            const results = [];
            // 如果是第一个内容 chunk，先发送带 role 的 chunk
            if (state.isFirstChunk) {
                const firstTemplate = buildTemplate();
                firstTemplate.choices[0].delta = {
                    role: 'assistant',
                    content: chunk.delta,
                    reasoning_content: null,
                    tool_calls: null
                };
                results.push(firstTemplate);
                state.isFirstChunk = false;
            } else {
                const template = buildTemplate();
                template.choices[0].delta = {
                    role: 'assistant',
                    content: chunk.delta,
                    reasoning_content: null,
                    tool_calls: null
                };
                results.push(template);
            }
            return results.length === 1 ? results[0] : results;
        }

        if (type === 'response.output_item.done' && chunk.item?.type === 'function_call') {
            const currentIndex = state.functionCallIndex;
            state.functionCallIndex++;  // 递增，为下一个 function_call 准备
            const template = buildTemplate();
            template.choices[0].delta = {
                role: 'assistant',
                content: null,
                reasoning_content: null,
                tool_calls: [{
                    index: currentIndex,
                    id: chunk.item.call_id,
                    ...(this._getReqState(requestId).preserveToolFields ? toolExtensions(chunk.item) : {}),
                    type: 'function',
                    function: {
                        name: this.getOriginalToolName(chunk.item.name, requestId),
                        arguments: typeof chunk.item.arguments === 'string' ? chunk.item.arguments : JSON.stringify(chunk.item.arguments)
                    }
                }]
            };
            return template;
        }

        if (type === 'response.output_item.done' && chunk.item?.type === 'image_generation_call') {
            // 未带图片时不标记已发送，让 response.completed 中同一项的结果仍能补发。
            const imageMarkdown = this.codexImageGenerationToMarkdown(chunk.item);
            if (!imageMarkdown) {
                return null;
            }
            const template = buildTemplate();
            template.choices[0].delta = {
                role: 'assistant',
                content: imageMarkdown,
                reasoning_content: null,
                tool_calls: null
            };
            state.isFirstChunk = false;
            if (chunk.item.id) {
                state.emittedImageGenerationItems.add(chunk.item.id);
            }
            return template;
        }

        if (type === 'response.completed') {
            const completedOutput = Array.isArray(chunk.response?.output) ? chunk.response.output : [];
            emitTerminalRefusals(completedOutput);
            const results = refusalChunks;
            for (const item of completedOutput) {
                if (item.type !== 'image_generation_call' || (item.id && state.emittedImageGenerationItems.has(item.id))) {
                    continue;
                }

                const imageMarkdown = this.codexImageGenerationToMarkdown(item);
                if (!imageMarkdown) {
                    continue;
                }

                const imageTemplate = buildTemplate();
                imageTemplate.choices[0].delta = {
                    role: 'assistant',
                    content: imageMarkdown,
                    reasoning_content: null,
                    tool_calls: null
                };
                results.push(imageTemplate);
                if (item.id) {
                    state.emittedImageGenerationItems.add(item.id);
                }
            }

            const template = buildTemplate();
            const finishReason = state.functionCallIndex > 0 ? 'tool_calls' : 'stop';
            template.choices[0].delta = {
                role: null,
                content: null,
                reasoning_content: null,
                tool_calls: null
            };
            template.choices[0].finish_reason = finishReason;
            template.choices[0].native_finish_reason = finishReason;
            template.usage = {
                prompt_tokens: chunk.response.usage?.input_tokens || 0,
                completion_tokens: chunk.response.usage?.output_tokens || 0,
                total_tokens: chunk.response.usage?.total_tokens || 0,
                prompt_tokens_details: {
                    cached_tokens: this.getCachedInputTokens(chunk.response.usage)
                }
            };
            if (chunk.response.usage?.output_tokens_details?.reasoning_tokens) {
                template.usage.completion_tokens_details = {
                    reasoning_tokens: chunk.response.usage.output_tokens_details.reasoning_tokens
                };
            }
            // 完成后清理状态
            close();
            results.push(template);
            return results.length === 1 ? results[0] : results;
        }

        return null;
    }

    /**
     * Codex → OpenAI Responses 流式响应转换
     */
    toOpenAIResponsesStreamChunk(chunk, model, requestId) {
        if(true){
            return this.restoreToolNamesInResponsesEvent(chunk, requestId);
        }

        const type = chunk.type;
        const resId = requestId || chunk.response?.id || 'default';
        
        if (!this.streamParams.has(resId)) {
            this.streamParams.set(resId, {
                model: model,
                createdAt: Math.floor(Date.now() / 1000),
                responseID: resId,
                functionCallIndex: -1,
                eventsSent: new Set()
            });
        }
        const state = this.streamParams.get(resId);
        const events = [];

        if (type === 'response.created') {
            state.responseID = chunk.response.id;
            state.model = chunk.response.model || state.model;
            events.push(
                generateResponseCreated(state.responseID, state.model),
                generateResponseInProgress(state.responseID)
            );
            return events;
        }

        if (type === 'response.reasoning_summary_text.delta') {
            events.push({
                type: "response.reasoning_summary_text.delta",
                response_id: state.responseID,
                delta: chunk.delta
            });
            return events;
        }

        if (type === 'response.output_text.delta') {
            if (!state.eventsSent.has('output_item_added')) {
                events.push(generateOutputItemAdded(state.responseID));
                state.eventsSent.add('output_item_added');
            }
            if (!state.eventsSent.has('content_part_added')) {
                events.push(generateContentPartAdded(state.responseID));
                state.eventsSent.add('content_part_added');
            }
            events.push({
                type: "response.output_text.delta",
                response_id: state.responseID,
                delta: chunk.delta
            });
            return events;
        }

        if (type === 'response.output_item.done' && chunk.item?.type === 'function_call') {
            events.push({
                type: "response.output_item.added",
                response_id: state.responseID,
                item: {
                    id: chunk.item.call_id,
                    type: "function_call",
                    name: this.getOriginalToolName(chunk.item.name, requestId),
                    arguments: typeof chunk.item.arguments === 'string' ? chunk.item.arguments : JSON.stringify(chunk.item.arguments),
                    status: "completed"
                }
            });
            events.push({
                type: "response.output_item.done",
                response_id: state.responseID,
                item_id: chunk.item.call_id
            });
            return events;
        }

        if (type === 'response.completed') {
            events.push(
                generateOutputTextDone(state.responseID),
                generateContentPartDone(state.responseID),
                generateOutputItemDone(state.responseID)
            );
            const completedEvent = generateResponseCompleted(state.responseID);
            completedEvent.response.usage = {
                input_tokens: chunk.response.usage?.input_tokens || 0,
                output_tokens: chunk.response.usage?.output_tokens || 0,
                total_tokens: chunk.response.usage?.total_tokens || 0,
                input_tokens_details: {
                    cached_tokens: this.getCachedInputTokens(chunk.response.usage)
                },
                output_tokens_details: {
                    reasoning_tokens: chunk.response.usage?.output_tokens_details?.reasoning_tokens || 0
                }
            };
            events.push(completedEvent);
            this.streamParams.delete(resId);
            this.requestStates.delete(resId);
            return events;
        }

        return null;
    }

    /**
     * Codex → Gemini 流式响应转换
     */
    toGeminiStreamChunk(chunk, model, requestId) {
        const type = chunk.type;
        const resId = requestId || 'gemini_stream_current';
        
        if (!this.streamParams.has(resId)) {
            this.streamParams.set(resId, {
                model: model,
                createdAt: Math.floor(Date.now() / 1000),
                responseID: chunk.response?.id || resId,
                emittedImageGenerationItems: new Set()
            });
        }
        const state = this.streamParams.get(resId);

        const template = {
            candidates: [{
                content: {
                    role: "model",
                    parts: []
                }
            }],
            modelVersion: state.model,
            responseId: state.responseID
        };

        if (type === 'response.reasoning_summary_text.delta') {
            template.candidates[0].content.parts.push({ text: chunk.delta, thought: true });
            return template;
        }

        if (type === 'response.output_text.delta') {
            template.candidates[0].content.parts.push({ text: chunk.delta });
            return template;
        }

        if (type === 'response.output_item.done' && chunk.item?.type === 'function_call') {
            template.candidates[0].content.parts.push({
                functionCall: {
                    name: this.getOriginalToolName(chunk.item.name, requestId),
                    args: this.safeParseToolArguments(chunk.item.arguments)
                }
            });
            return template;
        }

        if (type === 'response.output_item.done' && chunk.item?.type === 'image_generation_call') {
            const imagePart = this.codexImageGenerationToGeminiPart(chunk.item);
            if (!imagePart) {
                return null;
            }
            template.candidates[0].content.parts.push(imagePart);
            if (chunk.item.id) {
                state.emittedImageGenerationItems.add(chunk.item.id);
            }
            return template;
        }

        if (type === 'response.completed') {
            const completedOutput = Array.isArray(chunk.response?.output) ? chunk.response.output : [];
            for (const item of completedOutput) {
                if (item.type !== 'image_generation_call' || (item.id && state.emittedImageGenerationItems.has(item.id))) {
                    continue;
                }

                const imagePart = this.codexImageGenerationToGeminiPart(item);
                if (imagePart) {
                    template.candidates[0].content.parts.push(imagePart);
                }
            }
            template.candidates[0].finishReason = "STOP";
            template.usageMetadata = {
                promptTokenCount: chunk.response.usage?.input_tokens || 0,
                candidatesTokenCount: chunk.response.usage?.output_tokens || 0,
                totalTokenCount: chunk.response.usage?.total_tokens || 0,
                cachedContentTokenCount: this.getCachedInputTokens(chunk.response.usage)
            };
            this.streamParams.delete(resId);
            this.requestStates.delete(resId);
            return template;
        }

        return null;
    }

    /**
     * Codex → Claude 流式响应转换
     */
    toClaudeStreamChunk(chunk, model, requestId) {
        const type = chunk.type;

        // 使用 requestId 作为流状态的隔离 key（并发安全）。
        // 每个请求在 handleStreamRequest 中生成唯一 requestId，
        // 确保同一单例 converter 上的并发流状态完全独立。
        const stateKey = requestId || chunk.response?.id || 'default';

        // response.created 携带 response.id，用它来初始化该请求的流状态
        if (type === 'response.created') {
            const resId = chunk.response.id;
            this.streamParams.set(stateKey, {
                model: model,
                createdAt: Math.floor(Date.now() / 1000),
                responseID: resId,
                blockIndex: 0,
                blockStarted: false,
                currentBlockType: null,
                emittedImageGenerationItems: new Set()
            });
            const state = this.streamParams.get(stateKey);
            return {
                type: "message_start",
                message: {
                    id: state.responseID,
                    type: "message",
                    role: "assistant",
                    content: [],
                    model: state.model,
                    usage: { input_tokens: 0, output_tokens: 0 }
                }
            };
        }

        if (!this.streamParams.has(stateKey)) {
            // 如果还没有状态（比如没有收到 response.created 就收到了其他事件），
            // 用 chunk 中能拿到的信息初始化
            this.streamParams.set(stateKey, {
                model: model,
                createdAt: Math.floor(Date.now() / 1000),
                responseID: chunk.response?.id || stateKey,
                blockIndex: 0,
                blockStarted: false,
                currentBlockType: null,
                emittedImageGenerationItems: new Set()
            });
        }
        const state = this.streamParams.get(stateKey);

        // response.output_item.added 不产生 Claude 输出
        if (type === 'response.output_item.added') {
            return null;
        }

        if (type === 'response.created') {
            // 已在上方处理，不应到达此处
            return null;
        }

        if (type === 'response.reasoning_summary_text.delta') {
            const events = [];
            // If switching from a different block type, close the previous block first
            if (state.blockStarted && state.currentBlockType !== 'thinking') {
                events.push({ type: "content_block_stop", index: state.blockIndex });
                state.blockIndex++;
                state.blockStarted = false;
            }
            // Emit content_block_start on first delta for this thinking block
            if (!state.blockStarted) {
                events.push({
                    type: "content_block_start",
                    index: state.blockIndex,
                    content_block: { type: "thinking", thinking: "" }
                });
                state.blockStarted = true;
                state.currentBlockType = 'thinking';
            }
            events.push({
                type: "content_block_delta",
                index: state.blockIndex,
                delta: { type: "thinking_delta", thinking: chunk.delta }
            });
            return events;
        }

        if (type === 'response.output_text.delta') {
            const events = [];
            // If switching from a different block type, close the previous block first
            if (state.blockStarted && state.currentBlockType !== 'text') {
                events.push({ type: "content_block_stop", index: state.blockIndex });
                state.blockIndex++;
                state.blockStarted = false;
            }
            // Emit content_block_start on first delta for this text block
            if (!state.blockStarted) {
                events.push({
                    type: "content_block_start",
                    index: state.blockIndex,
                    content_block: { type: "text", text: "" }
                });
                state.blockStarted = true;
                state.currentBlockType = 'text';
            }
            events.push({
                type: "content_block_delta",
                index: state.blockIndex,
                delta: { type: "text_delta", text: chunk.delta }
            });
            return events;
        }

        if (type === 'response.output_item.done' && chunk.item?.type === 'function_call') {
            const events = [];
            // Close any open text/thinking block before tool_use
            if (state.blockStarted) {
                events.push({ type: "content_block_stop", index: state.blockIndex });
                state.blockIndex++;
                state.blockStarted = false;
                state.currentBlockType = null;
            }
            events.push(
                {
                    type: "content_block_start",
                    index: state.blockIndex,
                    content_block: {
                        type: "tool_use",
                        id: chunk.item.call_id,
                        name: this.getOriginalToolName(chunk.item.name, requestId),
                        input: {}
                    }
                },
                {
                    type: "content_block_delta",
                    index: state.blockIndex,
                    delta: {
                        type: "input_json_delta",
                        partial_json: typeof chunk.item.arguments === 'string' ? chunk.item.arguments : JSON.stringify(chunk.item.arguments)
                    }
                },
                {
                    type: "content_block_stop",
                    index: state.blockIndex
                }
            );
            state.blockIndex++;
            return events;
        }

        if (type === 'response.output_item.done' && chunk.item?.type === 'image_generation_call') {
            const imageMarkdown = this.codexImageGenerationToMarkdown(chunk.item);
            if (!imageMarkdown) {
                return null;
            }

            const events = [];
            if (state.blockStarted) {
                events.push({ type: "content_block_stop", index: state.blockIndex });
                state.blockIndex++;
                state.blockStarted = false;
                state.currentBlockType = null;
            }
            events.push(
                {
                    type: "content_block_start",
                    index: state.blockIndex,
                    content_block: { type: "text", text: "" }
                },
                {
                    type: "content_block_delta",
                    index: state.blockIndex,
                    delta: { type: "text_delta", text: imageMarkdown }
                },
                {
                    type: "content_block_stop",
                    index: state.blockIndex
                }
            );
            state.blockIndex++;
            if (chunk.item.id) {
                state.emittedImageGenerationItems.add(chunk.item.id);
            }
            return events;
        }

        if (type === 'response.completed') {
            const events = [];
            // Close any open content block before ending the message
            if (state.blockStarted) {
                events.push({ type: "content_block_stop", index: state.blockIndex });
                state.blockIndex++;
                state.blockStarted = false;
                state.currentBlockType = null;
            }

            const completedOutput = Array.isArray(chunk.response?.output) ? chunk.response.output : [];
            for (const item of completedOutput) {
                if (item.type !== 'image_generation_call' || (item.id && state.emittedImageGenerationItems.has(item.id))) {
                    continue;
                }

                const imageMarkdown = this.codexImageGenerationToMarkdown(item);
                if (!imageMarkdown) {
                    continue;
                }

                events.push(
                    {
                        type: "content_block_start",
                        index: state.blockIndex,
                        content_block: { type: "text", text: "" }
                    },
                    {
                        type: "content_block_delta",
                        index: state.blockIndex,
                        delta: { type: "text_delta", text: imageMarkdown }
                    },
                    {
                        type: "content_block_stop",
                        index: state.blockIndex
                    }
                );
                state.blockIndex++;
            }
            events.push(
                {
                    type: "message_delta",
                    delta: { stop_reason: "end_turn" },
                    usage: {
                        input_tokens: chunk.response.usage?.input_tokens || 0,
                        output_tokens: chunk.response.usage?.output_tokens || 0,
                        cache_read_input_tokens: this.getCachedInputTokens(chunk.response.usage)
                    }
                },
                { type: "message_stop" }
            );
            // 清理该请求的流状态
            this.streamParams.delete(stateKey);
            this.requestStates.delete(stateKey);
            return events;
        }

        return null;
    }

}
