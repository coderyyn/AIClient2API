import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { validateTarget, parseInfo, probe, PURPOSE } from '../scripts/ops/redis-aof-probe.mjs';

const owner = '12345678-1234-1234-1234-123456789abc';
const name = `d-luna-${owner}-persistent`;
const fixture = () => ({ Name: `/${name}`, Image: 'sha256:fixture', State: { Running: true },
    Config: { Labels: { 'com.aiclient.d-luna.owner': owner, 'com.aiclient.d-luna.purpose': PURPOSE } },
    HostConfig: { RestartPolicy: { Name: 'no' } }, NetworkSettings: { Ports: { '6379/tcp': [{ HostIp: '127.0.0.1', HostPort: '54321' }] } },
    Mounts: [{ Type: 'bind', Destination: '/data', Source: path.join(os.tmpdir(), `d-luna-${owner}`, 'persistent') }] });

test('drill target requires exact owner, local image, loopback and dedicated data directory', () => {
    assert.equal(validateTarget(fixture(), owner, name, 'sha256:fixture').port, 54321);
    for (const change of [
        info => { info.Config.Labels = {}; },
        info => { info.Image = 'other'; },
        info => { info.NetworkSettings.Ports['6379/tcp'][0].HostIp = '0.0.0.0'; },
        info => { info.Mounts[0].Source = path.join(os.tmpdir(), 'existing-data'); },
        info => { info.Mounts[0].Type = 'volume'; },
        info => { info.HostConfig.RestartPolicy.Name = 'unless-stopped'; },
        info => { info.State.Running = false; }
    ]) {
        const info = fixture(); change(info);
        assert.throws(() => validateTarget(info, owner, name, 'sha256:fixture'));
    }
    assert.throws(() => validateTarget(fixture(), owner, 'redis', 'sha256:fixture'));
});

test('Redis INFO parser preserves exact persistence status values', () => {
    assert.deepEqual(parseInfo('# Persistence\r\naof_enabled:1\r\naof_last_write_status:ok\r\n'), { aof_enabled: '1', aof_last_write_status: 'ok' });
});

// Lifecycle is kept in explicit external Docker calls. No configured Redis is
// discovered. See runbook for seed -> stop/start -> loss/recovery checkpoints.
const real = Boolean(process.env.D_LUNA_DRILL_OWNER && process.env.D_LUNA_DRILL_CONTAINER && process.env.D_LUNA_DRILL_MODE);
test('real Redis business recovery checkpoint (explicit dedicated container only)', { skip: !real }, async () => {
    const result = await probe(process.env.D_LUNA_DRILL_MODE, process.env.D_LUNA_DRILL_OWNER, process.env.D_LUNA_DRILL_CONTAINER);
    assert.equal(result.owner, process.env.D_LUNA_DRILL_OWNER);
});
