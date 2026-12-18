import { Readable } from 'node:stream';
import { handleGetConfig, handleUpdateConfig, reloadConfig } from '../src/ui-modules/config-api.js';
import { handleAddProvider, handleUpdateProvider } from '../src/ui-modules/provider-api.js';
import { CONFIG } from '../src/core/config-manager.js';
import { serviceInstances } from '../src/providers/adapter.js';
import { atomicWriteFile } from '../src/utils/file-lock.js';
import { resolveCodexImageHelperModel } from '../src/providers/openai/codex-image-helper.js';
import { applyCodexRuntimeConfigEvent, resetCodexRuntimeConfigSyncForTests } from '../src/runtime/codex-runtime-config-sync.js';
import { createCodexEgressPolicy } from '../src/providers/openai/codex-egress-policy.js';

const mockFiles = new Map();
jest.mock('fs', () => {
    const actual = jest.requireActual('fs');
    return {
        ...actual,
        existsSync: path => mockFiles.has(path),
        readFileSync: (path, ...args) => mockFiles.has(path) ? mockFiles.get(path) : actual.readFileSync(path, ...args),
        promises: {
            ...actual.promises,
            readFile: async path => {
                if (mockFiles.has(path)) return mockFiles.get(path);
                throw Object.assign(new Error('Missing test fixture'), { code: 'ENOENT' });
            }
        }
    };
});
jest.mock('../src/utils/file-lock.js', () => ({
    withFileLock: async (_path, fn) => fn(),
    atomicWriteFile: jest.fn(async (path, contents) => mockFiles.set(path, contents)),
    atomicWriteFileSync: jest.fn()
}));
jest.mock('../src/utils/logger.js', () => ({
    __esModule: true,
    default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), initialize: jest.fn(), cleanupOldLogs: jest.fn() }
}));
jest.mock('../src/utils/proxy-pool-store.js', () => ({ assertCodexProxyBinding: jest.fn() }));
jest.mock('../src/ui-modules/event-broadcast.js', () => ({ broadcastEvent: jest.fn() }));
jest.mock('../src/ui-modules/auth.js', () => ({ validateCredentials: async () => false }));
jest.mock('../src/services/service-manager.js', () => ({ initApiService: jest.fn(), getProviderPoolManager: () => null }));
jest.mock('../src/providers/adapter.js', () => ({
    serviceInstances: {}, getRegisteredProviders: () => [], getServiceAdapter: jest.fn(), invalidateServiceAdapter: jest.fn()
}));

const providerType = 'openai-codex-oauth';
const configPath = 'configs/config.json';
const poolsPath = 'configs/provider_pools.json';
let previousConfig;
let previousRole;
let previousSend;

function request(body) {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]);
    req.headers = {};
    return req;
}

function response() {
    return { writeHead: jest.fn(), end: jest.fn() };
}

function result(res) {
    return JSON.parse(res.end.mock.calls[0][0]);
}

beforeEach(() => {
    jest.clearAllMocks();
    previousConfig = { ...CONFIG };
    previousRole = process.env.RUNTIME_WORKER_ROLE;
    previousSend = process.send;
    delete process.env.RUNTIME_WORKER_ROLE;
    resetCodexRuntimeConfigSyncForTests();
    mockFiles.clear();
    mockFiles.set(configPath, JSON.stringify({ CODEX_IMAGE_HELPER_MODEL: 'gpt-6-luna' }));
    mockFiles.set(poolsPath, JSON.stringify({ [providerType]: [{ uuid: 'a', CODEX_IMAGE_HELPER_MODEL: 'gpt-6.1-terra' }] }));
    Object.keys(serviceInstances).forEach(key => delete serviceInstances[key]);
});

afterEach(() => {
    Object.keys(CONFIG).forEach(key => delete CONFIG[key]);
    Object.assign(CONFIG, previousConfig);
    if (previousRole === undefined) delete process.env.RUNTIME_WORKER_ROLE;
    else process.env.RUNTIME_WORKER_ROLE = previousRole;
    process.send = previousSend;
});

test.each([123, true, {}, [], 'gpt-image-2', 'gpt-6.1-sol-fast', 'unknown', 'gpt-6****broken'])(
    'global and node management reject %p before saving or changing shared config', async value => {
        const config = { CODEX_IMAGE_HELPER_MODEL: 'gpt-6-luna', MAX_ERROR_COUNT: 10 };
        const before = [...mockFiles.entries()];
        const manager = { publishProviderConfig: jest.fn() };
        const globalRes = response();
        await handleUpdateConfig(request({ CODEX_IMAGE_HELPER_MODEL: value, MAX_ERROR_COUNT: 99 }), globalRes, config);
        expect(globalRes.writeHead.mock.calls[0][0]).toBe(400);
        expect(result(globalRes).error.code).toBe('invalid_image_helper_model');
        expect(config).toEqual({ CODEX_IMAGE_HELPER_MODEL: 'gpt-6-luna', MAX_ERROR_COUNT: 10 });
        for (const operation of ['add', 'update']) {
            const res = response();
            const req = request({ providerType, providerConfig: { uuid: 'a', CODEX_IMAGE_HELPER_MODEL: value } });
            if (operation === 'add') await handleAddProvider(req, res, {}, manager);
            else await handleUpdateProvider(req, res, {}, manager, providerType, 'a');
            expect(res.writeHead.mock.calls[0][0]).toBe(400);
            expect(result(res).error.code).toBe('invalid_image_helper_model');
        }
        expect(atomicWriteFile).not.toHaveBeenCalled();
        expect(manager.publishProviderConfig).not.toHaveBeenCalled();
        expect([...mockFiles.entries()]).toEqual(before);
    }
);

test('global save round-trips through GET and real configuration reload', async () => {
    const config = { CODEX_IMAGE_HELPER_MODEL: 'gpt-6-luna' };
    serviceInstances[`${providerType}a`] = { config: { ...config } };
    const unrelated = {};
    serviceInstances['openai-custom'] = unrelated;
    const res = response();
    await handleUpdateConfig(request({ CODEX_IMAGE_HELPER_MODEL: ' gpt-6.1-sol ' }), res, config);
    expect(res.writeHead.mock.calls[0][0]).toBe(200);
    expect(JSON.parse(mockFiles.get(configPath)).CODEX_IMAGE_HELPER_MODEL).toBe('gpt-6.1-sol');
    expect(serviceInstances[`${providerType}a`]).toBeUndefined();
    expect(serviceInstances['openai-custom']).toBe(unrelated);
    const getRes = response();
    await handleGetConfig({}, getRes, config);
    expect(result(getRes).CODEX_IMAGE_HELPER_MODEL).toBe('gpt-6.1-sol');
    const loaded = await reloadConfig(null);
    expect(loaded.CODEX_IMAGE_HELPER_MODEL).toBe('gpt-6.1-sol');
    expect(resolveCodexImageHelperModel(loaded, loaded.providerPools[providerType][0])).toBe('gpt-6.1-terra');
});

test('retired CODEX_PREWARM fields are silently ignored on load and update', async () => {
    mockFiles.set(configPath, JSON.stringify({ CODEX_PREWARM_ENABLED: true, CODEX_PREWARM_UNKNOWN: 'retired' }));
    const loaded = await reloadConfig(null);
    expect(Object.keys(loaded).filter(key => key.startsWith('CODEX_PREWARM_'))).toEqual([]);
    const res = response();
    await handleUpdateConfig(request({ CODEX_PREWARM_ENABLED: true, CODEX_PREWARM_UNKNOWN: 'retired' }), res, loaded);
    expect(res.writeHead.mock.calls[0][0]).toBe(200);
    expect(Object.keys(loaded).filter(key => key.startsWith('CODEX_PREWARM_'))).toEqual([]);
    expect(Object.keys(JSON.parse(mockFiles.get(configPath))).filter(key => key.startsWith('CODEX_PREWARM_'))).toEqual([]);
});

test.each([null, '', '   '])('clearing node to %p persists inheritance and clearing global restores default', async value => {
    const config = { CODEX_IMAGE_HELPER_MODEL: 'gpt-6.1-sol' };
    const manager = { publishProviderConfig: jest.fn() };
    const res = response();
    await handleUpdateProvider(request({ providerConfig: { CODEX_IMAGE_HELPER_MODEL: value } }), res, config, manager, providerType, 'a');
    expect(res.writeHead.mock.calls[0][0]).toBe(200);
    const node = JSON.parse(mockFiles.get(poolsPath))[providerType][0];
    expect(node.CODEX_IMAGE_HELPER_MODEL).toBe('');
    expect(manager.publishProviderConfig.mock.calls[0][1][0].CODEX_IMAGE_HELPER_MODEL).toBe('');
    expect(resolveCodexImageHelperModel(config, node)).toBe('gpt-6.1-sol');
    const globalRes = response();
    await handleUpdateConfig(request({ CODEX_IMAGE_HELPER_MODEL: value }), globalRes, config);
    expect(globalRes.writeHead.mock.calls[0][0]).toBe(200);
    expect(resolveCodexImageHelperModel(config, node)).toBe('gpt-6-luna');
});

test('adding a node normalizes its explicit helper and publishes it', async () => {
    const manager = { publishProviderConfig: jest.fn() };
    const res = response();
    await handleAddProvider(request({ providerType, providerConfig: { uuid: 'b', CODEX_IMAGE_HELPER_MODEL: ' gpt-6-astra ' } }), res, {}, manager);
    expect(res.writeHead.mock.calls[0][0]).toBe(200);
    expect(JSON.parse(mockFiles.get(poolsPath))[providerType][1].CODEX_IMAGE_HELPER_MODEL).toBe('gpt-6-astra');
    expect(manager.publishProviderConfig.mock.calls[0][1][1].CODEX_IMAGE_HELPER_MODEL).toBe('gpt-6-astra');
});

test('save failure retains the previous helper and cached adapter', async () => {
    const config = { CODEX_IMAGE_HELPER_MODEL: 'gpt-6-luna' };
    const adapter = {};
    serviceInstances[`${providerType}a`] = adapter;
    atomicWriteFile.mockRejectedValueOnce(new Error('test write failure'));
    const res = response();
    await handleUpdateConfig(request({ CODEX_IMAGE_HELPER_MODEL: 'gpt-6.1-sol' }), res, config);
    expect(res.writeHead.mock.calls[0][0]).toBe(500);
    expect(config.CODEX_IMAGE_HELPER_MODEL).toBe('gpt-6-luna');
    expect(serviceInstances[`${providerType}a`]).toBe(adapter);
    expect(JSON.parse(mockFiles.get(configPath)).CODEX_IMAGE_HELPER_MODEL).toBe('gpt-6-luna');
});

test('an unrelated update retains the helper and adapter', async () => {
    const config = { CODEX_IMAGE_HELPER_MODEL: 'gpt-6.1-sol' };
    const adapter = {};
    serviceInstances[`${providerType}a`] = adapter;
    const res = response();
    await handleUpdateConfig(request({ MAX_ERROR_COUNT: 8 }), res, config);
    expect(res.writeHead.mock.calls[0][0]).toBe(200);
    expect(config.CODEX_IMAGE_HELPER_MODEL).toBe('gpt-6.1-sol');
    expect(JSON.parse(mockFiles.get(configPath)).CODEX_IMAGE_HELPER_MODEL).toBe('gpt-6.1-sol');
    expect(serviceInstances[`${providerType}a`]).toBe(adapter);
});

test.each([
    [false, false, []],
    ['false', 'false', ['sha256:0123456789abcdef']],
    [true, false, null]
])('unrelated UI save retains schema rollout settings %p / %p / %p', async (strict, phase, hashes) => {
    const settings = {
        CODEX_CHAT_SCHEMA_STRICT_ENABLED: strict,
        CODEX_CHAT_SCHEMA_PHASE_ENABLED: phase,
        CODEX_CHAT_SCHEMA_KEY_HASHES: hashes,
        CODEX_CHAT_SCHEMA_ENFORCE_KEY_HASHES: ['sha256:0123456789abcdef']
    };
    mockFiles.set(configPath, JSON.stringify({LOG_ENABLED:false, ...settings}));
    const loaded = await reloadConfig(null);
    const res = response();
    await handleUpdateConfig(request({MAX_ERROR_COUNT:8,
        CODEX_CHAT_SCHEMA_STRICT_ENABLED:true,
        CODEX_CHAT_SCHEMA_PHASE_ENABLED:true,
        CODEX_CHAT_SCHEMA_KEY_HASHES:['sha256:ffffffffffffffff'],
        CODEX_CHAT_SCHEMA_ENFORCE_KEY_HASHES:['sha256:ffffffffffffffff']
    }), res, loaded);
    expect(res.writeHead.mock.calls[0][0]).toBe(200);
    expect(JSON.parse(mockFiles.get(configPath))).toMatchObject({...settings, MAX_ERROR_COUNT:8});
    expect(await reloadConfig(null)).toMatchObject(settings);
    const getRes = response();
    await handleGetConfig({}, getRes, loaded);
    for (const key of Object.keys(settings)) expect(result(getRes)).not.toHaveProperty(key);
});

test.each([
    [false, []],
    ['false', null],
    [false, ['sha256:0123456789abcdef']]
])('control reload broadcasts exact schema settings through JSON IPC: %p / %p', async (disabled, hashes) => {
    process.env.RUNTIME_WORKER_ROLE = 'control';
    process.send = jest.fn();
    const settings = {
        CODEX_CHAT_SCHEMA_STRICT_ENABLED:disabled,
        CODEX_CHAT_SCHEMA_PHASE_ENABLED:disabled,
        CODEX_CHAT_SCHEMA_KEY_HASHES:hashes,
        CODEX_CHAT_SCHEMA_ENFORCE_KEY_HASHES:['sha256:0123456789abcdef']
    };
    mockFiles.set(configPath, JSON.stringify({LOG_ENABLED:false, ...settings}));
    const loaded = await reloadConfig(null);
    expect(loaded).toMatchObject(settings);
    const event = JSON.parse(JSON.stringify(process.send.mock.calls.at(-1)[0]));
    expect(event.config).toMatchObject(settings);
    expect(event).not.toHaveProperty('resetChatSchemaKeyHashes');
    const workerConfig = {};
    const instances = {[`${providerType}worker`]:{}};
    expect(applyCodexRuntimeConfigEvent(event, workerConfig, instances).invalidated).toBe(1);
    expect(workerConfig).toMatchObject(settings);
});

test('malformed configuration on cold start disables schema rollout', async () => {
    mockFiles.set(configPath, '{');
    expect((await reloadConfig(null)).CODEX_CHAT_SCHEMA_KEY_HASHES).toEqual([]);
});

test.each(['{', '[]', 'false', '"unexpected"', 'null', '7'])(
 'a failed config read cannot widen a staged schema rollout on reload: %s', async invalid => {
    process.env.RUNTIME_WORKER_ROLE = 'control';
    process.send = jest.fn();
    const staged = {
        CODEX_CHAT_SCHEMA_STRICT_ENABLED: false,
        CODEX_CHAT_SCHEMA_PHASE_ENABLED: 'false',
        CODEX_CHAT_SCHEMA_KEY_HASHES: ['sha256:0123456789abcdef']
    };
    mockFiles.set(configPath, JSON.stringify(staged));
    await reloadConfig(null);

    mockFiles.set(configPath, invalid);
    expect(await reloadConfig(null)).toMatchObject(staged);
    const event = JSON.parse(JSON.stringify(process.send.mock.calls.at(-1)[0]));
    expect(event).not.toHaveProperty('resetChatSchemaKeyHashes');
    expect(event.config).toMatchObject(staged);
});

const restrictedSchemaRollout = {
    CODEX_CHAT_SCHEMA_STRICT_ENABLED: false,
    CODEX_CHAT_SCHEMA_PHASE_ENABLED: false,
    CODEX_CHAT_SCHEMA_KEY_HASHES: []
};

test.each([
    ['restrict', {}, restrictedSchemaRollout],
    ['remove', restrictedSchemaRollout, {}]
])('a delayed UI save respects a newer rollout reload: %s', async (_label, initial, latest) => {
    process.env.RUNTIME_WORKER_ROLE = 'control';
    process.send = jest.fn();
    mockFiles.set(configPath, JSON.stringify(initial));
    const snapshot = { ...await reloadConfig(null) };
    const pendingBody = new Readable({ read() {} });
    const res = response();
    const pending = handleUpdateConfig(pendingBody, res, snapshot);
    mockFiles.set(configPath, JSON.stringify(latest));
    await reloadConfig(null);
    const worker = {};
    for (const [event] of process.send.mock.calls) {
        applyCodexRuntimeConfigEvent(JSON.parse(JSON.stringify(event)), worker);
    }
    process.send.mockClear();
    pendingBody.push(Buffer.from('{"MAX_ERROR_COUNT":8}'));
    pendingBody.push(null);
    await pending;

    expect(res.writeHead.mock.calls[0][0]).toBe(200);
    const disk = JSON.parse(mockFiles.get(configPath));
    expect(disk.MAX_ERROR_COUNT).toBe(8);
    for (const key of Object.keys(restrictedSchemaRollout)) {
        expect(disk[key]).toEqual(worker[key]);
        expect(CONFIG[key]).toEqual(worker[key]);
    }
    expect(process.send).not.toHaveBeenCalled();
});

test('removing schema settings on disk resets control and execution defaults after serialized reload', async () => {
    process.env.RUNTIME_WORKER_ROLE = 'control';
    process.send = jest.fn();
    mockFiles.set(configPath, JSON.stringify({LOG_ENABLED:false,
        CODEX_CHAT_SCHEMA_STRICT_ENABLED:false,
        CODEX_CHAT_SCHEMA_PHASE_ENABLED:'false',
        CODEX_CHAT_SCHEMA_KEY_HASHES:[],
        CODEX_CHAT_SCHEMA_ENFORCE_KEY_HASHES:['sha256:0123456789abcdef']
    }));
    await reloadConfig(null);
    const initialEvent = JSON.parse(JSON.stringify(process.send.mock.calls.at(-1)[0]));
    const workerConfig = {};
    applyCodexRuntimeConfigEvent(initialEvent, workerConfig);
    expect(workerConfig.CODEX_CHAT_SCHEMA_KEY_HASHES).toEqual([]);
    expect(workerConfig.CODEX_CHAT_SCHEMA_ENFORCE_KEY_HASHES).toHaveLength(1);

    mockFiles.set(configPath, JSON.stringify({LOG_ENABLED:false}));
    const loaded = await reloadConfig(null);
    expect(loaded.CODEX_CHAT_SCHEMA_STRICT_ENABLED).toBe(true);
    expect(loaded.CODEX_CHAT_SCHEMA_PHASE_ENABLED).toBe(true);
    expect(Object.hasOwn(loaded, 'CODEX_CHAT_SCHEMA_KEY_HASHES')).toBe(true);
    expect(loaded.CODEX_CHAT_SCHEMA_KEY_HASHES).toBeUndefined();
    expect(CONFIG.CODEX_CHAT_SCHEMA_KEY_HASHES).toBeUndefined();
    const resetEvent = JSON.parse(JSON.stringify(process.send.mock.calls.at(-1)[0]));
    expect(resetEvent.resetChatSchemaKeyHashes).toBe(true);
    expect(resetEvent.config).not.toHaveProperty('CODEX_CHAT_SCHEMA_KEY_HASHES');
    expect(applyCodexRuntimeConfigEvent(resetEvent, workerConfig).applied).toBe(true);
    expect(workerConfig.CODEX_CHAT_SCHEMA_STRICT_ENABLED).toBe(true);
    expect(workerConfig.CODEX_CHAT_SCHEMA_PHASE_ENABLED).toBe(true);
    expect(workerConfig.CODEX_CHAT_SCHEMA_ENFORCE_KEY_HASHES).toEqual([]);
    expect(workerConfig).not.toHaveProperty('CODEX_CHAT_SCHEMA_KEY_HASHES');
    expect(applyCodexRuntimeConfigEvent(initialEvent, workerConfig).applied).toBe(false);
    expect(workerConfig).not.toHaveProperty('CODEX_CHAT_SCHEMA_KEY_HASHES');
});

test('control save publishes a revisioned event which updates execution config and invalidates its adapter', async () => {
    process.env.RUNTIME_WORKER_ROLE = 'control';
    process.send = jest.fn();
    const config = { CODEX_IMAGE_HELPER_MODEL: 'gpt-6-luna' };
    const res = response();
    await handleUpdateConfig(request({ CODEX_IMAGE_HELPER_MODEL: 'gpt-6.1-terra' }), res, config);
    expect(res.writeHead.mock.calls[0][0]).toBe(200);
    const event = process.send.mock.calls[0][0];
    expect(event.config.CODEX_IMAGE_HELPER_MODEL).toBe('gpt-6.1-terra');
    const workerConfig = { CODEX_IMAGE_HELPER_MODEL: 'gpt-6-luna' };
    const workerInstances = { [`${providerType}a`]: {} };
    expect(applyCodexRuntimeConfigEvent(event, workerConfig, workerInstances).invalidated).toBe(1);
    expect(workerConfig.CODEX_IMAGE_HELPER_MODEL).toBe('gpt-6.1-terra');
});


test('config GET, save and reload silently ignore retired route and calendar settings', async () => {
    const retired = { temporaryKeyModelRoutes: [{ enabled: true }], workdayCalendars: { old: {} } };
    const config = { MODEL_PROVIDER: providerType, ...retired };
    Object.assign(CONFIG, retired);
    const getRes = response();
    await handleGetConfig({}, getRes, config);
    for (const key of Object.keys(retired)) expect(result(getRes)).not.toHaveProperty(key);
    const res = response();
    await handleUpdateConfig(request({ MAX_ERROR_COUNT: 8, ...retired }), res, config);
    expect(res.writeHead.mock.calls[0][0]).toBe(200);
    expect(JSON.parse(mockFiles.get(configPath)).MAX_ERROR_COUNT).toBe(8);
    for (const key of Object.keys(retired)) {
        expect(config).not.toHaveProperty(key);
        expect(CONFIG).not.toHaveProperty(key);
        expect(JSON.parse(mockFiles.get(configPath))).not.toHaveProperty(key);
    }
    // Reload an old file directly too; every file operation uses the in-memory fixture.
    mockFiles.set(configPath, JSON.stringify({ MODEL_PROVIDER: providerType, LOG_ENABLED: false, ...retired }));
    const loaded = await reloadConfig(null);
    for (const key of Object.keys(retired)) expect(loaded).not.toHaveProperty(key);
});

test('execution cannot persist account strategy changes through add or update', async () => {
    process.env.RUNTIME_WORKER_ROLE = 'execution';
    const before = [...mockFiles.entries()];
    for (const operation of [handleAddProvider, handleUpdateProvider]) {
        const res = response();
        await operation(request({ providerType, providerConfig: { identity: 'fixed', retryPolicy: 'strict', session: 'mapped' } }), res, {}, null, providerType, 'a');
        expect(res.writeHead.mock.calls[0][0]).toBe(403);
        expect(result(res).error.code).toBe('CONTROL_WORKER_REQUIRED');
    }
    expect(atomicWriteFile).not.toHaveBeenCalled();
    expect([...mockFiles.entries()]).toEqual(before);
});

test('control persists and publishes account policy fields without adding defaults to other fields', async () => {
    process.env.RUNTIME_WORKER_ROLE = 'control';
    const fields = { identity: 'fixed', identityVersion: '0.175.0', retryPolicy: 'strict', session: 'mapped', timeContext: 'native',
        lunaConcurrencyLimit: 4, lunaRpmLimit: 150, nonLunaConcurrencyLimit: 1, nonLunaRpmLimit: 20 };
    const manager = { publishProviderConfig: jest.fn() };
    const res = response();
    await handleUpdateProvider(request({ providerConfig: fields }), res, {}, manager, providerType, 'a');
    expect(res.writeHead.mock.calls[0][0]).toBe(200);
    expect(JSON.parse(mockFiles.get(poolsPath))[providerType][0]).toMatchObject(fields);
    expect(manager.publishProviderConfig.mock.calls[0][1][0]).toMatchObject(fields);
});

describe('adding a Codex account through the API', () => {
    const limits = { rpmLimit: 200, lunaRpmLimit: 180, nonLunaRpmLimit: 20, lunaConcurrencyLimit: 5, nonLunaConcurrencyLimit: 2, concurrencyLimit: 7 };
    const add = async providerConfig => {
        process.env.RUNTIME_WORKER_ROLE = 'control';
        const res = response();
        await handleAddProvider(request({ providerType, providerConfig: { uuid: 'new-account', ...providerConfig } }), res, {}, null);
        return { status: res.writeHead.mock.calls[0][0],
            saved: (JSON.parse(mockFiles.get(poolsPath))[providerType] || []).find(p => p.uuid === 'new-account') };
    };
    test.each([undefined, null, '', 0, '0'])('every limit submitted as %p is saved with the starting limits', async value => {
        const { status, saved } = await add(Object.fromEntries(Object.keys(limits).map(key => [key, value])));
        expect(status).toBe(200);
        expect(saved).toMatchObject(limits);
    });
    test.each(Object.keys(limits).filter(key => key !== 'concurrencyLimit'))('invalid %s is still rejected instead of defaulted', async key => {
        for (const value of [-1, 1.5, 'invalid', true, [5], { toString: 1 }]) {
            const { status, saved } = await add({ [key]: value });
            expect(status).toBe(400);
            expect(saved).toBeUndefined();
        }
    });
    test.each([[12, 3, 15], ['12', '3', 15], [Number.MAX_SAFE_INTEGER, undefined, undefined]])('group limits %p and %p give a blank total of %p', async (lunaConcurrencyLimit, nonLunaConcurrencyLimit, total) => {
        const { status, saved } = await add({ lunaConcurrencyLimit, nonLunaConcurrencyLimit });
        expect(status).toBe(200);
        expect(saved.concurrencyLimit).toBe(total);
    });
});

test.each(['lunaConcurrencyLimit', 'lunaRpmLimit', 'nonLunaConcurrencyLimit', 'nonLunaRpmLimit'])('API rejects invalid %s before persisting', async key => {
    for (const value of [0, -1, 1.5, 'invalid']) {
        const res = response();
        await handleUpdateProvider(request({ providerConfig: { [key]: value } }), res, {}, null, providerType, 'a');
        expect(res.writeHead.mock.calls[0][0]).toBe(400);
        expect(result(res).error.code).toBe('INVALID_CODEX_POLICY');
    }
    expect(atomicWriteFile).not.toHaveBeenCalled();
});
test('clearing session persists inheritance and preserves the previous legacy fingerprint mode', async () => {
    mockFiles.set(poolsPath, JSON.stringify({ [providerType]: [{ uuid: 'a', session: 'mapped', codexFingerprintMode: 'full' }] }));
    const manager = { publishProviderConfig: jest.fn() };
    const res = response();
    await handleUpdateProvider(request({ providerConfig: { session: null, nonLunaConcurrencyLimit: null } }), res, {}, manager, providerType, 'a');
    expect(res.writeHead.mock.calls[0][0]).toBe(200);
    const saved = JSON.parse(mockFiles.get(poolsPath))[providerType][0];
    expect(saved).toMatchObject({ session: null, nonLunaConcurrencyLimit: null, codexFingerprintMode: 'full' });
    expect(createCodexEgressPolicy(saved).session).toBe('full');
    expect(manager.publishProviderConfig.mock.calls[0][1][0]).toMatchObject(saved);
});
