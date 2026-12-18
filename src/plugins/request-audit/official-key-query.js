// Shared readonly SQL projection; keep provider routing and image dependencies out of scan workers.
// audit-event.js always emits normalized metering. Missing/malformed evidence
// cannot establish a free pre-send rejection; unknown fields also fail closed.
const usageFields = ['promptTokens', 'cachedTokens', 'completionTokens', 'reasoningTokens', 'totalTokens'];
const costFields = ['usd', 'actualUsd', 'estimatedUsd', 'estimatedPriceTokens', 'missingPriceTokens'];
const preSendOutcomes = "('admission_rejected','http_error','stream_error','failed','deadline_exceeded','client_cancelled','client_aborted','geo_rejected','local_rate_limit')";
function zeroRecord(payload, path, fields, metadata = []) {
    // A pre-send refusal can have unobserved usage. Only the JSON boolean
    // false is consistent with that marker. Keep every other evidence check.
    const invalidCounter = "(meter.type NOT IN ('integer','real') OR meter.value <> 0)";
    const invalid = path === '$.usage'
        ? `CASE WHEN meter.key = 'known' THEN meter.type <> 'false' ELSE ${invalidCounter} END`
        : invalidCounter;
    return `(json_type(${payload}, '${path}') = 'object'
        AND ${fields.map(key => `json_extract(${payload}, '${path}.${key}') = 0`).join(' AND ')}
        AND NOT EXISTS (SELECT 1 FROM json_each(${payload}, '${path}') meter
            WHERE ${metadata.length ? `meter.key NOT IN (${metadata.map(key => `'${key}'`).join(',')}) AND` : ''}
                ${invalid}))`;
}
function preSendEmpty(alias) {
    const payload = `${alias}.payload_json`;
    // Use the stored outcome before touching JSON. Successful generation traffic
    // does not need any of these additional metering/attempt evidence checks.
    return `(CASE WHEN ${alias}.outcome IN ${preSendOutcomes} THEN CASE WHEN json_type(${payload}, '$.attempts') = 'array'
        AND (json_extract(${payload}, '$.account.attribution') IN ('none-before-selection','selected-not-sent')
            OR (json_array_length(${payload}, '$.attempts') > 0
                AND json_extract(${payload}, '$.account.attribution') = 'used'))
        THEN COALESCE((
            json_extract(${payload}, '$.capture.status') = 'complete'
            AND json_extract(${payload}, '$.status.outcome') IN ${preSendOutcomes}
            -- audit-event caps attempts at 50; a full trace may hide later sends.
            AND json_array_length(${payload}, '$.attempts') < 50
            AND (json_array_length(${payload}, '$.attempts') > 0
                OR json_extract(${payload}, '$.account.providerUuidHash') IS NULL)
            AND json_extract(${payload}, '$.request.upstreamResponseModel') IS NULL
            AND COALESCE(json_extract(${payload}, '$.response.upstreamOutcome'), 'unknown') = 'unknown'
            AND json_extract(${payload}, '$.response.upstreamTerminal') IS NULL
            AND COALESCE(json_extract(${payload}, '$.failure.upstreamHttpStatus'), 0) = 0
            AND json_extract(${payload}, '$.failure.source') IS NOT 'upstream'
            AND json_extract(${payload}, '$.failure.requestId') IS NULL
            AND NOT EXISTS (SELECT 1 FROM json_each(${payload}, '$.runtime.stages') stage
                WHERE lower(stage.key) LIKE '%upstream%')
            AND ${zeroRecord(payload, '$.usage', usageFields)}
            AND ${zeroRecord(payload, '$.cost', costFields, ['pricingVersion', 'pricingSource', 'priceMultiplier'])}
            AND NOT EXISTS (SELECT 1 FROM json_each(${payload}, '$.attempts') attempt
                WHERE attempt.type <> 'object' OR json_extract(attempt.value, '$.status') IS NOT 'not_sent'
                    OR COALESCE(json_extract(attempt.value, '$.httpStatus'), 0) <> 0
                    OR json_extract(attempt.value, '$.upstreamRequestId') IS NOT NULL
                    OR (json_type(attempt.value, '$.usage') IS NOT NULL
                        AND NOT COALESCE(${zeroRecord('attempt.value', '$.usage', usageFields)}, 0))
                    OR (json_type(attempt.value, '$.cost') IS NOT NULL
                        AND NOT COALESCE(${zeroRecord('attempt.value', '$.cost', costFields, ['pricingVersion', 'pricingSource', 'priceMultiplier'])}, 0)))
        ), 0) ELSE 0 END ELSE 0 END)`;
}

export function queryFinalOfficialKeyEvents(database, { since, until }) {
    if (!database) return { hasData: false, rows: [] };
    const params = { since, until };
    const hasData = Boolean(database.prepare('SELECT 1 FROM gpt_requests WHERE timestamp >= @since AND timestamp <= @until LIMIT 1').get(params));
    if (!hasData) return { hasData, incomplete: false, rows: [] };
    const providerIndex = database.prepare(`SELECT 1 FROM pragma_index_info('idx_gpt_requests_provider_time')
        WHERE seqno = 0 AND name = 'provider'`).get();
    // Seek once per distinct suffix, rather than GLOB-scanning every retained
    // event in a provider prefix. Each provider then gets its own time range.
    // The exclusive '.' bound is the binary successor of the required '-'.
    const candidates = providerIndex ? `WITH RECURSIVE
        provider_ranges(lo,hi) AS (VALUES ('openai-custom-','openai-custom.'),
            ('openaiResponses-custom-','openaiResponses-custom.')),
        suffixes(provider,hi) AS (
            SELECT (SELECT provider FROM gpt_requests WHERE provider >= lo AND provider < hi
                ORDER BY provider LIMIT 1), hi FROM provider_ranges
            UNION ALL
            SELECT (SELECT provider FROM gpt_requests WHERE provider > suffixes.provider AND provider < suffixes.hi
                ORDER BY provider LIMIT 1), hi FROM suffixes WHERE provider IS NOT NULL),
        providers(provider) AS (VALUES ('openai-custom'),('openaiResponses-custom'),(''),(NULL)
            UNION ALL SELECT provider FROM suffixes WHERE provider IS NOT NULL),
        candidates AS MATERIALIZED (
            SELECT current.rowid AS rid FROM providers CROSS JOIN gpt_requests current
            ON current.provider IS providers.provider
            WHERE current.timestamp >= @since AND current.timestamp <= @until)`
        // Old/imported fixtures may have no provider index. Keep them readable;
        // unary + prevents an unbounded prefix-index choice if only other
        // indexes exist, allowing the timestamp range to lead instead.
        : `WITH candidates AS MATERIALIZED (
            SELECT rowid AS rid FROM gpt_requests WHERE timestamp >= @since AND timestamp <= @until
            AND (provider IS NULL OR provider IN ('','openai-custom','openaiResponses-custom')
                OR +provider GLOB 'openai-custom-*' OR +provider GLOB 'openaiResponses-custom-*'))`;
    const final = `${candidates}, final AS (
        SELECT current.provider, current.timestamp, current.payload_json
        FROM candidates CROSS JOIN gpt_requests current ON current.rowid = candidates.rid
        WHERE NOT ${preSendEmpty('current')}
        AND NOT EXISTS (SELECT 1 FROM gpt_requests later WHERE later.request_id = current.request_id
            AND later.timestamp >= @since AND later.timestamp <= @until
            AND (later.timestamp > current.timestamp OR (later.timestamp = current.timestamp AND later.rowid > current.rowid))
            AND NOT ${preSendEmpty('later')}))`;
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
