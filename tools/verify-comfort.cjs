// End-to-end checks for first use, rule navigation, refresh verification and
// fallback policy. Disposable extension/profile; fixture traffic stays local.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const assert = require('node:assert/strict');
const { chromium } = require(process.env.PROXYSWITCH_PLAYWRIGHT || 'playwright');
const root = path.resolve(__dirname, '..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'proxyswitch-comfort-'));
const extension = path.join(scratch, 'extension');
fs.mkdirSync(extension);
for (const folder of ['js', 'html', 'assets', '_locales']) fs.cpSync(path.join(root, folder), path.join(extension, folder), { recursive: true });
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
// Earlier permission alone must not start observation; the production manifest
// remains unchanged and the test still exercises explicit recording consent.
manifest.permissions.push('webRequest'); manifest.optional_permissions = [];
fs.writeFileSync(path.join(extension, 'manifest.json'), JSON.stringify(manifest));
const hits = [];
const origin = http.createServer((req, res) => {
  const host = req.headers.host.split(':')[0]; hits.push({ host, url: req.url });
  res.setHeader('Access-Control-Allow-Origin', '*'); res.setHeader('Cache-Control', 'no-store'); res.setHeader('Connection', 'close');
  if (host === 'broken.comfort.test') { res.writeHead(503); res.end('fixture failure'); return; }
  res.setHeader('Content-Type', 'text/html');
  res.end('<!doctype html><title>Comfort fixture</title><h1>Local fixture</h1><input id="draft"><script>fetch("http://broken.comfort.test:' + origin.address().port + '/health").catch(()=>{});</script>');
});
const proxy = http.createServer((req, res) => { res.setHeader('Access-Control-Allow-Origin', '*'); res.end('proxied fixture success'); });
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
async function until(fn, label) {
  for (let n = 0; n < 100; n++) { if (await fn()) return; await new Promise(resolve => setTimeout(resolve, 100)); }
  throw new Error('Timed out: ' + label);
}
async function layout(page, label) {
  const result = await page.evaluate(() => ({ width: innerWidth, content: document.documentElement.scrollWidth,
    untranslated: document.body.innerText.match(/__MSG_\w+__|\bdiag[A-Z]\w+/g),
    clipped: [...document.querySelectorAll('button,input,select')].filter(node => {
      const r = node.getBoundingClientRect(); return r.width && r.height && (r.left < -1 || r.right > innerWidth + 1);
    }).map(node => node.id || node.dataset.action) }));
  assert.ok(result.content <= result.width + 1, label + ': horizontal overflow');
  assert.deepEqual(result.clipped, [], label + ': clipped controls');
  assert.equal(result.untranslated, null, label + ': untranslated text');
}
let context;
const errors = [];
(async () => {
  await Promise.all([listen(origin), listen(proxy)]);
  const reservation = net.createServer(); await listen(reservation);
  const unavailablePort = reservation.address().port; await new Promise(resolve => reservation.close(resolve));
  context = await chromium.launchPersistentContext(path.join(scratch, 'profile'), {
    executablePath: process.env.PROXYSWITCH_CHROMIUM,
    channel: process.env.PROXYSWITCH_CHROMIUM ? undefined : 'chromium', headless: true,
    args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension, '--host-resolver-rules=MAP *.comfort.test 127.0.0.1', '--no-proxy-server'],
    viewport: { width: 1000, height: 850 },
  });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker', { timeout: 15000 });
  const base = 'chrome-extension://' + new URL(worker.url()).hostname + '/html/';
  const options = await context.newPage(); options.on('pageerror', error => errors.push(error.message));
  await options.goto(base + 'options.html');
  const get = keys => options.evaluate(keys => chrome.storage.local.get(keys), keys);
  const send = message => options.evaluate(message => new Promise(resolve => chrome.runtime.sendMessage(message, resolve)), message);
  await until(async () => (await get('serverList')).serverList?.length, 'initial server');
  let data = await get(['serverList', 'serverSetupPending']);
  assert.equal(data.serverList[0].host, '127.0.0.1'); assert.equal(data.serverList[0].port, 1080);
  assert.equal(data.serverSetupPending, true);
  await options.reload();
  await options.screenshot({ path: path.join(scratch, 'first-use.png') });
  await options.locator('#confirmServerSetupBtn').click();
  await until(async () => (await get('serverSetupPending')).serverSetupPending === false, 'explicit setup confirmation');

  await options.evaluate(async port => chrome.storage.local.set({ serverList: [{ id: 'fixture', name: 'Local fixture', scheme: 'HTTP', host: '127.0.0.1', port }], activeServerId: 'fixture', userRules: ['strict.comfort.test'], userWhitelist: [], tempRules: [], gfwDomains: [], appLanguage: 'zh_CN', theme: 'light' }), unavailablePort);
  assert.equal((await send({ type: 'SET_PROXY_MODE', mode: 'pac_script' })).success, true);
  await options.reload();
  const source = await context.newPage();
  const originURL = host => 'http://' + host + ':' + origin.address().port + '/';
  await source.goto(originURL('strict.comfort.test')); // Actual unavailable proxy falls back to local origin.
  assert.ok(await source.locator('h1').isVisible());
  await options.locator('.proxy-advanced > summary').click();
  const fallback = async enabled => {
    await options.locator('#proxyFallbackDirect').selectOption(String(enabled));
    await options.locator('#saveProxyFallbackBtn').click();
    await until(async () => (await get('proxyFallbackDirect')).proxyFallbackDirect === enabled, 'fallback saved');
    await until(async () => options.evaluate(async enabled => {
      const setting = await chrome.proxy.settings.get({});
      return setting.value.mode === 'pac_script' && setting.value.pacScript.data.includes('; DIRECT') === enabled;
    }, enabled), 'fallback applied to real PAC');
  };
  await fallback(false);
  const denied = await context.newPage();
  let refused = false;
  try { await denied.goto(originURL('strict.comfort.test') + '?strict=1', { timeout: 10000 }); } catch (error) { refused = /ERR_PROXY_CONNECTION_FAILED|ERR_SOCKS_CONNECTION_FAILED|ERR_TUNNEL_CONNECTION_FAILED/.test(error.message); }
  assert.ok(refused, 'strict proxy route must not reach origin through DIRECT');
  assert.ok(!hits.some(hit => hit.host === 'strict.comfort.test' && hit.url.includes('strict=1')));
  await denied.close();
  const direct = await context.newPage();
  await direct.goto(originURL('free.comfort.test'));
  assert.ok(await direct.locator('h1').isVisible(), 'unmatched domains remain direct in strict mode');
  await direct.close(); await fallback(true);

  await options.evaluate(port => chrome.storage.local.set({ serverList: [{ id: 'fixture', name: 'Local fixture', scheme: 'HTTP', host: '127.0.0.1', port }], userRules: ['*.wild.comfort.test'], userWhitelist: ['parent.comfort.test'] }), proxy.address().port);
  await options.goto(base + 'options.html?ruleType=userWhitelist&rule=parent.comfort.test#rules');
  assert.equal(await options.locator('#ruleTypeSelect').inputValue(), 'userWhitelist');
  assert.equal(await options.locator('#ruleSearch').inputValue(), 'parent.comfort.test');
  assert.match(await options.locator('.rule-highlight').innerText(), /parent\.comfort\.test/);
  await options.locator('#ruleTypeSelect').selectOption('userRules');
  await options.locator('#ruleAddInput').fill('api.parent.comfort.test');
  await until(async () => /parent\.comfort\.test/.test(await options.locator('#ruleConflictDetails').innerText()), 'parent overlap explanation');
  assert.ok(!(await get('userRules')).userRules.includes('api.parent.comfort.test'), 'preview never saves a rule');
  await options.screenshot({ path: path.join(scratch, 'rules-conflict.png') });

  // Explain any domain locally, then author labels without changing routing.
  await options.goto(base + 'options.html#rules');
  await options.locator('#ruleQuery > summary').click();
  await options.locator('#ruleQueryInput').fill('wss://api.parent.comfort.test/socket');
  await options.locator('#ruleQueryBtn').click();
  await until(async () => await options.locator('.rule-query-winner').isVisible(), 'arbitrary rule query complete');
  assert.match(await options.locator('.rule-query-winner').innerText(), /parent\.comfort\.test/);
  assert.match(await options.locator('.rule-query-route').innerText(), /直连/);
  assert.ok(!hits.some(hit => hit.host === 'api.parent.comfort.test'), 'query never visits the domain');
  const noteRow = options.locator('.rule-item').filter({ hasText: '*.wild.comfort.test' });
  await noteRow.locator('.ann-summary').click();
  await noteRow.locator('.ann-group-input').fill('Muse fixture');
  await noteRow.locator('.ann-note-input').fill('User-authored connection rule');
  await noteRow.locator('.ann-actions button').first().click();
  await until(async () => (await get('ruleAnnotations')).ruleAnnotations?.entries.some(entry => entry.group === 'Muse fixture'), 'explicit annotations saved');
  await options.locator('#ruleGroupFilter').selectOption('group:Muse fixture');
  await options.locator('#ruleSearch').fill('connection rule');
  assert.equal(await options.locator('.rule-item').count(), 1, 'notes and group filter select the rule');
  await options.screenshot({ path: path.join(scratch, 'rule-query-notes.png'), fullPage: true });

  // A staged download does not change the active list. Restore is explicit too.
  await options.evaluate(() => chrome.storage.local.set({ gfwDomains: ['old.comfort.test', 'keep.comfort.test'], ruleCount: 2,
    gfwlistUrl: 'https://subscription.comfort.test/rules', lastUpdate: 'fixture-before' }));
  await options.reload();
  await options.locator('[data-target="gfw"]').click();
  await options.route('https://subscription.comfort.test/rules', route => route.fulfill({ status: 200,
    contentType: 'text/plain', body: '||keep.comfort.test\n||new.comfort.test\n@@||unsupported.comfort.test\nhttps://path.comfort.test/private' }));
  await options.locator('#updateGfwBtn').click();
  await until(async () => await options.locator('#applyGfwPreviewBtn').isVisible(), 'subscription diff staged');
  assert.deepEqual((await get('gfwDomains')).gfwDomains, ['old.comfort.test', 'keep.comfort.test']);
  await options.locator('#applyGfwPreviewBtn').click();
  await until(async () => (await get('gfwDomains')).gfwDomains.includes('new.comfort.test'), 'subscription applied explicitly');
  assert.deepEqual(new Set((await get('gfwPrevious')).gfwPrevious.domains), new Set(['old.comfort.test', 'keep.comfort.test']));
  await options.locator('#restoreGfwBtn').click();
  await options.locator('#applyGfwPreviewBtn').click();
  await until(async () => (await get('gfwDomains')).gfwDomains.includes('old.comfort.test'), 'previous subscription restored');
  await options.unroute('https://subscription.comfort.test/rules');
  await options.screenshot({ path: path.join(scratch, 'subscription-restored.png'), fullPage: true });

  await options.goto(base + 'options.html');
  await options.locator('.route-test > summary').click();
  const target = 'https://route.comfort.test/health';
  await options.route(target, route => route.fulfill({ status: 204, headers: { 'Access-Control-Allow-Origin': '*' }, body: '' }));
  const beforeMode = await options.evaluate(async () => (await chrome.proxy.settings.get({})).value.mode);
  await options.locator('#latencyTestUrl').fill(target); await options.locator('#testLatencyBtn').click();
  await until(async () => /毫秒|ms/.test(await options.locator('#latencyResult').innerText()), 'explicit route test result');
  assert.match(await options.locator('#latencyContext').innerText(), /route\.comfort\.test/);
  assert.equal((await get('latencyTestUrl')).latencyTestUrl, target);
  assert.equal(await options.evaluate(async () => (await chrome.proxy.settings.get({})).value.mode), beforeMode);
  await options.unroute(target);

  await source.goto(originURL('page.comfort.test'));
  const tabId = await options.evaluate(async () => (await chrome.tabs.query({})).find(tab => tab.url?.startsWith('http://page.comfort.test:')).id);
  assert.equal((await send({ type: 'PS_DIAG_AUTO_ENABLE', tabId, consent: true })).success, true);
  await source.reload();
  await until(async () => (await send({ type: 'PS_DIAG_GET', tabId })).state.rows.some(row => row.host === 'broken.comfort.test' && row.httpErrors), 'real failed resource recorded');
  const popup = await context.newPage(); popup.on('pageerror', error => errors.push(error.message));
  await source.bringToFront(); await popup.goto(base + 'popup.html');
  await until(async () => await popup.locator('#diagnosticsEntryHint').isVisible(), 'visible current-error badge');
  await popup.locator('body').screenshot({ path: path.join(scratch, 'popup-errors.png') });
  // Keep the inspector closed: home must follow rule invalidation and later
  // request failures without reopening the popup or a diagnostic polling loop.
  await popup.locator('#addWhitelistBtn').click();
  await until(async () => (await get('userWhitelist')).userWhitelist.includes('page.comfort.test'), 'home direct rule saved');
  await until(async () => !(await popup.locator('#diagnosticsEntryHint').isVisible()), 'home badge drops stale errors after rule change');
  await source.evaluate(port => fetch('http://broken.comfort.test:' + port + '/new-failure').catch(() => {}), origin.address().port);
  await until(async () => await popup.locator('#diagnosticsEntryHint').isVisible(), 'home badge receives new errors while inspector stays closed');
  await popup.locator('#diagnosticsEntry').click();
  const query = popup.locator('[data-search]'); await query.fill('broken.comfort.test');
  const row = popup.locator('.ps-diag-domain').filter({ hasText: 'broken.comfort.test' });
  await row.locator('input[type="checkbox"]').check();
  await popup.locator('[data-action="add-rules"]').click();
  await until(async () => (await get('userRules')).userRules.includes('broken.comfort.test'), 'direct add saved');
  await until(async () => await popup.locator('[data-action="refresh-verify"]').isVisible(), 'refresh verification available');
  assert.match(await popup.locator('[data-filter="http"]').innerText(), /0/);
  await popup.locator('[data-action="refresh-verify"]').click();
  await until(async () => (await send({ type: 'PS_DIAG_GET', tabId })).state.rows.some(row => row.host === 'broken.comfort.test' && !row.stale && row.lastStatus === 200), 'new request succeeds after explicit refresh');
  await until(async () => await popup.locator('[data-action="undo-rules"]').isVisible(), 'undo remains after explicit refresh verification');
  await popup.locator('body').screenshot({ path: path.join(scratch, 'diagnostics-verified.png') });
  await layout(popup, 'compact diagnostic view');
  await popup.locator('[data-action="undo-rules"]').click();
  await until(async () => !(await get('userRules')).userRules.includes('broken.comfort.test'), 'post-verification undo removes only the latest addition');
  assert.ok((await get('userRules')).userRules.includes('*.wild.comfort.test'));

  for (const language of ['zh_CN', 'en', 'es', 'ru']) for (const theme of ['light', 'dark']) {
    await options.evaluate(items => chrome.storage.local.set(items), { appLanguage: language, theme });
    await options.goto(base + 'options.html');
    await options.setViewportSize({ width: 380, height: 850 });
    await options.locator('.route-test > summary').click(); await options.locator('.proxy-advanced > summary').click();
    await layout(options, language + '/' + theme + ' settings');
    if (language === 'zh_CN') await options.screenshot({ path: path.join(scratch, 'settings-' + theme + '.png'), fullPage: true });
    await options.locator('[data-target="rules"]').click();
    await options.locator('#ruleQuery > summary').click();
    await options.locator('#ruleQueryInput').fill('api.parent.comfort.test'); await options.locator('#ruleQueryBtn').click();
    await until(async () => await options.locator('.rule-query-winner').isVisible(), 'translated local query');
    const annotationRow = options.locator('.rule-item').filter({ hasText: '*.wild.comfort.test' });
    await annotationRow.locator('.ann-summary').click();
    await annotationRow.locator('.ann-note-input').fill('A draft remains editable across this narrow layout check.');
    await layout(options, language + '/' + theme + ' query and annotations');
    if (language === 'zh_CN') await options.screenshot({ path: path.join(scratch, 'rules-narrow-' + theme + '.png'), fullPage: true });
    await annotationRow.locator('.ann-actions button').last().click();
    await options.locator('[data-target="gfw"]').click();
    await options.route('https://subscription.comfort.test/rules', route => route.fulfill({ status: 200,
      contentType: 'text/plain', body: '||keep.comfort.test\n||new.comfort.test\n@@||unsupported.comfort.test' }));
    await options.locator('#updateGfwBtn').click();
    await until(async () => await options.locator('#applyGfwPreviewBtn').isVisible(), 'translated subscription preview');
    await options.locator('#gfwSkippedDetails > summary').click();
    await layout(options, language + '/' + theme + ' subscription preview');
    if (language === 'zh_CN') await options.screenshot({ path: path.join(scratch, 'subscription-narrow-' + theme + '.png'), fullPage: true });
    await options.locator('#cancelGfwPreviewBtn').click();
    await options.unroute('https://subscription.comfort.test/rules');
  }
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ passed: true, scratch, checks: ['default1080-confirmation', 'actual-allow-and-strict-fallback', 'direct-routes-preserved', 'rule-deep-link-and-overlap', 'arbitrary-domain-query', 'notes-groups-search', 'staged-subscription-apply-and-restore', 'explicit-route-target-test', 'live-home-badge-add-refresh-undo', '4-language-2-theme-narrow-layout'], errors }, null, 2));
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  if (context) await context.close();
  origin.closeAllConnections(); proxy.closeAllConnections();
  await Promise.all([new Promise(resolve => origin.close(resolve)), new Promise(resolve => proxy.close(resolve))]);
});
