// Shared readonly SQL projection; keep provider routing and image dependencies out of scan workers.
export function queryFinalOfficialKeyEvents(database, { since, until }) {
    if (!database) return { hasData: false, rows: [] };
    const params = { since, until };
    const final = `WITH final AS (
        SELECT current.provider, current.timestamp, current.payload_json FROM gpt_requests current
        WHERE current.timestamp >= @since AND current.timestamp <= @until
        AND NOT EXISTS (SELECT 1 FROM gpt_requests later WHERE later.request_id = current.request_id
            AND later.timestamp >= @since AND later.timestamp <= @until
            AND (later.timestamp > current.timestamp OR (later.timestamp = current.timestamp AND later.rowid > current.rowid))))`;
    const hasData = Boolean(database.prepare('SELECT 1 FROM gpt_requests WHERE timestamp >= @since AND timestamp <= @until LIMIT 1').get(params));
    const incomplete = Boolean(database.prepare(`${final} SELECT 1 FROM final WHERE provider IS NULL OR provider = ''
        OR ((provider = 'openaiResponses-custom' OR provider GLOB 'openaiResponses-custom-*'
            OR provider = 'openai-custom' OR provider GLOB 'openai-custom-*')
            AND COALESCE(NULLIF(json_extract(payload_json,'$.request.model'),''),
                NULLIF(json_extract(payload_json,'$.request.requestedModel'),''),
                NULLIF(json_extract(payload_json,'$.request.billingModel'),''),
                NULLIF(json_extract(payload_json,'$.request.outboundModel'),''),'unknown') = 'unknown') LIMIT 1`).get(params));
    const fields = ['promptTokens', 'cachedTokens', 'completionTokens', 'reasoningTokens', 'totalTokens', 'imageOutputTokens'];
    const columns = fields.map(key => `json_extract(payload_json,'$.usage.${key}') AS ${key}`).join(',');
    const model = key => `lower(substr(COALESCE(json_extract(payload_json,'$.request.${key}'),''),
        instr(COALESCE(json_extract(payload_json,'$.request.${key}'),''),':') + 1))`;
    const gpt = key => `(${model(key)} GLOB 'gpt-*' AND ${model(key)} <> 'gpt-image' AND ${model(key)} NOT GLOB 'gpt-image-*')`;
    const sql = `${final} SELECT provider,
        COALESCE(NULLIF(json_extract(payload_json,'$.request.billingModel'),''),
            NULLIF(json_extract(payload_json,'$.request.outboundModel'),''),json_extract(payload_json,'$.request.model')) AS model,
        COALESCE(NULLIF(json_extract(payload_json,'$.attempts[#-1].startedAt'),''),timestamp) AS pricedAt,
        json_extract(payload_json,'$.capture.status') AS captureStatus,
        json_type(payload_json,'$.usage') AS usageType,
        json_extract(payload_json,'$.usage.requestCount') AS usageRequestCount, ${columns},
        COALESCE(json_extract(payload_json,'$.usage.cacheWriteTokens'),json_extract(payload_json,'$.usage.cache_write_tokens'),
            json_extract(payload_json,'$.usage.cache_creation_input_tokens'),json_extract(payload_json,'$.usage.cache_creation_tokens'),
            json_extract(payload_json,'$.usage.input_tokens_details.cache_write_tokens'),
            json_extract(payload_json,'$.usage.input_tokens_details.cache_creation_tokens')) AS cacheWriteTokens,
        COALESCE(json_extract(payload_json,'$.usage.imageInputTokens'),
            json_extract(payload_json,'$.usage.input_tokens_details.image_tokens')) AS imageInputTokens,
        COALESCE(json_extract(payload_json,'$.usage.cachedImageInputTokens'),
            json_extract(payload_json,'$.usage.input_tokens_details.cached_tokens_details.image_tokens')) AS cachedImageInputTokens
        FROM final WHERE (provider = 'openaiResponses-custom' OR provider GLOB 'openaiResponses-custom-*'
            OR provider = 'openai-custom' OR provider GLOB 'openai-custom-*')
        AND (${gpt('model')} OR ${gpt('requestedModel')})`;
    // Stream only pricing scalars; full payloads never cross the SQLite/JS boundary.
    return { hasData, incomplete, rows: hasData && !incomplete ? database.prepare(sql).iterate(params) : [] };
}
