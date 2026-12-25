// Local-only browser regression. Two isolated profiles share one loopback DAV.
'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const { chromium } = require(process.env.PROXYSWITCH_PLAYWRIGHT || 'playwright');
const root = path.resolve(__dirname, '..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'proxyswitch-guards-'));
const extension = path.join(scratch, 'extension');
fs.mkdirSync(extension);
for (const file of ['js', 'html', 'assets', '_locales', 'manifest.json']) fs.cpSync(path.join(root, file), path.join(extension, file), { recursive: true });
const contexts = new Set(), errors = [];
let revision = 1, rejected = 0, writes = 0;
let remote = JSON.stringify({ backupVer: 5, userRules: ['original.example'] });
const tag = () => `"${revision}"`;
const server = http.createServer(async (req, res) => {
  let body = ''; for await (const chunk of req) body += chunk;
  if (req.method === 'MKCOL') return res.writeHead(405).end();
  if (req.url !== '/ProxySwitch/proxyswitch_config.json') return res.writeHead(404).end();
  if (req.method === 'PUT') {
    if (req.headers['if-match'] !== tag()) { rejected++; return res.writeHead(412).end(); }
    remote = body; revision++; writes++;
  }
  res.writeHead(200, { 'Content-Type': 'application/json', ETag: tag() }).end(remote);
});
async function profile(id) {
  const ctx = await chromium.launchPersistentContext(path.join(scratch, id), {
    executablePath: process.env.PROXYSWITCH_CHROMIUM, channel: process.env.PROXYSWITCH_CHROMIUM ? undefined : 'chromium', headless: true,
    args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension, '--no-proxy-server',
      '--disable-background-networking', '--disable-extension-permission-prompt', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
  });
  contexts.add(ctx);
  const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker', { timeout: 15000 });
  const url = 'chrome-extension://' + new URL(worker.url()).hostname + '/html/options.html';
  async function open(section) {
    const page = await ctx.newPage(); page.setDefaultTimeout(8000);
    page.on('pageerror', error => errors.push(error.name));
    await page.goto(url + '#' + section);
    await page.waitForFunction(async () => (await chrome.storage.local.get('serverList')).serverList?.length);
    await page.locator(`[data-target="${section}"]`).click();
    return page;
  }
  const p = await open('sync');
  const set = values => p.evaluate(values => chrome.storage.local.set(values), values);
  const state = keys => p.evaluate(keys => chrome.storage.local.get(keys), keys);
  const send = message => p.evaluate(message => chrome.runtime.sendMessage(message), message);
  async function restore() {
    await p.click('#cloudDownloadBtn'); await p.click('#configurationPreviewConfirm');
    await p.waitForFunction(() => !document.getElementById('cloudDownloadBtn').disabled);
    assert.ok((await state('cloudRestoreUndo')).cloudRestoreUndo.id);
  }
  async function configure() {
    await p.selectOption('#syncProvider', 'webdav');
    await p.fill('#davUrl', `http://127.0.0.1:${server.address().port}/`);
    await p.fill('#davUser', 'fixture'); await p.fill('#davPass', 'local-fixture-only');
    await restore();
    assert.equal(await p.inputValue('#davPass'), '');
    assert.deepEqual((await state('userRules')).userRules, ['original.example']);
  }
  return { p, open, set, state, send, configure, restore, close: async () => { await ctx.close(); contexts.delete(ctx); } };
}
(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const a = await profile('A'), b = await profile('B');
  await a.configure(); await b.configure();
  const old = await a.open('sync');
  await old.click('#cloudUndoBtn'); await old.waitForSelector('#configurationPreview[open]');
  const first = (await a.state('cloudRestoreUndo')).cloudRestoreUndo.id;
  await a.restore(); const latest = (await a.state('cloudRestoreUndo')).cloudRestoreUndo.id;
  assert.notEqual(first, latest);
  await old.click('#configurationPreviewConfirm'); await old.waitForSelector('#cloudOperationStatus[role="alert"]');
  assert.equal((await a.state('cloudRestoreUndo')).cloudRestoreUndo.id, latest);
  console.log('PASS: older tab cannot undo a newer restore');
  await a.set({ userRules: ['alpha.example'], gfwlistUrl: 'https://source.example/path?key=fixture-private' });
  await a.p.click('#cloudUploadBtn'); await a.p.waitForFunction(() => !document.getElementById('cloudUploadBtn').disabled);
  assert.equal(writes, 1); assert.ok(!remote.includes('fixture-private')); assert.ok(!remote.includes('local-fixture-only'));
  await b.set({ userRules: ['beta.example'] }); await b.p.click('#cloudUploadBtn');
  await b.p.waitForSelector('#cloudConflictBox:visible'); assert.equal(rejected, 1); assert.equal(writes, 1);
  assert.deepEqual(JSON.parse(remote).userRules, ['alpha.example']);
  await b.p.click('#overwriteCloudBtn'); await b.p.click('#configurationPreviewCancel'); assert.equal(writes, 1);
  await b.p.click('#overwriteCloudBtn'); await b.p.click('#configurationPreviewConfirm');
  await b.p.waitForFunction(() => !document.getElementById('cloudUploadBtn').disabled);
  assert.equal(writes, 2); assert.deepEqual(JSON.parse(remote).userRules, ['beta.example']);
  console.log('PASS: ETag conflict, cancellation, explicit overwrite, private URL excluded');
  await b.close();
  for (const lang of ['en', 'es', 'ru', 'zh_CN']) {
    await a.set({ appLanguage: lang, gitToken: 'synthetic-local-fixture' }); await a.p.reload();
    await a.p.locator('[data-target="sync"]').click();
    await a.p.waitForFunction(lang => document.documentElement.lang === lang, lang.replace('_', '-'));
    for (const selector of ['#gitToken', '#davPass']) assert.equal(await a.p.inputValue(selector), '');
    assert.ok(!/__(MSG|msg)_/.test(await a.p.locator('body').innerText()));
  }
  console.log('PASS: four locale attributes and blank password fields');
  const p = await a.open('server'); await p.locator('.server-actions .btn-edit').first().click();
  await p.selectOption('#editScheme', 'HTTP'); await p.check('#editAuthEnabled'); await p.check('#editAuthSession');
  await p.fill('#editAuthUser', 'synthetic-session-user'); await p.fill('#editAuthPassword', 'synthetic-session-secret');
  await p.click('#saveServerItemBtn'); await p.waitForSelector('#serverForm', { state: 'hidden' });
  const record = (await a.state('proxyCredentials')).proxyCredentials[0]; assert.match(record.sessionKey, /^proxyLogin:/);
  assert.ok(!JSON.stringify(await a.state(null)).includes('synthetic-session-'));
  assert.equal(await p.evaluate(async key => (await chrome.storage.session.get(key))[key]?.username === 'synthetic-session-user', record.sessionKey), true);
  await a.close();
  const reopened = await profile('A'); const q = await reopened.open('server');
  assert.equal(await q.evaluate(async key => (await chrome.storage.session.get(key))[key] === undefined, record.sessionKey), true);
  await q.locator('.server-actions .btn-edit').first().click();
  assert.ok(await q.isChecked('#editAuthSession')); assert.equal(await q.inputValue('#editAuthUser'), ''); assert.equal(await q.inputValue('#editAuthPassword'), '');
  assert.ok(!JSON.stringify(await reopened.state(null)).includes('synthetic-session-'));
  assert.deepEqual(errors, []); console.log('PASS: session-only login in memory, expired after full Chrome restart');
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  for (const ctx of contexts) await ctx.close();
  server.close();
});
