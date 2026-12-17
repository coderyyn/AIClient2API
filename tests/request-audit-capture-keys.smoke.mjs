// Mock-only browser check: the capture form must get its business Keys on every way into #capture, including late and failed responses.
// node tests/request-audit-capture-keys.smoke.mjs   (PLAYWRIGHT_MODULE / CHROMIUM_EXECUTABLE optional)
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');

const hash = 'sha256:1234567890abcdef', removedHash = 'sha256:fedcba0987654321';
const keys = [{ name: '关键词 · 测试', maskedKey: 'synthetic-ke...8708', keyRef: hash, enabled: true }];
const endedSession = { sessionId: 'round-1', enabled: false, keyHashes: [hash, removedHash], durationMinutes: 30, startedAt: 1, endedAt: 2, counts: {} };
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_EXECUTABLE });
const base = 'http://audit.test/request-audit.html';
const failures = [];

async function scenario(name, run) {
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  const errors = [], calls = [];
  // keyReply: 'ok' | 'fail' | a promise that holds the response until it resolves
  const mock = { keyReply: 'ok', session: { enabled: false } };
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => localStorage.setItem('authToken', 'mock-only'));
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    const send = (data, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ success: status === 200, data, error: { message: '模拟加载失败' } }) });
    if (url.hostname !== 'audit.test') return route.fulfill({ status: 200, body: '' });
    if (url.pathname.startsWith('/api/')) {
      calls.push(url.pathname);
      if (url.pathname === '/api/potluck/key-options') {
        const reply = mock.keyReply;
        if (reply === 'fail') return send(null, 500);
        await reply;
        return send({ keys });
      }
      if (url.pathname === '/api/request-audit/capture-session') return send(mock.session);
      if (url.pathname === '/api/request-audit/summary') return send({
        snapshot: 'capture-key-snapshot', summary: { requestCount: 0 },
        dashboard: { since: url.searchParams.get('since'), until: url.searchParams.get('until'), points: [] }
      });
      return send({ requests: [], total: 0, summary: {} });
    }
    try {
      const file = path.resolve('static', decodeURIComponent(url.pathname.slice(1)));
      assert.ok(file.startsWith(path.resolve('static') + path.sep));
      return route.fulfill({ body: await readFile(file), contentType: file.endsWith('.html') ? 'text/html' : file.endsWith('.css') ? 'text/css' : 'text/javascript' });
    } catch { return route.fulfill({ status: 404, body: '' }); }
  });
  const ui = {
    page, mock, calls,
    holdKeys() { let release; mock.keyReply = new Promise(resolve => { release = resolve; }); return release; },
    open: () => page.locator('#newCapture').click(),
    choices: () => page.locator('#captureChoices').innerText(),
    async pickable() {
      await page.locator('#captureSearch').fill('8708');
      await page.locator(`[data-add-hash="${hash}"]`).click();
      assert.equal(await page.locator(`[data-remove-hash="${hash}"]`).count(), 1);
      assert.equal(await page.locator('#saveRawCapture').isEnabled(), true);
    }
  };
  try { await run(ui); assert.deepEqual(errors, []); console.log(`PASS ${name}`); }
  catch (error) { failures.push(name); console.log(`FAIL ${name}: ${error.message.split('\n')[0]}`); }
  finally { await page.close(); }
}

try {
  await scenario('direct entry and refresh offer the Key without querying the hidden audit list', async ({ page, calls, open, pickable }) => {
    await page.goto(`${base}#capture`);
    await open(); await pickable();
    await page.reload();
    await open(); await pickable();
    assert.equal(new URL(page.url()).hash, '#capture');
    assert.deepEqual(calls.filter(call => /\/(requests|summary|dashboard)$/.test(call)), []);
  });
  await scenario('switching audit → capture → audit → capture keeps the Key', async ({ page, open, pickable }) => {
    await page.goto(base);
    await page.locator('#openTools').click();
    await open(); await pickable();
    await page.keyboard.press('Escape');
    await page.locator('#openAudit').click();
    await page.locator('#openTools').click();
    await open(); await pickable();
  });
  await scenario('capture entry still fills the shared audit Key filter after switching', async ({ page }) => {
    await page.goto(`${base}?keyHash=${hash}#capture`);
    const listed = page.waitForRequest(request => new URL(request.url()).pathname === '/api/request-audit/requests');
    await page.locator('#openAudit').click();
    const params = new URL((await listed).url()).searchParams;
    assert.equal(params.get('keyHash'), hash);
    assert.equal(params.get('snapshot'), 'capture-key-snapshot');
    await page.waitForFunction(value => document.querySelector(`#keyChoices option[value="${value}"]`), hash);
  });
  for (const entry of ['direct', 'switch']) {
    await scenario(`late Keys (${entry}) reach an already open form with its typed search and preset selection`, async ({ page, mock, holdKeys, open, choices }) => {
      mock.session = endedSession;
      const release = holdKeys();
      await page.goto(entry === 'direct' ? `${base}#capture` : base);
      if (entry === 'switch') await page.locator('#openTools').click();
      await page.getByText('按相同设置新建').waitFor();
      await open();
      assert.match(await choices(), /正在读取/);
      assert.equal(await page.locator('#saveRawCapture').isDisabled(), true);
      await page.locator('#captureSearch').fill('8708');
      release();
      await page.locator(`[data-remove-hash="${hash}"]`).waitFor();
      assert.equal(await page.locator('[data-remove-hash]').count(), 1, 'a Key that no longer exists must not be preselected');
      assert.equal(await page.locator('#captureSearch').inputValue(), '8708');
      assert.equal(await page.locator('#saveRawCapture').isEnabled(), true);
      assert.match(await page.locator('#captureSession').innerText(), /关键词 · 测试/);
    });
  }
  await scenario('failed Keys say so in the open form and are retried when it is reopened', async ({ page, mock, open, pickable }) => {
    mock.session = endedSession;
    mock.keyReply = 'fail';
    const failed = () => page.waitForFunction(() => document.getElementById('captureChoices').textContent.includes('读取失败'));
    await page.goto(`${base}#capture`);
    await failed();
    await open(); await failed();
    assert.equal(await page.locator('#saveRawCapture').isDisabled(), true);
    await page.keyboard.press('Escape');
    mock.keyReply = 'ok';
    await open();
    await page.locator(`[data-remove-hash="${hash}"]`).waitFor();
    await page.locator(`[data-remove-hash="${hash}"]`).click();
    await pickable();
  });
} finally { await browser.close(); }
assert.deepEqual(failures, []);
