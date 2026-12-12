import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { usageProjectionDigest as digest, usageCounterBaseline, prepareUsageProjectionManifest,
    assertUsageProjectionCompatibility, readUsageProjectionCompatibility, markUsageProjectionExported, USAGE_COUNTER_FIELDS,
    inspectUsageProjectionExport } from '../../src/runtime/usage-projection-migration.js';

const fail = message => { throw new Error(`Rollback export refused: ${message}`); };
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
function syncDirectory(dir) {
    const fd = fs.openSync(dir, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function atomic(file, value) {
    const tmp = `${file}.export-${randomBytes(24).toString('hex')}.tmp`;
    // Exclusive creation never adopts a pre-existing sibling, link or inode.
    let fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT
        | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    let renamed = false;
    try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600) fail('unsafe export temporary file');
        fs.writeFileSync(fd, JSON.stringify(value)); fs.fsyncSync(fd);
        fs.closeSync(fd); fd = null;
        fs.renameSync(tmp, file); renamed = true;
        syncDirectory(path.dirname(file));
    } finally {
        // Only this invocation's exclusively created file is eligible for cleanup.
        if (fd !== null) fs.closeSync(fd);
        if (!renamed) fs.unlinkSync(tmp);
    }
}
function schema(db) {
    return db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all();
}
const expected = {
    potluck_usage_counters: 'key_ref,counters_json,revision',
    potluck_counter_baselines: 'key_ref,producer_epoch,revision,origin,baseline_hash',
    potluck_usage_history: 'key_ref,usage_date,day_json,updated_at',
    potluck_usage_totals: 'key_ref,total_models_json,updated_at',
    potluck_usage_model_totals: 'key_ref,model_name,usage_json,updated_at',
    model_usage_state: 'singleton,state_json,updated_at',
    model_usage_meta: 'singleton,updated_at_value,summary_json',
    model_usage_providers: 'provider_name,state_json', model_usage_accounts: 'account_key,state_json',
    model_usage_daily: 'usage_date,state_json', model_usage_account_events: 'account_key,events_json',
    model_usage_account_event_rows: 'account_key,event_id,event_timestamp,total_tokens',
    model_usage_write_metrics: 'singleton,event_writes,event_bytes,full_state_writes,full_state_bytes',
    usage_projection_compat: 'singleton,mode,producer_epoch,manifest_json,manifest_hash,legacy_write_revision,exported_manifest_hash,exported_schema_hash'
};
function validateSchema(db) {
    if (db.pragma('user_version', {simple:true}) !== 0) fail('unsupported schema version');
    for (const [table, columns] of Object.entries(expected)) {
        if (db.prepare(`PRAGMA table_info(${table})`).all().map(r=>r.name).join(',') !== columns) fail(`unsupported schema: ${table}`);
    }
}
function drained(db) {
    for (const [table, condition] of [['runtime_usage_events','projected_at IS NULL'],
        ['runtime_usage_projections',"status!='completed'"]]) {
        if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)) fail(`missing ledger ${table}`);
        if (db.prepare(`SELECT 1 FROM ${table} WHERE ${condition} LIMIT 1`).get()) fail('durable pending');
    }
}
const ref = key => `sha256:${createHash('sha256').update(key).digest('hex').slice(0,16)}`;
export function rollbackSnapshot(db, keysFile) {
    validateSchema(db); drained(db);
    const input = read(keysFile);
    if (!input.keys || Array.isArray(input.keys)) fail('invalid keys file');
    const revisions = {};
    const keys = {};
    for (const [key, config] of Object.entries(input.keys)) {
        const id = ref(key);
        const row = db.prepare('SELECT counters_json,revision FROM potluck_usage_counters WHERE key_ref=?').get(id);
        // No guessing zero or using possibly stale JSON when a key lacks a durable baseline.
        if (!row) fail('key lacks durable counters; explicit migration required');
        const counters = JSON.parse(row.counters_json);
        const clean = Object.values(usageCounterBaseline({synthetic:counters}))[0];
        if (Object.keys(clean).length !== Object.keys(counters).length) fail('unknown counter fields');
        const history = Object.fromEntries(db.prepare('SELECT usage_date,day_json FROM potluck_usage_history WHERE key_ref=? ORDER BY usage_date').all(id).map(r=>[r.usage_date,JSON.parse(r.day_json)]));
        const models = db.prepare('SELECT model_name,usage_json FROM potluck_usage_model_totals WHERE key_ref=? ORDER BY model_name').all(id);
        const totals = models.length ? Object.fromEntries(models.map(r=>[r.model_name,JSON.parse(r.usage_json)]))
            : JSON.parse(db.prepare('SELECT total_models_json FROM potluck_usage_totals WHERE key_ref=?').get(id)?.total_models_json || '{}');
        // Config stays in the permission-protected local output, never in the manifest.
        const metadata=Object.fromEntries(Object.entries(config).filter(([name])=>!USAGE_COUNTER_FIELDS.includes(name)));
        keys[key] = {...metadata, ...clean, usageHistory:history, totalModels:totals}; revisions[id] = row.revision;
    }
    const meta = db.prepare('SELECT updated_at_value,summary_json FROM model_usage_meta WHERE singleton=1').get();
    if (!meta) fail('modelstats committed meta missing');
    const objects = (table, column) => Object.fromEntries(db.prepare(`SELECT ${column},state_json FROM ${table} ORDER BY ${column}`).all().map(r=>[r[column],JSON.parse(r.state_json)]));
    const accountUsageEvents = {};
    for (const row of db.prepare('SELECT account_key,event_timestamp,total_tokens FROM model_usage_account_event_rows ORDER BY account_key,event_timestamp,event_id').all()) {
        (accountUsageEvents[row.account_key] ||= []).push({timestamp:row.event_timestamp,totalTokens:row.total_tokens});
    }
    // Full-state persistence creates snapshot:* rows for old events. If those
    // rows are absent, there is insufficient evidence to reconstruct their union.
    for (const row of db.prepare('SELECT account_key,events_json FROM model_usage_account_events').all()) {
        const legacy = JSON.parse(row.events_json);
        const snapshots = db.prepare("SELECT event_timestamp,total_tokens FROM model_usage_account_event_rows WHERE account_key=? AND event_id LIKE 'snapshot:%' ORDER BY event_id").all(row.account_key);
        const normalize = list => list.map(e=>JSON.stringify([e.timestamp,e.totalTokens])).sort();
        if (digest(normalize(legacy)) !== digest(normalize(snapshots.map(e=>({timestamp:e.event_timestamp,totalTokens:e.total_tokens}))))) fail('account event baseline cannot be proven');
    }
    const model = {updatedAt:meta.updated_at_value,summary:JSON.parse(meta.summary_json),
        providers:objects('model_usage_providers','provider_name'), accounts:objects('model_usage_accounts','account_key'),
        daily:objects('model_usage_daily','usage_date'), accountUsageEvents};
    const result = {keys:{...input,keys},model};
    return {...result, revisions:{potluck:revisions,model:db.prepare('SELECT event_writes,full_state_writes FROM model_usage_write_metrics WHERE singleton=1').get()},
        sourceHash:digest(result)};
}
function verifyFiles(options, manifest) {
    for (const key of ['keys','model']) if (digest(read(options[key])) !== manifest.outputHashes[key]) fail(`${key} output hash differs`);
}
function saveIntent(file, body) { atomic(file,{body,hash:digest(body)}); }
function loadIntent(file) { const v=read(file); if (v.hash!==digest(v.body)) fail('intent digest'); return v.body; }

export function rollbackDrainEvidence(input, compat, sourceHash, authority = {}) {
    const evidence = prepareUsageProjectionManifest(input, authority);
    const migration = JSON.parse(compat.manifest_json);
    if (migration.version === 2 && (evidence.version !== 2
        || digest(evidence.sourceApproval.approvedSources) !== digest(migration.sourceApproval.approvedSources))) {
        fail('scoped migration requires unchanged quarantine in scoped export evidence');
    }
    if (evidence.producerEpoch !== compat.producer_epoch || evidence.baselineHash !== sourceHash) fail('evidence differs from final SQL snapshot');
    return evidence;
}

/** Linux offline-only; external drain attestations must be independently collected. */
export async function exportRollback(options, { afterPhase = () => {} } = {}) {
    if (process.platform !== 'linux') fail('run in Linux with verified private filesystem permissions');
    for (const key of ['db','keys','model','state']) {
        if (!options[key] || !path.isAbsolute(options[key])) fail(`explicit absolute --${key} required`);
    }
    if (new Set(Object.values(options).filter(v=>typeof v==='string').map(v=>path.resolve(v))).size !== Object.values(options).filter(v=>typeof v==='string').length) fail('paths overlap');
    fs.mkdirSync(options.state,{recursive:true,mode:0o700});
    if ((fs.statSync(options.state).mode & 0o077) !== 0) fail('state directory must be private (0700)');
    const intentFile=path.join(options.state,'intent.json');
    const db = new Database(options.db,{fileMustExist:true}); db.pragma('busy_timeout=0'); db.pragma('synchronous=FULL');
    try {
        let intent=fs.existsSync(intentFile)?loadIntent(intentFile):null;
        if (intent && digest(intent.paths)!==digest(options)) fail('intent paths differ');
        const compat=readUsageProjectionCompatibility(db);
        if (compat?.mode==='exported') {
            if (!intent || compat.exported_manifest_hash!==digest(intent.manifest) || !inspectUsageProjectionExport(db).schemaIntact || compat.legacy_write_revision!==0) fail('export changed; explicit migration required');
            verifyFiles(options,intent.manifest);
            if (intent.phase!=='complete') { intent.phase='complete'; saveIntent(intentFile,intent); }
            return {complete:true,manifestHash:digest(intent.manifest),producerEpoch:compat.producer_epoch,requiresExplicitImport:true};
        }
        assertUsageProjectionCompatibility(db,compat?.producer_epoch);
        const snapshot=db.transaction(()=>rollbackSnapshot(db,options.keys))();
        if (!intent) {
            if (!options.evidence) fail('drain evidence required');
            const evidence=rollbackDrainEvidence(read(options.evidence), compat, snapshot.sourceHash, options.approval && options.approvalhash
                ? { approval: read(options.approval), approvalHash: options.approvalhash } : {});
            const manifest={version:1,kind:'usage-rollback-export',producerEpoch:compat.producer_epoch,
                sourceHash:snapshot.sourceHash,revisions:snapshot.revisions,schemaHash:digest(schema(db)),evidenceHash:digest(evidence),
                outputHashes:{keys:digest(snapshot.keys),model:digest(snapshot.model)},
                ...(evidence.version === 2 ? { migrationManifestHash: compat.manifest_hash, drainEvidence: evidence } : {})};
            intent={version:1,phase:'planned',paths:options,manifest};
            fs.writeFileSync(intentFile,JSON.stringify({body:intent,hash:digest(intent)}),{flag:'wx',mode:0o600});
            const fd=fs.openSync(intentFile,'r');try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}syncDirectory(options.state);
        }
        const manifest=intent.manifest;
        if (snapshot.sourceHash!==manifest.sourceHash || digest(snapshot.revisions)!==digest(manifest.revisions) || digest(schema(db))!==manifest.schemaHash) fail('source/revision/schema changed since intent');
        if (intent.phase==='planned') {
            // Backup API includes WAL; never copy the live .sqlite file alone.
            await db.backup(path.join(options.state,'before.sqlite'));
            for (const key of ['keys','model']) if (fs.existsSync(options[key])) {
                const target=path.join(options.state,`before-${key}.json`);
                fs.copyFileSync(options[key],target); fs.chmodSync(target,0o600);
                const fd=fs.openSync(target,'r');try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
            }
            syncDirectory(options.state);intent.phase='backed-up';saveIntent(intentFile,intent);afterPhase(intent.phase);
        }
        db.transaction(()=>{
            const final=rollbackSnapshot(db,options.keys);
            if (final.sourceHash!==manifest.sourceHash || digest(final.revisions)!==digest(manifest.revisions) || digest(schema(db))!==manifest.schemaHash) fail('final snapshot changed');
            atomic(options.keys,final.keys);atomic(options.model,final.model);
            verifyFiles(options,manifest);intent.phase='json-written';saveIntent(intentFile,intent);afterPhase(intent.phase);
            const totals=db.prepare('INSERT INTO potluck_usage_totals(key_ref,total_models_json) VALUES (?,?) ON CONFLICT(key_ref) DO UPDATE SET total_models_json=excluded.total_models_json');
            for(const [key,value] of Object.entries(final.keys.keys))totals.run(ref(key),JSON.stringify(value.totalModels));
            db.prepare('INSERT INTO model_usage_state(singleton,state_json) VALUES(1,?) ON CONFLICT(singleton) DO UPDATE SET state_json=excluded.state_json').run(JSON.stringify(final.model));
            // Legacy SQL consumers must see the same event history as exported JSON.
            const events=db.prepare('INSERT INTO model_usage_account_events(account_key,events_json) VALUES (?,?) ON CONFLICT(account_key) DO UPDATE SET events_json=excluded.events_json');
            for(const [key,value] of Object.entries(final.model.accountUsageEvents))events.run(key,JSON.stringify(value));
            for(const [key,value] of Object.entries(final.keys.keys)) {
                if(digest(JSON.parse(db.prepare('SELECT total_models_json FROM potluck_usage_totals WHERE key_ref=?').get(ref(key)).total_models_json))!==digest(value.totalModels))fail('SQL totals mismatch');
            }
            if(digest(JSON.parse(db.prepare('SELECT state_json FROM model_usage_state WHERE singleton=1').get().state_json))!==manifest.outputHashes.model)fail('SQL model state mismatch');
            markUsageProjectionExported(db,{producerEpoch:compat.producer_epoch,manifestHash:digest(manifest)});
            afterPhase('before-commit');
        }).immediate();
        afterPhase('sql-committed');verifyFiles(options,manifest);
        intent.phase='complete';saveIntent(intentFile,intent);
        return {complete:true,manifestHash:digest(manifest),producerEpoch:compat.producer_epoch,requiresExplicitImport:true};
    } finally { db.close(); }
}
if (process.argv[1] && import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href) {
    try {
        const [command,...args]=process.argv.slice(2);const options={};
        for(let i=0;i<args.length;i+=2){if(!/^--(db|keys|model|state|evidence|approval|approvalhash)$/.test(args[i])||!args[i+1]||options[args[i].slice(2)])fail('arguments');options[args[i].slice(2)]=args[i]==='--approvalhash'?args[i+1]:path.resolve(args[i+1]);}
        if(command==='baseline') {
            if(!options.db||!options.keys)fail('--db and --keys required');
            const db=new Database(options.db,{readonly:true,fileMustExist:true});
            try {
                const compat=readUsageProjectionCompatibility(db);assertUsageProjectionCompatibility(db,compat?.producer_epoch);
                const snapshot=db.transaction(()=>rollbackSnapshot(db,options.keys))();
                console.log(JSON.stringify({baselineHash:snapshot.sourceHash,producerEpoch:compat.producer_epoch,revisions:snapshot.revisions}));
            }finally{db.close();}
        }else {
        if(command!=='export')fail('Usage: baseline|export --db DB --keys JSON [--model JSON --state PRIVATE_DIR --evidence JSON]');
        console.log(JSON.stringify(await exportRollback(options)));
        }
    }catch(error){console.error(`${error.code||error.name}: ${error.message}`);process.exitCode=1;}
}
