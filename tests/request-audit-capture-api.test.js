import { Readable } from 'node:stream';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { RequestAuditRawCaptureStore } from '../src/plugins/request-audit/raw-capture-store.js';
import {
    captureController,
    closeCaptureRuntime,
    initCaptureRuntime,
    registerAuditCapture
} from '../src/plugins/request-audit/capture-runtime.js';
import { handleRequestAuditRoutes, setCaptureSessionController } from '../src/plugins/request-audit/api-routes.js';

const base = '/api/request-audit/capture-session';
const key = 'sha256:1234567890123456';
async function request(suffix, method = 'GET', body, authorized = true) {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
    req.url = base + suffix;
    const response = {
        writeHead(code) {
            this.code = code;
        },
        end(json) {
            this.json = JSON.parse(json);
        }
    };
    await handleRequestAuditRoutes(method, req.url.split('?')[0], req, response, { _requestAuditSkipAuth: authorized });
    return response;
}

describe('capture session administration', () => {
    const start = jest.fn((options) => ({ ...options, sessionId: 's' }));
    const detail = jest.fn();
    beforeEach(() => {
        jest.clearAllMocks();
        setCaptureSessionController({ start, status: () => null, list: () => ({ items: [], total: 0 }), detail });
    });
    afterEach(() => setCaptureSessionController(null));
    test('requires administrator before touching stored bodies', async () => {
        expect((await request('/s/requests/r', 'GET', null, false)).code).toBe(401);
        expect(detail).not.toHaveBeenCalled();
    });
    test('validates scoped key hashes and separates duration and quota', async () => {
        expect((await request('', 'POST', { keyHashes: [], durationMinutes: 10 })).code).toBe(400);
        expect((await request('', 'POST', { keyHashes: [key], durationMinutes: 17 })).code).toBe(400);
        expect((await request('', 'POST', { keyHashes: [key], durationMinutes: 30 })).code).toBe(201);
        expect(start).toHaveBeenCalledWith({
            keyHashes: [key],
            durationMinutes: 30,
            maxBytes: 2097152,
            totalBytes: 2147483648
        });
    });
    test('compares signed URLs before masking their query values throughout the detail', async () => {
        const a = 'https://media.example/a?token=private-a',
            b = 'https://media.example/a?token=private-b';
        const part = (url) => ({ body: { image_url: url } });
        detail.mockReturnValue({
            sessionId: 's',
            requestId: 'r',
            parts: { clientInput: part(a), attempts: [{ input: part(b), output: { body: 'Download failed ' + b } }] }
        });
        const { json } = await request('/s/requests/r');
        expect(json.data.urlComparison.result).toBe('different');
        expect(JSON.stringify(json)).not.toMatch(/private-[ab]/);
    });
});

test('a persisted session resumes after a worker restart and only serves the selected key', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'capture-route-'));
    const config = {
        GPT_REQUEST_AUDIT_DB_PATH: path.join(dir, 'gpt.sqlite'),
        REQUEST_AUDIT_RAW_CAPTURE_DIR: path.join(dir, 'raw')
    };
    try {
        initCaptureRuntime(config);
        const oldStore = new RequestAuditRawCaptureStore({dir:config.REQUEST_AUDIT_RAW_CAPTURE_DIR});
        const controller = captureController(() => {}, (id,time) => oldStore.readLegacy(id,time));
        setCaptureSessionController(controller);
        const { json } = await request('', 'POST', { keyHashes: [key], durationMinutes: 30 });
        await closeCaptureRuntime();
        initCaptureRuntime(config);
        expect(registerAuditCapture(config, { requestId: 'excluded', keyHash: 'sha256:0000000000000000' })).toBeNull();
        const capture = registerAuditCapture(config, { requestId: 'included', keyHash: key });
        await capture.store.finish(capture.handle, {
            httpStatus: 400,
            parts: { clientOutput: { body: { error: 'example' } } }
        });
        const endpoint = '/' + json.data.sessionId + '/requests';
        const list = (await request(endpoint + '?filter=400')).json.data;
        expect(list.requests.map((row) => row.requestId)).toEqual(['included']);
        expect(JSON.stringify(list)).not.toContain('example');
        expect((await request(endpoint + '/included')).json.data.clientOutput.error).toBe('example');
        const read = jest.spyOn(capture.store,'readMember');
        read.mockClear();
        expect(await controller.findRequest('included',null,true)).toEqual({available:true});
        expect(read).not.toHaveBeenCalled();
        read.mockRestore();
        expect((await controller.findRequest('included')).httpStatus).toBe(400);
        const timestamp = new Date().toISOString();
        await oldStore.capture({requestId:'legacy',timestamp,originalRequestBody:{model:'test'}});
        expect(await controller.findRequest('legacy',timestamp)).toMatchObject({
            legacy:true,parts:{clientInput:{body:{model:'test'}}}
        });
    } finally {
        setCaptureSessionController(null);
        await closeCaptureRuntime();
        await rm(dir, { recursive: true, force: true });
    }
});
