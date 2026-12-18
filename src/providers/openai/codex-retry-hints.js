const MAX_MS = Number.MAX_SAFE_INTEGER;
const NUMERIC = /^\+?(\d+(?:\.\d*)?|\.\d+)(?:e([+-]?\d+))?$/i;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

// Decimal arithmetic preserves ceil semantics even for underflow and overflow.
function numericMs(value, seconds) {
    if (typeof value === 'number' && (!Number.isFinite(value) || value < 0)) return null;
    if (typeof value !== 'number' && typeof value !== 'string') return null;
    const match = NUMERIC.exec(String(value).trim());
    if (!match) return null;
    const fractionLength = (match[1].split('.')[1] || '').length;
    const digits = match[1].replace('.', '').replace(/^0+/, '');
    if (!digits) return 0;
    const shift = Number(match[2] || 0) - fractionLength + (seconds ? 3 : 0);
    const integerLength = digits.length + shift;
    if (integerLength > 16) return MAX_MS;
    if (integerLength <= 0) return 1;
    let integer;
    if (shift >= 0) {
        integer = BigInt(digits + '0'.repeat(shift));
    } else {
        integer = BigInt(digits.slice(0, integerLength));
        if (/[1-9]/.test(digits.slice(integerLength))) integer += 1n;
    }
    return integer > BigInt(MAX_MS) ? MAX_MS : Number(integer);
}

function httpDateMs(value, now) {
    if (typeof value !== 'string') return null;
    const text = value.trim();
    let parts = /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat), (\d{2}) ([A-Z][a-z]{2}) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/.exec(text);
    if (!parts) {
        parts = /^(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday), (\d{2})-([A-Z][a-z]{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/.exec(text);
    }
    if (!parts) {
        const old = /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) ([A-Z][a-z]{2}) ( \d|\d{2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/.exec(text);
        if (old) parts = [old[0], old[1], old[3], old[2], old[7], old[4], old[5], old[6]];
    }
    if (!parts) return null;
    // asctime has no timezone; force UTC instead of the machine's local timezone.
    const timestamp = Date.parse(text.endsWith('GMT') ? text : `${text} GMT`);
    if (!Number.isFinite(timestamp)) return null;
    const date = new Date(timestamp);
    if (date.getUTCDate() !== Number(parts[2]) || MONTHS[date.getUTCMonth()] !== parts[3]
        || date.getUTCFullYear() % (parts[4].length === 2 ? 100 : 10000) !== Number(parts[4])
        || date.getUTCHours() !== Number(parts[5]) || date.getUTCMinutes() !== Number(parts[6])
        || date.getUTCSeconds() !== Number(parts[7]) || DAYS[date.getUTCDay()] !== parts[1].slice(0, 3)) return null;
    return Math.min(MAX_MS, Math.max(0, Math.ceil(timestamp - now)));
}

function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Read only explicit retry hints on each source and its own immediate headers. */
export function codexRetryHintMs(sources, now = Date.now()) {
    if (!Array.isArray(sources)) return null;
    let maximum = null;
    const accept = (value, seconds, dateAllowed = false) => {
        const ms = numericMs(value, seconds) ?? (dateAllowed ? httpDateMs(value, now) : null);
        if (ms !== null) maximum = maximum === null ? ms : Math.max(maximum, ms);
    };
    const read = (container) => {
        if (!isObject(container)) return;
        for (const key of Object.getOwnPropertyNames(container)) {
            const lower = key.toLowerCase();
            if (lower === 'retry-after') accept(container[key], true, true);
            else if (lower === 'retry-after-ms') accept(container[key], false);
            else if (key === 'retry_after' || key === 'retryAfter') accept(container[key], true);
            else if (key === 'retryAfterMs' || key === 'retry_after_ms') accept(container[key], false);
        }
        // AxiosHeaders exposes own header properties; WHATWG Headers uses internal slots.
        if (typeof Headers !== 'undefined' && container instanceof Headers) {
            accept(container.get('retry-after'), true, true);
            accept(container.get('retry-after-ms'), false);
        }
    };
    for (const source of sources) {
        if (!isObject(source)) continue;
        read(source);
        if (Object.hasOwn(source, 'headers')) read(source.headers);
    }
    return maximum;
}
