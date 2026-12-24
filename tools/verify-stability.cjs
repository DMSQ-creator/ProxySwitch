// Real extension UI against a disposable WebDAV and subscription server. No real accounts.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { chromium } = require(process.env.PROXYSWITCH_PLAYWRIGHT || 'playwright');
const root = path.resolve(__dirname, '..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'proxyswitch-stability-'));
const extension = path.join(scratch, 'extension');
fs.mkdirSync(extension);
for (const folder of ['js', 'html', 'assets', '_locales']) fs.cpSync(path.join(root, folder), path.join(extension, folder), { recursive: true });
fs.copyFileSync(path.join(root, 'manifest.json'), path.join(extension, 'manifest.json'));
const original = { backupVer: 5, userRules: ['cloud.example'], activeServerId: 'remote',
  serverList: [{ id: 'remote', name: 'Remote', scheme: 'SOCKS5', host: '127.0.0.1', port: 9000 }] };
let remote = original;
const writes = []; const errors = []; const checks = [];
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', part => { body += part; });
  req.on('end', () => {
    if (req.url === '/a' || req.url === '/b') {
      res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('||' + req.url.slice(1) + '.example^'); return;
    }
    if (req.method === 'MKCOL') { res.writeHead(405); res.end(); return; }
    if (req.url !== '/ProxySwitch/proxyswitch_config.json') { res.writeHead(404); res.end(); return; }
    if (req.method === 'PUT') { remote = JSON.parse(body); writes.push(remote); }
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(remote));
  });
});
let context;
(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  context = await chromium.launchPersistentContext(path.join(scratch, 'profile'), {
    executablePath: process.env.PROXYSWITCH_CHROMIUM,
    channel: process.env.PROXYSWITCH_CHROMIUM ? undefined : 'chromium', headless: true,
    args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension,
      '--disable-background-networking', '--no-proxy-server'],
  });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker', { timeout: 15000 });
  const page = await context.newPage(); page.setDefaultTimeout(10000);
  page.on('pageerror', error => errors.push(error.message));
  const state = keys => page.evaluate(keys => chrome.storage.local.get(keys), keys);
  const send = message => page.evaluate(message => chrome.runtime.sendMessage(message), message);
  const nav = section => page.locator('[data-target="' + section + '"]').click();
  const click = id => page.locator('#' + id).click();
  const waitFor = (key, expected) => page.waitForFunction(async ([key, expected]) =>
    JSON.stringify((await chrome.storage.local.get(key))[key]) === JSON.stringify(expected), [key, expected]);
  await page.goto('chrome-extension://' + new URL(worker.url()).hostname + '/html/options.html#sync');
  await page.waitForFunction(async () => (await chrome.storage.local.get('serverList')).serverList?.length);
  const defaults = await state(['serverList', 'activeServerId']);
  await page.reload(); await nav('sync');
  assert.ok(!(await state('cloudSyncPending')).cloudSyncPending);
  await page.locator('#syncProvider').selectOption('webdav');
  await page.locator('#davUrl').fill(origin + '/'); await page.locator('#davUser').fill('demo'); await page.locator('#davPass').fill('demo');
  await page.locator('#autoSync').check(); await click('cloudDownloadBtn');
  await page.locator('#configurationPreview').waitFor({ state: 'visible' });
  assert.equal((await state('cloudSyncNeedsChoice')).cloudSyncNeedsChoice, true);
  await page.waitForTimeout(10600); // Let the real, unmodified ten-second auto-upload timer fire.
  assert.deepEqual(writes, []); assert.deepEqual(remote, original);
  await click('configurationPreviewConfirm'); await waitFor('activeServerId', 'remote');
  await click('cloudUndoBtn'); await click('configurationPreviewConfirm'); await waitFor('activeServerId', defaults.activeServerId);
  await page.waitForTimeout(10600);
  assert.deepEqual(writes, []); assert.deepEqual(remote, original);
  assert.ok(!(await state('cloudSyncPending')).cloudSyncPending);
  checks.push('clean install → preview → restore → undo: original WebDAV file preserved');
  remote = { backupVer: 5, activeServerId: 'unknown' };
  const invalid = await send({ type: 'MANUAL_SYNC_PREVIEW' });
  assert.equal(invalid.error, 'invalid_backup'); assert.equal((await state('activeServerId')).activeServerId, defaults.activeServerId);
  checks.push('dangling cloud server rejected');
  remote = original;
  await click('cloudDownloadBtn'); await page.locator('#configurationPreview').waitFor({ state: 'visible' });
  await click('configurationPreviewConfirm'); await waitFor('activeServerId', 'remote');
  await page.waitForFunction(() => !document.querySelector('#cloudDownloadBtn').disabled);
  await nav('rules');
  for (const pattern of ['*.example.com', '*?.example.net', 'cdn?*.example.org']) {
    await page.locator('#ruleAddInput').fill(pattern); await click('ruleAddBtn');
    await page.waitForFunction(async p => (await chrome.storage.local.get('userRules')).userRules?.includes(p), pattern);
  }
  const expected = ['cloud.example', '*.example.com', '*?.example.net', 'cdn?*.example.org'];
  assert.deepEqual((await state('userRules')).userRules, expected);
  checks.push('wildcard text survives Chromium URL parsing');
  await page.waitForTimeout(10800);
  assert.equal(writes.length, 1); assert.deepEqual(writes[0].userRules, expected);
  assert.equal(writes[0].davPass, undefined); assert.equal(writes[0].cloudSyncNeedsChoice, undefined);
  checks.push('subsequent edits back up automatically');
  await nav('sync'); await page.locator('#autoSync').uncheck(); await click('saveSyncSettingsBtn'); await waitFor('autoSync', false);
  await nav('gfw');
  for (const key of ['a', 'b']) {
    await page.locator('#gfwUrlInput').fill(origin + '/' + key); await click('saveGfwUrlBtn'); await waitFor('gfwlistUrl', origin + '/' + key);
    await click('updateGfwBtn'); await click('applyGfwPreviewBtn'); await waitFor('gfwDomains', [key + '.example']);
    await page.locator('#gfwUpdatePreview').waitFor({ state: 'hidden' });
  }
  await click('restoreGfwBtn'); assert.equal(await page.locator('#gfwUpdatePreviewSource').textContent(), origin + '/a');
  await click('applyGfwPreviewBtn'); await waitFor('gfwDomains', ['a.example']);
  const restored = await state(['gfwlistUrl', 'gfwPrevious']);
  assert.equal(restored.gfwlistUrl, origin + '/a'); assert.equal(restored.gfwPrevious.url, origin + '/b');
  checks.push('saved source B does not relabel snapshot A');
  const servers = [original.serverList[0], { id: 'second', name: 'Second', scheme: 'HTTP', host: '127.0.0.1', port: 9001 }];
  await page.evaluate(serverList => chrome.storage.local.set({ serverList }), servers);
  assert.equal((await send({ type: 'SET_PROXY_MODE', mode: 'fixed_servers' })).success, true);
  await page.reload(); await nav('server'); await page.locator('.server-select').nth(1).click(); await waitFor('activeServerId', 'second');
  await page.waitForFunction(async () => (await chrome.proxy.settings.get({})).value.rules?.singleProxy?.port === 9001);
  const proxy = await page.evaluate(async () => (await chrome.proxy.settings.get({})).value.rules.singleProxy);
  assert.deepEqual(proxy, { scheme: 'http', host: '127.0.0.1', port: 9001 });
  await page.waitForFunction(() => document.querySelector('#serverOperationStatus').textContent === i18n('msgSwitchServer'));
  checks.push('global server and success message agree with Chrome');
  assert.deepEqual(errors, []); console.log(JSON.stringify({ passed: true, checks }, null, 2));
})().catch(error => { console.error(error); console.error({ checks, errors }); process.exitCode = 1; })
  .finally(async () => { if (context) await context.close(); server.close(); });
