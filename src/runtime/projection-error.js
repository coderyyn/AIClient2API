// Keep the original Error (including native SQLite code/stack/cause) in-process.
export function projectionError(error, fields = {}) {
    const result = error instanceof Error ? error : new Error(String(error));
    Object.assign(result, fields);
    return result;
}

// Explicit allowlist: never serialize arbitrary error properties or hook payloads.
export function projectionErrorDiagnostics(error, depth = 0) {
    if (!error || depth > 3) return undefined;
    const result = {};
    for (const field of ['name', 'message', 'code', 'stack', 'phase', 'projectionName']) {
        if (typeof error[field] === 'string') result[field] = error[field];
    }
    for (const field of ['cause', 'rollbackError', 'ledgerError', 'cleanupError']) {
        if (error[field]) result[field] = projectionErrorDiagnostics(error[field], depth + 1);
    }
    return result;
}
