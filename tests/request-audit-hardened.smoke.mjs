// Run in a fresh process so the real hardening layer loads before plugin and UI modules.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

if (process.argv[2]!=='run-isolated') {
    const dir=mkdtempSync(join(process.cwd(),'.audit-guard-'));
    try {
        cpSync('src',join(dir,'src'),{recursive:true});
        cpSync('static/app',join(dir,'static/app'),{recursive:true});
        cpSync('package.json',join(dir,'package.json'));
        for (const name of ['better-sqlite3','bindings','file-uri-to-path']) {
            cpSync(join('node_modules',name),join(dir,'node_modules',name),{recursive:true});
        }
        const output=execFileSync(process.execPath,[fileURLToPath(import.meta.url),'run-isolated'],{cwd:dir,encoding:'utf8',timeout:30000});
        assert.match(output,/PASS hardened/);
        assert.doesNotMatch(output,/plugin_security_denied/);
        console.log('PASS hardened admin audit routes');
    } finally { rmSync(dir,{recursive:true,force:true,maxRetries:5}); }
} else {
    const dir=process.cwd();
    assert.ok(dir.split(/[\\/]/).at(-1).startsWith('.audit-guard-'));
    let store;
    try {
        const load=name=>import(pathToFileURL(join(dir,'src',name)).href);
        mkdirSync('configs');
        const token=randomBytes(32).toString('hex');
        writeFileSync('configs/token-store.json',JSON.stringify({tokens:{[token]:{expiryTime:Date.now()+60000}}}),{mode:0o600,flag:'wx'});
        await load('core/security-hardening.js');
        const {default:plugin}=await load('plugins/request-audit/index.js');
        const {handleUIApiRequests}=await load('services/ui-manager.js');
        const {GptRequestStore}=await load('plugins/request-audit/gpt-request-store.js');
        const {setGptRequestStore}=await load('plugins/request-audit/api-routes.js');
        store=await new GptRequestStore({dbPath:join(dir,'configs','test.sqlite')}).init();
        setGptRequestStore(store);
        const now=Date.now();
        const iso=ms=>new Date(now+ms).toISOString();
        store.appendBatch(['a','b'].map(requestId=>({requestId,timestamp:iso(-1000),
            request:{method:'POST',path:'/v1/chat/completions'},status:{outcome:'client_aborted'}})));
        const route=plugin.routes.find(r=>r.path==='/api/request-audit');
        async function request(action,extra={},expected=200) {
            const path='/api/request-audit/'+action;
            const query=new URLSearchParams({since:iso(-60000),until:iso(0),unified:'1',limit:'1',...extra});
            const req={url:path+'?'+query,headers:expected===401?{}:{authorization:'Bearer '+token}};
            let status,result;
            const res={writeHead(code){status=code;},end(body){result=JSON.parse(body);}};
            const handled=await route.handler('GET',path,req,res,{});
            if (!handled) await handleUIApiRequests('GET',path,req,res,{});
            assert.equal(status,expected);
            assert.equal(handled,false);
            return result.data;
        }
        await request('summary',{},401);
        const {snapshot,summary}=await request('summary');
        assert.equal(summary.requestCount,2);
        await request('requests',{snapshot},401);
        const first=await request('requests',{snapshot});
        const second=await request('requests',{snapshot,cursor:first.nextCursor});
        assert.deepEqual([...first.requests,...second.requests].map(e=>e.requestId).sort(),['a','b']);
        await store.reports.stop();
        await request('requests',{snapshot},409);
        assert.equal((await request('summary')).summary.requestCount,2);
        console.log('PASS hardened plugin -> authenticated UI -> summary, pagination and worker restart');
    } finally { await store?.close(); }
}
