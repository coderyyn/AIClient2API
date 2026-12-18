import { randomUUID, createHash } from 'node:crypto';
import requestContext from '../utils/context.js';
import { getProviderLeaseScope } from './provider-lease-scope.js';

export const CODEX_QUEUE = 'openai-codex-oauth';
export function providerQueueError(outcome) {
    return Object.assign(new Error(`Codex provider queue: ${outcome}`), {
        status: outcome === 'cancelled' ? 499 : 429, statusCode: outcome === 'cancelled' ? 499 : 429,
        code: outcome === 'cancelled' ? 'REQUEST_ABORTED' : 'PROVIDER_CONCURRENCY_EXHAUSTED', providerQueueOutcome: outcome, terminalProviderQueue: true,
        shouldSwitchCredential: false, skipErrorCount: true, details: {reason:'PROVIDER_CONCURRENCY_EXHAUSTED', outcome}
    });
}

// One pump per coordinator/channel. Dispatch and batch claim share a single Redis
// round trip, regardless of the number of local waiting requests.
export class ProviderWeightedQueue {
    constructor(coordinator, {pollMs = 75} = {}) {
        this.coordinator = coordinator;
        this.pollMs = pollMs;
        this.waiters = new Map();
        this.timer = null;
        this.running = false;
        this.dispatchAfterAt = 0;
        this.metrics = {redisCalls:0, ticks:0};
    }
    async call(operation, payload = {}) {
        this.metrics.redisCalls++;
        return this.coordinator._weightedQueueCall(operation, payload);
    }
    wake() {
        this.dispatchAfterAt = 0;
        if (!this.waiters.size || this.running) return;
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.pump(), 0);
    }
    async acquire(candidates, leaseOptions, options = {}) {
        const started = Date.now();
        const store = requestContext.getStore();
        const scope = getProviderLeaseScope(store);
        const suppliedSignal = options.signal || options.abortSignal;
        const signal = suppliedSignal ? AbortSignal.any([suppliedSignal, scope.abortController.signal]) : scope.abortController.signal;
        const deadlineAt = Number(options.deadlineAt ?? store.providerQueueDeadlineAt ?? (started + 60000));
        const audit = store.requestAudit;
        const record = outcome => {
            if (!audit) return;
            if (options.rpmReselection) {
                // This is a non-waiting capacity probe. Preserve the initial queue result.
                audit.luna ||= {};
                audit.luna.rpmSelectionOutcome = outcome === 'timeout' ? 'no_capacity' : outcome;
                return;
            }
            audit.providerQueueWaitMs = (audit.providerQueueWaitMs || 0) + Date.now()-started;
            audit.providerQueueOutcome = outcome;
        };
        if (signal.aborted || scope.closed) { record('cancelled'); throw providerQueueError('cancelled'); }
        await this.coordinator._ensureWeightedReady();
        const bootId=this.coordinator.bootId;
        const id = randomUUID();
        const keyId=createHash('sha256').update(String(options.keyId || store.providerQueueKey?.id || 'anonymous')).digest('hex').slice(0,16);
        const args=this.coordinator._providerAcquireArgs(candidates,leaseOptions,id);
        const weight=Math.min(100,Math.max(1,Number(options.weight ?? store.providerQueueKey?.schedulingWeight) || 1));
        const maxWaiters=Math.max(1,Number(options.maxWaiters ?? process.env.PROVIDER_POOL_QUEUE_MAX_WAITERS) || 1000);
        // Register before enqueue so an abort racing a slow Redis call can remove
        // its eventual result, rather than leaving an unobserved grant behind.
        return new Promise((resolve,reject)=>{
            const waiter={id,bootId,deadlineAt,signal,record,resolve,reject,settled:false,enqueued:false};
            const finish=async(error,lease)=>{
                if(waiter.settled) { if(lease) await this.coordinator.release(lease.leaseId); return; }
                waiter.settled=true;this.waiters.delete(id);clearTimeout(waiter.timeout);
                if(waiter.queued) scope.providerQueueWaiting=Math.max(0,(scope.providerQueueWaiting||0)-1);
                signal.removeEventListener('abort',waiter.abort);
                if(error){
                    record(error.providerQueueOutcome || 'coordination_lost');
                    try { await this.call('cancel',{id,bootId}); } catch { /* lease TTL bounds loss of Redis */ }
                    reject(error);
                }else {record(lease.queueOutcome || 'granted');resolve(this.coordinator._adoptProviderLease(lease,args));}
            };
            waiter.finish=finish;
            waiter.abort=()=>finish(signal.reason?.code==='COORDINATION_UNAVAILABLE'?signal.reason:providerQueueError('cancelled'));
            this.waiters.set(id,waiter);
            signal.addEventListener('abort',waiter.abort,{once:true});
            if(signal.aborted) waiter.abort();
            this.call('enqueue',{id,keyId,weight,deadlineAt,maxWaiters,args,bootId}).then(async result=>{
                waiter.enqueued=true;
                if(waiter.settled || signal.aborted || scope.closed){
                    await this.call('cancel',{id,bootId});
                    if(result.leaseId) await this.coordinator.release(result.leaseId);
                    if(!waiter.settled) await finish(providerQueueError(signal.aborted||scope.closed?'cancelled':'timeout'));
                    return;
                }
                if(result.leaseId) await finish(null,{...result,queueOutcome:'direct'});
                else if(result.expired) await finish(providerQueueError('timeout'));
                else if(result.full) await finish(providerQueueError('queue_full'));
                else if(Date.now()>=deadlineAt) await finish(providerQueueError('timeout'));
                else {
                    waiter.queued=true;scope.providerQueueWaiting=(scope.providerQueueWaiting||0)+1;
                    waiter.timeout=setTimeout(()=>finish(providerQueueError('timeout')),Math.max(1,deadlineAt-Date.now()));
                    this.wake();
                }
            }).catch(error=>finish(error));
        });
    }
    async pump() {
        if(this.running || !this.waiters.size) return;
        this.running=true;
        try {
            this.metrics.ticks++;
            const entries=[...this.waiters.values()].filter(w=>w.enqueued&&!w.settled);
            if(entries.length){
                const result=await this.call('pump',{ids:entries.map(w=>w.id),bootId:entries[0].bootId,random:Math.random(),skipDispatch:Date.now()<this.dispatchAfterAt});
                if(result.retryAfterMs) this.dispatchAfterAt=Date.now()+result.retryAfterMs;
                const terminals = Array.isArray(result.terminals) ? result.terminals : [];
                const explicitIds = new Set(terminals.map(t => t.id));
                for(const terminal of terminals) {
                    const w=this.waiters.get(terminal.id);
                    const outcome=['timeout','claim_expired','coordination_lost'].includes(terminal.outcome) ? terminal.outcome : 'coordination_lost';
                    if(w) await w.finish(providerQueueError(outcome));
                }
                // Compatibility with an older coordinator result, which only distinguished expired IDs.
                for(const id of Array.isArray(result.expiredIds) ? result.expiredIds : []) {
                    const w=this.waiters.get(id);
                    if(w && !explicitIds.has(id)) await w.finish(providerQueueError('claim_expired'));
                }
                for(const grant of Array.isArray(result.grants) ? result.grants : []){
                    const w=this.waiters.get(grant.id);
                    if(!w || w.signal.aborted || Date.now()>=w.deadlineAt){
                        await this.coordinator.release(grant.leaseId);
                        if(w) await w.finish(providerQueueError(w.signal.aborted?'cancelled':'timeout'));
                    } else await w.finish(null,grant);
                }
            }
        } catch(error) { await Promise.all([...this.waiters.values()].map(w=>w.finish(error))); }
        finally {
            this.running=false;
            if(this.waiters.size) this.timer=setTimeout(()=>this.pump(),this.pollMs);
        }
    }
    close(){clearTimeout(this.timer);for(const w of [...this.waiters.values()]) w.finish(providerQueueError('cancelled'));}
}
