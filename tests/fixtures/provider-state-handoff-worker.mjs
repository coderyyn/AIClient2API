import fs from 'node:fs';
import { admitProviderFile } from '../../src/runtime/provider-runtime-admission.js';
import { tryHoldProviders, endProviderHold } from '../../src/runtime/provider-transition.js';
import http from 'node:http';
import { ProviderPoolManager } from '../../src/providers/provider-pool-manager.js';
import { handleUpdateProvider } from '../../src/ui-modules/provider-api.js';
import { runtimeSnapshot } from '../../src/runtime/provider-runtime-state.js';

let manager, server;
const captures = new Map();
const send = message => process.connected && process.send(message);
process.on('message', async message => {
    try {
        if (message.type === 'provider_state') { manager.applyRemoteProviderState(message.event); return; }
        if (message.type === 'provider_config_sync') {
            const result = manager.applyProviderConfigSync(message);
            send({ type: 'provider_config_sync_ack', revision: result.revision }); return;
        }
        let result;
        if (message.command === 'init') {
            const config = { PROVIDER_POOLS_FILE_PATH: message.file };
            if (message.protectedMode) process.env.RUNTIME_MULTI_WORKER_ENABLED = 'true';
            const prepared = message.protectedMode
                ? await admitProviderFile({ file: message.file, role: process.env.RUNTIME_WORKER_ROLE })
                : { pools: JSON.parse(fs.readFileSync(message.file, 'utf8')) };
            manager = new ProviderPoolManager(prepared.pools, {
                runtimeAdmission: prepared.proof, globalConfig: config, persistenceEnabled: process.env.RUNTIME_WORKER_ROLE === 'control',
                saveDebounceTime: 100000, logLevel: 'error',
                stateEventSink: event => send({ type: 'provider_state', event }),
                configEventSink: event => send(event)
            });
            await manager.bootstrapRuntimeState();
            if (process.env.RUNTIME_WORKER_ROLE === 'control') {
                server = http.createServer((req, res) => {
                    const parts = req.url.split('/');
                    if (req.method !== 'PUT' || parts[1] !== 'synthetic') { res.writeHead(404); res.end(); return; }
                    handleUpdateProvider(req, res, config, manager, parts[2], parts[3]);
                });
                await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
            }
            result = { port: server?.address().port || null, source: manager.runtimeSource, revision: manager.providerConfigRevision };
        } else if (message.command === 'hold') {
            manager.coordination = { instance: manager.runtimeSource, ready: true, recovering: false, activeLeases: new Map() };
            result = tryHoldProviders(manager, { id: 'archive-test', providerType: message.providerType, uuids: [message.uuid] });
        } else if (message.command === 'release-hold') {
            endProviderHold(manager, 'archive-test');
            result = true;
        } else if (message.command === 'filter') {
            const rows = await manager._getHealthyProvidersForType(message.providerType, null, { allowedProviderUuids: [message.uuid] });
            result = { uuids: rows.map(p => p.uuid), pending: manager.getProviderStateBacklog().pending };
        } else if (message.command === 'archive-held') {
            const pools = JSON.parse(fs.readFileSync(message.file));
            const row = pools[message.providerType].find(p => p.uuid === message.uuid);
            Object.assign(row, { isArchived: true, isDisabled: true });
            const options = { providerType: message.providerType, action: 'archive', changedUuids: [row.uuid] };
            manager.mergeProviderPoolsForWrite(pools, options);
            fs.writeFileSync(message.file, JSON.stringify(pools));
            result = manager.publishProviderConfig(message.providerType, pools[message.providerType], options).applied;
        } else if (message.command === 'capture-health') {
            captures.set(message.key, manager.captureProviderConfig(manager._findProvider(message.providerType, message.uuid).config));
            result = true;
        } else if (message.command === 'complete-health') {
            const captured = captures.get(message.key);
            if (!captured) throw new Error('missing synthetic operation capture');
            if (message.failure) manager.markProviderUnhealthyWithRecoveryTime(message.providerType, captured, 'synthetic concurrent failure', new Date('2027-01-01T00:00:00Z'));
            else manager.markProviderRequestSucceeded(message.providerType, captured);
            result = [...manager.pendingStateEvents.values()].flatMap(entries => [...entries.values()]);
        } else if (message.command === 'business') {
            const captured = manager.captureProviderConfig(manager._findProvider(message.providerType, message.uuid).config);
            for (let index = 0; index < (message.count || 1); index++) manager.markProviderRequestSucceeded(message.providerType, captured);
            if (message.cooldown) manager.markProviderUnhealthyWithRecoveryTime(message.providerType, captured, 'synthetic cooldown', new Date('2027-01-01T00:00:00Z'));
            result = [...manager.pendingStateEvents.values()].flatMap(entries => [...entries.values()]);
        } else if (message.command === 'apply') {
            result = manager.applyRemoteProviderState(message.event);
        } else if (message.command === 'finish') {
            await manager.flushPendingSaves({ waitForAck: true }); result = manager.getProviderStateBacklog();
        } else if (message.command === 'flush') {
            await manager.flushPendingSaves(); result = manager.getProviderStateBacklog();
        } else if (message.command === 'snapshot') {
            result = { revision: manager.providerConfigRevision, backlog: manager.getProviderStateBacklog(),
                pools: Object.fromEntries(Object.entries(manager.providerStatus).map(([type, providers]) => [type, providers.map(item => ({
                    uuid: item.uuid, customName: item.config.customName, providerWeight: item.config.providerWeight,
                    ...runtimeSnapshot(item.config), _runtimeState: item.config._runtimeState
                }))])) };
        } else if (message.command === 'barrier') result = true;
        else if (message.command === 'stop') {
            clearTimeout(manager?.saveTimer); clearTimeout(manager?.stateEventTimer);
            if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
            send({ id: message.id, result: true }); process.disconnect(); return;
        }
        send({ id: message.id, result });
    } catch (error) { send({ id: message.id, error: { message: error.message, code: error.code, stack: error.stack } }); }
});
