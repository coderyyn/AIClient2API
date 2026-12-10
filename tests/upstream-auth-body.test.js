import { Readable } from 'node:stream';
import { handleLoginRequest } from '../src/ui-modules/auth.js';

jest.mock('../src/utils/logger.js', () => ({ __esModule: true, default: {
    info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn()
} }));
jest.mock('../src/utils/file-lock.js', () => ({ atomicWriteFile: jest.fn() }));
jest.mock('fs', () => ({
    ...jest.requireActual('fs'),
    existsSync: jest.fn(() => false),
    promises: { readFile: jest.fn(async filename => filename.endsWith('pwd') ? '中文密码' : '{"tokens":{}}') }
}));

let ip = 1;
async function login(chunks, headers = {}) {
    const req = Readable.from(chunks);
    req.method = 'POST';
    req.headers = headers;
    req.socket = { remoteAddress: `192.0.2.${ip++}` };
    const res = { writeHead: jest.fn(), end: jest.fn() };
    await handleLoginRequest(req, res);
    return res;
}

test('login decodes Chinese split at every byte boundary', async () => {
    const bytes = Buffer.from(JSON.stringify({ password: '中文密码' }));
    const res = await login([...bytes].map(byte => Buffer.from([byte])));
    expect(res.writeHead).toHaveBeenCalledWith(200, expect.anything());
});
test.each([{}, { 'content-length': '10241' }])('login keeps the 10 KiB limit and returns 413: %j', async headers => {
    const res = await login([Buffer.alloc(10241, 'x')], headers);
    expect(res.writeHead).toHaveBeenCalledWith(413, expect.anything());
});
test.each([{ chunks: [] }, { chunks: [Buffer.from('  ')] }])('empty login body still reports an empty password', async ({ chunks }) => {
    const res = await login(chunks);
    expect(res.writeHead).toHaveBeenCalledWith(400, expect.anything());
    expect(res.end.mock.calls[0][0]).toContain('login.error.empty');
});
