import logger from '../src/utils/logger.js';
import { isAuthorized } from '../src/utils/common.js';
import defaultAuth from '../src/plugins/default-auth/index.js';
import { sanitizeRequestPathForLog } from '../src/utils/log-sanitizer.js';

jest.mock('../src/utils/logger.js', () => ({ __esModule: true, default: {
    info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn()
} }));

const fakeKey = 'sk-test-FAKE-unique-sensitive-0123456789';
function expectNoKey(key) {
    const logs = JSON.stringify([logger.info.mock.calls, logger.warn.mock.calls, logger.error.mock.calls, logger.debug.mock.calls]);
    for (let i = 0; i <= key.length - 8; i++) expect(logs).not.toContain(key.slice(i, i + 8));
}
beforeEach(() => jest.clearAllMocks());
test.each(['authorization', 'x-api-key', 'x-goog-api-key', 'query'])('rejected %s key never enters auth logs', async source => {
    const req = { headers: source === 'query' ? {} : { [source]: source === 'authorization' ? `Bearer ${fakeKey}` : fakeKey } };
    const url = new URL(`http://localhost/v1/models${source === 'query' ? `?key=${fakeKey}` : ''}`);
    expect(isAuthorized(req, url, 'sk-test-FAKE-other')).toBe(false);
    await defaultAuth.authenticate(req, {}, url, { REQUIRED_API_KEY: 'sk-test-FAKE-other' });
    expectNoKey(fakeKey);
});
test.each([fakeKey, fakeKey + 'z'.repeat(10000)])('accepted and long rejected keys are absent from logs', async key => {
    const req = { headers: { authorization: `Bearer ${key}` } };
    const url = new URL('http://localhost/v1/models');
    expect(isAuthorized(req, url, key)).toBe(true);
    expect(isAuthorized(req, url, 'sk-test-FAKE-other')).toBe(false);
    await defaultAuth.authenticate(req, {}, url, { REQUIRED_API_KEY: key });
    expectNoKey(key);
});
test.each([fakeKey, encodeURIComponent(fakeKey)])('legacy Potluck key path is redacted before logging', key => {
    logger.info(sanitizeRequestPathForLog(`/api/potluck/keys/${key}/secret?key=${fakeKey}`));
    expectNoKey(fakeKey);
    expect(logger.info).toHaveBeenCalledWith('/api/potluck/keys/[redacted]/secret');
});
