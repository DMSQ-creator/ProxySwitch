// Exercise real MV3 proxy challenges in a disposable profile. No remote hosts,
// real accounts, saved browser profiles or system certificate changes.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { chromium } = require(process.env.PROXYSWITCH_PLAYWRIGHT || 'playwright');
const root = path.resolve(__dirname, '..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'proxyswitch-auth-check-'));
const extension = path.join(scratch, 'extension');
fs.mkdirSync(extension);
for (const dir of ['js', 'html', 'assets', '_locales']) fs.cpSync(path.join(root, dir), path.join(extension, dir), { recursive: true });
fs.copyFileSync(path.join(root, 'manifest.json'), path.join(extension, 'manifest.json'));
const key = path.join(scratch, 'key.pem'), cert = path.join(scratch, 'cert.pem');
const openssl = process.env.PROXYSWITCH_OPENSSL || (process.platform === 'win32' && fs.existsSync('C:/Program Files/Git/usr/bin/openssl.exe') ? 'C:/Program Files/Git/usr/bin/openssl.exe' : 'openssl');
execFileSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=isolated.auth.test', '-keyout', key, '-out', cert], { stdio: 'ignore' });
const tls = { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
const username = 'local-fixture-user', password = 'synthetic-only-pass';
const basic = 'Basic ' + Buffer.from(username + ':' + password).toString('base64');
const checks = [], errors = [], servers = [], sockets = new Set();
let context, originPort, leaked = false;
async function listen(server) {
  servers.push(server);
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  return server.address().port;
}
function validDigest(header, method) {
  if (!header.startsWith('Digest ')) return false;
  const fields = Object.fromEntries([...header.matchAll(/(\w+)=(?:"([^"]*)"|([^,\s]+))/g)].map(m => [m[1], m[2] ?? m[3]]));
  const hash = text => crypto.createHash('md5').update(text).digest('hex');
  const ha1 = hash(`${username}:fixture:${password}`), ha2 = hash(`${method}:${fields.uri}`);
  return fields.username === username && fields.realm === 'fixture' && fields.nonce === 'fixture-nonce' && fields.qop === 'auth' &&
    fields.response === hash(`${ha1}:${fields.nonce}:${fields.nc}:${fields.cnonce}:auth:${ha2}`);
}
async function proxy({ secure = false, reject = false, digest = false } = {}) {
  const counts = { challenges: 0, attempts: 0, successes: 0, site: 0 };
  const challenge = digest ? 'Digest realm="fixture", nonce="fixture-nonce", algorithm=MD5, qop="auth"' : 'Basic realm="fixture"';
  function accepted(req) {
    const value = req.headers['proxy-authorization'];
    if (req.headers.authorization) leaked = true;
    if (value) counts.attempts++;
    if (!reject && value && (digest ? validDigest(value, req.method) : value === basic)) { counts.successes++; return true; }
    counts.challenges++; return false;
  }
  function handle(req, res) {
    if (req.headers.host !== 'isolated.auth.test') { res.writeHead(404).end(); return; }
    if (!accepted(req)) { res.writeHead(407, { 'Proxy-Authenticate': challenge }).end(); return; }
    if (req.url.endsWith('/site')) {
      counts.site++;
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="site"' }).end(); return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' }).end('proxy-ok');
  }
  const server = secure ? https.createServer(tls, handle) : http.createServer(handle);
  server.on('connect', (req, socket, head) => {
    // The one allowed CONNECT destination always terminates on our own TLS fixture.
    if (req.url !== 'isolated.auth.test:443') { socket.destroy(); return; }
    if (!accepted(req)) {
      socket.end(`HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: ${challenge}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`); return;
    }
    const upstream = net.connect(originPort, '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(socket).pipe(upstream);
    });
    socket.on('error', () => upstream.destroy()); upstream.on('error', () => socket.destroy());
    socket.on('close', () => upstream.destroy());
  });
  return { port: await listen(server), scheme: secure ? 'HTTPS' : 'HTTP', counts };
}
async function stopWorker(page, url) {
  const cdp = await context.newCDPSession(page);
  const versions = new Map();
  cdp.on('ServiceWorker.workerVersionUpdated', ({ versions: updates }) => updates.forEach(v => versions.set(v.versionId, v)));
  await cdp.send('ServiceWorker.enable');
  const version = [...versions.values()].find(v => v.scriptURL === url && v.runningStatus === 'running');
  if (version) await cdp.send('ServiceWorker.stopWorker', { versionId: version.versionId });
  const target = (await cdp.send('Target.getTargets')).targetInfos.find(t => t.type === 'service_worker' && t.url === url);
  if (target) assert.ok((await cdp.send('Target.closeTarget', { targetId: target.targetId })).success);
  assert.ok(version || target, 'an active extension worker was stopped');
  await cdp.detach();
}
(async () => {
  originPort = await listen(https.createServer(tls, (req, res) => {
    if (req.headers.authorization || req.headers['proxy-authorization']) leaked = true;
    res.writeHead(200, { 'Content-Type': 'text/plain' }).end('tunnel-ok');
  }));
  const launch = () => chromium.launchPersistentContext(path.join(scratch, 'profile'), {
    executablePath: process.env.PROXYSWITCH_CHROMIUM, channel: process.env.PROXYSWITCH_CHROMIUM ? undefined : 'chromium', headless: true,
    args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension, '--disable-background-networking',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server', '--ignore-certificate-errors', '--disable-extension-permission-prompt'],
  });
  let worker, workerUrl, page, target;
  async function start() {
    context = await launch();
    worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker', { timeout: 15000 });
    workerUrl = worker.url();
    page = await context.newPage(); target = await context.newPage();
    page.setDefaultTimeout(8000); target.setDefaultTimeout(8000);
    page.on('pageerror', e => errors.push(e.name));
    await page.goto('chrome-extension://' + new URL(workerUrl).hostname + '/html/options.html#server');
  }
  const state = keys => page.evaluate(keys => chrome.storage.local.get(keys), keys);
  const send = message => page.evaluate(message => chrome.runtime.sendMessage(message), message);
  const mode = async mode => assert.ok((await send({ type: 'SET_PROXY_MODE', mode })).success, mode);
  const edit = () => page.locator('.server-actions .btn-edit').first().click();
  const save = async () => { await page.click('#saveServerItemBtn'); await page.waitForSelector('#serverForm', { state: 'hidden' }); };
  const permission = () => page.evaluate(() => chrome.permissions.contains({ permissions: ['webRequest', 'webRequestAuthProvider'] }));
  const configure = async (fixture, wrong = false) => {
    await edit();
    await page.selectOption('#editScheme', fixture.scheme);
    await page.fill('#editHost', '127.0.0.1'); await page.fill('#editPort', String(fixture.port));
    await page.check('#editAuthEnabled');
    assert.equal(await page.isVisible('#proxyAuthHttp'), fixture.scheme === 'HTTP');
    assert.equal(await page.inputValue('#editAuthPassword'), '');
    await page.fill('#editAuthUser', username); await page.fill('#editAuthPassword', wrong ? 'intentionally-wrong' : password);
    await save();
    assert.ok(await permission());
    assert.ok(await page.evaluate(async port => {
      const data = await chrome.storage.local.get(['proxyCredentials', 'activeServerId', 'diagnosticAutoCapture']);
      return !data.diagnosticAutoCapture && data.proxyCredentials?.length === 1 && data.proxyCredentials[0].port === port && data.proxyCredentials[0].id === data.activeServerId;
    }, fixture.port));
  };
  const visit = async (fixture, tunnel = false) => {
    const response = await target.goto((tunnel ? 'https' : 'http') + '://isolated.auth.test/test-' + fixture.port);
    assert.equal(response.status(), 200, JSON.stringify(fixture.counts));
    assert.equal(await response.text(), tunnel ? 'tunnel-ok' : 'proxy-ok');
    assert.ok(fixture.counts.challenges > 0 && fixture.counts.successes > 0, 'real 407 and successful retry');
  };
  const blocked = async path => {
    try { const result = await target.goto('http://isolated.auth.test/' + path); assert.ok([401, 407].includes(result.status())); }
    catch (e) { assert.match(e.message, /net::ERR_|net::ABORTED/); }
  };
  await start();
  await page.waitForFunction(async () => (await chrome.storage.local.get('serverList')).serverList?.length === 1);
  await page.reload();
  assert.equal(await permission(), false);
  await edit(); assert.ok(await page.isVisible('#proxyAuthSocks')); assert.ok(await page.isHidden('#proxyAuthPanel'));
  await page.click('#cancelServerItemBtn');
  const first = await proxy(); await configure(first);
  assert.ok(await page.isVisible('#proxyAuthRestart'));
  // A clean Chromium profile can defer webRequest dispatch until next startup.
  // Keep the original manifest and real grant; do not pre-grant permissions.
  await context.close(); await start(); assert.ok(await permission());
  checks.push('optional grant persists across a full browser restart');
  await mode('fixed_servers'); await visit(first);
  checks.push('HTTP Basic in Global mode; explicit grant, no recording, SOCKS excluded');
  await blocked('site'); assert.ok(first.counts.site > 0); assert.equal(leaked, false);
  checks.push('website 401 received no Authorization');
  await page.reload(); await edit();
  assert.ok(await page.isChecked('#editAuthEnabled')); assert.ok(await page.inputValue('#editAuthUser') === username);
  assert.equal(await page.inputValue('#editAuthPassword'), '');
  await page.fill('#editName', 'Renamed'); await save();
  assert.ok(await page.evaluate(async value => (await chrome.storage.local.get('proxyCredentials')).proxyCredentials[0].password === value, password));
  await edit(); await page.fill('#editPort', '1234'); await page.click('#saveServerItemBtn');
  assert.ok(await page.isVisible('#serverForm')); assert.equal((await state('serverList')).serverList[0].port, first.port);
  await page.click('#cancelServerItemBtn'); checks.push('no password echo, keep on rename, forbid moving old login');
  const second = await proxy({ secure: true }); await configure(second);
  await page.evaluate(() => chrome.storage.local.set({ userRules: ['isolated.auth.test'], proxyFallbackDirect: false }));
  await mode('pac_script'); await visit(second, true);
  assert.equal(leaked, false); checks.push('HTTPS proxy, PAC mandatory and CONNECT tunnel to TLS origin');
  const third = await proxy({ digest: true }); await configure(third); await mode('fixed_servers');
  await visit(third); checks.push('HTTP Digest challenge and verified response');
  const cold = await proxy(); await configure(cold); await mode('fixed_servers');
  await worker.evaluate(() => { globalThis.authWorkerMarker = true; });
  await stopWorker(target, workerUrl);
  await visit(cold);
  const restarted = context.serviceWorkers().find(w => w.url() === workerUrl) || await context.waitForEvent('serviceworker', { timeout: 6000 });
  assert.ok(!await restarted.evaluate(() => globalThis.authWorkerMarker));
  checks.push('first challenge after service worker shutdown');
  const wrong = await proxy({ reject: true }); await configure(wrong, true); await mode('fixed_servers');
  await blocked('rejected'); assert.equal(wrong.counts.attempts, 1); assert.equal(wrong.counts.challenges, 2);
  checks.push('wrong password stops after one answer');
  const revoked = await proxy(); await configure(revoked); await mode('fixed_servers');
  assert.ok(await page.evaluate(() => chrome.permissions.remove({ permissions: ['webRequest'] })));
  await blocked('revoked'); assert.ok(revoked.counts.challenges > 0); assert.equal(revoked.counts.attempts, 0);
  await edit(); await save(); await visit(revoked); checks.push('revocation and explicit re-grant');
  const clean = await page.evaluate(async secrets => {
    const { proxyCredentials, ...rest } = await chrome.storage.local.get(null);
    return !!proxyCredentials?.length && secrets.every(item => !JSON.stringify(rest).includes(item));
  }, [username, password, basic]);
  assert.ok(clean, 'no secret in server list, PAC, logs or any other local record');
  await edit(); await page.uncheck('#editAuthEnabled'); assert.ok(await page.isVisible('#proxyAuthClear')); await save();
  assert.equal((await state('proxyCredentials')).proxyCredentials.length, 0); assert.equal(await page.locator('.server-auth').count(), 0);
  checks.push('credentials isolated and explicitly cleared');
  await page.setViewportSize({ width: 375, height: 760 });
  for (const lang of ['zh_CN', 'en', 'es', 'ru']) {
    await page.evaluate(appLanguage => chrome.storage.local.set({ appLanguage }), lang); await page.reload(); await edit(); await page.check('#editAuthEnabled');
    const label = JSON.parse(fs.readFileSync(path.join(extension, '_locales', lang, 'messages.json'))).authEnable.message;
    assert.equal((await page.textContent('.auth-switch')).trim(), label);
    assert.ok(await page.evaluate(() => [...document.querySelectorAll('#proxyAuthPanel, #proxyAuthFields, #editAuthPassword, #editAuthUser')].every(el => el.getBoundingClientRect().right <= innerWidth + 1)), lang);
    await page.fill('#editAuthPassword', 'cancel-this-draft'); await page.click('#cancelServerItemBtn'); assert.equal(await page.inputValue('#editAuthPassword'), '');
  }
  checks.push('four locales at 375px and cancelled draft cleared');
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ passed: true, browser: context.browser().version(), scratch, checks }, null, 2));
})().catch(error => { console.error({ checks, errors, scratch }); console.error(error); process.exitCode = 1; })
  .finally(async () => { if (context) await context.close(); for (const socket of sockets) socket.destroy(); for (const server of servers) server.close(); });
