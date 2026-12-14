import path from 'node:path';
import { NativeQualityStore } from '../../src/services/native-quality-store.js';
import { qualityOperator } from '../../src/services/native-quality-operator.js';

const [action, ...args] = process.argv.slice(2);
const option = name => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
let store;
try {
    if (!process.env.NATIVE_QUALITY_MONITOR_STORE || !path.isAbsolute(process.env.NATIVE_QUALITY_MONITOR_STORE)) throw new Error();
    store = new NativeQualityStore(process.env.NATIVE_QUALITY_MONITOR_STORE);
    console.log(JSON.stringify(qualityOperator(store, action, { target: option('--target'), release: option('--release'), legacyQuiesced: args.includes('--legacy-quiesced') })));
} catch (error) {
    console.error(JSON.stringify({ error: /^[A-Z_]+$/.test(error.code || '') ? error.code : 'OPERATOR_UNAVAILABLE' }));
    process.exitCode = 1;
} finally { store?.close(); }
