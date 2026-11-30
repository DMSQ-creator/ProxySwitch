// Automatic GFWList maintenance in a disposable extension and Chromium profile.
// Every subscription request goes to a loopback fixture; no user browser is used.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { chromium } = require(process.env.PROXYSWITCH_PLAYWRIGHT || 'playwright');
const root = path.resolve(__dirname, '..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'proxyswitch-auto-update-'));
const extension = path.join(scratch, 'extension');
fs.mkdirSync(extension);
for (const folder of ['js', 'html', 'assets', '_locales']) fs.cpSync(path.join(root, folder), path.join(extension, folder), { recursive: true });
fs.copyFileSync(path.join(root, 'manifest.json'), path.join(extension, 'manifest.json'));
const domains = Array.from({ length: 30 }, (_, i) => 'site' + i + '.autoupdate.test');
let fixtureDomains = [...domains, 'new.autoupdate.test'];
const requests = [];
const fixture = http.createServer((req, res) => {
  requests.push({ url: req.url, cookie: req.headers.cookie || null });
  res.setHeader('Content-Type', 'text/plain');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Connection', 'close');
  res.end(fixtureDomains.map(domain => '||' + domain + '^').join('\n'));
});
const errors = [];
const checks = [];
let context;
async function until(fn, label, attempts = 150) {
  for (let i = 0; i < attempts; i++) {
    const result = await fn();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Timed out: ' + label);
}
async function layout(page, label) {
  const result = await page.evaluate(() => ({
    viewport: innerWidth,
    width: document.documentElement.scrollWidth,
    untranslated: document.body.innerText.match(/__MSG_\w+__|\bautoGfw[A-Z]\w+/g),
    clipped: [...document.querySelectorAll('#section-gfw button,#section-gfw input,#section-gfw select')].filter(node => {
      const r = node.getBoundingClientRect();
      return r.width && r.height && (r.left < -1 || r.right > innerWidth + 1 || node.tagName === 'BUTTON' && node.scrollWidth > node.clientWidth + 1);
    }).map(node => ({ id: node.id, text: node.textContent.trim(), width: node.clientWidth, content: node.scrollWidth })),
  }));
  assert.ok(result.width <= result.viewport + 1, label + ': horizontal overflow ' + JSON.stringify(result));
  assert.equal(result.untranslated, null, label + ': untranslated key');
  assert.deepEqual(result.clipped, [], label + ': clipped control');
}
(async () => {
  await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
  const source = 'http://127.0.0.1:' + fixture.address().port + '/rules.txt';
  context = await chromium.launchPersistentContext(path.join(scratch, 'profile'), {
    executablePath: process.env.PROXYSWITCH_CHROMIUM,
    channel: process.env.PROXYSWITCH_CHROMIUM ? undefined : 'chromium', headless: true,
    args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension, '--no-proxy-server'],
    viewport: { width: 1000, height: 850 },
  });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker', { timeout: 15000 });
  const base = 'chrome-extension://' + new URL(worker.url()).hostname + '/html/';
  let options = await context.newPage();
  options.on('pageerror', error => errors.push(error.message));
  const get = keys => options.evaluate(keys => chrome.storage.local.get(keys), keys);
  const send = message => options.evaluate(message => new Promise(resolve => chrome.runtime.sendMessage(message, resolve)), message);
  await options.goto(base + 'options.html#gfw');
  await until(async () => (await get('serverList')).serverList?.length, 'fresh install initialized');
  await until(async () => await options.locator('#autoGfwDetails').isVisible(), 'automatic-update settings rendered');
  await options.locator('#autoGfwDetails > summary').click();
  assert.equal(await options.locator('#autoGfwEnabled').isChecked(), false);
  assert.equal(await options.locator('#autoGfwInterval').inputValue(), '24');
  assert.equal(await options.locator('#autoGfwCheckBtn').isDisabled(), true);
  assert.equal(requests.length, 0, 'first install never fetches a default subscription');
  assert.notEqual((await get('gfwAutoUpdate')).gfwAutoUpdate, true);
  checks.push('default-off-no-request');

  await options.locator('#gfwUrlInput').fill(source);
  await options.locator('#saveGfwUrlBtn').click();
  await until(async () => (await get('gfwlistUrl')).gfwlistUrl === source, 'explicit source saved');
  await options.evaluate(domains => chrome.storage.local.set({ gfwDomains: domains, ruleCount: domains.length, lastUpdate: 'fixture-before' }), domains);
  await options.reload();
  await options.locator('#autoGfwDetails > summary').click();
  await options.locator('#autoGfwEnabled').check();
  await options.locator('#autoGfwInterval').selectOption('6');
  await options.locator('#autoGfwSaveBtn').click();
  await until(async () => {
    const data = await get(['gfwAutoUpdate', 'gfwUpdateIntervalHours', 'gfwAutoUpdateStatus']);
    return data.gfwAutoUpdate === true && data.gfwUpdateIntervalHours === 6 && data.gfwAutoUpdateStatus?.intervalHours === 6 && data.gfwAutoUpdateStatus.nextCheckAt > Date.now();
  }, 'saved interval acknowledged by background');
  await until(async () => !(await options.locator('#autoGfwSaveBtn').isDisabled()), 'schedule save finished');
  assert.equal(requests.length, 0, 'enabling schedules a check instead of downloading before acknowledgment');
  const alarm = await options.evaluate(() => chrome.alarms.get('proxyswitch-gfw-update'));
  assert.ok(alarm?.scheduledTime > Date.now());
  checks.push('explicit-enable-six-hour-schedule');

  await options.locator('#autoGfwCheckBtn').click();
  await until(async () => (await get('gfwAutoUpdateStatus')).gfwAutoUpdateStatus?.result === 'updated', 'manual background check committed');
  await until(async () => !(await options.locator('#autoGfwCheckBtn').isDisabled()), 'first check completed');
  let data = await get(['gfwDomains', 'ruleCount', 'gfwPrevious', 'lastUpdate', 'gfwAutoUpdateStatus']);
  assert.deepEqual(new Set(data.gfwDomains), new Set(fixtureDomains));
  assert.equal(data.ruleCount, 31);
  assert.deepEqual(new Set(data.gfwPrevious.domains), new Set(domains));
  assert.equal(data.gfwAutoUpdateStatus.added, 1);
  assert.equal(data.gfwAutoUpdateStatus.removed, 0);
  assert.ok(data.gfwAutoUpdateStatus.nextCheckAt - data.gfwAutoUpdateStatus.checkedAt >= 6 * 3600000 - 1000);
  assert.equal(await options.locator('#gfwUpdatePreview').isVisible(), false, 'opt-in normal changes apply without opening manual preview');
  const snapshot = JSON.stringify(data.gfwPrevious);
  const lastUpdate = data.lastUpdate;
  checks.push('normal-check-commit-and-previous-snapshot');

  const previousChecked = data.gfwAutoUpdateStatus.checkedAt;
  await options.locator('#autoGfwCheckBtn').click();
  await until(async () => {
    const status = (await get('gfwAutoUpdateStatus')).gfwAutoUpdateStatus;
    return status?.result === 'unchanged' && status.checkedAt >= previousChecked;
  }, 'unchanged check outcome');
  await until(async () => !(await options.locator('#autoGfwCheckBtn').isDisabled()), 'unchanged check completed');
  data = await get(['gfwPrevious', 'lastUpdate']);
  assert.equal(JSON.stringify(data.gfwPrevious), snapshot, 'no-change check does not rotate the last-good snapshot');
  assert.equal(data.lastUpdate, lastUpdate, 'no-change check does not pretend to update the cache');
  checks.push('unchanged-keeps-snapshot');

  fixtureDomains = ['unexpected.autoupdate.test', 'replacement.autoupdate.test'];
  await options.locator('#autoGfwCheckBtn').click();
  await until(async () => (await get('gfwAutoUpdateStatus')).gfwAutoUpdateStatus?.result === 'review_required', 'large change requires manual review');
  await until(async () => !(await options.locator('#autoGfwCheckBtn').isDisabled()), 'review check completed');
  data = await get(['gfwDomains', 'gfwPrevious']);
  assert.equal(data.gfwDomains.length, 31);
  assert.ok(data.gfwDomains.includes('new.autoupdate.test'));
  assert.equal(JSON.stringify(data.gfwPrevious), snapshot);
  checks.push('large-change-keeps-active-cache');

  fixtureDomains = [...domains, 'new.autoupdate.test', 'alarm.autoupdate.test'];
  const beforeAlarmRequests = requests.length;
  // An about:blank observer supplies CDP only. Close all extension UI, then
  // terminate the real worker before the alarm is due. No extension GET or
  // message can wake it while Node waits for the fixture's incoming request.
  const observer = await context.newPage();
  const cdp = await context.newCDPSession(observer);
  const versions = new Map();
  cdp.on('ServiceWorker.workerVersionUpdated', ({ versions: updates }) => updates.forEach(version => versions.set(version.versionId, version)));
  await cdp.send('ServiceWorker.enable');
  const workerURL = worker.url();
  const version = await until(() => [...versions.values()].find(value => value.scriptURL === workerURL && value.runningStatus === 'running'), 'worker version available through CDP');
  const workerMarker = crypto.randomUUID();
  await worker.evaluate(marker => { globalThis.fixtureAutoUpdateWorker = marker; }, workerMarker);
  await options.evaluate(async () => {
    const { gfwAutoUpdateStatus } = await chrome.storage.local.get('gfwAutoUpdateStatus');
    await chrome.storage.local.set({ gfwAutoUpdateStatus: { ...gfwAutoUpdateStatus, nextCheckAt: Date.now() - 1000 } });
    await chrome.alarms.create('proxyswitch-gfw-update', { when: Date.now() + 5000 });
  });
  await options.close();
  await cdp.send('ServiceWorker.stopWorker', { versionId: version.versionId });
  const targets = await cdp.send('Target.getTargets');
  const oldWorkerTarget = targets.targetInfos.find(target => target.type === 'service_worker' && target.url === workerURL);
  if (oldWorkerTarget) assert.equal((await cdp.send('Target.closeTarget', { targetId: oldWorkerTarget.targetId })).success, true, 'CDP accepted actual worker termination');
  await until(async () => !(await cdp.send('Target.getTargets')).targetInfos.some(target => target.type === 'service_worker' && target.url === workerURL), 'worker target stopped before alarm');
  assert.equal(requests.length, beforeAlarmRequests, 'worker stopped before any alarm download');
  assert.ok(context.pages().every(page => !page.url().startsWith(base)), 'no extension UI remains to wake the worker');
  await until(() => requests.length > beforeAlarmRequests, 'alarm cold-started worker and reached the local fixture', 450);
  options = await context.newPage();
  options.on('pageerror', error => errors.push(error.message));
  await options.goto(base + 'options.html#gfw');
  await until(async () => {
    const status = (await get('gfwAutoUpdateStatus')).gfwAutoUpdateStatus;
    return status?.result === 'updated' && status.count === 32;
  }, 'cold-started alarm check committed');
  const restartedWorker = context.serviceWorkers().find(candidate => candidate.url() === workerURL) || await context.waitForEvent('serviceworker');
  assert.notEqual(await restartedWorker.evaluate(() => globalThis.fixtureAutoUpdateWorker), workerMarker, 'alarm ran in a fresh worker global');
  await cdp.detach(); await observer.close();
  data = await get(['gfwDomains', 'gfwPrevious']);
  assert.ok(data.gfwDomains.includes('alarm.autoupdate.test'));
  assert.equal(data.gfwPrevious.domains.length, 31);
  checks.push('actual-alarm-cold-start-with-options-closed-updates-cache');

  await options.locator('#autoGfwDetails > summary').click();
  await options.locator('#autoGfwEnabled').uncheck();
  await options.locator('#autoGfwSaveBtn').click();
  await until(async () => {
    const data = await get(['gfwAutoUpdate', 'gfwAutoUpdateStatus']);
    return data.gfwAutoUpdate === false && data.gfwAutoUpdateStatus?.result === 'disabled' && data.gfwAutoUpdateStatus.nextCheckAt === 0;
  }, 'disabled and future checks canceled');
  await until(async () => !(await options.locator('#autoGfwSaveBtn').isDisabled()), 'disable completed');
  assert.equal(await options.evaluate(() => chrome.alarms.get('proxyswitch-gfw-update')), undefined);
  const disabledRequests = requests.length;
  const disabled = await send({ type: 'GFW_AUTO_CHECK' });
  assert.equal(disabled.success, true); assert.equal(disabled.enabled, false);
  assert.equal(requests.length, disabledRequests, 'disabled manual check cannot fetch the source');
  checks.push('disable-cancels-alarm-and-prevents-fetch');

  for (const language of ['zh_CN', 'en', 'es', 'ru']) for (const theme of ['light', 'dark']) {
    await options.evaluate(items => chrome.storage.local.set(items), { appLanguage: language, theme });
    // A same-URL hash navigation can reuse the current document. Reload so each
    // locale/theme is initialized from storage instead of merely retoggling it.
    await options.reload();
    const translated = JSON.parse(fs.readFileSync(path.join(extension, '_locales', language, 'messages.json'), 'utf8'));
    await until(async () => (await options.locator('#autoGfwSummary').textContent()) === translated.autoGfwOff.message &&
      await options.locator('html').getAttribute('data-theme') === theme, language + '/' + theme + ' initialized');
    await options.setViewportSize({ width: 380, height: 850 });
    await options.locator('#autoGfwDetails > summary').click();
    assert.equal(await options.locator('#autoGfwDetails').getAttribute('open'), '');
    assert.match(await options.locator('#autoGfwDetails > summary').innerText(), new RegExp(translated.autoGfwTitle.message));
    assert.equal(await options.locator('#autoGfwInterval').inputValue(), '6');
    assert.equal(await options.locator('#autoGfwCheckBtn').isDisabled(), true);
    await layout(options, language + '/' + theme);
    await options.screenshot({ path: path.join(scratch, 'auto-update-' + language + '-' + theme + '.png'), fullPage: true });
  }
  checks.push('four-language-two-theme-380px-layout');
  assert.ok(requests.every(request => request.url === '/rules.txt' && request.cookie === null));
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ passed: true, scratch, subscriptionRequests: requests.length, checks, errors }, null, 2));
})().catch(async error => {
  console.error(error);
  const page = context?.pages().find(page => page.url().includes('/html/options.html'));
  if (page) console.error(JSON.stringify({ scratch, requests, diagnostic: await page.evaluate(async () => ({
    data: await chrome.storage.local.get(['gfwAutoUpdate', 'gfwUpdateIntervalHours', 'gfwAutoUpdateStatus', 'ruleCount']),
    operation: document.querySelector('#autoGfwOperationStatus')?.textContent,
    status: document.querySelector('#autoGfwStatus')?.textContent,
  })) }, null, 2));
  process.exitCode = 1;
}).finally(async () => {
  if (context) await context.close();
  fixture.closeAllConnections();
  await new Promise(resolve => fixture.close(resolve));
});
