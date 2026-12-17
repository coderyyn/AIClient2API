// Mock-only browser check: a #dashboard link must keep the trend window and the dashboard-only unknown Key after a refresh.
// node tests/request-audit-dashboard-refresh.smoke.mjs   (PLAYWRIGHT_MODULE / CHROMIUM_EXECUTABLE optional)
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');

const hash = 'sha256:1234567890abcdef';
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_EXECUTABLE });
const page = await browser.newPage();
const errors = [];
page.on('pageerror', error => errors.push(error.message));
await page.addInitScript(() => localStorage.setItem('authToken', 'mock-only'));
await page.route('**/*', async route => {
  const url = new URL(route.request().url());
  if (url.hostname !== 'audit.test') return route.fulfill({ status: 200, body: '' });
  if (url.pathname.startsWith('/api/')) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: { keys: [], requests: [], summary: {}, snapshot:'mock-snapshot', dashboard:{points:[],summary:{},options:{},since:url.searchParams.get('since'),until:url.searchParams.get('until')}, meta:{complete:true} } }) });
  try {
    const relative = url.pathname === '/' ? 'request-audit.html' : decodeURIComponent(url.pathname.slice(1));
    const file = path.resolve('static', relative);
    assert.ok(file.startsWith(path.resolve('static') + path.sep));
    return route.fulfill({ body: await readFile(file), contentType: relative.endsWith('.html') ? 'text/html' : relative.endsWith('.css') ? 'text/css' : 'text/javascript' });
  } catch { return route.fulfill({ status: 404, body: '' }); }
});
const dashState = () => page.evaluate(() => ({ minutes: document.querySelector('.preset-btn.active')?.dataset.rangeMinutes, key: document.getElementById('keySelect').value || document.getElementById('keyInput').value }));
const settled = () => page.waitForFunction(() => document.querySelector('.request-card').getAttribute('aria-busy') === 'false');
try {
  for (const [search, minutes, key] of [[`?keyHash=${hash}`, '20', hash], ['?keyHash=unknown&minutes=60', '60', 'unknown']]) {
    await page.goto(`http://audit.test/request-audit.html${search}#dashboard`);
    await settled();
    assert.deepEqual(await dashState(), { minutes, key }, `first load ${search}`);
    await page.reload();
    await settled();
    assert.deepEqual(await dashState(), { minutes, key }, `refresh ${search}`);
    assert.equal(new URL(page.url()).searchParams.get('keyHash'), key);
    console.log(`PASS ${search}`);
  }
  await page.locator('#resetFilters').click();
  await settled();
  assert.equal((await dashState()).key,'');
  assert.equal(new URL(page.url()).searchParams.has('dashKey'), false);
  console.log('PASS reset clears the unknown Key');
  assert.deepEqual(errors, []);
} finally { await browser.close(); }
