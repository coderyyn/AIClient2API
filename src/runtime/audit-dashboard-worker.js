import { parentPort, workerData } from 'node:worker_threads';
import { DashboardIndex } from '../plugins/request-audit/dashboard-index.js';

const index = new DashboardIndex(workerData);
let lastRead = -Infinity;
let scans = 0;
let queue = Promise.resolve();

async function execute({ action, filters, paused }) {
    if (action === 'overview') {
        const now = Date.now();
        const reuse = now - lastRead < 2000 && filters.minutes <= index.horizon;
        const data = await index.overview(filters, now, { paused, reuse });
        if (!paused && !reuse) {
            lastRead = now;
            scans++;
        }
        data.meta.scanCount = scans;
        return data;
    }
    if (action === 'requests') return index.requests(filters);
    if (action === 'detail') return index.detail(filters);
    throw new Error('Invalid dashboard action');
}

parentPort.on('message', message => {
    queue = queue.then(async () => {
        const { id } = message;
        try {
            const data = await execute(message);
            parentPort.postMessage({ id, data });
        } catch (error) {
            // Do not send filenames, malformed lines or exception text over IPC.
            parentPort.postMessage({ id, error: error.statusCode || 503 });
        }
    });
});
