// Shared with the edge authorizer so only application-protected routes get leases.
export function normalizeEdgeAdmissionPath(path) {
    return String(path || '').split('?')[0].replace(/\/$/, '')
        .replace(/^\/(?:[^/]+)\/(?=v1(?:beta)?\/)/, '/');
}

export function isEdgeAdmissionProtectedRequest(method, path) {
    // Nginx installations predating X-Edge-Original-Method can check the path alone.
    if (method && method !== 'POST') return false;
    const route = normalizeEdgeAdmissionPath(path);
    return route === '/v1/chat/completions'
        || route === '/v1/responses'
        || route === '/v1/messages'
        || route === '/v1/images/generations'
        || route === '/v1/images/edits'
        || /\/v1beta\/models\/.+?:(?:generateContent|streamGenerateContent)/.test(route);
}
