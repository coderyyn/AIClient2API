import { getRequestBody } from '../../utils/common.js';

const prefix = '/api/request-audit/capture-session';
let controller = null;

export function setCaptureSessionController(value) {
    controller = value;
}

function invalid(message, statusCode = 400) {
    return Object.assign(new Error(message), { statusCode });
}

function normalize(body) {
    if (
        !Array.isArray(body?.keyHashes) ||
        !body.keyHashes.length ||
        body.keyHashes.length > 2 ||
        !body.keyHashes.every((hash) => typeof hash === 'string' && /^sha256:[0-9a-f]{16}$/i.test(hash))
    ) {
        throw invalid('请选择 1 至 2 个业务 Key');
    }
    const { durationMinutes, maxBytes = 2 * 1024 ** 2, maxTotalBytes = 2 * 1024 ** 3 } = body;
    if (![10, 30, 60].includes(durationMinutes)) throw invalid('采集时长必须为 10、30 或 60 分钟');
    if (
        !Number.isSafeInteger(maxBytes) ||
        maxBytes < 1024 ||
        maxBytes > 10 * 1024 ** 2 ||
        !Number.isSafeInteger(maxTotalBytes) ||
        maxTotalBytes < maxBytes
    )
        throw invalid('采集容量设置无效');
    return {
        keyHashes: [...new Set(body.keyHashes.map((hash) => hash.toLowerCase()))],
        durationMinutes,
        maxBytes,
        totalBytes: maxTotalBytes
    };
}

function maskUrls(value) {
    if (typeof value === 'string') {
        return value.replace(/https?:\/\/[^\s"'<>\\]+/gi, (text) => {
            try {
                const url = new URL(text);
                const path = url.origin + url.pathname;
                return path + (url.search ? '?…' : '') + (url.hash ? '#…' : '');
            } catch {
                return '[URL 已遮盖]';
            }
        });
    }
    if (Array.isArray(value)) return value.map(maskUrls);
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [maskUrls(k), maskUrls(v)]));
    }
    return value;
}

function imageUrls(body) {
    const urls = [];
    function visit(node) {
        if (!node || typeof node !== 'object') return;
        const image = node.image_url;
        let value = typeof image === 'string' ? image : image?.url;
        if (node.type === 'image' && node.source?.type === 'url') value = node.source.url;
        if (node.fileData?.fileUri) value = node.fileData.fileUri;
        if (typeof value === 'string' && /^https?:\/\//i.test(value)) urls.push(value);
        Object.values(node).forEach(visit);
    }
    visit(body);
    return urls;
}

function summary(row) {
    return { ...row, statusCode: row.httpStatus, createdAt: row.startedAt, storedBytes: row.savedBytes };
}

function presentDetail(row) {
    const { parts = {}, ...fields } = row;
    const attempts = parts?.attempts || [];
    const clientUrls = imageUrls(parts?.clientInput?.body);
    const last = attempts.at(-1);
    const upstreamUrls = imageUrls(last?.input?.body);
    const incomplete = parts?.clientInput?.reason || last?.input?.reason;
    const comparable = clientUrls.length && upstreamUrls.length && !incomplete;
    const result = comparable
        ? clientUrls.length === upstreamUrls.length && clientUrls.every((url, i) => url === upstreamUrls[i])
            ? 'same'
            : 'different'
        : 'unknown';
    const mismatch = clientUrls.findIndex((url, i) => url !== upstreamUrls[i]);
    const index = mismatch >= 0 ? mismatch : result === 'different' ? clientUrls.length : 0;
    const directions = [
        ['clientInput', parts?.clientInput],
        ['clientOutput', parts?.clientOutput],
        ...attempts.flatMap((a, i) => [
            ['attempt' + (i + 1) + '.input', a.input],
            ['attempt' + (i + 1) + '.output', a.output]
        ])
    ];
    return maskUrls({
        ...summary(fields),
        clientInput: parts?.clientInput?.body,
        clientOutput: parts?.clientOutput?.body,
        attempts: attempts.map((a) => ({
            ...a,
            statusCode: a.httpStatus,
            input: a.input?.body,
            output: a.output?.body
        })),
        parts: directions
            .filter(([, part]) => part)
            .map(([direction, part]) => ({
                direction,
                originalBytes: part.originalBytes,
                storedBytes: part.savedBytes,
                reason: part.reason
            })),
        urlComparison: {
            clientUrl: clientUrls[index],
            upstreamUrl: upstreamUrls[index],
            clientUrls,
            upstreamUrls,
            result
        }
    });
}

export async function handleCaptureSessionRoute(method, path, req, res) {
    function send(code, data) {
        res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(code < 400 ? { success: true, data } : { success: false, error: { message: data } }));
    }
    try {
        if (!controller) throw invalid('采集存储尚未就绪', 503);
        if (path === '/api/request-audit/captured-request' && method === 'GET') {
            const params = new URL(req.url, 'http://localhost').searchParams;
            const requestId = params.get('requestId');
            if (!requestId) throw invalid('缺少请求 ID');
            const metadataOnly = params.get('metadataOnly') === 'true';
            const row = await controller.findRequest(requestId, params.get('timestamp'), metadataOnly);
            if (!row) throw invalid('未找到该请求的采集原文', 404);
            send(200, metadataOnly ? { available: row.available === true } : presentDetail(row));
        } else if (path === prefix && (method === 'POST' || method === 'GET')) {
            const session =
                method === 'POST'
                    ? await controller.start(normalize(await getRequestBody(req, { maxBytes: 16384 })))
                    : await controller.status();
            const sync = globalThis.rawCaptureConfigSyncStatus;
            send(method === 'POST' ? 201 : 200, {
                ...session,
                enabled: Boolean(session?.enabled),
                maxTotalBytes: session?.totalBytes ?? 2 * 1024 ** 3,
                pendingWorkerCount: sync?.pendingWorkerCount ?? null,
                workerSync: sync
            });
        } else {
            const match = path.slice(prefix.length).match(/^\/([^/]+)\/requests(?:\/([^/]+))?$/);
            if (!match) throw invalid('采集接口不存在', 404);
            if (method !== 'GET') throw invalid('不支持此操作', 405);
            const sessionId = decodeURIComponent(match[1]);
            if (match[2]) {
                const row = await controller.detail(sessionId, decodeURIComponent(match[2]));
                if (!row) throw invalid('未找到采集记录', 404);
                send(200, presentDetail(row));
            } else {
                const q = new URL(req.url, 'http://localhost').searchParams;
                const filter = q.get('filter');
                const paging = {
                    limit: Math.min(100, Math.max(1, Number(q.get('limit')) || 50)),
                    offset: Math.max(0, Number(q.get('offset')) || 0)
                };
                if (/^[1-5]\d\d$/.test(filter)) paging.httpStatus = Number(filter);
                if (['complete', 'failed', 'partial', 'queued', 'processing'].includes(filter)) paging.state = filter;
                const result = await controller.list(sessionId, paging);
                send(200, { requests: result.items.map(summary), total: result.total });
            }
        }
    } catch (error) {
        if (error.message === 'capture_already_active') send(409, '已有进行中的采集');
        else send(error.statusCode || 500, error.statusCode ? error.message : '读取或写入采集数据失败');
    }
    return true;
}
