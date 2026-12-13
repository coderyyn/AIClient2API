import { validateOfficialDirectSend, stopOfficialDirectRetry } from '../../services/openai-official-direct.js';
import { getRequestAttempts } from '../../utils/request-attempts.js';
import { prepareGpt63ApiRequest, applyGpt63ResponseTier } from './codex-model-capabilities.js';
import { getRequestAbortSignal, throwIfRequestAborted, requestAbortedError, waitWithAbort } from '../../runtime/request-abort.js';
import { sendCapturedRequest } from '../../utils/request-io-capture.js';
import { isImage26, prepareNativeImageRequest, streamNativeImages, nativeImageResponse, nativeImageChatResponse } from './native-image.js';
import axios from 'axios';
import logger from '../../utils/logger.js';
import * as http from 'http';
import * as https from 'https';
import { configureAxiosProxy, configureTLSSidecar, isTLSSidecarEnabledForProvider } from '../../utils/proxy-utils.js';
import { isRetryableNetworkError, MODEL_PROVIDER, getRetryAfterMs, captureSafeUpstreamErrorDiagnostic } from '../../utils/common.js';

// Assumed OpenAI API specification service for interacting with third-party models
export class OpenAIApiService {
    constructor(config) {
        if (!config.OPENAI_API_KEY) {
            throw new Error("OpenAI API Key is required for OpenAIApiService.");
        }
        this.config = config;
        this.apiKey = config.OPENAI_API_KEY;
        this.baseUrl = config.OPENAI_BASE_URL;
        this.useSystemProxy = config?.USE_SYSTEM_PROXY_OPENAI ?? false;
        logger.info(`[OpenAI] System proxy ${this.useSystemProxy ? 'enabled' : 'disabled'}`);

        const axiosConfig = {
            baseURL: this.baseUrl,
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${this.apiKey}`
            },
        };
        
        this.axiosInstance = axios.create(axiosConfig);
    }

    _applySidecar(axiosConfig) {
        return configureTLSSidecar(axiosConfig, this.config, this.config.MODEL_PROVIDER || MODEL_PROVIDER.OPENAI_CUSTOM, this.baseUrl);
    }

    async callApi(endpoint, body, isRetry = false, retryCount = 0, signal = undefined) {
        signal = getRequestAbortSignal(body, signal);
        throwIfRequestAborted(signal);
        body = prepareGpt63ApiRequest(body, { responses: false });
        const maxRetries = this.config.REQUEST_MAX_RETRIES || 3;
        const baseDelay = this.config.REQUEST_BASE_DELAY || 1000;  // 1 second base delay

        try {
            const axiosConfig = {
                method: 'post',
                url: endpoint,
                data: body,
                ...(signal ? { signal } : {}),
                ...(endpoint.startsWith('/images/') ? { timeout: 300000, signal } : {})
            };
            this._applySidecar(axiosConfig);
            if (await validateOfficialDirectSend(this.config, body, this.axiosInstance, endpoint, axiosConfig)) axiosConfig.maxRedirects = 0;
            const response = await sendCapturedRequest(this.axiosInstance, axiosConfig);
            applyGpt63ResponseTier(getRequestAttempts(body).at(-1), response.data, body.model, body.service_tier || 'default');
            return response.data;
        } catch (error) {
            const terminalOfficialDirect = stopOfficialDirectRetry(error);
            if (signal?.aborted) throw requestAbortedError(signal);
            if (terminalOfficialDirect) {
                stopOfficialDirectRetry(error, await captureSafeUpstreamErrorDiagnostic(error));
                throw error;
            }
            if (endpoint.startsWith('/images/')) { error.skipRetry = true; error.shouldSwitchCredential = false; throw error; }
            const status = error.response?.status;
            const data = error.response?.data;
            const errorCode = error.code;
            const errorMessage = error.message || '';
            
            // 检查是否为可重试的网络错误
            const isNetworkError = isRetryableNetworkError(error);
            
            if (status === 401 || status === 403) {
                logger.error(`[OpenAI API] Received ${status}. API Key might be invalid or expired.`);
                throw error;
            }

            // Handle 429 (Too Many Requests)
            if (status === 429) {
                const retryAfter = getRetryAfterMs(error);
                if (retryAfter !== null) {
                    logger.warn(`[OpenAI API] Received 429 with Retry-After: ${retryAfter}ms. Throwing to upper layer.`);
                    throw error;
                }
                if (retryCount < maxRetries) {
                    const delay = baseDelay * Math.pow(2, retryCount);
                    logger.info(`[OpenAI API] Received 429 (Too Many Requests). No Retry-After found. Retrying in ${delay}ms... (attempt ${retryCount + 1}/${maxRetries})`);
                    await waitWithAbort(delay, signal);
                    return this.callApi(endpoint, body, isRetry, retryCount + 1, signal);
                }
            }

            // Handle other retryable errors (5xx server errors)
            if (status >= 500 && status < 600 && retryCount < maxRetries) {
                const delay = baseDelay * Math.pow(2, retryCount);
                logger.info(`[OpenAI API] Received ${status} server error. Retrying in ${delay}ms... (attempt ${retryCount + 1}/${maxRetries})`);
                await waitWithAbort(delay, signal);
                return this.callApi(endpoint, body, isRetry, retryCount + 1, signal);
            }

            // Handle network errors (ECONNRESET, ETIMEDOUT, etc.) with exponential backoff
            if (isNetworkError && retryCount < maxRetries) {
                const delay = baseDelay * Math.pow(2, retryCount);
                const errorIdentifier = errorCode || errorMessage.substring(0, 50);
                logger.info(`[OpenAI API] Network error (${errorIdentifier}). Retrying in ${delay}ms... (attempt ${retryCount + 1}/${maxRetries})`);
                await waitWithAbort(delay, signal);
                return this.callApi(endpoint, body, isRetry, retryCount + 1, signal);
            }

            logger.error(`[OpenAI API] Error calling API (Status: ${status}, Code: ${errorCode}):`, errorMessage);
            throw error;
        }
    }

    async *streamApi(endpoint, body, isRetry = false, retryCount = 0) {
        body = prepareGpt63ApiRequest(body, { responses: false });
        const maxRetries = this.config.REQUEST_MAX_RETRIES || 3;
        const baseDelay = this.config.REQUEST_BASE_DELAY || 1000;  // 1 second base delay

        // OpenAI 的流式请求需要将 stream 设置为 true
        const streamRequestBody = { ...body, stream: true };

        try {
            const axiosConfig = {
                method: 'post',
                url: endpoint,
                data: streamRequestBody,
                responseType: 'stream'
            };
            this._applySidecar(axiosConfig);
            if (await validateOfficialDirectSend(this.config, body, this.axiosInstance, endpoint, axiosConfig)) axiosConfig.maxRedirects = 0;
            const response = await sendCapturedRequest(this.axiosInstance, axiosConfig);

            const stream = response.data;
            let buffer = '';

            for await (const chunk of stream) {
                buffer += chunk.toString();
                let newlineIndex;
                while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
                    const line = buffer.substring(0, newlineIndex).trim();
                    buffer = buffer.substring(newlineIndex + 1);

                    if (line.startsWith('data: ')) {
                        const jsonData = line.substring(6).trim();
                        if (jsonData === '[DONE]') {
                            return; // Stream finished
                        }
                        try {
                            const parsedChunk = JSON.parse(jsonData);
                            applyGpt63ResponseTier(getRequestAttempts(body).at(-1), parsedChunk, body.model, body.service_tier || 'default');
                            yield parsedChunk;
                        } catch (e) {
                            logger.warn("[OpenAIApiService] Failed to parse stream chunk JSON:", e.message, "Data:", jsonData);
                        }
                    } else if (line === '') {
                        // Empty line, end of an event
                    }
                }
            }
        } catch (error) {
            const terminalOfficialDirect = stopOfficialDirectRetry(error);
            if (terminalOfficialDirect) {
                stopOfficialDirectRetry(error, await captureSafeUpstreamErrorDiagnostic(error));
                throw error;
            }
            const status = error.response?.status;
            const data = error.response?.data;
            const errorCode = error.code;
            const errorMessage = error.message || '';
            
            // 检查是否为可重试的网络错误
            const isNetworkError = isRetryableNetworkError(error);
            
            if (status === 401 || status === 403) {
                logger.error(`[OpenAI API] Received ${status} during stream. API Key might be invalid or expired.`);
                throw error;
            }

            // Handle 429 (Too Many Requests)
            if (status === 429) {
                const retryAfter = getRetryAfterMs(error);
                if (retryAfter !== null) {
                    logger.warn(`[OpenAI API] Received 429 with Retry-After: ${retryAfter}ms during stream. Throwing to upper layer.`);
                    throw error;
                }
                if (retryCount < maxRetries) {
                    const delay = baseDelay * Math.pow(2, retryCount);
                    logger.info(`[OpenAI API] Received 429 (Too Many Requests) during stream. No Retry-After found. Retrying in ${delay}ms... (attempt ${retryCount + 1}/${maxRetries})`);
                    await new Promise(resolve => setTimeout(resolve, delay));
                    yield* this.streamApi(endpoint, body, isRetry, retryCount + 1);
                    return;
                }
            }

            // Handle other retryable errors (5xx server errors)
            if (status >= 500 && status < 600 && retryCount < maxRetries) {
                const delay = baseDelay * Math.pow(2, retryCount);
                logger.info(`[OpenAI API] Received ${status} server error during stream. Retrying in ${delay}ms... (attempt ${retryCount + 1}/${maxRetries})`);
                await new Promise(resolve => setTimeout(resolve, delay));
                yield* this.streamApi(endpoint, body, isRetry, retryCount + 1);
                return;
            }

            // Handle network errors (ECONNRESET, ETIMEDOUT, etc.) with exponential backoff
            if (isNetworkError && retryCount < maxRetries) {
                const delay = baseDelay * Math.pow(2, retryCount);
                const errorIdentifier = errorCode || errorMessage.substring(0, 50);
                logger.info(`[OpenAI API] Network error (${errorIdentifier}) during stream. Retrying in ${delay}ms... (attempt ${retryCount + 1}/${maxRetries})`);
                await new Promise(resolve => setTimeout(resolve, delay));
                yield* this.streamApi(endpoint, body, isRetry, retryCount + 1);
                return;
            }

            logger.error(`[OpenAI API] Error calling streaming API (Status: ${status}, Code: ${errorCode}):`, errorMessage);
            throw error;
        }
    }

    async* generateNativeImageStream(model, requestBody) {
        const prepared = prepareNativeImageRequest(model, requestBody);
        const config = { method: 'post', url: prepared.path, data: prepared.body, timeout: 300000, signal: requestBody.signal };
        this._applySidecar(config);
        try { yield* streamNativeImages(this.axiosInstance, config, model); }
        catch (error) { error.skipRetry = true; error.shouldSwitchCredential = false; throw error; }
    }

    async generateNativeImage(model, requestBody) {
        const prepared = prepareNativeImageRequest(model, requestBody);
        try {
            const data = await this.callApi(prepared.path, prepared.body, false, 0, requestBody.signal);
            const response = nativeImageResponse(data, model);
            return nativeImageChatResponse(response);
        } catch (error) {
            error.shouldSwitchCredential = false;
            error.skipRetry = true;
            throw error;
        }
    }

    async generateContent(model, requestBody) {
        if (isImage26(model)) return this.generateNativeImage(model, requestBody);
        // 临时存储 monitorRequestId
        if (requestBody._monitorRequestId) {
            this.config._monitorRequestId = requestBody._monitorRequestId;
            delete requestBody._monitorRequestId;
        }
        if (requestBody._requestBaseUrl) {
            delete requestBody._requestBaseUrl;
        }

        return this.callApi('/chat/completions', requestBody);
    }

    async *generateContentStream(model, requestBody) {
        if (isImage26(model)) {
            for await (const event of this.generateNativeImageStream(model, requestBody)) {
                if (event.type !== 'response.completed') continue;
                const result = nativeImageChatResponse(event.response);
                yield { ...result, object: 'chat.completion.chunk', choices: [{ index: 0, delta: result.choices[0].message, finish_reason: 'stop' }] };
            }
            return;
        }

        // 临时存储 monitorRequestId
        if (requestBody._monitorRequestId) {
            this.config._monitorRequestId = requestBody._monitorRequestId;
            delete requestBody._monitorRequestId;
        }
        if (requestBody._requestBaseUrl) {
            delete requestBody._requestBaseUrl;
        }

        yield* this.streamApi('/chat/completions', requestBody);
    }

    async listModels() {
        try {
            const response = await this.axiosInstance.get('/models');
            return response.data;
        } catch (error) {
            const status = error.response?.status;
            const data = error.response?.data;
            logger.error(`Error listing OpenAI models (Status: ${status}):`, data || error.message);
            throw error;
        }
    }
}

