// Test-only execution process: real HTTP handler/routing/attempt lifecycle and
// Redis coordinator, with a synthetic adapter that can only call loopback.
import http from 'node:http';
import { once } from 'node:events';
import logger from '../../src/utils/logger.js';
import requestContext from '../../src/utils/context.js';
import { RedisRespClient } from '../../src/runtime/redis-resp-client.js';
import { RedisLeaseCoordinator } from '../../src/runtime/redis-lease-coordinator.js';
import { REQUEST_ABORT_SIGNAL } from '../../src/runtime/request-abort.js';
import { registerAdapter } from '../../src/providers/adapter.js';
import { initApiService, getProviderPoolManager } from '../../src/services/service-manager.js';
import { pluginManager } from '../../src/core/plugin-manager.js';
import { createRequestHandler } from '../../src/handlers/request-handler.js';
import { beginRequestAttempt, finishRequestAttempt } from '../../src/utils/request-attempts.js';
import '../../src/converters/register-converters.js';

logger.initialize({ outputMode: 'none' });
const [redisPort, epoch, workerId, upstreamPort, evidenceDir] = process.argv.slice(2);
process.env.RUNTIME_WORKER_ID = workerId;
const redis = new RedisRespClient({ port: Number(redisPort) });
const coordinator = new RedisLeaseCoordinator({ redis, epoch, workerId,
    providerRpmNamespace: `aiclient2api:${epoch}:rpm`, expectedWorkers: 1 });
await coordinator.synchronize();
const send = value => process.send?.({ ...value, workerId, fixtureLabel: requestContext.get('fixtureLabel') });

class FakeAdapter {
    constructor(config) { this.uuid = config.uuid; }
    async generateContent(model, body) {
        const requestId = requestContext.get('requestId');
        const scenario = requestContext.get('fixtureScenario');
        const attempt = beginRequestAttempt(body, { providerType: 'openai-codex-oauth', providerUuid: this.uuid,
            plannedModel: model, outboundModel: model, stream: false });
        let status = 'error';
        try {
        send({ type: 'attempt', requestId, providerUuid: this.uuid,
            deadlineAt: requestContext.get('providerQueueDeadlineAt'), at: Date.now() });
        if (scenario === 'worker-reset') requestContext.get('fixtureSocket').destroy();
        const response = await fetch(`http://127.0.0.1:${upstreamPort}/fake`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ requestId, scenario, uuid: this.uuid }), signal: body[REQUEST_ABORT_SIGNAL]
        });
        if (response.status === 429) { finishRequestAttempt(attempt, { status: 'error', httpStatus: 429 }); throw Object.assign(new Error('Synthetic upstream rate limited'), {
            response: { status: 429, headers: { 'retry-after': response.headers.get('retry-after') }, data: {} },
            origin: 'upstream_codex', isCodexRateLimit: true, shouldSwitchCredential: true,
            skipErrorCount: true, details: { reason: 'UPSTREAM_RATE_LIMIT' }
        }); }
        status = 'success';
        return { type: 'response.completed', response: { id: requestId, object: 'response', model, output: [], usage: { input_tokens: 1, output_tokens: 1 } } };
        } finally { finishRequestAttempt(attempt, { status: body[REQUEST_ABORT_SIGNAL]?.aborted ? 'client_aborted' : status, ...(status === 'success' ? { httpStatus: 200 } : {}) }); }
    }
}
registerAdapter('openai-codex-oauth', FakeAdapter);
pluginManager.register({ name: 'fixture-auth', type: 'auth', _enabled: true,
    async authenticate(req, res, url, config) {
        requestContext.set('fixtureLabel', req.headers['x-fixture-label']);
        requestContext.set('fixtureScenario', req.headers['x-fixture-scenario'] || 'normal');
        requestContext.set('fixtureSocket', req.socket);
        const priorWaitMs = Number(req.headers['x-fixture-prior-wait-ms'] || 0);
        if (priorWaitMs > 0) requestContext.set('edgeAdmissionLease', { waitedMs: priorWaitMs });
        config.potluckKeyData = { id: req.headers['x-fixture-key'] || 'fixture-key', routingMode: 'pool',
            concurrencyLimit: Number(req.headers['x-fixture-key-limit'] || 30), queueLimit: 30,
            queueTimeoutMs: Number(req.headers['x-fixture-deadline-ms'] || 5000) };
        return { authorized: true };
    }, hooks: { onRequestCompleted(context) {
        send({ type: 'audit', requestId: context.requestId, attempts: context.requestAttempts,
            response: context.response, outcome: context.outcome, errorClass: context.errorClass, at: Date.now() });
    } }
});
let config;
let handler;
const server = http.createServer((req, res) => handler(req, res));
server.listen(0, '127.0.0.1'); await once(server, 'listening');
process.on('message', async message => {
    try {
        if (message.type === 'configure') {
            config = { MODEL_PROVIDER: 'openai-codex-oauth', UI_ENABLED: false,
                PROMPT_LOG_MODE: 'none', REQUEST_SUCCESS_LOG_MODE: 'none',
                CODEX_RETRY_AUDIT_DIR: evidenceDir, PROVIDER_POOLS_FILE_PATH: `${evidenceDir}/fixture-pools.json`,
                CREDENTIAL_SWITCH_MAX_RETRIES: 2, MAX_UPSTREAM_ATTEMPTS_PER_REQUEST: 3,
                CODEX_RETRY_MAX_DURATION_MS: 5000, RATE_LIMIT_COOLDOWN_ENABLED: true,
                RATE_LIMIT_COOLDOWN_MS: 150, RATE_LIMIT_COOLDOWN_JITTER_MS: 0,
                providerPools: { 'openai-codex-oauth': message.providers.map(provider => ({
                    isHealthy: true, lastKnownCodexPlan: 'pro', supportedModels: ['gpt-6-sol'],
                    codexAccountKey: `fixture-${provider.uuid}`, ...provider
                })) } };
            await initApiService(config, false, { coordination: coordinator, persistenceEnabled: false,
                stateEventSink: event => send({ type: 'provider_state', event }) });
            handler = createRequestHandler(config, getProviderPoolManager());
            send({ type: 'configured' });
        } else if (message.type === 'provider_state') {
            getProviderPoolManager().applyRemoteProviderState(message.event);
        } else if (message.type === 'metrics') {
            send({ type: 'metrics', metrics: coordinator.providerQueue?.metrics || {},
                leases: await coordinator.listProviderLeases(), queue: await coordinator.providerQueueSnapshot() });
        } else if (message.type === 'wake') {
            coordinator.providerQueue?.wake();
        } else if (message.type === 'stop') {
            server.closeAllConnections(); server.close(); coordinator.providerQueue?.close();
            for (const timer of coordinator.renewTimers.values()) clearInterval(timer);
            await redis.close(); process.exit(0);
        }
    } catch (error) { send({ type: 'error', message: error.message, stack: error.stack }); }
});
send({ type: 'ready', port: server.address().port });
