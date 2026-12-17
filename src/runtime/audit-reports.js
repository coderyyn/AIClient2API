import { Worker } from 'node:worker_threads';
import path from 'node:path';

const unavailable = () => Object.assign(new Error('Audit reports unavailable'), { statusCode:503 });

// One bounded queue per SQLite writer. The worker also owns short-lived page snapshots.
export class AuditReports {
    constructor(dbPath) {
        this.path = path.resolve(dbPath);
        this.queue = [];
    }

    query(action, params, search) {
        if (this.queue.length>=8 || this.closed) return Promise.reject(unavailable());
        const {cursor,limit,...filters}=params;
        // Unified reports alone accept repeated facet parameters. Canonical arrays
        // also make snapshot identity independent of URL order and duplicates.
        for (const [name,max] of Object.entries({keyHash:100,model:5,provider:100,outcome:100})) {
            const values=search.has(name) ? search.getAll(name) : [filters[name]];
            filters[name]=[...new Set(values.filter(value=>typeof value==='string')
                .map(value=>name==='keyHash' ? value.trim().toLowerCase() : value.trim()).filter(Boolean))].sort();
            if (filters[name].length>max || (name==='keyHash' && filters[name].some(value=>!/^(?:unknown|sha256:[0-9a-f]{16})$/.test(value)))) {
                return Promise.reject(Object.assign(new Error('Invalid audit filters'),{statusCode:400}));
            }
        }
        filters.category=search.get('category');
        const options={cursor,limit,snapshot:search.get('snapshot'),minute:search.get('minute'),minuteCategory:search.get('minuteCategory')};
        return new Promise((resolve,reject)=>{
            this.queue.push({message:{action,filters,options},resolve,reject});
            if (this.queue.length===1) this.next();
        });
    }

    next() {
        clearTimeout(this.timer);
        if (!this.queue.length) {
            this.worker.unref();
            this.timer=setTimeout(()=>this.stop(),310000).unref();
            return;
        }
        try {
            if (!this.worker) {
                const worker=this.worker=new Worker(new URL('./audit-report-worker.js',import.meta.url),{
                    workerData:{path:this.path},execArgv:[],resourceLimits:{maxOldGenerationSizeMb:384}
                });
                worker.on('message',({data,error})=>{
                    if (this.worker!==worker) return;
                    const current=this.queue.shift();
                    if (error) current.reject(Object.assign(unavailable(),{statusCode:error}));
                    else current.resolve(data);
                    this.next();
                });
                const failed=()=>{ if (this.worker===worker) this.stop(); };
                worker.on('error',failed);
                worker.on('exit',failed);
            }
            this.worker.ref();
            this.worker.postMessage(this.queue[0].message);
            this.timer=setTimeout(()=>this.stop(),8500);
        } catch { this.stop(); }
    }

    stop() {
        clearTimeout(this.timer);
        const worker=this.worker;
        this.worker=null;
        for (const task of this.queue.splice(0)) task.reject(unavailable());
        return worker?.terminate();
    }

    close() { this.closed=true; return this.stop(); }
}
