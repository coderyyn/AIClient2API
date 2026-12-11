import assert from 'node:assert/strict';
import { syncBuiltinESMExports } from 'node:module';
await import('../../src/core/security-hardening.js');
syncBuiltinESMExports();
const { getOfficialKeyTodaySummary } = await import('../../src/plugins/request-audit/api-routes.js');
const result = await getOfficialKeyTodaySummary({ _gptRequestStore: { dbPath: process.argv[2] } }, Number(process.argv[3]));
assert.equal(result.available, true);
assert.equal(result.requestCount, 1);
process.stdout.write('core-owned-readonly-worker-ok\n');
