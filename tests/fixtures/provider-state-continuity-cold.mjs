import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const [source, file, increments, stage] = process.argv.slice(2);
const { ProviderPoolManager } = await import(pathToFileURL(path.join(source, 'src/providers/provider-pool-manager.js')));
const type = 'openaiResponses-custom';
const manager = new ProviderPoolManager(JSON.parse(fs.readFileSync(file)), { logLevel: 'error', saveDebounceTime: 100000,
    globalConfig: { PROVIDER_POOLS_FILE_PATH: file } });
await manager.bootstrapRuntimeState?.();
for (let count = 0; count < Number(increments); count++) {
    const config = manager._findProvider(type, 'synthetic').config;
    manager.markProviderRequestSucceeded(type, manager.captureProviderConfig?.(config) || { ...config });
}
await manager.flushPendingSaves({ waitForAck: true });
clearTimeout(manager.saveTimer); clearTimeout(manager.stateEventTimer);
const config = JSON.parse(fs.readFileSync(file))[type][0];
console.log(JSON.stringify({ stage, usageCount: config.usageCount, generation: config._runtimeState?.generation || null,
    scope: config._runtimeState?.stateScope || null, checkpoint: config._runtimeState || null }));
