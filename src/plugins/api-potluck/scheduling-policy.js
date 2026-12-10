// Canonical fields win over legacy fields, including explicit zero values.
const pick = (key, canonical, legacy, fallback) => Object.hasOwn(key,canonical) ? key[canonical] : Object.hasOwn(key,legacy) ? key[legacy] : fallback;
export function normalizeSchedulingWeight(value = 1) {
    const number=Number(value);
    return Number.isInteger(number)&&number>=1&&number<=100?number:1;
}
export function migrateSchedulingKeys(store) {
    const changes=[];
    for(const key of Object.values(store.keys || {})) {
        if(Object.hasOwn(key,'schedulingWeight')) continue;
        const mode=pick(key,'edgeAdmissionMode','concurrencyMode','disabled');
        const limit=Number(pick(key,'edgeAdmissionConcurrencyLimit','concurrencyLimit',0)) || 0;
        const timeout=Number(pick(key,'edgeAdmissionQueueTimeoutMs','queueTimeoutMs',300000));
        const newLimit=mode!=='enforce'&&limit>0?0:limit;
        const newTimeout=timeout===300000?60000:timeout;
        changes.push({name:String(key.name||'未命名'),resetWait:timeout!==newTimeout,resetConcurrency:limit!==newLimit});
        Object.assign(key,{schedulingWeight:1,edgeAdmissionConcurrencyLimit:newLimit,concurrencyLimit:newLimit,
            edgeAdmissionQueueTimeoutMs:newTimeout,queueTimeoutMs:newTimeout,
            edgeAdmissionMode:newLimit>0?'enforce':'disabled',concurrencyMode:newLimit>0?'enforce':'shadow'});
    }
    return changes;
}
