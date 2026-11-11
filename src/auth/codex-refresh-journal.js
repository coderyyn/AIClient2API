import { promises as fs } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export function unknownRefreshError() {
    const error = new Error('Codex refresh outcome is unknown. Re-authorize this credential if its access token expires.');
    error.code = 'CODEX_REFRESH_OUTCOME_UNKNOWN';
    error.refreshErrorCode = 'refresh_outcome_unknown';
    return error;
}

// An exclusive durable claim survives worker races and process restarts.
// Only a proven pre-send failure may release it. Tokens never enter this file.
export async function claimCodexRefresh(refreshToken, config) {
    const directory = path.resolve(config.CODEX_REFRESH_JOURNAL_DIR || 'configs/codex-refresh-journal');
    await fs.mkdir(directory, { recursive: true });
    const generation = crypto.createHash('sha256').update(refreshToken).digest('hex');
    const target = path.join(directory, generation + '.json');
    let handle;
    try { handle = await fs.open(target, 'wx', 0o600); }
    catch (error) {
        if (error.code === 'EEXIST') throw unknownRefreshError();
        throw error;
    }
    try {
        await handle.writeFile(JSON.stringify({ state: 'claimed', createdAt: new Date().toISOString() }));
        await handle.sync();
    } finally { await handle.close(); }
    return {
        async release() { await fs.unlink(target); },
        async complete() {
            await fs.writeFile(target, JSON.stringify({ state: 'consumed', completedAt: new Date().toISOString() }), { mode: 0o600 });
        }
    };
}

export function isProvenPreSendFailure(error) {
    return ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED'].includes(error?.code)
        && !error?.response && !error?.request?.socket?.bytesWritten;
}
