import { RedisRespClient } from '../../src/runtime/redis-resp-client.js';
import { RedisLeaseCoordinator } from '../../src/runtime/redis-lease-coordinator.js';

const [port, epoch, workerId] = process.argv.slice(2);
const redis = new RedisRespClient({port:Number(port)});
const coordinator = new RedisLeaseCoordinator({redis,epoch,workerId});
await coordinator.synchronize();
process.send({type:'ready'});
process.on('message', async message => {
    try {
        if(message.type==='acquire') {
            const lease=await coordinator.acquireWeighted(message.candidates,{}, {
                keyId:'cross-process-fifo',deadlineAt:Date.now()+10000
            });
            process.send({type:'grant',leaseId:lease.leaseId,workerId});
        } else if(message.type==='release') {
            await coordinator.release(message.leaseId);
            process.send({type:'released'});
        }
    } catch(error) {process.send({type:'error',code:error.code,message:error.message});}
});
