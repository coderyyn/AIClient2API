import { mainlandRequired, evaluateKeyIpPolicy, getMainlandPolicyStatus } from '../utils/mainland-country-policy.js';
import { resolveClientNetwork } from '../utils/client-network.js';
import http from 'node:http';
import { EdgeAuthService, loadPoliciesFromFile, extractApiKey, hashKeyId } from './edge-auth-service.js';
import { RedisRespClient } from '../runtime/redis-resp-client.js';
import { randomUUID } from 'node:crypto';
import { readTrustedIngress } from './ingress-context.js';

function redisFromUrl(value) {
    if (!value) return null;
    const url = new URL(value);
    return new RedisRespClient({
        host: url.hostname,
        port: Number(url.port || (url.protocol === 'rediss:' ? 6380 : 6379)),
        password: url.password ? decodeURIComponent(url.password) : null,
        database: Number(url.pathname.replace(/^\//, '') || 0),
        tls: url.protocol === 'rediss:',
        connectTimeoutMs: 300,
        commandTimeoutMs: Number(process.env.EDGE_AUTH_REDIS_TIMEOUT_MS || 250)
    });
}

function json(res, statusCode, body) {
    res.writeHead(statusCode, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
}

async function readJson(req) {
    let body = '';
    for await (const chunk of req) body += chunk;
    return body ? JSON.parse(body) : {};
}

export function createEdgeAuthServer(options = {}) {
    const policyFile = options.policyFile || process.env.EDGE_AUTH_POLICY_FILE || 'configs/api-potluck-keys.json';
    const redis = options.redis || redisFromUrl(options.redisUrl || process.env.REDIS_URL);
    const service = options.service || new EdgeAuthService({
        redis,
        defaultKeyRpm: Number(process.env.EDGE_AUTH_DEFAULT_KEY_RPM || 100000),
        defaultKeyConcurrency: Number(process.env.EDGE_AUTH_DEFAULT_KEY_CONCURRENCY || 1000),
        ipRpm: Number(process.env.EDGE_AUTH_DEFAULT_IP_RPM || 100000),
        ipEnforce: process.env.EDGE_AUTH_IP_ENFORCE === 'true',
        failOpenLocalRpm: Number(process.env.EDGE_AUTH_FAIL_OPEN_LOCAL_RPM || 120),
        failOpenMaxInFlight: process.env.EDGE_AUTH_FAIL_OPEN_MAX_IN_FLIGHT == null ? undefined : Number(process.env.EDGE_AUTH_FAIL_OPEN_MAX_IN_FLIGHT),
        authorizeBudgetMs: Number(process.env.EDGE_AUTH_AUTHORIZE_BUDGET_MS || 400),
        redisTimeoutMs: Number(process.env.EDGE_AUTH_REDIS_TIMEOUT_MS || 250),
        leaseTtlMs: Number(process.env.EDGE_AUTH_LEASE_TTL_MS || 120000),
        onFailOpen: event => console.error(JSON.stringify({ event: 'edge_auth_redis_fail_open', ...event, keyHash: event.keyHash }))
    });
    let loadedMtime = 0;
    let previousHashes = new Set();
    let anyPublicIpHashes = new Set();
    let reloadPromise = null;
    let policyPollTimer = null;

    async function reloadPolicies() {
        if (reloadPromise) return reloadPromise;
        reloadPromise = (async () => {
            const loaded = loadPoliciesFromFile(policyFile);
            if (loaded.mtimeMs === loadedMtime) return false;
            await service.replacePolicies(loaded.policies);
            anyPublicIpHashes = new Set(loaded.policies.filter(policy => policy.status === 'active' && policy.allowAnyPublicIp === true).map(policy => policy.id));
            if (redis) {
                try {
                    const nextHashes = new Set(loaded.policies.map(policy => policy.id));
                    for (const policy of loaded.policies) {
                        await redis.command(['SET', `edge:key-status:${policy.id}`, policy.status]);
                    }
                    for (const oldHash of previousHashes) {
                        if (!nextHashes.has(oldHash)) await redis.command(['DEL', `edge:key-status:${oldHash}`]);
                    }
                    previousHashes = nextHashes;
                } catch (error) {
                    console.error(JSON.stringify({ event: 'edge_auth_policy_redis_sync_failed', message: error.message }));
                }
            }
            loadedMtime = loaded.mtimeMs;
            return true;
        })().finally(() => { reloadPromise = null; });
        return reloadPromise;
    }

    const server = http.createServer(async (req, res) => {
        if (req.method === 'GET' && req.url === '/health') {const policy=getMainlandPolicyStatus(options.config || {});return json(res,policy.available?200:503,{ok:policy.available,...(policy.enabled?{mainlandPolicy:policy}:{})});}
        if (req.method === 'POST' && req.url === '/reload') {
            try {
                const changed = await reloadPolicies();
                return json(res, 200, { ok: true, changed });
            } catch (error) {
                return json(res, 500, { ok: false, error: 'policy_reload_failed' });
            }
        }
        if (req.method === 'POST' && (req.url === '/release' || req.url === '/renew')) {
            try {
                const body = await readJson(req);
                const keyHash = String(body.keyHash || '');
                const leaseId = String(body.leaseId || '');
                if (!keyHash || !leaseId) return json(res, 400, { error: 'invalid_lease' });
                const result = req.url === '/release'
                    ? await service.release({ keyHash, leaseId, requestId: body.requestId })
                    : await service.renew({ keyHash, leaseId });
                return json(res, 200, typeof result === 'object' && result !== null ? result : { ok: result === true });
            } catch (error) {
                return json(res, 503, { error: 'edge_admission_unavailable' });
            }
        }
        if (req.method === 'POST' && req.url === '/await') {
            const controller = new AbortController();
            const onAbort = () => { if (!res.writableEnded) controller.abort(); };
            req.once('aborted', onAbort);
            res.once('close', onAbort);
            try {
                const body = await readJson(req);
                if (!body.keyHash || !body.leaseId || !body.requestId) return json(res, 403, { ok: false, error: 'lease_invalid' });
                const result = await service.awaitLease(body, { signal: controller.signal });
                if (!controller.signal.aborted) return json(res, 200, result);
            } catch (error) {
                if (!controller.signal.aborted) {
                    if (error.status === 429) res.setHeader('Retry-After', '1');
                    return json(res, error.status || 503, { ok: false, error: error.code || 'edge_admission_unavailable' });
                }
            } finally {
                req.off('aborted', onAbort);
                res.off('close', onAbort);
            }
            return;
        }
        if (req.method === 'GET' && req.url.startsWith('/status')) {
            try {
                const parsed = new URL(req.url, 'http://edge-auth.invalid');
                return json(res, 200, await service.status(parsed.searchParams.get('keyHash'), parsed.searchParams.get('leaseId'), parsed.searchParams.get('requestId')));
            } catch {
                return json(res, 503, { ok: false, error: 'edge_admission_unavailable' });
            }
        }
        if (req.method !== 'GET' || req.url !== '/authorize') return json(res, 404, { error: 'not_found' });
        const startedAt = performance.now();
        const ingress = readTrustedIngress(req, { TRUSTED_PROXY_IPS: options.trustedProxyIps || process.env.EDGE_AUTH_TRUSTED_PROXY_IPS || [] });
        let authorizationRequestId = randomUUID();
        res.setHeader('x-edge-request-id', authorizationRequestId);
        let audited = false;
        const audit = () => {
            if (audited) return;
            audited = true;
            const event = { event: 'edge_authorization_terminal', ingressRequestId: ingress.correlation.ingressRequestId,
                edgeRequestId: authorizationRequestId, httpStatus: res.headersSent ? res.statusCode : null,
                completed: res.writableFinished === true, durationMs: Math.max(0, performance.now() - startedAt) };
            try { (options.onAudit || (value => console.info(JSON.stringify(value))))(event); } catch { /* diagnostics never change authorization */ }
        };
        res.once('finish', audit); res.once('close', audit);
        const clientKey=extractApiKey(req.headers,req.headers['x-edge-original-uri'] || '');
        if(mainlandRequired(options.config || {}) && clientKey?.startsWith('maki_')) {
            const network=resolveClientNetwork({...req,headers:{'x-real-ip':req.headers['x-edge-client-ip']}},{TRUST_PROXY:true,TRUSTED_PROXY_IPS:options.trustedProxyIps || process.env.EDGE_AUTH_TRUSTED_PROXY_IPS || []},{detailed:true});
            const decision=evaluateKeyIpPolicy(options.config || {},network.clientIp,anyPublicIpHashes.has(hashKeyId(clientKey)));
            if(!decision.allowed){res.writeHead(403,{'content-type':'application/json','cache-control':'no-store','x-edge-response-status':String(decision.status)});res.end(JSON.stringify({error:decision.code}));return;}
        }
        const abortController = new AbortController();
        const abortRequest = () => { if (!res.writableEnded) abortController.abort(); };
        req.once('aborted', abortRequest);
        res.once('close', abortRequest);
        try {
            const result = await service.authorize({
                headers: req.headers,
                clientIp: req.headers['x-edge-client-ip'] || req.socket.remoteAddress || 'unknown',
                // Client request IDs are diagnostic metadata only; service generates identity.
                signal: abortController.signal
            });
            // Includes denied authorizations; the service creates this identity.
            if (result.requestId) authorizationRequestId = result.requestId;
            res.setHeader('x-edge-request-id', authorizationRequestId);
            if (result.allowed) {
                res.writeHead(204, {
                    'x-edge-key-hash': result.keyHash || '',
                    'x-edge-lease-id': result.leaseId || '',
                    'x-edge-lease-mode': result.leaseMode || (result.failOpen ? 'fail-open' : 'disabled'),
                    'x-edge-request-id': result.requestId || ''
                });
                return res.end();
            }
            if (result.statusCode === 429) {
                res.writeHead(403, {
                    'content-type': 'application/json',
                    'cache-control': 'no-store',
                    'x-edge-response-status': '429'
                });
                return res.end(JSON.stringify({ error: result.reason || 'rate_limited' }));
            }
            return json(res, result.statusCode || 401, { error: result.reason || 'unauthorized' });
        } catch (error) {
            return json(res, 503, { error: 'edge_auth_unavailable' });
        } finally {
            req.off('aborted', abortRequest);
            res.off('close', abortRequest);
        }
    });

    return {
        server,
        service,
        reloadPolicies,
        async close() {
            if (policyPollTimer) clearInterval(policyPollTimer);
            service.close?.();
            await new Promise(resolve => server.close(resolve));
            await redis?.close?.();
        },
        startPolicyWatcher(intervalMs = Number(process.env.EDGE_AUTH_POLICY_POLL_MS || 1000)) {
            if (policyPollTimer || !(intervalMs > 0)) return;
            policyPollTimer = setInterval(() => {
                reloadPolicies().catch(error => console.error(JSON.stringify({ event: 'edge_auth_policy_reload_failed', message: error.message })));
            }, intervalMs);
            policyPollTimer.unref?.();
        }
    };
}

export function isMainModule(executablePath, moduleUrl = import.meta.url) {
    if (!executablePath) return false;
    const modulePath = decodeURIComponent(new URL(moduleUrl).pathname).replace(/^\/([A-Za-z]:)/, '$1');
    const normalize = value => value.replaceAll('\\', '/').replace(/\/$/, '').toLowerCase();
    return normalize(executablePath) === normalize(modulePath);
}

async function main() {
    const port = Number(process.env.EDGE_AUTH_PORT || 18081);
    const instance = createEdgeAuthServer();
    await instance.reloadPolicies();
    instance.startPolicyWatcher();
    instance.server.listen(port, process.env.EDGE_AUTH_HOST || '127.0.0.1', () => {
        console.log(`[edge-auth] listening on ${process.env.EDGE_AUTH_HOST || '127.0.0.1'}:${port}`);
    });
    const shutdown = async () => { await instance.close(); process.exit(0); };
    process.once('SIGTERM', shutdown);
    process.once('SIGINT', shutdown);
}

if (isMainModule(process.argv[1])) {
    main().catch(error => {
        console.error('[edge-auth] startup failed:', error.message);
        process.exit(1);
    });
}
