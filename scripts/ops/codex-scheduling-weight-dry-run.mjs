import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {migrateSchedulingKeys} from '../../src/plugins/api-potluck/scheduling-policy.js';

const args=process.argv.slice(2);
if(args.length && (args.length!==2 || args[0]!=='--file')) throw new Error('Usage: node scripts/ops/codex-scheduling-weight-dry-run.mjs [--file <path>]');
const file=path.resolve(args[1]||'configs/api-potluck-keys.json');
const store=JSON.parse(await readFile(file,'utf8'));
const changes=migrateSchedulingKeys(store);
console.log(JSON.stringify({dryRun:true,totalKeys:Object.keys(store.keys||{}).length,migrating:changes.length,
    resetWait:changes.filter(c=>c.resetWait).length,resetConcurrency:changes.filter(c=>c.resetConcurrency).length,
    keys:changes},null,2));
