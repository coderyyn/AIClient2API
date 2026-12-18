import { sendCapturedRequest } from '../../utils/request-io-capture.js';
import { readCodexFrames } from '../../utils/codex-sse.js';
import { codexLimitEvidence, isCodexMethodFailure } from './codex-limit.js';
import crypto from 'node:crypto';

export const isImage26 = model => /^gpt-image-2\.6(?:-(?:flare|sunburst))?$/.test(String(model));

function invalid(message) {
    return Object.assign(new Error(message), { status: 400, statusCode: 400, skipErrorCount: true, shouldSwitchCredential: false });
}

export function prepareNativeImageRequest(model, request) {
    const tools = request.tools || [];
    if (tools.some(tool => tool.type !== 'image_generation')) throw invalid('GPT Image 2.6 cannot combine image generation with other tools');
    const options = { ...request, ...request._imageToolOptions };
    const text = request.instructions ? [request.instructions] : [];
    const images = [];
    const items = request.messages || request.input || [];
    const visit = part => {
        if (typeof part === 'string') { text.push(part); return; }
        if (['text', 'input_text', 'output_text'].includes(part?.type)) text.push(part.text || '');
        else if (['input_image', 'image_url'].includes(part?.type)) {
            const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
            if (!url) throw invalid('Image input requires an image URL');
            images.push({ image_url: url });
        } else throw invalid('Unsupported content in GPT Image 2.6 request');
    };
    if (typeof items === 'string') text.push(items);
    else for (const item of items) {
        if (!['user', 'assistant', 'system', 'developer'].includes(item?.role) && item?.type !== 'message') {
            visit(item); continue;
        }
        const content = item.content;
        if (typeof content === 'string') text.push(content);
        else if (Array.isArray(content)) content.forEach(visit);
    }
    // Native /images/* has no prompt_cache_key field. The mapped policy applies
    // its session/thread IDs to headers without inventing a body cache field.
    const body = { model, n: request._nativeImageCount || request.n || 1, prompt: request.prompt || text.join('\n\n') };
    if (!body.prompt) throw invalid('Image generation requires a prompt');
    for (const field of ['size', 'quality', 'complexity', 'background', 'output_format', 'output_compression', 'moderation', 'input_fidelity', 'partial_images', 'mask', 'style', 'svg', 'markup', 'frame_count', 'frame_duration_ms']) {
        const value = options[field] ?? tools.find(tool => tool.type === 'image_generation')?.[field];
        if (value !== undefined) body[field] = value;
    }
    body.size ??= request._imageSize;
    body.quality ??= request._imageQuality;
    if (request.images || request.image) {
        const supplied = request.images || request.image;
        const entries = Array.isArray(supplied) ? supplied : [supplied];
        for (const image of entries) images.push(typeof image === 'string' ? { image_url: image } : image);
    }
    if (images.length) body.images = images;
    if (body.mask && !images.length) throw invalid('Mask requires an image edit input');
    return { path: images.length ? '/images/edits' : '/images/generations', body };
}

export function nativeImageResponse(data, model) {
    const output = (data.data || []).map((item, index) => ({
        type: 'image_generation_call', id: `img_${index}`, status: 'completed',
        output_format: item.output_format || data.output_format || 'png',
        ...(item.revised_prompt ? { revised_prompt: item.revised_prompt } : {}),
        ...(item.b64_json ? { result: item.b64_json } : {}),
        ...(item.url ? { url: item.url, result: item.url } : {})
    }));
    if (!output.length) throw Object.assign(new Error('Native image upstream returned no images'), { status: 502, shouldSwitchCredential: false });
    return { id: `resp_${crypto.randomUUID()}`, object: 'response', created_at: data.created || Math.floor(Date.now() / 1000), status: 'completed', model: data.model || model, output, usage: data.usage || {} };
}

export function nativeImageChatResponse(response) {
    const content = response.output.map(item => `![image](${item.url || `data:image/png;base64,${item.result}`})`).join('\n');
    return { id: response.id, object: 'chat.completion', created: response.created_at, model: response.model,
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: response.usage };
}
function structuredNativeImageError(event) {
    if (!event || (!event.error && !['error', 'response.failed'].includes(event.type))) return null;
    const source = (event.error && typeof event.error === 'object' ? event.error : null)
        || event.response?.error || event;
    const error = Object.fromEntries(['code', 'type', 'resets_at', 'resets_in_seconds']
        .filter(key => source[key] !== undefined).map(key => [key, source[key]]));
    error.message = source.message || event.message || 'Native image stream failed';
    return Object.assign(new Error(error.message), { origin: 'upstream_codex', code: error.code,
        response: { status: 502, data: { error } } });
}

export async function* streamNativeImages(client, config, model, { preserveStructuredErrors = false, codexLimits = false } = {}) {
    const response = await sendCapturedRequest(client, { ...config, data: { ...config.data, stream: true }, responseType: 'stream' });
    const images = [];
    let usage;
    let upstreamModel = model;
    let completed = false;
    let unsafe = false;
    try {
        for await (const frame of readCodexFrames(response.data, { dataOnly: true })) {
            unsafe ||= Boolean(frame.multiline || frame.malformed);
            if (frame.malformed) throw new Error('Invalid native image SSE event');
            if (frame.done) continue;
            const event = frame.event;
            const limit = codexLimits && codexLimitEvidence(event, response.headers);
            if (codexLimits && isCodexMethodFailure(event)) {
                const failure = structuredNativeImageError(event);
                failure.response.status = 405;
                throw failure;
            }
            if (preserveStructuredErrors || limit) {
                const error = structuredNativeImageError(event);
                if (error && limit) {
                    error.codexLimit = limit;
                    error.response.status = 429;
                }
                if (error) throw error;
            }
            if (frame.tail && !event.type?.endsWith('.completed')) throw new Error('Native image stream has an incomplete terminal event');
            if (event.type === 'response.failed') throw new Error(completed
                ? 'Native image stream failed after completion' : 'Native image stream ended before completion');
            if (event.error || event.type === 'error') throw Object.assign(new Error(event.error?.message || event.message || 'Native image stream failed'), { status: 502, origin: 'upstream_codex' });
            if (event.type?.endsWith('.partial_image')) {
                yield { type: 'response.image_generation_call.partial_image', partial_image_b64: event.b64_json || event.partial_image_b64, partial_image_index: event.partial_image_index, output_index: event.output_index || 0 };
            } else if (event.type?.endsWith('.completed')) {
                completed = true;
                if (event.b64_json || event.url) images.push(event);
                if (Array.isArray(event.data)) images.push(...event.data);
                usage = event.usage || usage;
                upstreamModel = event.model || upstreamModel;
            }
        }
        if (!completed) throw new Error('Native image stream ended before completion');
        yield { type: 'response.completed', response: nativeImageResponse({ data: images, usage, model: upstreamModel }, model) };
    } catch (error) {
        // Images are buffered until EOF. An accepted completion already has
        // side effects even if the downstream has not seen a single byte.
        if (completed || unsafe) {
            error.codexFrameUnsafe = true;
            error.skipRetry = true;
            error.shouldSwitchCredential = false;
        }
        throw error;
    } finally { response.data.destroy?.(); }
}
