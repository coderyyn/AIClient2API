// Standalone page retirement contract; mock-free and no network requests.
// Existing backend task/history coverage remains in gpt-diagnostics*.test.js.
import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
const asset = relative => new URL(`../static/${relative}`, import.meta.url);
for (const relative of ['gpt-diagnostics.html', 'app/gpt-diagnostics.css', 'app/gpt-diagnostics.js']) {
    await assert.rejects(access(asset(relative)), { code: 'ENOENT' });
}
const audit = await readFile(asset('request-audit.html'), 'utf8');
assert.doesNotMatch(audit, /href=["'][^"']*gpt-diagnostics/);
const usage = await readFile(asset('app/usage-manager.js'), 'utf8');
assert.match(usage, /import.*mountNativeQuality.*native-quality-monitor/);
await access(asset('app/native-quality-monitor.js'));
console.log('PASS standalone page/assets removed; audit entry removed; original usage quality integration retained');
