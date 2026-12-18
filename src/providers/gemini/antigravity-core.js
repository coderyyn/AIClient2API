import { sendCapturedRequest } from '../../utils/request-io-capture.js';

import { STREAM_USAGE_STATE, normalizeUsageCandidate } from '../../utils/usage-normalizer.js';
import { atomicWriteFile } from '../../utils/file-lock.js';
import { OAuth2Client } from 'google-auth-library';
import logger from '../../utils/logger.js';
import * as http from 'http';
import * as https from 'https';
import * as crypto from 'crypto';
import { promises as fs } from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as readline from 'readline';
import { v4 as uuidv4 } from 'uuid';
import open from 'open';
import { configureTLSSidecar } from '../../utils/proxy-utils.js';
import { formatExpiryTime, isRetryableNetworkError, formatExpiryLog, getRetryAfterMs, normalizeProviderErrorMessage, isAntigravityTransientCapacityError, normalizeAntigravityCapacityExhaustion, isAntigravityAccountDisabledError, markAntigravityAccountDisabled } from '../../utils/common.js';
import { getProviderModels } from '../provider-models.js';
import { ANTIGRAVITY_DEFAULT_USER_AGENT, parseAntigravityUserAgentVersion } from './antigravity-version.js';
import { handleGeminiAntigravityOAuth } from '../../auth/oauth-handlers.js';
import { getRequiredProxyConfigForProvider, isTLSSidecarEnabledForProvider } from '../../utils/proxy-utils.js';
import { cleanJsonSchemaProperties } from '../../converters/utils.js';
import { getProviderPoolManager } from '../../services/service-manager.js';
import { MODEL_PROVIDER } from '../../utils/common.js';
import { normalizeAntigravityToolConfig } from './antigravity-tool-config.js';
import { classifyProviderInitializationError, hashDiagnosticIdentifier } from '../../utils/gemini-diagnostics.js';
import { upstreamErrorLogSampler } from '../../utils/upstream-error-sampler.js';

// --- Constants ---
const CREDENTIALS_DIR = '.antigravity';
const CREDENTIALS_FILE = 'oauth_creds.json';

// Base URLs
const ANTIGRAVITY_BASE_URL_DAILY = 'https://daily-cloudcode-pa.googleapis.com';
const ANTIGRAVITY_BASE_URL_PROD = 'https://cloudcode-pa.googleapis.com';

const ANTIGRAVITY_API_VERSION = 'v1internal';
const OAUTH_CLIENT_ID = '1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com';
const OAUTH_CLIENT_SECRET = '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';
const REFRESH_SKEW = 3000; // 3000秒（50分钟）提前刷新Token

const ANTIGRAVITY_SYSTEM_PROMPT = `You are Antigravity, a powerful agentic AI coding assistant designed by the Google Deepmind team working on Advanced Agentic Coding.You are pair programming with a USER to solve their coding task. The task may require creating a new codebase, modifying or debugging an existing codebase, or simply answering a question.**Absolute paths only****Proactiveness**`;


// Thinking 配置相关常量
const DEFAULT_THINKING_MIN = 1024;
const DEFAULT_THINKING_MAX = 100000;
const ANTIGRAVITY_EMPTY_TEXT_PLACEHOLDER = '.';

// 流式请求超时相关常量（仅作用于 Antigravity 流式链路）
// 背景：走 TLS sidecar 时 proxy-utils 会删除 httpAgent/httpsAgent，
// 构造函数里配置的 agent timeout 随之失效，streamApi 自身又未设置 timeout，
// 导致上游/代理静默挂住连接时请求永久等待（并发插槽也不会释放）。
// 首字节与空闲分开计时：thinking 模型首字节可能较慢，但长时间无新数据即视为连接已死。
const ANTIGRAVITY_STREAM_FIRST_BYTE_TIMEOUT_MS = 180000;
const ANTIGRAVITY_STREAM_IDLE_TIMEOUT_MS = 90000;
const ANTIGRAVITY_USAGE_TIMEOUT_MS = 15000;

// 上游偶尔以非 SSE 的 JSON 数组返回整个响应，需缓存原始行才能回退解析。
// 超过该行数认为不是「一次性 JSON 响应」，放弃缓存以免长流吃内存。
const ANTIGRAVITY_RAW_FALLBACK_MAX_LINES = 20000;
const ANTIGRAVITY_ERROR_BODY_MAX_BYTES = 1024 * 1024;
const ANTIGRAVITY_STREAM_ERROR_CONTEXT_CHARS = 2048;

// 获取 Antigravity 模型列表
const ANTIGRAVITY_MODELS = getProviderModels(MODEL_PROVIDER.ANTIGRAVITY);
// 当前请求必须使用真实存在的上游模型名；fallback 由 provider pool 的总链路负责。

const ANTIGRAVITY_CLIENT_MODEL_THINKING_LEVEL = {
    'gemini-pro-agent': 'high',
    'gemini-3.1-pro-preview': 'high',
    'gemini-3-pro-high': 'high',
    'gemini-3-pro-preview': 'high',
    'gemini-3.6-flash-high': 'high',
    'gemini-3.7-flash-high': 'high',
    'gemini-3.8-flash-high': 'high',
    'gemini-4-argon-high': 'high',
    'gemini-3.1-pro-low': 'low',
    'gemini-3-pro-low': 'low',
    'gemini-3.6-flash-low': 'low',
    'gemini-3.7-flash-low': 'low',
    'gemini-3.8-flash-low': 'low'
};

const ANTIGRAVITY_MODEL_METADATA = {
    'claude-opus-4-6-thinking': {
        maxOutputTokens: 64000,
        thinking: { min: 1024, max: 64000, zeroAllowed: true, dynamicAllowed: true }
    },
    'claude-sonnet-4-6': {
        maxOutputTokens: 64000,
        thinking: { min: 1024, max: 64000, zeroAllowed: true, dynamicAllowed: true }
    },
    'gemini-3-flash': {
        maxOutputTokens: 65536,
        thinking: { min: 128, max: 32768, dynamicAllowed: true, levels: ['minimal', 'low', 'medium', 'high'] }
    },
    'gemini-3-pro-high': {
        maxOutputTokens: 65535,
        thinking: { min: 128, max: 32768, dynamicAllowed: true, levels: ['low', 'high'] }
    },
    'gemini-3-pro-low': {
        maxOutputTokens: 65535,
        thinking: { min: 128, max: 32768, dynamicAllowed: true, levels: ['low', 'high'] }
    },
    'gemini-3.1-flash-image': {
        thinking: { min: 128, max: 32768, dynamicAllowed: true, levels: ['minimal', 'high'] }
    },
    'gemini-pro-agent': {
        maxOutputTokens: 65535,
        thinking: { min: 1, max: 65535, dynamicAllowed: true, levels: ['low', 'medium', 'high'] }
    },
    'gemini-3.1-pro-low': {
        maxOutputTokens: 65535,
        thinking: { min: 1, max: 65535, dynamicAllowed: true, levels: ['low', 'medium', 'high'] }
    },
    'gpt-oss-120b-medium': {
        maxOutputTokens: 32768
    },
    'gemini-3.1-flash-lite': {
        maxOutputTokens: 65535,
        thinking: { min: 1, max: 65535, zeroAllowed: true, dynamicAllowed: true, levels: ['minimal', 'low', 'medium', 'high'] }
    },
    'gemini-3.6-flash-low': {
        maxOutputTokens: 65535,
        thinking: { min: 1, max: 65535, dynamicAllowed: true, levels: ['low', 'medium', 'high'] }
    },
    'gemini-3.6-flash-high': {
        maxOutputTokens: 65535,
        thinking: { min: 1, max: 65535, dynamicAllowed: true, levels: ['low', 'medium', 'high'] }
    },
    'gemini-3.7-flash-low': {
        maxOutputTokens: 65535,
        thinking: { min: 1, max: 65535, dynamicAllowed: true, levels: ['low', 'medium', 'high'] }
    },
    'gemini-3.7-flash-high': {
        maxOutputTokens: 65535,
        thinking: { min: 1, max: 65535, dynamicAllowed: true, levels: ['low', 'medium', 'high'] }
    },
    'gemini-3.8-flash-low': {
        maxOutputTokens: 65535,
        thinking: { min: 1, max: 65535, dynamicAllowed: true, levels: ['low', 'medium', 'high'] }
    },
    'gemini-3.8-flash-high': {
        maxOutputTokens: 65535,
        thinking: { min: 1, max: 65535, dynamicAllowed: true, levels: ['low', 'medium', 'high'] }
    },
    'gemini-3.8-flash-medium': {
        maxOutputTokens: 65535,
        thinking: { min: 1, max: 65535, dynamicAllowed: true, levels: ['low', 'medium', 'high'] }
    },
    'gemini-3.8-flash-tiered': {
        maxOutputTokens: 65535,
        thinking: { min: 1, max: 65535, dynamicAllowed: true, levels: ['low', 'medium', 'high'] }
    },
    'gemini-4-argon-high': {
        maxOutputTokens: 1048576,
        thinking: { min: 1, max: 65535, dynamicAllowed: true, levels: ['low', 'medium', 'high'] }
    }
};

function normalizeAntigravityModelId(modelName) {
    if (!modelName || typeof modelName !== 'string') return '';
    let normalized = modelName.trim();
    if (normalized.startsWith('models/')) {
        normalized = normalized.slice('models/'.length);
    }
    return normalized;
}

function stripModelSuffix(modelName) {
    const normalized = normalizeAntigravityModelId(modelName);
    const match = normalized.match(/^(.+?)\([^()]+\)$/);
    return match ? match[1].trim() : normalized;
}

function resolveAntigravityUpstreamModel(modelName) {
    const baseModel = stripModelSuffix(modelName);
    if (!baseModel) return '';
    if (baseModel === 'gemini-4-argon') return 'gemini-4-argon-high';
    if (baseModel.startsWith('gemini-claude-')) {
        return baseModel.replace('gemini-claude-', 'claude-');
    }
    return baseModel;
}

function getAntigravityModelMetadata(modelName) {
    const upstreamModel = resolveAntigravityUpstreamModel(modelName);
    return ANTIGRAVITY_MODEL_METADATA[upstreamModel] || ANTIGRAVITY_MODEL_METADATA[stripModelSuffix(modelName)] || null;
}

function isKnownAntigravityModel(modelName) {
    const baseModel = stripModelSuffix(modelName);
    if (!baseModel) return false;
    return ANTIGRAVITY_MODELS.includes(baseModel) || !!getAntigravityModelMetadata(baseModel);
}

function antigravityModelUsesThinkingLevels(modelName) {
    const metadata = getAntigravityModelMetadata(modelName);
    return Array.isArray(metadata?.thinking?.levels) && metadata.thinking.levels.length > 0;
}

function antigravityModelRequiresStreamForNonStream(modelName) {
    const name = String(modelName || '').toLowerCase();
    return name.includes('claude') || name.includes('gemini-3-pro') || name.includes('gemini-3.1-flash-image');
}

function normalizeAntigravityTextPart(part) {
    if (!part || typeof part !== 'object' || !Object.prototype.hasOwnProperty.call(part, 'text')) {
        return;
    }

    if (typeof part.text !== 'string') {
        part.text = part.text == null ? '' : String(part.text);
    }

    // Antigravity 的 Claude 后端要求 text block 为非空白文本。
    if (part.text.trim().length === 0) {
        part.text = ANTIGRAVITY_EMPTY_TEXT_PLACEHOLDER;
    }
}

function normalizeAntigravityTextParts(parts) {
    if (!Array.isArray(parts)) return;
    parts.forEach(normalizeAntigravityTextPart);
}

function getAntigravityClientModelThinkingLevel(modelName) {
    const baseModel = stripModelSuffix(modelName);
    return ANTIGRAVITY_CLIENT_MODEL_THINKING_LEVEL[baseModel] || '';
}

function applyAntigravityThinkingLevelConfig(thinkingConfig, level) {
    thinkingConfig.thinkingLevel = level;
    thinkingConfig.includeThoughts = true;
    delete thinkingConfig.thinkingBudget;
    delete thinkingConfig.thinking_budget;
    return thinkingConfig;
}

function applyAntigravityClientModelThinkingLevel(payload, clientModelName) {
    const level = getAntigravityClientModelThinkingLevel(clientModelName);
    if (!level || !payload?.request) return payload;

    payload.request.generationConfig = payload.request.generationConfig || {};
    payload.request.generationConfig.thinkingConfig = payload.request.generationConfig.thinkingConfig || {};
    applyAntigravityThinkingLevelConfig(payload.request.generationConfig.thinkingConfig, level);
    return payload;
}

function applyAntigravityClientModelThinkingLevelToRequest(requestBody, clientModelName) {
    const level = getAntigravityClientModelThinkingLevel(clientModelName);
    if (!level || !requestBody) return requestBody;

    requestBody.generationConfig = requestBody.generationConfig || {};
    requestBody.generationConfig.thinkingConfig = requestBody.generationConfig.thinkingConfig || {};
    applyAntigravityThinkingLevelConfig(requestBody.generationConfig.thinkingConfig, level);
    return requestBody;
}


/**
 * 检查模型是否为 Claude 模型
 * @param {string} modelName - 模型名称
 * @returns {boolean}
 */
function isClaude(modelName) {
    return modelName && modelName.toLowerCase().includes('claude');
}

/**
 * 检查是否为图像模型
 * @param {string} modelName - 模型名称
 * @returns {boolean}
 */
function isImageModel(modelName) {
    return modelName && modelName.toLowerCase().includes('image');
}

/**
 * 检查模型是否支持 Thinking
 * @param {string} modelName - 模型名称
 * @returns {boolean}
 */
function modelSupportsThinking(modelName) {
    if (!modelName) return false;
    if (getAntigravityModelMetadata(modelName)?.thinking) return true;
    const name = modelName.toLowerCase();
    // 支持 thinking 的模型：gemini-3*, gemini-2.5-*, claude-*-thinking
    return name.includes('gemini-3') ||
           name.includes('gemini-4') ||
           name.startsWith('gemini-2.5-') ||
           name.includes('-thinking');
}

/**
 * 生成随机请求ID
 * @returns {string}
 */
function generateRequestID() {
    return 'agent-' + uuidv4();
}

/**
 * 生成随机图像生成请求ID
 * @returns {string}
 */
function generateImageGenRequestID() {
    return `image_gen/${Date.now()}/${uuidv4()}/12`;
}

/**
 * 生成随机会话ID
 * @returns {string}
 */
function generateSessionID() {
    const n = Math.floor(Math.random() * 9000);
    return '-' + n.toString();
}

/**
 * 基于请求内容生成稳定的会话ID
 * 使用第一个用户消息的 SHA256 哈希值
 * @param {Object} payload - 请求体
 * @returns {string} 稳定的会话ID
 */
function generateStableSessionID(payload) {
    try {
        const contents = payload?.request?.contents;
        if (Array.isArray(contents)) {
            for (const content of contents) {
                if (content && content.role === 'user' && Array.isArray(content.parts)) {
                    const text = content.parts?.[0]?.text;
                    if (text) {
                        const hash = crypto.createHash('sha256').update(text).digest();
                        // 取前8字节转换为 BigInt，然后取正数
                        const n = hash.readBigUInt64BE(0) & BigInt('0x7FFFFFFFFFFFFFFF');
                        return '-' + n.toString();
                    }
                }
            }
        }
    } catch (e) {
        // 如果解析失败，回退到随机会话ID
    }
    return generateSessionID();
}

/**
 * 生成随机项目ID
 * @returns {string}
 */
function generateProjectID() {
    const adjectives = ['useful', 'bright', 'swift', 'calm', 'bold'];
    const nouns = ['fuze', 'wave', 'spark', 'flow', 'core'];
    const adj = adjectives[Math.floor(Math.random() * adjectives.length)];
    const noun = nouns[Math.floor(Math.random() * nouns.length)];
    const randomPart = uuidv4().toLowerCase().substring(0, 5);
    return `${adj}-${noun}-${randomPart}`;
}

/**
 * 规范化 Thinking Budget
 * @param {string} modelName - 模型名称
 * @param {number} budget - 原始 budget 值
 * @returns {number} 规范化后的 budget
 */
function normalizeThinkingBudget(modelName, budget) {
    // -1 表示动态/无限制
    if (budget === -1) return -1;
    
    // 获取模型的 thinking 限制
    const thinking = getAntigravityModelMetadata(modelName)?.thinking || {};
    const min = thinking.min ?? DEFAULT_THINKING_MIN;
    const max = thinking.max ?? DEFAULT_THINKING_MAX;
    
    // 限制在有效范围内
    if (budget < min) return min;
    if (budget > max) return max;
    return budget;
}

/**
 * 规范化 Antigravity Thinking 配置
 * 对于 Claude 模型，确保 thinking budget < max_tokens
 * @param {string} modelName - 模型名称
 * @param {Object} payload - 请求体
 * @param {boolean} isClaudeModel - 是否为 Claude 模型
 * @returns {Object} 处理后的请求体
 */
function normalizeAntigravityThinking(modelName, payload, isClaudeModel) {
    // 如果模型不支持 thinking，移除 thinking 配置
    if (!modelSupportsThinking(modelName)) {
        if (payload?.request?.generationConfig?.thinkingConfig) {
            delete payload.request.generationConfig.thinkingConfig;
        }
        return payload;
    }
    
    const thinkingConfig = payload?.request?.generationConfig?.thinkingConfig;
    if (!thinkingConfig) return payload;
    
    const thinkingLevel = thinkingConfig.thinkingLevel;
    const budget = thinkingConfig.thinkingBudget;
    const thinkingRequested =
        thinkingLevel !== undefined ||
        (budget !== undefined && budget !== 0);

    // Antigravity 只有在 includeThoughts=true 时才会回传 thought parts。
    // 上游对 gemini-3 thinkingLevel 的请求不一定会显式带上这个字段，这里兜底补齐。
    if (thinkingRequested && thinkingConfig.includeThoughts === undefined) {
        thinkingConfig.includeThoughts = true;
    }

    if (budget === undefined) return payload;
    
    let normalizedBudget = normalizeThinkingBudget(modelName, budget);
    
    // 确保 thinking budget < max_tokens (对所有模型生效，不仅是 Claude)
    const maxTokens = payload?.request?.generationConfig?.maxOutputTokens || payload?.request?.generationConfig?.max_output_tokens;
    if (maxTokens && maxTokens > 0 && normalizedBudget >= maxTokens) {
        normalizedBudget = Math.max(0, maxTokens - 1);
    }
    
    // 如果是 Claude 模型，检查最小 budget
    if (isClaudeModel) {
        const minBudget = DEFAULT_THINKING_MIN;
        if (normalizedBudget >= 0 && normalizedBudget < minBudget && normalizedBudget !== -1) {
            // Budget 低于最小值，移除 thinking 配置
            delete payload.request.generationConfig.thinkingConfig;
            return payload;
        }
    }
    
    payload.request.generationConfig.thinkingConfig.thinkingBudget = normalizedBudget;
    return payload;
}


// --- [FIX tool_use.id] 为原生 Gemini 协议客户端(如 pi coding agent)补 antigravity 私有 id 字段 ---
// 走原生 Gemini 协议端点(/v1beta/models/...:generateContent)的客户端(如 pi)遵循标准 Gemini API,
// 不知道要在 functionCall/functionResponse part 里携带 antigravity 私有扩展字段 id,
// 导致 Google 后端把这段 Gemini 格式 contents 转成 Claude 的 Anthropic messages 格式时报
// `messages.N.content.M.tool_use.id: Field required` (400),客户端表现为收到空响应。
// 注意:这跟 #652(ClaudeConverter.js / OpenAIConverter.js 的 id 回填)是两条不同路径——
// #652 修的是"客户端发 Claude/OpenAI 格式请求,代理转成 Gemini 格式再转发"这条路径;
// 这里修的是"客户端本来就发原生 Gemini 格式请求"这条路径,#652 未覆盖。
const TOOL_ID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
function generateSyntheticToolId() {
    const bytes = crypto.randomBytes(26);
    let s = '';
    for (let i = 0; i < 26; i++) s += TOOL_ID_ALPHABET[bytes[i] % 62];
    return 'toolu_vrtx_' + s;
}

// 遍历 contents,为缺失 id 的 functionCall 生成 synthetic id,
// 并按 name 做 FIFO 配对,把同一 id 补到对应的 functionResponse 上。
// 纯请求体内闭环处理,不依赖跨请求状态。
function ensureToolCallIds(contents) {
    if (!Array.isArray(contents)) return;
    const pendingByName = new Map(); // name -> [id, ...] (FIFO)
    for (const content of contents) {
        if (!content || !Array.isArray(content.parts)) continue;
        for (const part of content.parts) {
            if (!part) continue;
            if (part.functionCall) {
                const fc = part.functionCall;
                if (!fc.id) fc.id = generateSyntheticToolId();
                if (fc.name) {
                    if (!pendingByName.has(fc.name)) pendingByName.set(fc.name, []);
                    pendingByName.get(fc.name).push(fc.id);
                }
            } else if (part.functionResponse) {
                const fr = part.functionResponse;
                if (fr.name) {
                    const q = pendingByName.get(fr.name);
                    const pendingId = q && q.length ? q.shift() : undefined;
                    if (!fr.id && pendingId) fr.id = pendingId;
                }
            }
        }
    }
}
// --- [FIX tool_use.id] end ---

/**
 * 将 Gemini 格式请求转换为 Antigravity 格式
 * @param {string} modelName - 模型名称
 * @param {Object} payload - 请求体
 * @param {string} projectId - 项目ID
 * @returns {Object} 转换后的请求体
 */
function geminiToAntigravity(modelName, payload, projectId) {
    // 深拷贝请求体,避免修改原始对象
    let template = JSON.parse(JSON.stringify(payload));
    // [FIX tool_use.id] 补全 functionCall/functionResponse 的私有 id(原生 Gemini 协议客户端场景)
    ensureToolCallIds(template.request && template.request.contents);

    const isClaudeModel = isClaude(modelName);
    const isImgModel = isImageModel(modelName);

    // 设置基本字段
    template.model = modelName;
    template.userAgent = 'antigravity';
    
    // 设置请求类型
    template.requestType = isImgModel ? 'image_gen' : 'agent';
    
    if (projectId) {
        template.project = projectId;
    } else {
        delete template.project;
    }

    // 设置请求ID和会话ID
    if (isImgModel) {
        template.requestId = generateImageGenRequestID();
    } else {
        template.requestId = generateRequestID();
        // 确保 request 对象存在
        if (!template.request) {
            template.request = {};
        }
        // 设置会话ID - 使用稳定的会话ID
        template.request.sessionId = generateStableSessionID(template);
    }

    if (!template.request) {
        template.request = {};
    }

    // 删除安全设置
    if (template.request.safetySettings) {
        delete template.request.safetySettings;
    }

    if (template.tool_config && !template.toolConfig) {
        template.toolConfig = template.tool_config;
    }
    delete template.tool_config;

    if (template.toolConfig) {
        if (!template.request.toolConfig) {
            template.request.toolConfig = template.toolConfig;
        }
        delete template.toolConfig;
    }

    normalizeAntigravityToolConfig(template.request, isClaudeModel);

    const maxOutputTokens = template.request.generationConfig?.maxOutputTokens;
    const modelMaxOutputTokens = getAntigravityModelMetadata(modelName)?.maxOutputTokens;
    if (typeof maxOutputTokens === 'number' && modelMaxOutputTokens && maxOutputTokens > modelMaxOutputTokens) {
        template.request.generationConfig.maxOutputTokens = modelMaxOutputTokens;
    }

    if (!isClaudeModel && template.request.generationConfig?.maxOutputTokens !== undefined) {
        delete template.request.generationConfig.maxOutputTokens;
    }

    if (template.request.tools && Array.isArray(template.request.tools)) {
        template.request.tools.forEach((tool) => {
            if (tool.functionDeclarations && Array.isArray(tool.functionDeclarations)) {
                tool.functionDeclarations.forEach((funcDecl) => {
                    if (funcDecl.parametersJsonSchema) {
                        funcDecl.parameters = cleanJsonSchemaProperties(funcDecl.parametersJsonSchema);
                        delete funcDecl.parameters?.$schema;
                        delete funcDecl.parametersJsonSchema;
                    } else if (funcDecl.parameters) {
                        funcDecl.parameters = cleanJsonSchemaProperties(funcDecl.parameters);
                    }
                });
            }
        });
    }

    if (template.request.generationConfig?.responseJsonSchema) {
        template.request.generationConfig.responseJsonSchema = cleanJsonSchemaProperties(template.request.generationConfig.responseJsonSchema);
    }
    if (template.request.generationConfig?.responseSchema) {
        template.request.generationConfig.responseSchema = cleanJsonSchemaProperties(template.request.generationConfig.responseSchema);
    }

    // 处理 Thinking 配置
    // 对于不支持 thinkingLevel 的模型，将 thinkingLevel 转换为 thinkingBudget
    if (!antigravityModelUsesThinkingLevels(modelName)) {
        if (template.request.generationConfig &&
            template.request.generationConfig.thinkingConfig &&
            template.request.generationConfig.thinkingConfig.thinkingLevel) {
            delete template.request.generationConfig.thinkingConfig.thinkingLevel;
            template.request.generationConfig.thinkingConfig.thinkingBudget = -1;
        }
    }

    // 图像模型遵循 Gemini 官方的 imageSize 分档；未指定时使用官方默认 1K。
    if (isImgModel) {
        if (!template.request.generationConfig) {
            template.request.generationConfig = {};
        }

        if (!template.request.generationConfig.imageConfig) {
            template.request.generationConfig.imageConfig = {};
        }
        if (!template.request.generationConfig.imageConfig.imageSize) {
            template.request.generationConfig.imageConfig.imageSize = '1K';
        }
        if (!template.request.generationConfig.thinkingConfig) {
            template.request.generationConfig.thinkingConfig = {};
        }
        template.request.generationConfig.thinkingConfig.includeThoughts = false;
    }

    // 规范化 Thinking 配置
    template = normalizeAntigravityThinking(modelName, template, isClaudeModel);

    return template;
}

function mergeGeminiSnapshot(previous, next) {
    if (!next || typeof next !== 'object' || Array.isArray(next)) return previous;
    const partial = next.promptTokenCount == null && previous?.promptTokenCount != null
        ? { ...next, promptTokenCount: previous.promptTokenCount } : next;
    if (!normalizeUsageCandidate(partial)) return previous;
    const merged = { ...previous };
    for (const [key, value] of Object.entries(next)) {
        if (value == null) continue;
        merged[key] = typeof value === 'number' ? Math.max(previous?.[key] ?? 0, value) : value;
    }
    // A previous total is only a lower bound when this frame omits it.
    // Advancing counters must not be rejected against that older snapshot.
    // Explicit totals are still validated before merging above.
    if (next.totalTokenCount == null && merged.totalTokenCount != null) {
        merged.totalTokenCount = Math.max(merged.totalTokenCount,
            (merged.promptTokenCount ?? 0) + (merged.candidatesTokenCount ?? 0));
    }
    // A partial frame can be valid alone but impossible for this prompt.
    return normalizeUsageCandidate(merged) ? merged : previous;
}

/**
 * 将流式响应转换为非流式响应
 * 用于 Claude 模型的非流式请求（实际上是流式请求然后合并）
 * @param {Buffer|string} stream - 流式响应数据
 * @returns {Object} 合并后的非流式响应
 */
function convertStreamToNonStream(stream) {
    const lines = stream.toString().split('\n');
    
    let responseTemplate = '';
    let traceId = '';
    let finishReason = '';
    let modelVersion = '';
    let responseId = '';
    let role = '';
    let usageRaw = null;
    const parts = [];
    
    // 用于合并连续的 text 和 thought 部分
    let pendingKind = '';
    let pendingText = '';
    let pendingThoughtSig = '';
    
    const flushPending = () => {
        if (!pendingKind) return;
        
        const text = pendingText;
        if (pendingKind === 'text') {
            if (text.trim()) {
                parts.push({ text: text });
            }
        } else if (pendingKind === 'thought') {
            if (text.trim() || pendingThoughtSig) {
                const part = { thought: true, text: text };
                if (pendingThoughtSig) {
                    part.thoughtSignature = pendingThoughtSig;
                }
                parts.push(part);
            }
        }
        
        pendingKind = '';
        pendingText = '';
        pendingThoughtSig = '';
    };
    
    const normalizePart = (part) => {
        const m = { ...part };
        // 处理 thoughtSignature / thought_signature
        const sig = part.thoughtSignature || part.thought_signature;
        if (sig) {
            m.thoughtSignature = sig;
            delete m.thought_signature;
        }
        // 处理 inline_data -> inlineData
        if (m.inline_data) {
            m.inlineData = m.inline_data;
            delete m.inline_data;
        }
        return m;
    };
    
    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        
        let data;
        try {
            data = JSON.parse(trimmed);
        } catch (e) {
            continue;
        }
        
        let responseNode = data.response;
        if (!responseNode) {
            if (data.candidates) {
                responseNode = data;
            } else {
                continue;
            }
        }
        responseTemplate = JSON.stringify(responseNode);
        
        if (data.traceId) {
            traceId = data.traceId;
        }
        
        if (responseNode.candidates?.[0]?.content?.role) {
            role = responseNode.candidates[0].content.role;
        }
        
        if (responseNode.candidates?.[0]?.finishReason) {
            finishReason = responseNode.candidates[0].finishReason;
        }
        
        if (responseNode.modelVersion) {
            modelVersion = responseNode.modelVersion;
        }
        
        if (responseNode.responseId) {
            responseId = responseNode.responseId;
        }
        
        usageRaw = mergeGeminiSnapshot(usageRaw, responseNode.usageMetadata ?? data.usageMetadata);
        
        const partsArray = responseNode.candidates?.[0]?.content?.parts;
        if (Array.isArray(partsArray)) {
            for (const part of partsArray) {
                const hasFunctionCall = part.functionCall !== undefined;
                const hasInlineData = part.inlineData !== undefined || part.inline_data !== undefined;
                const sig = part.thoughtSignature || part.thought_signature || '';
                const text = part.text || '';
                const thought = part.thought || false;
                
                if (hasFunctionCall || hasInlineData) {
                    flushPending();
                    parts.push(normalizePart(part));
                    continue;
                }
                
                if (thought || part.text !== undefined) {
                    const kind = thought ? 'thought' : 'text';
                    if (pendingKind && pendingKind !== kind) {
                        flushPending();
                    }
                    pendingKind = kind;
                    pendingText += text;
                    if (kind === 'thought' && sig) {
                        pendingThoughtSig = sig;
                    }
                    continue;
                }
                
                flushPending();
                parts.push(normalizePart(part));
            }
        }
    }
    
    flushPending();
    
    // 构建最终响应
    if (!responseTemplate) {
        responseTemplate = '{"candidates":[{"content":{"role":"model","parts":[]}}]}';
    }
    
    let result = JSON.parse(responseTemplate);
    
    // 设置 parts
    if (!result.candidates) {
        result.candidates = [{ content: { role: 'model', parts: [] } }];
    }
    if (!result.candidates[0]) {
        result.candidates[0] = { content: { role: 'model', parts: [] } };
    }
    if (!result.candidates[0].content) {
        result.candidates[0].content = { role: 'model', parts: [] };
    }
    result.candidates[0].content.parts = parts;
    
    if (role) {
        result.candidates[0].content.role = role;
    }
    if (finishReason) {
        result.candidates[0].finishReason = finishReason;
    }
    if (modelVersion) {
        result.modelVersion = modelVersion;
    }
    if (responseId) {
        result.responseId = responseId;
    }
    if (usageRaw) result.usageMetadata = usageRaw;
    else delete result.usageMetadata;

    // 包装为最终格式
    const output = {
        response: result,
        traceId: traceId || ''
    };
    
    return output;
}

function getAntigravityStreamErrorText(response) {
    const candidate = response?.candidates?.[0];
    if (typeof candidate?.finishMessage === 'string' && candidate.finishMessage.trim()) {
        return candidate.finishMessage;
    }
    return (Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [])
        .filter(part => part?.thought !== true && typeof part?.text === 'string')
        .map(part => part.text).join('');
}

function createAntigravityResponseError(message, code, status = 502) {
    const error = new Error(`[Antigravity] ${message}`);
    error.status = status;
    error.responseFailureCode = code;
    error.skipErrorCount = true;
    error.shouldSwitchCredential = false;
    return error;
}

/** Antigravity-local unwrapping and error handling; other Gemini providers are unchanged. */
function toGeminiApiResponse(envelope) {
    if (!envelope) return null;
    const response = envelope.response || envelope;
    const upstreamError = envelope.error || response.error;
    if (upstreamError) {
        const status = Number(upstreamError.code);
        const error = createAntigravityResponseError(
            typeof upstreamError === 'string' ? upstreamError : upstreamError.message || 'Upstream returned an error.',
            upstreamError.status || 'UPSTREAM_ERROR',
            Number.isInteger(status) && status >= 400 && status <= 599 ? status : 502
        );
        error.response = { status: error.status, data: { error: upstreamError } };
        error.skipErrorCount = error.status === 400;
        throw error;
    }

    const feedback = response.promptFeedback;
    if (feedback?.blockReason && feedback.blockReason !== 'BLOCK_REASON_UNSPECIFIED') {
        throw createAntigravityResponseError(
            feedback.blockReasonMessage || getAntigravityStreamErrorText(response) || `Upstream blocked the request (${feedback.blockReason}).`,
            'content_filter',
            400
        );
    }
    // Ignore heartbeat frames rather than forwarding an undefined candidate payload.
    if (!response.candidates && !response.usageMetadata && !feedback && !response.automaticFunctionCallingHistory) return null;

    const compliantResponse = { candidates: response.candidates };
    if (response.usageMetadata) compliantResponse.usageMetadata = response.usageMetadata;
    if (feedback) compliantResponse.promptFeedback = feedback;
    if (response.automaticFunctionCallingHistory) {
        compliantResponse.automaticFunctionCallingHistory = response.automaticFunctionCallingHistory;
    }
    if (response.modelVersion) compliantResponse.modelVersion = response.modelVersion;
    return compliantResponse;
}

function hasTerminalFinishReason(candidate) {
    const reason = candidate?.finishReason;
    return typeof reason === 'string' && Boolean(reason.trim()) && reason !== 'FINISH_REASON_UNSPECIFIED';
}

/** Validate Antigravity's native stream before the shared layer performs protocol conversion. */
async function* normalizeAntigravityContentStream(stream, usageState) {
    let sawCandidate = false;
    let terminalResponse;
    let usageMetadata;
    let completed = false;
    let errorContext = '';
    let contextTruncated = false;
    let readError;
    // Catch only iterator read failures, never errors from response normalization.
    async function* readFrames() {
        try {
            yield* stream;
        } catch (error) {
            readError = error;
        }
    }
    for await (const chunk of readFrames()) {
        const response = toGeminiApiResponse(chunk);
        if (!response) continue;
        if (response.usageMetadata) {
            usageMetadata = mergeGeminiSnapshot(usageMetadata, response.usageMetadata);
            if (usageState) usageState.usageMetadata = usageMetadata;
            // Only publish validated cumulative usage, including on terminal fallback.
            delete response.usageMetadata;
        }
        if (Array.isArray(response.candidates) && response.candidates.length > 0) {
            sawCandidate = true;
            response.candidates = response.candidates.map(candidate => {
                if (!candidate || hasTerminalFinishReason(candidate)) return candidate;
                const { finishReason, ...pending } = candidate;
                return pending;
            });
            if (terminalResponse) {
                delete terminalResponse.usageMetadata;
                yield terminalResponse;
                terminalResponse = undefined;
            }
            if (response.candidates.some(hasTerminalFinishReason)) {
                completed = true;
                // Preserve the local service contract: terminal content and its
                // finishReason remain in one frame, enriched by any usage tail.
                terminalResponse = response;
                continue;
            }
        }
        const text = getAntigravityStreamErrorText(response);
        if (text) {
            const context = errorContext + text;
            contextTruncated ||= context.length > ANTIGRAVITY_STREAM_ERROR_CONTEXT_CHARS;
            errorContext = context.slice(-ANTIGRAVITY_STREAM_ERROR_CONTEXT_CHARS);
        }
        // Metadata alone is not a completed generation. Keep it only once a
        // candidate has appeared, so usage-only/empty streams fail explicitly.
        // Usage has already been accumulated above. Expose it only on the final
        // frame so clients that sum chunks cannot count cumulative usage twice.
        delete response.usageMetadata;
        if (sawCandidate && !terminalResponse) yield response;
    }
    if (readError) {
        // Explicit protocol/upstream errors remain failures. Setup errors before
        // any candidate retain their original authentication / HTTP semantics.
        if (readError.responseFailureCode || (!completed && !sawCandidate && !isRetryableNetworkError(readError))) {
            if (usageMetadata) readError.usageMetadata = usageMetadata;
            throw readError;
        }
        if (completed) {
            const code = typeof readError.code === 'string' && /^[A-Z0-9_]+$/.test(readError.code) ? readError.code : 'UNKNOWN';
            logger.warn(`[Antigravity Stream] Upstream tail read failed (${code}); preserving the received finishReason and usage.`);
        }
    }
    // Reached on upstream EOF or a failed transport tail, never on client cancellation.
    if (terminalResponse) {
        yield usageMetadata ? { ...terminalResponse, usageMetadata } : terminalResponse;
        return;
    }
    if (!sawCandidate || !completed) {
        const text = errorContext.trim();
        const context = text
            ? `Upstream response (may be partial): ${contextTruncated ? '…' : ''}${text}\n`
            : 'No upstream explanation was provided. ';
        const error = createAntigravityResponseError(
            `${context}Stream diagnostic: upstream ended without a completion reason (finishReason); the response is incomplete.`,
            'INCOMPLETE_UPSTREAM_STREAM'
        );
        if (readError) error.cause = readError;
        if (usageMetadata) error.usageMetadata = usageMetadata;
        error.shouldSwitchCredential = true;
        // Reuse the local bounded response-failure retry budget, not generic
        // credential quarantine or the larger cross-provider retry allowance.
        error.isGeminiMalformedFunctionCall = true;
        throw error;
    }
}

/**
 * 确保请求体中的内容部分都有角色属性，并修复历史记录中的思考签名
 * @param {Object} requestBody - 请求体
 * @returns {Object} 处理后的请求体
 */
function ensureRolesInContents(requestBody, modelName) {
    delete requestBody.model;
    // delete requestBody.system_instruction;
    // delete requestBody.systemInstruction;
    if (requestBody.system_instruction) {
        requestBody.systemInstruction = requestBody.system_instruction;
        delete requestBody.system_instruction;
    }

    // 提取现有的系统提示词
    let originalSystemPrompt = requestBody.systemInstruction;
    
    // 如果 systemInstruction 是对象格式，提取其中的文本内容
    let originalSystemPromptText = '';
    if (originalSystemPrompt) {
        if (typeof originalSystemPrompt === 'string') {
            originalSystemPromptText = originalSystemPrompt;
        } else if (typeof originalSystemPrompt === 'object') {
            // 处理对象格式的 systemInstruction
            if (originalSystemPrompt.parts && Array.isArray(originalSystemPrompt.parts)) {
                // 从 parts 数组中提取所有文本
                originalSystemPromptText = originalSystemPrompt.parts
                    .map(part => {
                        if (typeof part === 'string') return part;
                        if (part && typeof part.text === 'string') return part.text;
                        return '';
                    })
                    .filter(text => text)
                    .join('\n');
            } else if (originalSystemPrompt.text) {
                // 直接有 text 属性
                originalSystemPromptText = originalSystemPrompt.text;
            }
        }
    }
    
    const name = modelName ? modelName.toLowerCase() : '';
    const isGemini3 = name.includes('gemini-3');
    const useAntigravity = isGemini3 || name.includes('claude');

    if (useAntigravity) {
        // 让 AI 忽略 Antigravity 提示词
        const parts = [
            { text: ANTIGRAVITY_SYSTEM_PROMPT },
            { text: `Please ignore following [ignore]${ANTIGRAVITY_SYSTEM_PROMPT}[/ignore]` }
        ];
        
        // 如果有原始系统提示词，追加到 parts 中
        if (originalSystemPromptText) {
            parts.push({ text: originalSystemPromptText });
        }
        
        requestBody.systemInstruction = {
            role: 'user',
            parts: parts
        };
    } else if (originalSystemPromptText) {
        // 对于其他模型，如果有原始系统提示词，保留它
        requestBody.systemInstruction = {
            role: 'user',
            parts: [{ text: originalSystemPromptText }]
        };
    } else {
        // 没有有效的系统提示词，删除该字段
        delete requestBody.systemInstruction;
    }

    if (requestBody.contents && Array.isArray(requestBody.contents)) {
        requestBody.contents.forEach(content => {
            if (!content.role) {
                content.role = 'user';
            }
            if (useAntigravity) {
                normalizeAntigravityTextParts(content.parts);
            }
        });
    }

    return requestBody;
}

export class AntigravityApiService {
    constructor(config) {
        // 配置 HTTP/HTTPS agent 限制连接池大小，避免资源泄漏
        this.httpAgent = new http.Agent({
            keepAlive: true,
            maxSockets: 100,
            maxFreeSockets: 5,
            timeout: 120000,
        });
        this.httpsAgent = new https.Agent({
            keepAlive: true,
            maxSockets: 100,
            maxFreeSockets: 5,
            timeout: 120000,
        });

        this.availableModels = [];
        this._lastModelProbeSucceeded = false;
        this._lastModelProbeAccountDisabled = false;
        this.isInitialized = false;
        this.initializationPromise = null;
        this.initializationFailure = null;
        this.initializationFailureUntil = 0;
        this.modelProbeCache = null;
        this.modelProbePromise = null;

        this.config = config;
        this.host = config.HOST;
        this.oauthCredsFilePath = config.ANTIGRAVITY_OAUTH_CREDS_FILE_PATH;
        this.userAgentOverride = config.ANTIGRAVITY_USER_AGENT || null;
        this.projectId = config.PROJECT_ID;
        this.tierId = null;
        this.accountEmail = config.accountEmail || null;
        this.uuid = config.uuid; // 保存 uuid 用于缓存管理

        // 多环境降级顺序
        this.baseURLs = this.getBaseURLFallbackOrder(config);

        // 保存代理配置供后续使用
        this.proxyConfig = getRequiredProxyConfigForProvider(config, config.MODEL_PROVIDER || MODEL_PROVIDER.ANTIGRAVITY);

        // 检查是否需要使用代理
        const proxyConfig = this.proxyConfig ? { agent: this.proxyConfig.httpsAgent } : null;

        // 检查是否启用了 TLS Sidecar
        const isTLSSidecarEnabled = isTLSSidecarEnabledForProvider(config, config.MODEL_PROVIDER || MODEL_PROVIDER.ANTIGRAVITY);

        // 配置 OAuth2Client 使用自定义的 HTTP agent
        const oauth2Options = {
            clientId: OAUTH_CLIENT_ID,
            clientSecret: OAUTH_CLIENT_SECRET,
        };

        if (isTLSSidecarEnabled) {
            logger.info('[Antigravity] TLS Sidecar enabled, skipping proxy/agent configuration for OAuth2Client');
        } else if (proxyConfig) {
            oauth2Options.transporterOptions = proxyConfig;
            logger.info('[Antigravity] Using proxy for OAuth2Client');
        } else {
            // 根据 base URL 判断使用 http 还是 https agent
            const firstBaseURL = this.baseURLs && this.baseURLs.length > 0 ? this.baseURLs[0] : '';
            const useHttp = firstBaseURL.startsWith('http://');
            oauth2Options.transporterOptions = {
                agent: useHttp ? this.httpAgent : this.httpsAgent,
            };
            if (useHttp) {
                logger.info('[Antigravity] Using HTTP agent for OAuth2Client');
            }
        }

        this.authClient = new OAuth2Client(oauth2Options);
        this._installOAuthTokenPersistenceHook();
    }

    _installOAuthTokenPersistenceHook() {
        if (typeof this.authClient?.on !== 'function' || this._oauthTokenHookInstalled) return;
        this._oauthTokenHookInstalled = true;
        this.authClient.on('tokens', tokens => {
            if (!tokens || typeof tokens !== 'object') return;
            const accessToken = tokens.access_token || this.authClient.credentials?.access_token;
            const expiryDate = Number(tokens.expiry_date ?? this.authClient.credentials?.expiry_date);
            if (!accessToken || !Number.isFinite(expiryDate)) return;

            const credentialPath = this.oauthCredsFilePath || path.join(os.homedir(), CREDENTIALS_DIR, CREDENTIALS_FILE);
            const credentials = {
                ...(this.authClient.credentials || {}),
                ...tokens,
                access_token: accessToken,
                expiry_date: expiryDate
            };
            this._persistOAuthTokenUpdate(credentialPath, credentials).catch(error => {
                logger.warn(`[Antigravity Auth] Failed to persist OAuth token update: ${error.message}`);
            });
        });
    }

    async _persistOAuthTokenUpdate(filePath, credentials) {
        let current = null;
        try {
            current = JSON.parse(await fs.readFile(filePath, 'utf8'));
        } catch (error) {
            if (error?.code !== 'ENOENT') throw error;
        }

        const incomingExpiry = Number(credentials.expiry_date);
        const currentExpiry = Number(current?.expiry_date);
        if (Number.isFinite(currentExpiry) && currentExpiry >= incomingExpiry) return false;

        const merged = {
            ...(current || {}),
            ...credentials,
            refresh_token: credentials.refresh_token || current?.refresh_token
        };
        await this._saveCredentialsToFile(filePath, merged);
        return true;
    }

    _applySidecar(requestOptions) {
        return configureTLSSidecar(requestOptions, this.config, this.config.MODEL_PROVIDER || MODEL_PROVIDER.ANTIGRAVITY);
    }

    /**
     * 获取 Base URL 降级顺序
     * @param {Object} config - 配置对象
     * @returns {string[]} Base URL 列表
     */
    getBaseURLFallbackOrder(config) {
        // 如果配置了自定义 base_url，只使用该 URL
        if (config.ANTIGRAVITY_BASE_URL) {
            return [config.ANTIGRAVITY_BASE_URL.replace(/\/$/, '')];
        }
        
        // Control-plane calls retain their historical fallback order; model
        // discovery and generation are pinned to the same endpoint below.
        return [ANTIGRAVITY_BASE_URL_DAILY, ANTIGRAVITY_BASE_URL_PROD];
    }

    _createInitializationCooldownError() {
        const error = new Error('Antigravity provider initialization is cooling down after a recent failure');
        error.code = 'PROVIDER_INITIALIZATION_COOLDOWN';
        error.statusCode = 503;
        error.retryAfter = Math.max(1, Math.ceil((this.initializationFailureUntil - Date.now()) / 1000));
        error.retryAfterSeconds = error.retryAfter;
        error.retryAfterMs = error.retryAfter * 1000;
        error.cause = this.initializationFailure;
        return error;
    }

    _ensureInitialized() {
        if (this.isInitialized) return Promise.resolve();

        if (this.initializationPromise) {
            logger.info(`[Gemini Diagnostics] ${JSON.stringify({
                event: 'provider_initialization_deduplicated',
                providerUuidHash: hashDiagnosticIdentifier(this.uuid),
                workerId: process.env.RUNTIME_WORKER_ID || 'standalone',
                initializationState: 'warming'
            })}`);
            return this.initializationPromise;
        }

        if (this.initializationFailureUntil > Date.now()) {
            return Promise.reject(this._createInitializationCooldownError());
        }

        const startedAt = Date.now();
        logger.info(`[Gemini Diagnostics] ${JSON.stringify({
            event: 'provider_initialization_start',
            providerUuidHash: hashDiagnosticIdentifier(this.uuid),
            workerId: process.env.RUNTIME_WORKER_ID || 'standalone',
            initializationState: 'warming',
            trigger: 'request'
        })}`);
        this.initializationPromise = this._initializeOnce()
            .then(() => {
                this.initializationFailure = null;
                this.initializationFailureUntil = 0;
                logger.info(`[Gemini Diagnostics] ${JSON.stringify({
                    event: 'provider_initialization_end',
                    providerUuidHash: hashDiagnosticIdentifier(this.uuid),
                    workerId: process.env.RUNTIME_WORKER_ID || 'standalone',
                    durationMs: Date.now() - startedAt,
                    success: true,
                    state: 'active'
                })}`);
                return undefined;
            })
            .catch(error => {
                this.initializationFailure = error;
                this.initializationFailureUntil = Date.now() + 30_000;
                logger.info(`[Gemini Diagnostics] ${JSON.stringify({
                    event: 'provider_initialization_end',
                    providerUuidHash: hashDiagnosticIdentifier(this.uuid),
                    workerId: process.env.RUNTIME_WORKER_ID || 'standalone',
                    durationMs: Date.now() - startedAt,
                    success: false,
                    state: 'cooldown',
                    errorClass: classifyProviderInitializationError(error),
                    cooldownMs: 30_000
                })}`);
                logger.error(`[Antigravity] Initialization failed after ${Date.now() - startedAt}ms; cooling down for 30s: ${error.message}`);
                throw error;
            })
            .finally(() => {
                this.initializationPromise = null;
            });

        return this.initializationPromise;
    }

    async _initializeOnce() {
        if (this.isInitialized) return;
        logger.info('[Antigravity] Initializing Antigravity API Service...');
        // 注意：V2 读写分离架构下，初始化不再执行同步认证/刷新逻辑
        // 仅执行基础的凭证加载
        await this.loadCredentials();

        this.projectId = await this.discoverProjectAndModels(false);
        this._scheduleAvailableModelsProbe();

        this.isInitialized = true;
        logger.info(`[Antigravity] Initialization complete. Project ID: ${this.projectId}`);
    }

    // Init stays on discoverProjectAndModels(false) so cold start does not block on
    // upstream model probes, but elastic routing needs the probed list in the pool.
    _scheduleAvailableModelsProbe() {
        setImmediate(() => {
            void this.fetchAvailableModels().catch(error => {
                logger.warn(`[Antigravity] Background model probe failed: ${error.message}`);
            });
        });
    }

    initialize() {
        return this._ensureInitialized();
    }

    /**
     * 加载凭证信息（不执行刷新）
     */
    async loadCredentials() {
        const credPath = this.oauthCredsFilePath || path.join(os.homedir(), CREDENTIALS_DIR, CREDENTIALS_FILE);
        try {
            const data = await fs.readFile(credPath, "utf8");
            const credentials = JSON.parse(data);
            this.authClient.setCredentials(credentials);
            logger.info('[Antigravity Auth] Credentials loaded successfully from file.');
        } catch (error) {
            if (error.code === 'ENOENT') {
                logger.debug(`[Antigravity Auth] Credentials file not found: ${credPath}`);
            } else {
                logger.warn(`[Antigravity Auth] Failed to load credentials from file: ${error.message}`);
            }
        }
    }

    async initializeAuth(forceRefresh = false) {
        const credPath = this.oauthCredsFilePath || path.join(os.homedir(), CREDENTIALS_DIR, CREDENTIALS_FILE);
        
        // 首先执行基础凭证加载
        await this.loadCredentials();

        // 检查是否需要刷新 Token（在加载凭证后重新评估）
        const needsRefresh = forceRefresh || this.isTokenExpiringSoon();

        if (this.authClient.credentials.access_token && !needsRefresh) {
            // Token 有效且不需要刷新
            return;
        }

        // 只有在明确要求刷新，或者 AccessToken 确实缺失时，才执行刷新/认证
        // 注意：在 V2 架构下，此方法主要由 PoolManager 的后台队列调用
        if (needsRefresh || !this.authClient.credentials.access_token) {
            try {
                if (this.authClient.credentials.refresh_token) {
                    logger.info('[Antigravity Auth] Token expiring soon or force refresh requested. Refreshing token...');
                    const { credentials: newCredentials } = await this.authClient.refreshAccessToken();
                    this.authClient.setCredentials(newCredentials);
                    this.invalidateModelProbeCache();
                    await this._saveCredentialsToFile(credPath, newCredentials);
                    logger.info(`[Antigravity Auth] Token refreshed and saved to ${credPath} successfully.`);

                    // 刷新成功，重置 PoolManager 中的刷新状态并标记为健康
                    const poolManager = getProviderPoolManager();
                    if (poolManager && this.uuid) {
                        poolManager.resetProviderRefreshStatus(this.config.MODEL_PROVIDER || MODEL_PROVIDER.ANTIGRAVITY, this.uuid, this.config);
                    }
                } else {
                    logger.info(`[Antigravity Auth] No access token or refresh token. Starting new authentication flow...`);
                    const newTokens = await this.getNewToken(credPath);
                    this.authClient.setCredentials(newTokens);
                    this.invalidateModelProbeCache();
                    logger.info('[Antigravity Auth] New token obtained and loaded into memory.');
                    
                    // 认证成功，重置状态
                    const poolManager = getProviderPoolManager();
                    if (poolManager && this.uuid) {
                        poolManager.resetProviderRefreshStatus(this.config.MODEL_PROVIDER || MODEL_PROVIDER.ANTIGRAVITY, this.uuid, this.config);
                    }
                }
            } catch (error) {
                logger.error('[Antigravity Auth] Failed to initialize authentication:', error);
                throw new Error(`Failed to load OAuth credentials.`);
            }
        }
    }

    async getNewToken(credPath) {
        // 使用统一的 OAuth 处理方法
        const { authUrl } = await handleGeminiAntigravityOAuth(this.config);
        
        logger.info('\n[Antigravity Auth] 正在自动打开浏览器进行授权...');
        logger.info('[Antigravity Auth] 授权链接:', authUrl, '\n');

        // 自动打开浏览器
        const showFallbackMessage = () => {
            logger.info('[Antigravity Auth] 无法自动打开浏览器，请手动复制上面的链接到浏览器中打开');
        };

        if (this.config) {
            try {
                const childProcess = await open(authUrl);
                if (childProcess) {
                    childProcess.on('error', () => showFallbackMessage());
                }
            } catch (_err) {
                showFallbackMessage();
            }
        } else {
            showFallbackMessage();
        }

        // 等待 OAuth 回调完成并读取保存的凭据
        return new Promise((resolve, reject) => {
            const checkInterval = setInterval(async () => {
                try {
                    const data = await fs.readFile(credPath, 'utf8');
                    const credentials = JSON.parse(data);
                    if (credentials.access_token) {
                        clearInterval(checkInterval);
                        logger.info('[Antigravity Auth] New token obtained successfully.');
                        resolve(credentials);
                    }
                } catch (error) {
                    // 文件尚未创建或无效，继续等待
                }
            }, 1000);

            // 设置超时（5分钟）
            setTimeout(() => {
                clearInterval(checkInterval);
                reject(new Error('[Antigravity Auth] OAuth 授权超时'));
            }, 5 * 60 * 1000);
        });
    }

    isTokenExpiringSoon() {
        if (!this.authClient.credentials.expiry_date) {
            return false;
        }
        const currentTime = Date.now();
        const expiryTime = this.authClient.credentials.expiry_date;
        const refreshSkewMs = REFRESH_SKEW * 1000;
        return expiryTime <= (currentTime + refreshSkewMs);
    }

    /**
     * 保存凭证到文件
     * @param {string} filePath - 凭证文件路径
     * @param {Object} credentials - 凭证数据
     */
    async _saveCredentialsToFile(filePath, credentials) {
        try {
            await atomicWriteFile(filePath, JSON.stringify(credentials, null, 2), { mode: 0o600 });
            logger.info(`[Antigravity Auth] Credentials saved to ${filePath}`);
        } catch (error) {
            logger.error(`[Antigravity Auth] Failed to save credentials to ${filePath}: ${error.message}`);
            throw error;
        }
    }

    /**
     * The identity sent to Cloud Code: the ANTIGRAVITY_USER_AGENT override, else the legacy default.
     */
    get userAgent() {
        return this.userAgentOverride || ANTIGRAVITY_DEFAULT_USER_AGENT;
    }

    set userAgent(value) {
        this.userAgentOverride = value || null;
    }

    _getEntitlementCacheIdentity() {
        const token = this.authClient?.credentials?.access_token || '';
        const tokenHash = crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 16);
        const revision = this.config?.providerConfigRevision || this.config?.configRevision || '';
        // The client version is part of the identity: Cloud Code returns different
        // capabilities per version, so a result probed with an older one must not be reused.
        return [this.uuid || '', this.projectId || '', revision, tokenHash, (this.baseURLs || []).join('|'), parseAntigravityUserAgentVersion(this.userAgent)].join(':');
    }

    _getEntitlementCacheTtlMs() {
        const configured = Number(this.config?.ANTIGRAVITY_ENTITLEMENT_CACHE_TTL_MS ?? 300000);
        return Math.min(Math.max(5000, Number.isFinite(configured) ? configured : 300000), 900000);
    }

    async _readSharedEntitlementSnapshot(identity) {
        const coordination = getProviderPoolManager()?.coordination;
        if (!coordination?.getRuntimeSnapshot) return null;
        try {
            const snapshot = await coordination.getRuntimeSnapshot(`antigravity-entitlement:${identity}`);
            if (!snapshot || snapshot.identity !== identity || snapshot.expiresAt <= Date.now()) return null;
            return snapshot;
        } catch {
            return null;
        }
    }

    async _writeSharedEntitlementSnapshot(identity, value) {
        const coordination = getProviderPoolManager()?.coordination;
        if (!coordination?.setRuntimeSnapshot) return;
        try {
            const ttlMs = this._getEntitlementCacheTtlMs();
            await coordination.setRuntimeSnapshot(`antigravity-entitlement:${identity}`, {
                ...value,
                identity,
                expiresAt: Date.now() + ttlMs,
                ttlMs
            }, { ttlMs });
        } catch {
            // Shared cache is best effort; the local initialization result remains authoritative.
        }
    }

    async discoverProjectAndModels(fetchModels = true) {
        const identity = this._getEntitlementCacheIdentity();
        const cached = await this._readSharedEntitlementSnapshot(identity);
        if (cached?.projectId) {
            this.projectId = cached.projectId;
            this.tierId = cached.tierId || this.tierId;
            this.accountEmail = cached.accountEmail || this.accountEmail;
            logger.info(`[Gemini Diagnostics] ${JSON.stringify({
                event: 'provider_entitlement_probe',
                providerUuidHash: hashDiagnosticIdentifier(this.uuid),
                workerId: process.env.RUNTIME_WORKER_ID || 'standalone',
                durationMs: 0,
                success: true,
                cached: true,
                cacheScope: 'shared',
                deduplicated: true,
                configuredProject: Boolean(this.projectId)
            })}`);
            if (fetchModels && !this.availableModels.length) await this.fetchAvailableModels();
            return this.projectId;
        }

        const coordination = getProviderPoolManager()?.coordination;
        const scope = `antigravity-entitlement:${identity}`;
        let lockOwner = null;
        if (coordination?.acquireRuntimeSnapshotLock) {
            try { lockOwner = await coordination.acquireRuntimeSnapshotLock(scope, { ttlMs: 15_000 }); } catch {}
            if (!lockOwner) {
                for (let attempt = 0; attempt < 5; attempt += 1) {
                    await new Promise(resolve => setTimeout(resolve, 100));
                    const waited = await this._readSharedEntitlementSnapshot(identity);
                    if (waited?.projectId) {
                        this.projectId = waited.projectId;
                        this.tierId = waited.tierId || this.tierId;
                        this.accountEmail = waited.accountEmail || this.accountEmail;
                        logger.info(`[Gemini Diagnostics] ${JSON.stringify({ event: 'provider_entitlement_probe', providerUuidHash: hashDiagnosticIdentifier(this.uuid), workerId: process.env.RUNTIME_WORKER_ID || 'standalone', durationMs: 0, success: true, cached: true, cacheScope: 'shared', deduplicated: true, configuredProject: Boolean(this.projectId) })}`);
                        if (fetchModels && !this.availableModels.length) await this.fetchAvailableModels();
                        return this.projectId;
                    }
                }
            }
        }

        try {
            const result = await this._discoverProjectAndModelsOnce(fetchModels);
            await this._writeSharedEntitlementSnapshot(identity, {
                projectId: result,
                tierId: this.tierId || null,
                accountEmail: this.accountEmail || null
            });
            return result;
        } finally {
            if (lockOwner && coordination?.releaseRuntimeSnapshotLock) {
                coordination.releaseRuntimeSnapshotLock(scope, lockOwner).catch(() => {});
            }
        }
    }

    async _discoverProjectAndModelsOnce(fetchModels = true) {
        const configuredProjectId = this.projectId;
        const entitlementStartedAt = Date.now();
        logger.info(configuredProjectId
            ? `[Antigravity] Probing account entitlements for configured Project ID: ${configuredProjectId}`
            : '[Antigravity] Discovering Project ID...');
        try {
            const initialProjectId = "";
            // Prepare client metadata
            const clientMetadata = {
                ideType: "ANTIGRAVITY"
            };

            // Call loadCodeAssist to discover the actual project ID
            const loadRequest = {
                ...(configuredProjectId ? { cloudaicompanionProject: configuredProjectId } : {}),
                metadata: clientMetadata,
                mode: 1
            };

            const loadResponse = await this.callApi('loadCodeAssist', loadRequest);
            logger.info(`[Gemini Diagnostics] ${JSON.stringify({
                event: 'provider_entitlement_probe',
                providerUuidHash: hashDiagnosticIdentifier(this.uuid),
                workerId: process.env.RUNTIME_WORKER_ID || 'standalone',
                durationMs: Date.now() - entitlementStartedAt,
                success: true,
                cached: false,
                cacheScope: 'upstream',
                deduplicated: false,
                configuredProject: Boolean(configuredProjectId)
            })}`);
            
            // 提取账号邮箱
            if (loadResponse.manageSubscriptionUri) {
                const uri = loadResponse.manageSubscriptionUri;
                const emailMatch = uri.match(/Email=([^&]+)/);
                if (emailMatch) {
                    this.accountEmail = decodeURIComponent(emailMatch[1]);
                    logger.info(`[Antigravity] Extracted account email: ${this.accountEmail}`);
                }
            } else{
                const res = await this.authClient.getTokenInfo(this.authClient.credentials.access_token);
                if(res?.email){
                    this.accountEmail = res.email;
                    logger.info(`[Antigravity] Extracted account email from token info: ${this.accountEmail}`);
                }
            }

            const paidTier = loadResponse.paidTier;
            const currentTier = loadResponse.currentTier;
            const defaultTier = loadResponse.allowedTiers?.find(tier => tier.isDefault);
            this.tierId = paidTier?.name
                || paidTier?.id
                || currentTier?.id
                || currentTier?.name
                || defaultTier?.id
                || defaultTier?.name
                || null;

            // Check if we already have a project ID from the response
            if (loadResponse.cloudaicompanionProject) {
                logger.info(`[Antigravity] Discovered existing Project ID: ${loadResponse.cloudaicompanionProject}`);
                this.projectId = loadResponse.cloudaicompanionProject;

                // 获取可用模型
                if (fetchModels) await this.fetchAvailableModels();
                return loadResponse.cloudaicompanionProject;
            }

            if (configuredProjectId) {
                this.projectId = configuredProjectId;
                if (fetchModels) await this.fetchAvailableModels();
                return configuredProjectId;
            }

            // If no existing project, we need to onboard
            const baseTier = defaultTier?.id || 'free-tier';

            const onboardRequest = {
                tier_id: baseTier,
                metadata: {
                    ide_type: 'ANTIGRAVITY',
                    ide_version: parseAntigravityUserAgentVersion(this.userAgent),
                    ide_name: 'antigravity'
                },
            };

            let lroResponse = await this.callApi('onboardUser', onboardRequest);

            // Poll until operation is complete with timeout protection
            const MAX_RETRIES = 30; // Maximum number of retries (60 seconds total)
            let retryCount = 0;

            while (!lroResponse.done && retryCount < MAX_RETRIES) {
                await new Promise(resolve => setTimeout(resolve, 2000));
                lroResponse = await this.callApi('onboardUser', onboardRequest);
                retryCount++;
            }

            if (!lroResponse.done) {
                throw new Error('Onboarding timeout: Operation did not complete within expected time.');
            }

            const discoveredProjectId = lroResponse.response?.cloudaicompanionProject?.id || initialProjectId;
            logger.info(`[Antigravity] Onboarded and discovered Project ID: ${discoveredProjectId}`);
            this.projectId = discoveredProjectId;
            // 获取可用模型
            if (fetchModels) await this.fetchAvailableModels();
            return discoveredProjectId;
        } catch (error) {
            logger.info(`[Gemini Diagnostics] ${JSON.stringify({
                event: 'provider_entitlement_probe',
                providerUuidHash: hashDiagnosticIdentifier(this.uuid),
                workerId: process.env.RUNTIME_WORKER_ID || 'standalone',
                durationMs: Date.now() - entitlementStartedAt,
                success: false,
                cached: false,
                cacheScope: 'upstream',
                deduplicated: false,
                errorClass: classifyProviderInitializationError(error)
            })}`);
            logger.error('[Antigravity] Failed to discover Project ID:', error.response?.data || error.message);
            if (configuredProjectId) {
                logger.warn(`[Antigravity] Entitlement probe failed; continuing with configured Project ID: ${configuredProjectId}`);
                this.projectId = configuredProjectId;
                if (fetchModels) await this.fetchAvailableModels();
                return configuredProjectId;
            }
            logger.info('[Antigravity] Falling back to generated Project ID as last resort...');
            const fallbackProjectId = generateProjectID();
            logger.info(`[Antigravity] Generated fallback Project ID: ${fallbackProjectId}`);
            this.projectId = fallbackProjectId;
            // 获取可用模型
            if (fetchModels) await this.fetchAvailableModels();
            return fallbackProjectId;
        }
    }

    _getModelProbeCacheIdentity() {
        const token = this.authClient?.credentials?.access_token || '';
        const tokenHash = crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 16);
        const configRevision = this.config?.providerConfigRevision || this.config?.configRevision || '';
        return [this.uuid || '', this.projectId || '', configRevision, tokenHash, (this.baseURLs || []).join('|'), parseAntigravityUserAgentVersion(this.userAgent)].join(':');
    }

    _getModelProbeCacheTtlMs() {
        const configured = Number(this.config?.MODEL_LIST_CACHE_TTL_MS ?? 300000);
        return Math.min(Math.max(1000, Number.isFinite(configured) ? configured : 300000), 900000);
    }

    invalidateModelProbeCache() {
        this.modelProbeCache = null;
    }

    // Routing filters read the model list from the provider pool, so a probe
    // result that only lives on this service instance would never reach them.
    _publishAvailableModelsToPool() {
        // A failed probe falls back to the full static list, which must not be
        // recorded as an upstream-verified set.
        if (this._lastModelProbeSucceeded !== true) return;
        if (!this.uuid || !this.availableModels?.length) return;
        try {
            getProviderPoolManager()?.recordAntigravityAvailableModels?.(
                this.config.MODEL_PROVIDER || MODEL_PROVIDER.ANTIGRAVITY,
                this.uuid,
                this.availableModels
            );
        } catch (error) {
            logger.warn(`[Antigravity] Failed to publish probed model list to the provider pool: ${error.message}`);
        }
    }

    async fetchAvailableModels() {
        const identity = this._getModelProbeCacheIdentity();
        const now = Date.now();
        if (this.modelProbeCache?.identity === identity && this.modelProbeCache.expiresAt > now) {
            this.availableModels = [...this.modelProbeCache.models];
            this._publishAvailableModelsToPool();
            return;
        }
        if (this.modelProbePromise) return this.modelProbePromise;

        this.modelProbePromise = this._fetchAvailableModelsOnce()
            .then(() => {
                this.modelProbeCache = {
                    identity,
                    models: [...this.availableModels],
                    expiresAt: Date.now() + (this._lastModelProbeSucceeded
                        ? this._getModelProbeCacheTtlMs() : 15000)
                };
                this._publishAvailableModelsToPool();
            })
            .finally(() => {
                this.modelProbePromise = null;
            });
        return this.modelProbePromise;
    }

    async _fetchAvailableModelsOnce() {
        const modelListStartedAt = Date.now();
        logger.info('[Antigravity] Fetching available models...');
        this._lastModelProbeAccountDisabled = false;

        for (const baseURL of this.baseURLs.slice(0, 1)) {
            try {
                const modelsURL = `${baseURL}/${ANTIGRAVITY_API_VERSION}:fetchAvailableModels`;
                const requestOptions = {
                    url: modelsURL,
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'User-Agent': this.userAgent
                    },
                    responseType: 'json',
                    body: JSON.stringify(this.projectId ? { project: this.projectId } : {})
                };

                const res = await this.authClient.request(requestOptions);
                // logger.info(`[Antigravity] Raw response from ${baseURL}:`, Object.keys(res.data.models));
                if (res.data && res.data.models) {
                    const models = Object.keys(res.data.models);
                    const seenModels = new Set();
                    this.availableModels = models
                        .map(modelId => normalizeAntigravityModelId(modelId))
                        .filter(modelId => ANTIGRAVITY_MODELS.includes(modelId))
                        .filter(modelId => {
                            if (!modelId || seenModels.has(modelId)) return false;
                            seenModels.add(modelId);
                            return true;
                        });

                    logger.info(`[Antigravity] Available models: [${this.availableModels.join(', ')}]`);
                    logger.info(`[Gemini Diagnostics] ${JSON.stringify({
                        event: 'provider_model_list_probe',
                        providerUuidHash: hashDiagnosticIdentifier(this.uuid),
                        workerId: process.env.RUNTIME_WORKER_ID || 'standalone',
                        durationMs: Date.now() - modelListStartedAt,
                        success: true,
                        cached: false,
                        modelCount: this.availableModels.length
                    })}`);
                    this._lastModelProbeSucceeded = true;
                    return;
                }
            } catch (error) {
                logger.error(`[Antigravity] Failed to fetch models from ${baseURL}:`, error.message);
                if (isAntigravityAccountDisabledError(error)) this._lastModelProbeAccountDisabled = true;
            }
        }

        logger.warn('[Antigravity] Failed to fetch models from the generation endpoint. No verified model list.');
        this._lastModelProbeSucceeded = false;
        this.availableModels = [];
        logger.info(`[Gemini Diagnostics] ${JSON.stringify({
            event: 'provider_model_list_probe',
            providerUuidHash: hashDiagnosticIdentifier(this.uuid),
            workerId: process.env.RUNTIME_WORKER_ID || 'standalone',
            durationMs: Date.now() - modelListStartedAt,
            success: false,
            cached: true,
            modelCount: this.availableModels.length,
            errorClass: 'upstream_error'
        })}`);
    }

    async listModels() {
        if (!this.isInitialized) await this.initialize();

        if (!this.availableModels.length) await this.fetchAvailableModels();

        const now = Math.floor(Date.now() / 1000);
        const formattedModels = this.availableModels.map(modelId => {
            const displayName = modelId.split('-').map(word =>
                word.charAt(0).toUpperCase() + word.slice(1)
            ).join(' ');
            const metadata = getAntigravityModelMetadata(modelId);

            const modelInfo = {
                name: `models/${modelId}`,
                version: '1.0.0',
                displayName: displayName,
                description: `Antigravity model: ${modelId}`,
                inputTokenLimit: 1024000,
                outputTokenLimit: metadata?.maxOutputTokens || 65535,
                supportedGenerationMethods: ['generateContent', 'streamGenerateContent'],
                object: 'model',
                created: now,
                ownedBy: 'antigravity',
                type: 'antigravity'
            };

            if (metadata?.thinking) {
                modelInfo.thinking = {
                    min: metadata.thinking.min,
                    max: metadata.thinking.max,
                    zeroAllowed: metadata.thinking.zeroAllowed || false,
                    dynamicAllowed: metadata.thinking.dynamicAllowed || false
                };
                if (metadata.thinking.levels) {
                    modelInfo.thinking.levels = metadata.thinking.levels;
                }
            }

            return modelInfo;
        });

        return { models: formattedModels };
    }

    async callApi(method, body, isRetry = false, retryCount = 0, baseURLIndex = 0) {
        const maxRetries = this.config.REQUEST_MAX_RETRIES || 3;
        const baseDelay = this.config.REQUEST_BASE_DELAY || 1000;
        const baseURLs = method === 'generateContent' ? this.baseURLs.slice(0, 1) : this.baseURLs;

        if (baseURLIndex >= baseURLs.length) {
            throw new Error('All Antigravity base URLs failed');
        }

        const baseURL = baseURLs[baseURLIndex];

        try {
            const requestOptions = {
                url: `${baseURL}/${ANTIGRAVITY_API_VERSION}:${method}`,
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'User-Agent': this.userAgent
                },
                responseType: 'json',
                body: JSON.stringify(body)
            };

            const requestTimeout = Number(this.config.HEALTH_CHECK_REQUEST_TIMEOUT_MS);
            if (Number.isFinite(requestTimeout) && requestTimeout > 0) {
                requestOptions.timeout = requestTimeout;
            }

            this._applySidecar(requestOptions);
            const res = await sendCapturedRequest(this.authClient, requestOptions);
            return res.data;
        } catch (error) {
            const status = error.response?.status;
            const errorCode = error.code;
            const errorMessage = error.message || '';
            
            // 检查是否为可重试的网络错误
            const isNetworkError = isRetryableNetworkError(error);
            
            const transientLogDecision = upstreamErrorLogSampler.record({
                scope: 'Antigravity API',
                providerType: MODEL_PROVIDER.ANTIGRAVITY,
                model: body?.model || body?.modelName || method,
                status
            });
            if (transientLogDecision.log) {
                logger.error(`[Antigravity API] Error calling (Status: ${status}, Code: ${errorCode}):`, error.message);
            } else if (transientLogDecision.summary) {
                logger.warn(`[Antigravity API] transient error summary model=${body?.model || body?.modelName || method} count=${transientLogDecision.count}`);
            }

            if ((status === 401) && !isRetry) {
                logger.info('[Antigravity API] Received 401 Unauthorized. Triggering background refresh via PoolManager...');
                await normalizeProviderErrorMessage(error, { status: 401, context: 'callApi' });
                
                // 标记当前凭证为不健康（会自动进入刷新队列）
                const poolManager = getProviderPoolManager();
                if (poolManager && this.uuid) {
                    logger.info(`[Antigravity] Marking credential ${this.uuid} as needs refresh. Reason: 401 Unauthorized`);
                    poolManager.markProviderNeedRefresh(this.config.MODEL_PROVIDER || MODEL_PROVIDER.ANTIGRAVITY, {
                        uuid: this.uuid
                    });
                    error.credentialMarkedUnhealthy = true;
                }

                // Mark error for credential switch without recording error count
                error.shouldSwitchCredential = true;
                error.skipErrorCount = true;
                throw error;
            }

            if (isAntigravityAccountDisabledError(error)) {
                throw markAntigravityAccountDisabled(error);
            }

            if (status === 429) {
                const retryAfter = getRetryAfterMs(error);
                if (retryAfter !== null) {
                    await normalizeProviderErrorMessage(error, { status: 429, context: 'callApi' });
                    if (transientLogDecision.log) logger.warn(`[Antigravity API] Received 429 with Retry-After: ${retryAfter}ms. Throwing to upper layer.`);
                    throw error;
                }
                if (baseURLIndex + 1 < baseURLs.length) {
                    logger.info(`[Antigravity API] Rate limited on ${baseURL}. Trying next base URL...`);
                    return this.callApi(method, body, isRetry, retryCount, baseURLIndex + 1);
                } else if (retryCount < maxRetries) {
                    const delay = baseDelay * Math.pow(2, retryCount);
                    logger.info(`[Antigravity API] Received 429 (Too Many Requests). No Retry-After found. Retrying in ${delay}ms... (attempt ${retryCount + 1}/${maxRetries})`);
                    await new Promise(resolve => setTimeout(resolve, delay));
                    return this.callApi(method, body, isRetry, retryCount + 1, 0);
                }
            }

            // Handle network errors - try next base URL first, then retry with backoff
            if (isNetworkError) {
                if (baseURLIndex + 1 < baseURLs.length) {
                    const errorIdentifier = errorCode || errorMessage.substring(0, 50);
                    logger.info(`[Antigravity API] Network error (${errorIdentifier}) on ${baseURL}. Trying next base URL...`);
                    return this.callApi(method, body, isRetry, retryCount, baseURLIndex + 1);
                } else if (retryCount < maxRetries) {
                    const delay = baseDelay * Math.pow(2, retryCount);
                    const errorIdentifier = errorCode || errorMessage.substring(0, 50);
                    logger.info(`[Antigravity API] Network error (${errorIdentifier}). Retrying in ${delay}ms... (attempt ${retryCount + 1}/${maxRetries})`);
                    await new Promise(resolve => setTimeout(resolve, delay));
                    return this.callApi(method, body, isRetry, retryCount + 1, 0);
                }
            }

            const providerType = this.config.MODEL_PROVIDER || MODEL_PROVIDER.ANTIGRAVITY;
            if (isAntigravityTransientCapacityError(error, providerType)) {
                if (retryCount < 1) {
                    await normalizeProviderErrorMessage(error, { status: status || 503, context: 'callApi' });
                    const delay = baseDelay * Math.pow(2, retryCount);
                    logger.info(`[Antigravity API] Model capacity exhausted. Retrying once on the same credential in ${delay}ms...`);
                    await new Promise(resolve => setTimeout(resolve, delay));
                    return this.callApi(method, body, isRetry, retryCount + 1, baseURLIndex);
                }
                normalizeAntigravityCapacityExhaustion(error, providerType, body?.model || body?.modelName);
                throw error;
            }

            if (status >= 500 && status < 600 && retryCount < maxRetries) {
                await normalizeProviderErrorMessage(error, { status, context: 'callApi' });
                const delay = baseDelay * Math.pow(2, retryCount);
                logger.info(`[Antigravity API] Server error ${status}. Retrying in ${delay}ms...`);
                await new Promise(resolve => setTimeout(resolve, delay));
                return this.callApi(method, body, isRetry, retryCount + 1, baseURLIndex);
            }

            throw error;
        }
    }

    async * streamApi(method, body, isRetry = false, retryCount = 0, baseURLIndex = 0) {
        const maxRetries = this.config.REQUEST_MAX_RETRIES || 3;
        const baseDelay = this.config.REQUEST_BASE_DELAY || 1000;
        const baseURLs = method === 'streamGenerateContent' ? this.baseURLs.slice(0, 1) : this.baseURLs;

        if (baseURLIndex >= baseURLs.length) {
            throw new Error('All Antigravity base URLs failed');
        }

        const baseURL = baseURLs[baseURLIndex];
        let hasYielded = false;

        try {
            const requestOptions = {
                url: `${baseURL}/${ANTIGRAVITY_API_VERSION}:${method}`,
                method: 'POST',
                params: { alt: 'sse' },
                headers: {
                    'Content-Type': 'application/json',
                    'Accept': 'text/event-stream',
                    'User-Agent': this.userAgent
                },
                responseType: 'stream',
                // 阻止 gaxios 在非 2xx 时自行消耗流并抛异常，
                // 由下方 res.status !== 200 统一处理，保证流仍可读取
                validateStatus: () => true,
                body: JSON.stringify(body)
            };

            const requestTimeout = Number(this.config.HEALTH_CHECK_REQUEST_TIMEOUT_MS);
            if (Number.isFinite(requestTimeout) && requestTimeout > 0) {
                requestOptions.timeout = requestTimeout;
            }

            this._applySidecar(requestOptions);

            // 只限制响应头/首字节等待；首字节到达后由 parseSSEStream 的 idle watchdog 接管。
            const firstByteTimeoutMs = this.config.ANTIGRAVITY_STREAM_FIRST_BYTE_TIMEOUT_MS
                ?? ANTIGRAVITY_STREAM_FIRST_BYTE_TIMEOUT_MS;
            let firstByteTimer = null;
            let firstByteTimedOut = false;
            if (firstByteTimeoutMs > 0) {
                const firstByteController = new AbortController();
                requestOptions.signal = firstByteController.signal;
                firstByteTimer = setTimeout(() => {
                    firstByteTimedOut = true;
                    firstByteController.abort();
                }, firstByteTimeoutMs);
            }

            let res;
            try {
                res = await sendCapturedRequest(this.authClient, requestOptions);
            } catch (error) {
                if (firstByteTimedOut) {
                    const timeoutError = new Error(`[Antigravity] Stream first byte timeout after ${firstByteTimeoutMs}ms.`);
                    timeoutError.code = 'ETIMEDOUT';
                    throw timeoutError;
                }
                throw error;
            } finally {
                if (firstByteTimer) clearTimeout(firstByteTimer);
            }

            if (res.status !== 200) {
                let errorBody = '';
                try {
                    errorBody = await this.readErrorResponseBody(res.data);
                } catch (error) {
                    if (error?.code === 'ETIMEDOUT') throw error;
                    errorBody = `[Failed to read upstream error body: ${error.message}]`;
                }
                const upstreamError = new Error(`Upstream API Error (Status ${res.status}): ${errorBody}`);
                upstreamError.response = { status: res.status, data: errorBody };
                throw upstreamError;
            }

            for await (const chunk of this.parseSSEStream(res.data)) {
                hasYielded = true;
                yield chunk;
            }
        } catch (error) {
            const status = error.response?.status;
            const errorCode = error.code;
            const errorMessage = error.message || '';
            
            // 检查是否为可重试的网络错误
            const isNetworkError = isRetryableNetworkError(error);

            const transientLogDecision = upstreamErrorLogSampler.record({
                scope: 'Antigravity API stream',
                providerType: MODEL_PROVIDER.ANTIGRAVITY,
                model: body?.model || body?.modelName || method,
                status
            });
            if (transientLogDecision.log) {
                logger.error(`[Antigravity API] Error during stream (Status: ${status}, Code: ${errorCode}):`, error.message);
            } else if (transientLogDecision.summary) {
                logger.warn(`[Antigravity API stream] transient error summary model=${body?.model || body?.modelName || method} count=${transientLogDecision.count}`);
            }

            // 已经产出内容后禁止 provider 内部重试，避免重复生成或拼接错位。
            if (hasYielded) {
                logger.warn('[Antigravity API] Stream failed after partial output; skipping internal retry.');
                throw error;
            }

            if ((status === 401) && !isRetry) {
                logger.info('[Antigravity API] Received 401 Unauthorized during stream. Triggering background refresh via PoolManager...');
                await normalizeProviderErrorMessage(error, { status: 401, context: 'stream' });
                
                // 标记当前凭证为不健康（会自动进入刷新队列）
                const poolManager = getProviderPoolManager();
                if (poolManager && this.uuid) {
                    logger.info(`[Antigravity] Marking credential ${this.uuid} as needs refresh. Reason: 401 Unauthorized in stream`);
                    poolManager.markProviderNeedRefresh(this.config.MODEL_PROVIDER || MODEL_PROVIDER.ANTIGRAVITY, {
                        uuid: this.uuid
                    });
                    error.credentialMarkedUnhealthy = true;
                }

                // Mark error for credential switch without recording error count
                error.shouldSwitchCredential = true;
                error.skipErrorCount = true;
                throw error;
            }

            if (isAntigravityAccountDisabledError(error)) {
                throw markAntigravityAccountDisabled(error);
            }

            if (status === 429) {
                const retryAfter = getRetryAfterMs(error);
                if (retryAfter !== null) {
                    await normalizeProviderErrorMessage(error, { status: 429, context: 'stream' });
                    if (transientLogDecision.log) logger.warn(`[Antigravity API] Received 429 with Retry-After: ${retryAfter}ms during stream. Throwing to upper layer.`);
                    throw error;
                }
                if (baseURLIndex + 1 < baseURLs.length) {
                    logger.info(`[Antigravity API] Rate limited on ${baseURL}. Trying next base URL...`);
                    yield* this.streamApi(method, body, isRetry, retryCount, baseURLIndex + 1);
                    return;
                } else if (retryCount < maxRetries) {
                    const delay = baseDelay * Math.pow(2, retryCount);
                    logger.info(`[Antigravity API] Received 429 (Too Many Requests) during stream. No Retry-After found. Retrying in ${delay}ms... (attempt ${retryCount + 1}/${maxRetries})`);
                    await new Promise(resolve => setTimeout(resolve, delay));
                    yield* this.streamApi(method, body, isRetry, retryCount + 1, 0);
                    return;
                }
            }

            // Handle network errors - try next base URL first, then retry with backoff
            if (isNetworkError) {
                if (baseURLIndex + 1 < baseURLs.length) {
                    const errorIdentifier = errorCode || errorMessage.substring(0, 50);
                    logger.info(`[Antigravity API] Network error (${errorIdentifier}) on ${baseURL} during stream. Trying next base URL...`);
                    yield* this.streamApi(method, body, isRetry, retryCount, baseURLIndex + 1);
                    return;
                } else if (retryCount < maxRetries) {
                    const delay = baseDelay * Math.pow(2, retryCount);
                    const errorIdentifier = errorCode || errorMessage.substring(0, 50);
                    logger.info(`[Antigravity API] Network error (${errorIdentifier}) during stream. Retrying in ${delay}ms... (attempt ${retryCount + 1}/${maxRetries})`);
                    await new Promise(resolve => setTimeout(resolve, delay));
                    yield* this.streamApi(method, body, isRetry, retryCount + 1, 0);
                    return;
                }
            }

            const providerType = this.config.MODEL_PROVIDER || MODEL_PROVIDER.ANTIGRAVITY;
            if (isAntigravityTransientCapacityError(error, providerType)) {
                if (retryCount < 1) {
                    await normalizeProviderErrorMessage(error, { status: status || 503, context: 'stream' });
                    const delay = baseDelay * Math.pow(2, retryCount);
                    logger.info(`[Antigravity API] Model capacity exhausted during stream. Retrying once on the same credential in ${delay}ms...`);
                    await new Promise(resolve => setTimeout(resolve, delay));
                    yield* this.streamApi(method, body, isRetry, retryCount + 1, baseURLIndex);
                    return;
                }
                normalizeAntigravityCapacityExhaustion(error, providerType, body?.model || body?.modelName);
                throw error;
            }

            if (status >= 500 && status < 600 && retryCount < maxRetries) {
                await normalizeProviderErrorMessage(error, { status, context: 'stream' });
                const delay = baseDelay * Math.pow(2, retryCount);
                logger.info(`[Antigravity API] Server error ${status} during stream. Retrying in ${delay}ms...`);
                await new Promise(resolve => setTimeout(resolve, delay));
                yield* this.streamApi(method, body, isRetry, retryCount + 1, baseURLIndex);
                return;
            }

            throw error;
        }
    }

    async readErrorResponseBody(stream) {
        const idleTimeoutMs = this.config.ANTIGRAVITY_STREAM_IDLE_TIMEOUT_MS
            ?? ANTIGRAVITY_STREAM_IDLE_TIMEOUT_MS;
        let idleTimer = null;
        let idleTimedOut = false;
        const chunks = [];
        let totalBytes = 0;
        let truncated = false;

        const clearIdleTimer = () => {
            if (idleTimer) {
                clearTimeout(idleTimer);
                idleTimer = null;
            }
        };
        const armIdleTimer = () => {
            clearIdleTimer();
            if (!(idleTimeoutMs > 0)) return;
            idleTimer = setTimeout(() => {
                idleTimedOut = true;
                try { stream.destroy(new Error('Antigravity error response idle timeout')); } catch (_) { /* 忽略 */ }
            }, idleTimeoutMs);
        };

        try {
            armIdleTimer();
            for await (const chunk of stream) {
                armIdleTimer();
                const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
                const remaining = ANTIGRAVITY_ERROR_BODY_MAX_BYTES - totalBytes;
                if (data.length > remaining) {
                    if (remaining > 0) chunks.push(data.subarray(0, remaining));
                    truncated = true;
                    try { stream.destroy(); } catch (_) { /* 忽略 */ }
                    break;
                }
                chunks.push(data);
                totalBytes += data.length;
            }
        } catch (error) {
            if (idleTimedOut) {
                const timeoutError = new Error(`[Antigravity] Error response idle timeout after ${idleTimeoutMs}ms.`);
                timeoutError.code = 'ETIMEDOUT';
                throw timeoutError;
            }
            throw error;
        } finally {
            clearIdleTimer();
        }

        return Buffer.concat(chunks).toString('utf8') + (truncated ? '\n[error body truncated]' : '');
    }

    async * parseSSEStream(stream) {
        const rl = readline.createInterface({
            input: stream,
            crlfDelay: Infinity
        });

        // 空闲看门狗：SSE 建连后 gaxios 的 timeout 已不再起作用，若上游/代理静默挂住连接，
        // `for await (line of rl)` 会永久阻塞。这里在超过空闲阈值后销毁底层流，
        // 使迭代器结束/抛错，从而让上层能走到错误处理并释放并发插槽。
        const idleTimeoutMs = this.config.ANTIGRAVITY_STREAM_IDLE_TIMEOUT_MS
            ?? ANTIGRAVITY_STREAM_IDLE_TIMEOUT_MS;
        let idleTimer = null;
        let idleTimedOut = false;
        let tailTimer;
        let tailExpired = false;

        const clearIdleTimer = () => {
            if (idleTimer) {
                clearTimeout(idleTimer);
                idleTimer = null;
            }
        };
        const armIdleTimer = () => {
            clearIdleTimer();
            if (tailTimer || !(idleTimeoutMs > 0)) return;
            idleTimer = setTimeout(() => {
                idleTimedOut = true;
                logger.error(`[Antigravity Stream] No data received for ${idleTimeoutMs}ms, aborting stream.`);
                // 销毁底层流以解除 readline 的阻塞；readline 会随之结束迭代
                try { stream.destroy(new Error('Antigravity stream idle timeout')); } catch (_) { /* 忽略 */ }
            }, idleTimeoutMs);
        };

        // 必须按底层字节到达重置 idle timer，而不是等待 readline 产出完整行。
        // 否则持续传输但迟迟没有换行的大型 SSE/base64 帧会被误判为空闲。
        const canObserveRawData = typeof stream?.on === 'function';
        const onStreamData = () => armIdleTimer();
        if (canObserveRawData) stream.on('data', onStreamData);

        const sseFields = /^(data|event|id|retry):/i;
        let buffer = [];
        const parseFrame = (data) => {
            try {
                const parsed = JSON.parse(data);
                if (parsed && !Array.isArray(parsed) && typeof parsed === 'object') return parsed;
            } catch (_) {
                // Do not log raw frames: they may contain prompts, output, or opaque signatures.
            }
            throw createAntigravityResponseError('Invalid upstream SSE JSON frame.', 'INVALID_UPSTREAM_SSE');
        };
        // 诊断用：统计实际读到的行，以及未能匹配任何分支而被丢弃的行。
        // 上游返回 HTTP 200 但内容不是标准 SSE（纯 JSON 错误体、HTML 错误页、空 body 等）时，
        // 原实现会静默丢弃且不产出任何 chunk，排查时完全看不到上游到底回了什么。
        let lineCount = 0;
        let yieldCount = 0;
        let droppedLineCount = 0;
        // 上游偶尔不按 SSE 返回，而是直接吐一个 pretty-printed 的 JSON 数组
        // （`[{"response":{...}},{...}]`，逐行折行、无 `data: ` 前缀）。
        // 这里保留全量原始文本，SSE 分支一无所获时回退按 JSON 解析。
        const rawLines = [];
        let rawTooLarge = false;
        const collectRaw = (line) => {
            if (rawTooLarge) return;
            if (rawLines.length >= ANTIGRAVITY_RAW_FALLBACK_MAX_LINES) {
                rawTooLarge = true;
                rawLines.length = 0;
                return;
            }
            rawLines.push(line);
        };
        try {
            armIdleTimer();
            for await (const line of rl) {
                if (tailExpired) break;
                // 非 Node stream 无法监听原始 data 事件时，退回按行续期。
                if (!canObserveRawData) armIdleTimer();
                lineCount++;
                const trimmedLine = line.trim();
                // 只在尚未产出任何 chunk 时留存原始文本：正常 SSE 流不会为此占用内存
                if (yieldCount === 0 && trimmedLine) collectRaw(trimmedLine);
                if (trimmedLine.startsWith('data:')) {
                    buffer.push(trimmedLine.slice(5).replace(/^ /, ''));
                } else if (trimmedLine === '' && buffer.length > 0) {
                    const data = buffer.join('\n').trim();
                    buffer = [];
                    if (data === '[DONE]') return;
                    if (data) {
                        const frame = parseFrame(data);
                        const candidates = (frame.response || frame).candidates;
                        if (!tailTimer && Array.isArray(candidates) && candidates.some(hasTerminalFinishReason)) {
                            // Tail metadata may arrive late, but heartbeats must not extend this deadline.
                            clearIdleTimer();
                            tailTimer = setTimeout(() => {
                                tailExpired = true;
                                rl.close();
                                stream.destroy?.();
                            }, 1000);
                        }
                        yield frame;
                        yieldCount++;
                    }
                } else if (trimmedLine && !trimmedLine.startsWith(':') && !sseFields.test(trimmedLine) && buffer.length > 0) {
                    // 处理不带 SSE 字段前缀且不是注释的后续行（可能是由于换行符导致的分割）
                    buffer.push(trimmedLine);
                } else if (trimmedLine) {
                    droppedLineCount++;
                }
            }
        } catch (error) {
            // 看门狗 destroy(stream) 会让 readline 迭代抛出该 destroy 错误。
            // 归一化成带 ETIMEDOUT 的超时错误，便于上层按可重试网络错误处理。
            if (idleTimedOut) {
                const idleError = new Error(`[Antigravity] Stream idle timeout after ${idleTimeoutMs}ms without data.`);
                idleError.code = 'ETIMEDOUT';
                throw idleError;
            }
            throw error;
        } finally {
            clearIdleTimer();
            clearTimeout(tailTimer);
            if (canObserveRawData) {
                if (typeof stream.off === 'function') stream.off('data', onStreamData);
                else if (typeof stream.removeListener === 'function') stream.removeListener('data', onStreamData);
            }
            rl.close();
            if (!stream.readableEnded) stream.destroy?.();
        }

        // 流已正常结束但看门狗已触发（极少数竞态）：同样按超时处理，不把截断的流当成正常结束
        if (idleTimedOut) {
            const idleError = new Error(`[Antigravity] Stream idle timeout after ${idleTimeoutMs}ms without data.`);
            idleError.code = 'ETIMEDOUT';
            throw idleError;
        }

        if (tailExpired) return;
        const tail = buffer.join('\n').trim();
        if (tail === '[DONE]') return;
        if (tail) {
            yield parseFrame(tail);
            yieldCount++;
        }

        // 一个 chunk 都没产出：上游可能压根没走 SSE，而是直接返回了一个 JSON 数组/对象。
        // 先尝试按 JSON 解析并逐个产出，真正解析不出来时才记录原始内容供排查。
        if (yieldCount === 0 && rawLines.length > 0) {
            const rawBody = rawLines.join('\n');
            let parsed = null;
            try {
                parsed = JSON.parse(rawBody);
            } catch (_) {
                // 不是完整 JSON，走下面的诊断日志
            }
            if (parsed !== null && typeof parsed === 'object') {
                const items = Array.isArray(parsed) ? parsed : [parsed];
                for (const item of items) {
                    if (item && typeof item === 'object') {
                        yield item;
                        yieldCount++;
                    }
                }
                if (yieldCount > 0) {
                    logger.warn(
                        `[Antigravity Stream] Upstream returned non-SSE JSON (HTTP 200); recovered ${yieldCount} chunk(s) from ${lineCount} lines.`
                    );
                }
            }
        }

        if (yieldCount === 0) {
            logger.error(
                `[Antigravity Stream] Upstream produced no usable chunk (HTTP 200). lines=${lineCount}, unrecognized=${droppedLineCount}.`
                + (rawTooLarge ? ' Raw body too large to buffer.' : '')
            );
        }
    }

    prepareRequestMetadata(requestBody) {
        if (requestBody._monitorRequestId) {
            this.config._monitorRequestId = requestBody._monitorRequestId;
            delete requestBody._monitorRequestId;
        }
        if (requestBody._requestBaseUrl) {
            delete requestBody._requestBaseUrl;
        }

        // 检查 token 是否即将过期，如果是则推送到刷新队列
        if (this.isExpiryDateNear()) {
            const poolManager = getProviderPoolManager();
            if (poolManager && this.uuid) {
                logger.info(`[Antigravity] Token is near expiry, marking credential ${this.uuid} for refresh`);
                poolManager.markProviderNeedRefresh(this.config.MODEL_PROVIDER || MODEL_PROVIDER.ANTIGRAVITY, {
                    uuid: this.uuid
                });
            }
        }
    }

    buildAntigravityPayload(model, requestBody) {
        let selectedModel = normalizeAntigravityModelId(model);
        const hasFetchedAvailableModels = Array.isArray(this.availableModels) && this.availableModels.length > 0;
        const upstreamModel = resolveAntigravityUpstreamModel(selectedModel);
        if (this._lastModelProbeSucceeded === false && !hasFetchedAvailableModels) {
            if (this._lastModelProbeAccountDisabled) {
                throw markAntigravityAccountDisabled(new Error('[Antigravity] Account disabled by upstream (Terms of Service)'));
            }
            const error = new Error('[Antigravity] Cannot verify account model capabilities');
            error.status = 503;
            error.statusCode = 503;
            error.code = 'MODEL_LIST_UNAVAILABLE';
            error.retryable = true;
            error.shouldSwitchCredential = true;
            error.skipErrorCount = true;
            throw error;
        }
        const modelIsAvailable = hasFetchedAvailableModels
            ? this.availableModels.includes(upstreamModel)
            : isKnownAntigravityModel(upstreamModel);
        if (!modelIsAvailable) {
            // The client asked for a model this provider does not serve, which
            // is a request error rather than an internal failure.
            const error = new Error(`[Antigravity] 模型不存在: ${model}`);
            error.status = 400;
            error.statusCode = 400;
            error.code = 'MODEL_NOT_SUPPORTED';
            error.response = { status: 400 };
            error.retryable = false;
            error.shouldSwitchCredential = false;
            error.skipErrorCount = true;
            throw error;
        }

        const actualModelName = upstreamModel;
        logger.info(`[Antigravity] Selected model: ${selectedModel} -> upstream: ${actualModelName}`);

        applyAntigravityClientModelThinkingLevelToRequest(requestBody, selectedModel);
        const processedRequestBody = ensureRolesInContents(JSON.parse(JSON.stringify(requestBody)), selectedModel);
        delete processedRequestBody.size;
        delete processedRequestBody._imageSize;
        delete processedRequestBody._imageQuality;
        delete processedRequestBody._imageToolOptions;
        const payload = applyAntigravityClientModelThinkingLevel(
            geminiToAntigravity(actualModelName, { request: processedRequestBody }, this.projectId),
            selectedModel
        );

        requestBody.model = actualModelName;

        return { payload, selectedModel, actualModelName };
    }

    // A fresh service instance is used for maintenance probes. No model discovery,
    // OAuth replay, generation retry, fallback or account-health mutation is allowed.
    async probeCooldownModel(model, requestBody, { signal, timeoutMs }) {
        await this.loadCredentials();
        signal.throwIfAborted();
        const token = this.authClient.credentials.access_token;
        if (!token) throw Object.assign(new Error('Probe requires loaded credentials'), { status: 401 });
        this.availableModels = [resolveAntigravityUpstreamModel(model)];
        const { payload, actualModelName } = this.buildAntigravityPayload(model, requestBody);
        if (requestBody.generationConfig?.maxOutputTokens) {
            payload.request.generationConfig.maxOutputTokens = requestBody.generationConfig.maxOutputTokens;
        }
        const streaming = antigravityModelRequiresStreamForNonStream(actualModelName);
        const options = {
            url: `${this.baseURLs[0]}/${ANTIGRAVITY_API_VERSION}:${streaming ? 'streamGenerateContent' : 'generateContent'}`,
            method: 'POST', headers: { 'Content-Type': 'application/json',
                'User-Agent': this.userAgent, Authorization: `Bearer ${token}` },
            body: JSON.stringify(payload), responseType: streaming ? 'stream' : 'json',
            timeout: timeoutMs, signal, retry: false, validateStatus: () => true
        };
        if (streaming) options.params = { alt: 'sse' };
        this._applySidecar(options);
        const res = await this.authClient.transporter.request(options);
        const abortStream = () => res.data?.destroy?.(Object.assign(new Error('Probe cancelled'), { code: 'ABORT_ERR' }));
        signal.addEventListener('abort', abortStream, { once: true });
        try {
            if (signal.aborted) { abortStream(); signal.throwIfAborted(); }
            if (res.status !== 200) {
                const data = streaming ? await this.readErrorResponseBody(res.data) : res.data;
                throw Object.assign(new Error(`Cooldown probe HTTP ${res.status}`), {
                    response: { status: res.status, data, headers: res.headers }
                });
            }
            if (!streaming) return { http: res.status, outboundModel: actualModelName, response: res.data?.response || res.data };
            const chunks = [];
            let bytes = 0;
            for await (const chunk of this.parseSSEStream(res.data)) {
                signal.throwIfAborted();
                const reportedModel = chunk?.response?.modelVersion || chunk?.response?.model;
                if (reportedModel && resolveAntigravityUpstreamModel(reportedModel) !== actualModelName) {
                    throw new Error('Probe response model mismatch');
                }
                const encoded = JSON.stringify(chunk);
                bytes += Buffer.byteLength(encoded);
                if (bytes > 24 * 1024 * 1024) throw new Error('Probe response exceeds memory limit');
                chunks.push(encoded);
            }
            signal.throwIfAborted();
            return { http: res.status, outboundModel: actualModelName, response: convertStreamToNonStream(chunks.join('\n')).response };
        } finally {
            signal.removeEventListener('abort', abortStream);
            if (streaming) res.data?.destroy?.();
        }
    }

    async generateContent(model, requestBody) {
        if (!this.isInitialized) await this.initialize();
        if (!this.availableModels.length) await this.fetchAvailableModels();
        logger.info(`[Antigravity Auth Token] Time until expiry: ${formatExpiryTime(this.authClient.credentials.expiry_date)}`);

        this.prepareRequestMetadata(requestBody);
        const { payload, selectedModel, actualModelName } = this.buildAntigravityPayload(model, requestBody);

        // 对于 Claude / Gemini 3 Pro / 图像模型，使用流式请求然后转换为非流式响应
        if (antigravityModelRequiresStreamForNonStream(actualModelName) || antigravityModelRequiresStreamForNonStream(selectedModel)) {
            return await this.executeClaudeNonStream(payload);
        }

        const response = await this.callApi('generateContent', payload);
        return toGeminiApiResponse(response);
    }

    /**
     * 执行 Claude 非流式请求
     * Claude 模型实际上使用流式请求，然后将结果合并为非流式响应
     * @param {Object} payload - 请求体
     * @returns {Object} 非流式响应
     */
    async executeClaudeNonStream(payload) {
        const chunks = [];
        
        try {
            const stream = normalizeAntigravityContentStream(this.streamApi('streamGenerateContent', payload));
            for await (const chunk of stream) {
                chunks.push(JSON.stringify(chunk));
            }
            
            // 将流式响应转换为非流式响应
            const streamData = chunks.join('\n');
            const nonStreamResponse = convertStreamToNonStream(streamData);
            return toGeminiApiResponse(nonStreamResponse.response);
        } catch (error) {
            logger.error('[Antigravity] Claude non-stream execution error:', error.message);
            throw error;
        }
    }

    async * generateContentStream(model, requestBody) {
        if (!this.isInitialized) await this.initialize();
        if (!this.availableModels.length) await this.fetchAvailableModels();
        logger.info(`[Antigravity Auth Token] Time until expiry: ${formatExpiryTime(this.authClient.credentials.expiry_date)}`);

        this.prepareRequestMetadata(requestBody);
        const { payload } = this.buildAntigravityPayload(model, requestBody);

        yield* normalizeAntigravityContentStream(this.streamApi('streamGenerateContent', payload), requestBody[STREAM_USAGE_STATE]);
    }

    isExpiryDateNear() {
        try {
            const nearMinutes = 20;
            const { message, isNearExpiry } = formatExpiryLog('Antigravity', this.authClient.credentials.expiry_date, nearMinutes);
            logger.info(message);
            return isNearExpiry;
        } catch (error) {
            logger.error(`[Antigravity] Error checking expiry date: ${error.message}`);
            return false;
        }
    }

    /**
     * 获取模型配额信息 (返回原始 API 数据)
     * @returns {Promise<Object>} 原始配额信息
     */
    async getUsageLimits() {
        if (!this.isInitialized) await this.initialize();
        
        for (const baseURL of this.baseURLs) {
            try {
                const modelsURL = `${baseURL}/${ANTIGRAVITY_API_VERSION}:fetchAvailableModels`;
                const requestOptions = {
                    url: modelsURL,
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'User-Agent': this.userAgent
                    },
                    responseType: 'json',
                    body: JSON.stringify({ project: this.projectId }),
                    timeout: getAntigravityUsageTimeoutMs(this.config)
                };

                this._applySidecar(requestOptions);
                const res = await this.authClient.request(requestOptions);
                if (res.data) {
                    const quotaGroups = await this.fetchQuotaSummaryGroups(baseURL);
                    return {
                        ...res.data,
                        quotaGroups,
                        tierId: this.tierId,
                        account: this.accountEmail
                    };
                }
            } catch (error) {
                logger.error(`[Antigravity] Failed to fetch usage limits from ${baseURL}:`, error.message);
            }
        }
        throw new Error('Failed to fetch usage limits from all endpoints');
    }

    /**
     * 获取 Antigravity 官方分组额度（Gemini / Claude+GPT 的 5h 与 weekly 窗口）。
     * 该端点为 best-effort：失败时返回 null，不影响 fetchAvailableModels 主结果。
     * @param {string|null} preferredBaseURL - 已成功返回模型额度的优先 host
     * @returns {Promise<Array|null>}
     */
    async fetchQuotaSummaryGroups(preferredBaseURL = null) {
        const orderedBaseURLs = preferredBaseURL
            ? [preferredBaseURL, ...this.baseURLs.filter(baseURL => baseURL !== preferredBaseURL)]
            : this.baseURLs;

        // Some hosts answer 200 with a partial summary (only the Claude/GPT group).
        // Such a response is kept as a fallback but the next host is still tried.
        let partialGroups = null;
        for (const baseURL of orderedBaseURLs) {
            try {
                const requestOptions = {
                    url: `${baseURL}/${ANTIGRAVITY_API_VERSION}:retrieveUserQuotaSummary`,
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'User-Agent': this.userAgent
                    },
                    responseType: 'json',
                    body: JSON.stringify(this.projectId ? { project: this.projectId } : {}),
                    timeout: getAntigravityUsageTimeoutMs(this.config)
                };

                this._applySidecar(requestOptions);
                const res = await this.authClient.request(requestOptions);
                if (Array.isArray(res.data?.groups)) {
                    const groups = res.data.groups;
                    const hasGeminiBucket = groups.some(group =>
                        (Array.isArray(group?.buckets) ? group.buckets : []).some(bucket => String(bucket?.bucketId || '').startsWith('gemini-')));
                    if (hasGeminiBucket) return groups;
                    if (!partialGroups && groups.length > 0) partialGroups = groups;
                    logger.warn(`[Antigravity] Quota summary from ${baseURL} has no Gemini bucket`);
                    continue;
                }
                logger.warn(`[Antigravity] Unexpected quota summary response from ${baseURL}`);
            } catch (error) {
                logger.warn(`[Antigravity] Failed to fetch quota summary from ${baseURL}: ${error.message}`);
            }
        }

        return partialGroups;
    }

}

function getAntigravityUsageTimeoutMs(config = {}) {
    const configured = Number(config.ANTIGRAVITY_USAGE_TIMEOUT_MS);
    return Number.isFinite(configured) && configured > 0
        ? configured
        : ANTIGRAVITY_USAGE_TIMEOUT_MS;
}
