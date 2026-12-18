import { parentPort, workerData } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { metricNames, usageFields, costFields } from '../plugins/request-audit/audit-projection.js';
import { aggregateWindow } from '../plugins/request-audit/dashboard-metrics.js';
import { captureStatus } from '../plugins/request-audit/capture-status.js';
import { withChannelCost } from '../plugins/request-audit/channel-cost.js';

const db = new Database(workerData.path,{readonly:true,fileMustExist:true});
db.pragma('query_only = ON');
const snapshots = new Map();
const minuteMs = 60000;
// Long windows use wider trend buckets so the whole range fits one chart.
const bucketFor = span => span<=12*3600000 ? 1 : span<=24*3600000 ? 5 : 60;
const iso = at => new Date(at).toISOString();
const fail = statusCode => { throw Object.assign(new Error(),{statusCode}); };
const counters = [...metricNames,'retries','switches','upstream429Attempts'];
const zeros = keys => Object.fromEntries(keys.map(key=>[key,0]));
const payload = db.prepare(`SELECT g.payload_json FROM audit_metrics m
    JOIN gpt_requests g ON g.event_id=m.event_id WHERE m.seq=?`).pluck();
function detail(seq) {
    const text = payload.get(Math.abs(seq));
    if (!text) fail(409);
    return JSON.parse(text);
}

function select(filters, since, until) {
    const clauses = ['at>=@since','at<@until'];
    const params = {since,until};
    for (const [name,column] of Object.entries({credential:'credential',httpStatus:'http_status',errorClass:'error_class',requestId:'request_id',clientIp:'client_ip',path:'path'})) {
        if (filters[name]) {
            clauses.push(column+'=@'+name);
            params[name]=filters[name];
        }
    }
    if (filters.queueOutcome) {
        clauses.push('(key_queue=@queueOutcome OR provider_queue=@queueOutcome)');
        params.queueOutcome=filters.queueOutcome;
    }
    if (['true','1'].includes(filters.modelMismatch)) clauses.push('mismatch=1');
    if (filters.category) {
        const bit = metricNames.indexOf(filters.category);
        if (bit < 0) fail(400);
        clauses.push('(flags & @mask)<>0');
        params.mask=1<<bit;
    }
    return db.prepare(`SELECT seq,at,flags,retries,switches,upstream,duration,first_output,capture,fallback,
        outcome,models,provider,key_hash,price,${[...usageFields,...costFields].join(',')}
        FROM audit_metrics WHERE ${clauses.join(' AND ')} ORDER BY at DESC,seq DESC`).raw().iterate(params);
}

function summary(filters) {
    const until = Date.parse(filters.until), since = Date.parse(filters.since);
    if (!Number.isFinite(since) || !Number.isFinite(until) || until<=since || until-since>31*86400000) fail(400);
    const bucketMinutes = bucketFor(until-since), bucketMs = bucketMinutes*minuteMs;
    const floor = at => Math.floor(at/bucketMs)*bucketMs;
    const progress = db.prepare('SELECT *, EXISTS(SELECT 1 FROM audit_dirty) dirty FROM audit_progress').get();
    const buckets = new Map(), ids = [], examples = [], outcomeCounts = Object.create(null);
    const dimensions = {models:'model',providers:'provider',outcomes:'outcome',keys:'keyHash'};
    const selected=Object.fromEntries(Object.entries(dimensions).map(([name,filter])=>[name,new Set(filters[filter])]));
    const optionCounts=Object.fromEntries(Object.keys(dimensions).map(name=>[name,Object.create(null)]));
    const usage = zeros(usageFields);
    const cost = zeros([...costFields,'missingPriceRequestCount','pricedRequestCount','estimatedRequestCount']);
    let limited=false;
    const optionSizes=zeros(Object.keys(dimensions));
    function option(name,value) {
        const counts=optionCounts[name];
        if (Object.hasOwn(counts,value)) counts[value]++;
        else if (optionSizes[name]<1000) { counts[value]=1; optionSizes[name]++; }
        else limited=true;
    }
    for (let t=floor(since);t<until;t+=bucketMs) {
        buckets.set(t,{counts:zeros(counters),durations:[],firsts:[],captureFailures:0,timestampFallbacks:0});
    }
    // Apply advanced filters in SQLite, then evaluate all facets in one scan.
    // Each facet drops only its own selection while retaining the other three.
    const facets=Object.keys(dimensions);
    for (const row of select(filters,since,until)) {
        const [seq,at,flags,retries,switches,upstream,duration,first,capture,fallback,outcome,models,provider,key,price] = row;
        const values={models:[...new Set(models.split('\n'))],providers:[provider],outcomes:[outcome],keys:[key]};
        const misses=facets.filter(name=>selected[name].size && !values[name].some(value=>selected[name].has(value)));
        if (!capture && misses.length<=1) {
            for (const name of facets) {
                if (!misses.length || misses[0]===name) for (const value of values[name]) option(name,value);
            }
        }
        if (misses.length) continue;
        const bucket = buckets.get(floor(at));
        if (capture) {
            bucket.captureFailures++;
            if (examples.length<5) {
                const event = detail(seq);
                examples.push({requestId:event.requestId,missingFields:captureStatus(event).missingFields});
            }
            continue;
        }
        if (ids.length>=3000000) fail(413);
        // In descending time order each bucket is a contiguous slice. Negative IDs
        // denote failed requests, so drill-down never rescans the database.
        bucket.start ??= ids.length;
        ids.push(outcome==='success' ? seq : -seq);
        outcomeCounts[outcome]=(outcomeCounts[outcome]||0)+1;
        for (let i=0;i<metricNames.length;i++) if (flags & (1<<i)) bucket.counts[metricNames[i]]++;
        bucket.counts.retries+=retries;
        bucket.counts.switches+=switches;
        bucket.counts.upstream429Attempts+=upstream;
        bucket.timestampFallbacks+=fallback;
        if (duration!==null) bucket.durations.push(duration);
        if (first!==null) bucket.firsts.push(first);
        let index=15;
        for (const name of usageFields) usage[name]+=row[index++];
        for (const name of costFields) cost[name]+=row[index++];
        if (price) cost[price==='missing'?'missingPriceRequestCount':price+'RequestCount']++;
    }
    const {summary:counts,captureFailures,timestampFallbacks}=aggregateWindow(buckets.values());
    const points=[], ranges=new Map();
    for (const [at,bucket] of buckets) {
        const minute=iso(at);
        points.push({minute,...bucket.counts});
        if (bucket.start!==undefined) ranges.set(minute,[bucket.start,bucket.start+bucket.counts.requests]);
    }
    const updating=!!progress.dirty || progress.cursor<progress.high;
    const historicalPartial=since<progress.start;
    const partial=updating || historicalPartial || !!progress.skipped;
    const meta={source:'audit_metrics',complete:!partial,partial,updating,historicalPartial,coverageStart:iso(progress.start),
        skippedLines:progress.skipped,captureFailures,timestampFallbacks,optionsLimited:limited};
    const snapshot=randomUUID();
    while (snapshots.size>=6) snapshots.delete(snapshots.keys().next().value);
    snapshots.set(snapshot,{filters:JSON.stringify(filters),ids:Float64Array.from(ids),ranges,expires:Date.now()+300000});
    const options=Object.fromEntries(Object.entries(optionCounts).map(([key,counts])=>[key,Object.keys(counts).sort()]));
    return {snapshot,summary:{...usage,requestCount:counts.requests,cacheHitRatio:usage.promptTokens?usage.cachedTokens/usage.promptTokens:0},
        outcomeCounts,cost,timing:counts.duration,meta,captureFailureCount:captureFailures,captureFailures:{count:captureFailures,requests:examples},
        dashboard:{since:iso(since),until:iso(until),bucketMinutes,summary:counts,points,meta,options,optionCounts}};
}

function page(filters,{snapshot,minute,minuteCategory,limit,cursor}) {
    const snap=snapshots.get(snapshot);
    if (!snap || snap.expires<Date.now() || snap.filters!==JSON.stringify(filters)) fail(409);
    let ids=snap.ids;
    if (minute) {
        const range=snap.ranges.get(minute);
        ids=range ? ids.subarray(...range) : [];
        if (minuteCategory==='failed') ids=ids.filter(id=>id<0);
    }
    const start=Number(cursor || 0);
    if (!Number.isSafeInteger(start) || start<0 || start>ids.length) fail(400);
    const end=Math.min(ids.length,start+Math.min(500,Math.max(1,Math.trunc(Number(limit)||50))));
    const requests=[];
    for(let i=start;i<end;i++) requests.push(withChannelCost(detail(ids[i])));
    return {requests,total:ids.length,nextCursor:end<ids.length?String(end):null,pagination:{supported:true}};
}

const read=db.transaction(({action,filters,options})=>action==='summary'?summary(filters):page(filters,options));
parentPort.on('message',message=>{
    try { parentPort.postMessage({data:read(message)}); }
    catch(error) { parentPort.postMessage({error:error.statusCode || 503}); }
});
