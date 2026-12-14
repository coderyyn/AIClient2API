import { validateOfficialDirectSend, stopOfficialDirectRetry, observeOfficialDirectOutput, hasMixedOfficialOutput } from '../../services/openai-official-direct.js';
import { prepareGpt63ApiRequest, applyGpt63ResponseTier } from './codex-model-capabilities.js';
import { getRequestAbortSignal, throwIfRequestAborted, requestAbortedError, waitWithAbort } from '../../runtime/request-abort.js';
import { sendCapturedRequest } from '../../utils/request-io-capture.js';
import { isImage26, prepareNativeImageRequest, streamNativeImages, nativeImageResponse, nativeImageChatResponse } from './native-image.js';
import { validateMixedSend, validateMixedNativeSend, hasMixedNativeAttempts, MIXED_KEY } from '../../services/gpt-mixed-routing.js';
import requestContext from '../../utils/context.js';
import { beginOpenAIQuotaAttempt, finishOpenAIQuotaAttempt } from '../../services/openai-quota-recovery.js';
import { beginRequestAttempt, finishRequestAttempt, getRequestAttempts } from '../../utils/request-attempts.js';
import axios from 'axios';
import { StringDecoder } from 'node:string_decoder';
import logger from '../../utils/logger.js';
import * as http from 'http';
import * as https from 'https';
import { configureAxiosProxy, configureTLSSidecar, isTLSSidecarEnabledForProvider } from '../../utils/proxy-utils.js';
import { MODEL_PROVIDER, getRetryAfterMs, captureSafeUpstreamErrorDiagnostic } from '../../utils/common.js';

// OpenAI Responses API specification service for interacting with third-party models
function streamFailure(detail = {}, headers = {}) {
    const code = String(detail.code || detail.type || 'INCOMPLETE_UPSTREAM_STREAM');
    const status = /quota|usage_limit|credit_balance|rate_limit/.test(code) ? 429 : 502;
    return Object.assign(new Error('Upstream Responses stream failed'), {
        code, status, statusCode: status, shouldSwitchCredential: true,
        isResponsesStreamFailure: true,
        response: { status, headers, data: { error: {
            code, type: detail.type || null,
            ...(Number.isFinite(Number(detail.resets_in_seconds)) && Number(detail.resets_in_seconds) > 0 ? { resets_in_seconds: Number(detail.resets_in_seconds) } : {}),
            ...(Number.isFinite(Number(detail.resets_at)) && Number(detail.resets_at) > 0 ? { resets_at: Number(detail.resets_at) } : {}),
            message: String(detail.message || 'Upstream response did not complete').slice(0, 1024)
        } } }
    });
}

export class OpenAIResponsesApiService {
    constructor(config) {
        if (!config.OPENAI_API_KEY) {
            throw new Error("OpenAI API Key is required for OpenAIResponsesApiService.");
        }
        this.config = config;
        this.apiKey = config.OPENAI_API_KEY;
        this.baseUrl = config.OPENAI_BASE_URL || 'https://api.openai.com/v1';
        this.useSystemProxy = config?.USE_SYSTEM_PROXY_OPENAI ?? false;
        logger.info(`[OpenAIResponses] System proxy ${this.useSystemProxy ? 'enabled' : 'disabled'}`);
        
        const axiosConfig = {
            baseURL: this.baseUrl,
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${this.apiKey}`
            }
        };

        this.axiosInstance = axios.create(axiosConfig);

    }

    _applySidecar(axiosConfig) {
        return configureTLSSidecar(axiosConfig, this.config, this.config.MODEL_PROVIDER || MODEL_PROVIDER.OPENAI_CUSTOM_RESPONSES, this.baseUrl);
    }

    _observeMixedTier(attempt, response) {
        if (requestContext.get('gptMixedState')?.catalog && attempt && ['default', 'priority', 'fast'].includes(response?.service_tier)) {
            attempt.serviceTier = response.service_tier;
        }
    }

    async _beginMixedAttempt(body, stream, quotaClaimed = false) {
        if (!quotaClaimed) await validateMixedSend(MIXED_KEY, this.config.uuid);
        if (!hasMixedNativeAttempts(MIXED_KEY)) return null;
        const state = requestContext.get('gptMixedState');
        body.model = state.selection.model;
        if (state.catalog) {
            body.model = state.catalog.baseModel;
            if (/-fast$/.test(state.selection.model) || ['priority', 'fast'].includes(state.catalog.tier)) body.service_tier = 'priority';
        }
        body = prepareGpt63ApiRequest(body);
        return beginRequestAttempt(body, { providerType: MIXED_KEY, providerUuid: this.config.uuid,
            plannedModel: state.selection.model, outboundModel: body.model, stream, serviceTier: body.service_tier || null, reasoningEffort: body.reasoning?.effort || null });
    }

    async callApi(endpoint, body, isRetry = false, retryCount = 0, signal = undefined) {
        signal = getRequestAbortSignal(body, signal);
        throwIfRequestAborted(signal);
        body = prepareGpt63ApiRequest(body);
        const catalogSend = Boolean(requestContext.get('gptMixedState')?.catalog);
        const maxRetries = this.config.REQUEST_MAX_RETRIES ?? 3;
        const baseDelay = this.config.REQUEST_BASE_DELAY || 1000;  // 1 second base delay

        await validateMixedSend(MIXED_KEY, this.config.uuid);
        throwIfRequestAborted(signal);
        const quotaTicket = await beginOpenAIQuotaAttempt(this.config.uuid, null, this.config).catch(error => {
            stopOfficialDirectRetry(error);
            throw error;
        });
        let attempt;
        try {
            throwIfRequestAborted(signal);
            attempt = await this._beginMixedAttempt(body, false, quotaTicket?.trial);
            body = prepareGpt63ApiRequest(body);
            const axiosConfig = {
                method: 'post',
                url: endpoint,
                data: body,
                ...(signal ? { signal } : {}),
                ...(endpoint.startsWith('/images/') ? { timeout: 300000, signal } : {})
            };
            this._applySidecar(axiosConfig);
            if (await validateOfficialDirectSend(this.config, body, this.axiosInstance, endpoint, axiosConfig)) axiosConfig.maxRedirects = 0;
            await validateMixedNativeSend(this.config, axiosConfig.data, this.axiosInstance, endpoint, axiosConfig, quotaTicket);
            throwIfRequestAborted(signal);
            const response = await sendCapturedRequest(this.axiosInstance, axiosConfig);
            observeOfficialDirectOutput(response.data);
            this._observeMixedTier(attempt, response.data);
            if (response.data?.error || ['failed', 'incomplete'].includes(response.data?.status)) {
                throw streamFailure(response.data.error || { code: 'INCOMPLETE_UPSTREAM_RESPONSE' });
            }
            applyGpt63ResponseTier(attempt || getRequestAttempts(body).at(-1), response.data, body.model, body.service_tier || 'default');
            await finishOpenAIQuotaAttempt(quotaTicket);
            finishRequestAttempt(attempt, { status: 'success', httpStatus: response.status,
                upstreamResponseModel: response.data?.model || null });
            return response.data;
        } catch (error) {
            // A catalog grant authorizes a single billable send. No internal
            // replay or cross-key fallback, even before the first SSE item.
            if (catalogSend) { error.skipRetry = true; error.shouldSwitchCredential = false; }
            const terminalOfficialDirect = stopOfficialDirectRetry(error);
            const diagnostic = await captureSafeUpstreamErrorDiagnostic(error);
            if (terminalOfficialDirect) stopOfficialDirectRetry(error, diagnostic);
            let settlementError;
            try {
                await finishOpenAIQuotaAttempt(quotaTicket, error);
            } catch (failure) {
                if (!catalogSend) throw failure;
                // Keep the actual upstream attempt and surface the coordination
                // failure without allowing an error replacement to restart it.
                settlementError = Object.assign(failure, { skipRetry: true, shouldSwitchCredential: false });
            }
            finishRequestAttempt(attempt, { status: signal?.aborted ? 'client_aborted' : error.origin === 'local_provider_policy' ? 'not_sent' : 'error', httpStatus: error.response?.status || null,
                errorCode: diagnostic?.code || error.response?.data?.error?.code || error.code || null });
            if (settlementError) throw settlementError;
            if (signal?.aborted) throw requestAbortedError(signal);
            if (terminalOfficialDirect || catalogSend || error.skipRetry) throw error;
            if (hasMixedOfficialOutput()) { error.skipRetry = true; error.shouldSwitchCredential = false; throw error; }
            if (error.isResponsesStreamFailure) throw error;
            if (endpoint.startsWith('/images/')) { error.skipRetry = true; error.shouldSwitchCredential = false; throw error; }
            if (quotaTicket?.trial) throw error;
            const status = error.response?.status;
            const data = error.response?.data;
            if (error.openaiQuotaHandled || ['insufficient_quota', 'credit_balance_exhausted', 'usage_limit_reached'].includes(diagnostic?.code || data?.error?.code)) throw error;
            if (status === 401 || status === 403) {
                logger.error(`[API] Received ${status}. API Key might be invalid or expired.`);
                throw error;
            }

            // Handle 429 (Too Many Requests)
            if (status === 429) {
                const retryAfter = getRetryAfterMs(error);
                if (retryAfter !== null) {
                    logger.warn(`[API] Received 429 with Retry-After: ${retryAfter}ms. Throwing to upper layer.`);
                    throw error;
                }
                if (retryCount < maxRetries) {
                    const delay = baseDelay * Math.pow(2, retryCount);
                    logger.info(`[API] Received 429 (Too Many Requests). No Retry-After found. Retrying in ${delay}ms... (attempt ${retryCount + 1}/${maxRetries})`);
                    await waitWithAbort(delay, signal);
                    return this.callApi(endpoint, body, isRetry, retryCount + 1, signal);
                }
            }

            // Handle other retryable errors (5xx server errors)
            if (status >= 500 && status < 600 && retryCount < maxRetries) {
                const delay = baseDelay * Math.pow(2, retryCount);
                logger.info(`[API] Received ${status} server error. Retrying in ${delay}ms... (attempt ${retryCount + 1}/${maxRetries})`);
                await waitWithAbort(delay, signal);
                return this.callApi(endpoint, body, isRetry, retryCount + 1, signal);
            }

            logger.error(`Error calling OpenAI Responses API (Status: ${status}):`, error.message);
            throw error;
        }
    }

    async *streamApi(endpoint, body, isRetry = false, retryCount = 0, signal = undefined) {
        signal = getRequestAbortSignal(body, signal);
        throwIfRequestAborted(signal);
        body = prepareGpt63ApiRequest(body);
        const catalogSend = Boolean(requestContext.get('gptMixedState')?.catalog);
        const maxRetries = this.config.REQUEST_MAX_RETRIES ?? 3;
        const baseDelay = this.config.REQUEST_BASE_DELAY || 1000;  // 1 second base delay

        // OpenAI 的流式请求需要将 stream 设置为 true
        await validateMixedSend(MIXED_KEY, this.config.uuid);
        throwIfRequestAborted(signal);
        const quotaTicket = await beginOpenAIQuotaAttempt(this.config.uuid, null, this.config).catch(error => {
            stopOfficialDirectRetry(error);
            throw error;
        });
        let attempt;
        let streamRequestBody = { ...body, stream: true };
        let outputStarted = false;
        let completed = false;

        try {
            throwIfRequestAborted(signal);
            attempt = await this._beginMixedAttempt(body, true, quotaTicket?.trial);
            streamRequestBody = { ...prepareGpt63ApiRequest(body), stream: true };
            const axiosConfig = {
                method: 'post',
                url: endpoint,
                data: streamRequestBody,
                ...(signal ? { signal } : {}),
                responseType: 'stream'
            };
            this._applySidecar(axiosConfig);
            if (await validateOfficialDirectSend(this.config, body, this.axiosInstance, endpoint, axiosConfig)) axiosConfig.maxRedirects = 0;
            await validateMixedNativeSend(this.config, axiosConfig.data, this.axiosInstance, endpoint, axiosConfig, quotaTicket);
            throwIfRequestAborted(signal);
            const response = await sendCapturedRequest(this.axiosInstance, axiosConfig);

            const stream = response.data;
            const decoder = new StringDecoder('utf8');
            let buffer = '';
            const parseLine = line => {
                if (!line.startsWith('data:')) return null;
                const data = line.slice(5).trim();
                if (!data || data === '[DONE]') return null;
                let event;
                try { event = JSON.parse(data); }
                catch { throw streamFailure({ code: 'INVALID_UPSTREAM_STREAM' }); }
                observeOfficialDirectOutput(event);
                if (event.type === 'error' || event.type === 'response.failed' || event.type === 'response.incomplete' || event.error) {
                    throw streamFailure(event.error || event.response?.error || (event.type === 'error' ? event : null) || {
                        code: event.response?.incomplete_details?.reason || 'INCOMPLETE_UPSTREAM_STREAM'
                    }, { 'retry-after': response.headers?.['retry-after'] });
                }
                if (event.type === 'response.completed') {
                    this._observeMixedTier(attempt, event.response);
                    applyGpt63ResponseTier(attempt || getRequestAttempts(body).at(-1), event.response, body.model, body.service_tier || 'default');
                    completed = true;
                }
                return event;
            };

            for await (const chunk of stream) {
                throwIfRequestAborted(signal);
                buffer += decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
                let newlineIndex;
                while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
                    const line = buffer.substring(0, newlineIndex).trim();
                    buffer = buffer.substring(newlineIndex + 1);

                    const event = parseLine(line);
                    if (event) { outputStarted = true; yield event; }
                }
            }
            buffer += decoder.end();
            if (buffer.trim()) {
                const event = parseLine(buffer.trim());
                if (event) { outputStarted = true; yield event; }
            }
            if (!completed) throw streamFailure();
            await finishOpenAIQuotaAttempt(quotaTicket);
            finishRequestAttempt(attempt, { status: 'success', httpStatus: 200 });
        } catch (error) {
            // A catalog grant authorizes a single billable send. No internal
            // replay or cross-key fallback, even before the first SSE item.
            if (catalogSend) { error.skipRetry = true; error.shouldSwitchCredential = false; }
            const terminalOfficialDirect = stopOfficialDirectRetry(error);
            const diagnostic = await captureSafeUpstreamErrorDiagnostic(error);
            if (terminalOfficialDirect) stopOfficialDirectRetry(error, diagnostic);
            let settlementError;
            try {
                await finishOpenAIQuotaAttempt(quotaTicket, error);
            } catch (failure) {
                if (!catalogSend) throw failure;
                // Keep the actual upstream attempt and surface the coordination
                // failure without allowing an error replacement to restart it.
                settlementError = Object.assign(failure, { skipRetry: true, shouldSwitchCredential: false });
            }
            finishRequestAttempt(attempt, { status: signal?.aborted ? 'client_aborted' : error.origin === 'local_provider_policy' ? 'not_sent' : 'error', httpStatus: error.response?.status || null,
                errorCode: diagnostic?.code || error.response?.data?.error?.code || error.code || null,
                errorType: diagnostic?.type || null, errorMessage: diagnostic?.message || null });
            if (settlementError) throw settlementError;
            if (signal?.aborted) throw requestAbortedError(signal);
            if (catalogSend || error.skipRetry) throw error;
            if (outputStarted || body.previous_response_id) error.shouldSwitchCredential = false;
            if (quotaTicket?.trial) throw error;
            if (terminalOfficialDirect || outputStarted || body.previous_response_id || error.isResponsesStreamFailure) throw error;
            const status = error.response?.status;
            const data = error.response?.data;
            if (error.openaiQuotaHandled || ['insufficient_quota', 'credit_balance_exhausted', 'usage_limit_reached'].includes(diagnostic?.code || data?.error?.code)) throw error;
            if (status === 401 || status === 403) {
                logger.error(`[API] Received ${status} during stream. API Key might be invalid or expired.`);
                throw error;
            }

            // Handle 429 (Too Many Requests)
            if (status === 429) {
                const retryAfter = getRetryAfterMs(error);
                if (retryAfter !== null) {
                    logger.warn(`[API] Received 429 with Retry-After: ${retryAfter}ms during stream. Throwing to upper layer.`);
                    throw error;
                }
                if (retryCount < maxRetries) {
                    const delay = baseDelay * Math.pow(2, retryCount);
                    logger.info(`[API] Received 429 (Too Many Requests) during stream. No Retry-After found. Retrying in ${delay}ms... (attempt ${retryCount + 1}/${maxRetries})`);
                    await waitWithAbort(delay, signal);
                    yield* this.streamApi(endpoint, body, isRetry, retryCount + 1, signal);
                    return;
                }
            }

            // Handle other retryable errors (5xx server errors)
            if (status >= 500 && status < 600 && retryCount < maxRetries) {
                const delay = baseDelay * Math.pow(2, retryCount);
                logger.info(`[API] Received ${status} server error during stream. Retrying in ${delay}ms... (attempt ${retryCount + 1}/${maxRetries})`);
                await waitWithAbort(delay, signal);
                yield* this.streamApi(endpoint, body, isRetry, retryCount + 1, signal);
                return;
            }

            logger.error(`Error calling OpenAI Responses streaming API (Status: ${status}):`, error.message);
            throw error;
        } finally {
            if (!completed) await finishOpenAIQuotaAttempt(quotaTicket,
                Object.assign(new Error('Business stream interrupted'), { code: 'UPSTREAM_STREAM_INTERRUPTED' }));
            if (attempt?.status === 'started') {
                finishRequestAttempt(attempt, { status: completed ? 'success' : 'error',
                    httpStatus: outputStarted ? 200 : null,
                    ...(!completed ? { errorCode: 'UPSTREAM_STREAM_INTERRUPTED' } : {}) });
            }
        }
    }

    async* generateNativeImageStream(model, requestBody) {
        const prepared = prepareNativeImageRequest(model, requestBody);
        const config = { method: 'post', url: prepared.path, data: prepared.body, timeout: 300000, signal: requestBody.signal };
        this._applySidecar(config);
        await validateMixedSend(MIXED_KEY, this.config.uuid);
        const quotaTicket = await beginOpenAIQuotaAttempt(this.config.uuid, null, this.config);
        let failure = Object.assign(new Error('Native image stream interrupted'), { code: 'IMAGE_STREAM_INTERRUPTED' });
        const attempt = beginRequestAttempt(requestBody, { providerType: MIXED_KEY, providerUuid: this.config.uuid, plannedModel: model, outboundModel: model, stream: true });
        try {
            yield* streamNativeImages(this.axiosInstance, config, model);
            failure = null;
        } catch (error) {
            failure = error;
            error.skipRetry = true;
            error.shouldSwitchCredential = false;
            throw error;
        } finally {
            finishRequestAttempt(attempt, failure ? { status: 'error', errorCode: failure.code } : { status: 'success' });
            await finishOpenAIQuotaAttempt(quotaTicket, failure);
        }
    }

    async generateNativeImage(model, requestBody) {
        const prepared = prepareNativeImageRequest(model, requestBody);
        try {
            const data = await this.callApi(prepared.path, prepared.body, false, 0, requestBody.signal);
            const response = nativeImageResponse(data, model);
            return response;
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

        return this.callApi('/responses', requestBody);
    }

    async *generateContentStream(model, requestBody) {
        if (isImage26(model)) {
            yield* this.generateNativeImageStream(model, requestBody);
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

        yield* this.streamApi('/responses', requestBody);
    }

    async probeTextGeneration(model) {
        const config = { method: 'post', url: '/responses', timeout: 30000,
            data: { model, input: 'Reply OK.', max_output_tokens: 512, stream: false, store: false } };
        this._applySidecar(config);
        const { data } = await this.axiosInstance.request(config);
        const hasText = data?.output?.some(item => item.content?.some(part =>
            part.type === 'output_text' && typeof part.text === 'string' && part.text.trim()));
        if (data?.error) throw streamFailure(data.error);
        if (data?.status !== 'completed' || !hasText) throw new Error('No completed text response');
    }

    async listModels() {
        try {
            const axiosConfig = {
                method: 'get',
                url: '/models', timeout: 15000
            };
            this._applySidecar(axiosConfig);
            const response = await this.axiosInstance.request(axiosConfig);
            return response.data;
        } catch (error) {
            const status = error.response?.status;
            const data = error.response?.data;
            logger.error(`Error listing OpenAI Responses models (Status: ${status}):`, data || error.message);
            throw error;
        }
    }
}
