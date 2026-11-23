import http from 'node:http';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { performance } from 'node:perf_hooks';
import { CaptureSessionStore } from '../../src/plugins/request-audit/capture-session.js';
import { attachCapture, sendCapturedRequest } from '../../src/utils/request-io-capture.js';
import requestContext from '../../src/utils/context.js';

const scratch = mkdtempSync(path.join(os.tmpdir(), 'audit-http-bench-'));
const keyHash = 'sha256:0123456789abcdef';
const count = 400;
const concurrency = 8;
const payload = JSON.stringify({ model: 'fixture', input: 'synthetic request'.repeat(60) });
const event = 'data: ' + JSON.stringify({ text: 'stream fragment '.repeat(40) }) + '\n\n';
const results = [];
for (const enabled of [false, true]) {
    const store =
        enabled &&
        new CaptureSessionStore({ dbPath: path.join(scratch, 'audit.sqlite'), rawDir: path.join(scratch, 'raw') });
    const round = store && store.start({ keyHashes: [keyHash] });
    let seq = 0;
    const server = http.createServer(async (req, res) => {
        const requestId = 'fixture-' + seq++;
        const handle = store && store.register({ requestId, keyHash });
        const capture = handle && attachCapture(res, { store, handle });
        await requestContext.run({ ioCapture: capture }, async () => {
            if (req.url === '/429') {
                req.resume();
                res.statusCode = 429;
                res.end('{"error":"admission_limit"}');
            } else {
                const chunks = [];
                for await (const chunk of req) chunks.push(chunk);
                const body = JSON.parse(Buffer.concat(chunks).toString());
                if (capture) capture.input(body);
                const client = {
                    request: async () => ({
                        status: 200,
                        data: Readable.from(Array.from({ length: 8 }, () => Buffer.from(event))),
                    }),
                };
                const response = await sendCapturedRequest(client, {
                    url: 'https://fixture.invalid',
                    method: 'post',
                    data: body,
                });
                res.setHeader('Content-Type', 'text/event-stream');
                for await (const chunk of response.data) res.write(chunk);
                res.end();
            }
            if (capture) await capture.finish({ httpStatus: res.statusCode, completed: true });
        });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const agent = new http.Agent({ keepAlive: true, maxSockets: concurrency });
    try {
        for (const scenario of ['429', 'sse']) {
            const durations = [];
            let sent = 0,
                rssPeak = process.memoryUsage().rss,
                pendingPeak = 0;
            async function one() {
                const start = performance.now();
                return new Promise((resolve, reject) => {
                    const req = http.request(
                        {
                            agent,
                            host: '127.0.0.1',
                            port: server.address().port,
                            path: '/' + scenario,
                            method: 'POST',
                        },
                        (res) => {
                            if (res.statusCode !== (scenario === '429' ? 429 : 200))
                                return reject(Error('status mismatch'));
                            let ttfb;
                            res.on('data', () => {
                                ttfb ??= performance.now() - start;
                            });
                            res.on('end', () => resolve(ttfb));
                            res.on('error', reject);
                        },
                    );
                    req.on('error', reject);
                    req.end(payload);
                });
            }
            for (let i = 0; i < 16; i++) await one();
            const t0 = performance.now();
            await Promise.all(
                Array.from({ length: concurrency }, async () => {
                    while (sent++ < count) {
                        durations.push(await one());
                        rssPeak = Math.max(rssPeak, process.memoryUsage().rss);
                        pendingPeak = Math.max(pendingPeak, store?.pendingBytes || 0);
                    }
                }),
            );
            const httpMs = performance.now() - t0;
            if (store) await store.tail;
            durations.sort((a, b) => a - b);
            results.push({
                enabled,
                scenario,
                count,
                concurrency,
                ttfbP50Ms: +durations[Math.floor(count * 0.5)].toFixed(2),
                ttfbP95Ms: +durations[Math.floor(count * 0.95)].toFixed(2),
                requestsPerSecond: Math.round((1000 * count) / httpMs),
                drainMs: Math.round(performance.now() - t0 - httpMs),
                sampledRssPeakMiB: Math.round(rssPeak / 1048576),
                pendingPeakKiB: Math.round(pendingPeak / 1024),
                counts: store ? store.status(round.sessionId).counts : undefined,
            });
        }
    } finally {
        agent.destroy();
        await new Promise((resolve) => server.close(resolve));
        if (store) await store.close();
    }
}
console.log(JSON.stringify({ scratch, results }, null, 2));
