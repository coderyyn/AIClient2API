import {migrateSchedulingKeys,normalizeSchedulingWeight} from '../src/plugins/api-potluck/scheduling-policy.js';
import {PotluckKeyConcurrencyLimiter} from '../src/plugins/api-potluck/key-concurrency-limiter.js';
test('M1/M2 canonical wins before mirror derivation; per-key marker survives old normalize spread',()=>{
    const store={keys:{fixture:{name:'fixture',enabled:false,edgeAdmissionMode:'disabled',concurrencyMode:'enforce',edgeAdmissionConcurrencyLimit:3,concurrencyLimit:8,queueTimeoutMs:300000},
        other:{edgeAdmissionMode:'enforce',concurrencyMode:'shadow',edgeAdmissionConcurrencyLimit:2,edgeAdmissionQueueTimeoutMs:12000,queueTimeoutMs:300000}}};
    const before=JSON.parse(JSON.stringify(store));
    expect(migrateSchedulingKeys(store)).toHaveLength(2);
    const targets=['schedulingWeight','concurrencyLimit','edgeAdmissionConcurrencyLimit','queueTimeoutMs','edgeAdmissionQueueTimeoutMs','edgeAdmissionMode','concurrencyMode'];
    const withoutTargets=key=>Object.fromEntries(Object.entries(key).filter(([name])=>!targets.includes(name)));
    expect(Object.fromEntries(Object.entries(store.keys).map(([id,key])=>[id,withoutTargets(key)]))).toEqual(
        Object.fromEntries(Object.entries(before.keys).map(([id,key])=>[id,withoutTargets(key)])));

    expect(store.keys.fixture).toMatchObject({schedulingWeight:1,concurrencyLimit:0,queueTimeoutMs:60000});
    expect(store.keys.other).toMatchObject({concurrencyLimit:2,queueTimeoutMs:12000});
    store.keys.fixture={...store.keys.fixture,queueTimeoutMs:300000,edgeAdmissionQueueTimeoutMs:300000};
    expect(migrateSchedulingKeys(store)).toHaveLength(0);
    expect(store.keys.fixture.queueTimeoutMs).toBe(300000);
});
test('weight normalization',()=>{expect(normalizeSchedulingWeight(100)).toBe(100);for(const v of [0,101,1.2,'bad']) expect(normalizeSchedulingWeight(v)).toBe(1);});
test('positive Key concurrency applies despite obsolete shadow mode; zero remains unlimited',async()=>{
    const limiter=new PotluckKeyConcurrencyLimiter();
    const options={maxConcurrency:1,queueLimit:0,mode:'shadow'};
    const lease=await limiter.acquire('fixture',options);
    await expect(limiter.acquire('fixture',options)).rejects.toMatchObject({status:429});
    await lease.release();
    for(let i=0;i<25;i++) await limiter.acquire('unlimited',{maxConcurrency:0,queueLimit:0});
});
