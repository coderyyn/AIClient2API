// Per-provider write handoff. This only covers identity changes, archive and
// deletion. Policy-only saves do not freeze normal usage or other accounts.
import {randomUUID} from 'node:crypto';

const holds = new WeakMap();
const pending = new Map();
const activeProbes = new WeakMap();

// A cooldown probe can own a Redis model lock before it has a capacity
// lease. Cover that gap and retain ownership through CAS and release.
export function beginProviderProbe(manager, type, uuid) {
    if (providerHeld(manager, type, uuid)) return null;
    let active = activeProbes.get(manager);
    if (!active) activeProbes.set(manager, active = new Map());
    const key = type + '/' + uuid;
    active.set(key, (active.get(key) || 0) + 1);
    return () => {
        const remaining = active.get(key) - 1;
        if (remaining) active.set(key, remaining);
        else active.delete(key);
    };
}

const busy = () => Object.assign(new Error('Provider has in-flight or unconfirmed state. Try again when idle.'), {
    code: 'PROVIDER_STATE_BUSY', status: 409, statusCode: 409
});
export function providerHeld(manager, type, uuid) {
    const gate = holds.get(manager);
    return gate?.providerType === type && gate.uuids.includes(uuid);
}
export function tryHoldProviders(manager, gate) {
    if (!manager || holds.has(manager) || manager.statePersistenceFailure || !gate.id
        || !Array.isArray(gate.uuids) || !gate.uuids.length || !manager.coordination?.ready
        || manager.coordination.recovering) return false;
    const type = gate.providerType;
    manager._captureRuntimeChanges(type);
    const targets = new Set(gate.uuids);
    for (const uuid of targets) {
        if (typeof uuid !== 'string' || !uuid || !manager._findProvider(type, uuid)
            || activeProbes.get(manager)?.has(type + '/' + uuid)
            || manager.refreshingUuids?.has(uuid)
            || manager.unprovenRuntimeProviders.has(type + '/' + uuid)) return false;
        if (manager.pendingStateEvents.get(type)?.has(uuid)) {
            manager._debouncedSave(type, { publishStateEvent: false });
            return false;
        }
    }
    for (const lease of manager.coordination.activeLeases.values()) {
        if (gate.uuids.some(uuid => lease.providerKey === type + ':' + uuid)) return false;
    }
    if (manager.activeSaveTypes.has(type) || manager.pendingPolicySaves.has(type)) return false;
    holds.set(manager,gate);
    return true;
}
export function endProviderHold(manager, id) {
    if (holds.get(manager)?.id === id) holds.delete(manager);
}
export async function withProviderTransition(manager, providerType, uuids, work) {
    if (!manager?.protectedRuntime || !manager.coordination?.instance || uuids.length === 0) return work();
    if (!manager.persistenceEnabled || !process.connected || !process.send) throw busy();
    const gate={id:randomUUID(),providerType,uuids};
    // Never wait on a worker's durable ACK while holding the provider file lock.
    await manager.flushPendingSaves({waitForAck:true});
    if (!tryHoldProviders(manager,gate)) throw busy();
    try {
        const ready = await new Promise((resolve,reject)=>{
            const timer=setTimeout(()=>reject(busy()),5000);
            pending.set(gate.id, accepted=>{clearTimeout(timer);resolve(accepted)});
            process.send({type:'provider_transition_begin',...gate},error=>{ if(error) pending.get(gate.id)?.(false); });
        });
        if (!ready || manager.statePersistenceFailure) throw busy();
        return await work();
    } finally {
        pending.delete(gate.id);
        endProviderHold(manager,gate.id);
        if (process.connected) process.send({type:'provider_transition_end',id:gate.id});
    }
}

export function workerTransitionMessage(manager, message, execution, reply) {
    if (message.type === 'provider_transition_ready' && !execution) {
        pending.get(message.id)?.(message.ok === true);return true;
    }
    if (message.type === 'provider_transition_begin' && execution) {
        let ok=false;
        try { ok=tryHoldProviders(manager,message); } catch { /* never grant after an incomplete check */ }
        reply({type:'provider_transition_ack',id:message.id,ok});return true;
    }
    if (message.type === 'provider_transition_end' && execution) {
        endProviderHold(manager,message.id);return true;
    }
    return false;
}

// The parent is the only router. IPC preserves order between a policy revision
// and the subsequent unlock. A replacement worker joins any existing hold.
export function providerTransitionRelay(workers, expected, ready) {
    let active=null;
    const send=(slot,data)=>{const child=workers.get(slot)?.child;if(child?.connected)child.send(data);};
    const result=ok=>{if(active) send('control-1',{type:'provider_transition_ready',id:active.id,ok});};
    const finish=()=>{
        if(!active)return;
        for(const [slot,worker] of workers)if(worker.role==='execution')send(slot,{type:'provider_transition_end',id:active.id});
        active=null;
    };
    return {
        exit(slot) {
            if (!active) return;
            if (slot==='control-1') finish(); else result(false);
        },
        receive(slot,role,message) {
            if (role==='control' && message?.type==='provider_transition_begin') {
                const targets=[...workers.values()].filter(w=>w.role==='execution' && w.child.connected && ready.has(w.id));
                if(active || targets.length!==expected) {
                    send(slot,{type:'provider_transition_ready',id:message.id,ok:false});return true;
                }
                active={...message,awaiting:new Set(targets.map(w=>w.id))};
                for(const worker of targets)send(worker.id,message);
                return true;
            }
            if(role==='execution' && message?.type==='provider_transition_ack') {
                if(active && message.id===active.id && active.awaiting.delete(slot)){
                    if(!message.ok) { result(false);finish(); }
                    else if(!active.awaiting.size) result(true);
                }
                return true;
            }
            if(role==='control' && message?.type==='provider_transition_end'){
                if(message.id===active?.id)finish();
                return true;
            }
            if(role==='execution' && message?.type==='ready' && active) {
                send(slot,{type:'provider_transition_begin',id:active.id,providerType:active.providerType,uuids:active.uuids});
            }
            return false;
        }
    };
}
