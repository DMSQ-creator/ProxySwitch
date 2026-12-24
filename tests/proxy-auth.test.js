'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const auth = require('../js/proxy-auth.js');

const tick = () => new Promise(resolve => setImmediate(resolve));
const required = ['webRequest', 'webRequestAuthProvider'];
const challenge = {
  requestId: 'r1', isProxy: true, statusCode: 407, scheme: 'Basic',
  challenger: { host: 'PROXY.example', port: 8080 }
};
const credentials = { username: 'fixture', password: 'dummy' };
const success = { authCredentials: credentials };

function event() {
  const listeners = new Map();
  return {
    listeners,
    addListener(fn, ...args) { listeners.set(fn, args); },
    removeListener(fn) { listeners.delete(fn); },
    fire(...args) { for (const fn of [...listeners.keys()]) fn(...args); }
  };
}

function fixture(grants = required) {
  const server = { id: 'a', scheme: 'https', host: 'Proxy.Example', port: '8080' };
  const secret = { ...server, scheme: 'HTTPS', host: 'proxy.example', port: 8080, ...credentials };
  const data = {
    activeServerId: 'a', serverList: [server], proxyCredentials: [secret],
    pacScriptData: 'fixture-pac', proxyFallbackDirect: false
  };
  const settings = { levelOfControl: 'controlled_by_this_extension', value: { mode: 'fixed_servers' } };
  const granted = new Set(grants);
  const authEvent = event();
  const registrations = [];
  const add = authEvent.addListener;
  authEvent.addListener = (fn, filter, options) => {
    registrations.push({ filter, options, allowed: required.every(p => granted.has(p)) });
    add(fn, filter, options);
  };
  const chrome = {
    runtime: {},
    permissions: {
      contains: ({ permissions }, done) => done(permissions.every(p => granted.has(p))),
      onAdded: event(), onRemoved: event()
    },
    get webRequest() { if (granted.has('webRequest')) return { onAuthRequired: authEvent }; },
    proxy: { settings: { get: (opts, done) => done(structuredClone(settings)), onChange: event() } },
    storage: {
      local: { get: (keys, done) => done(structuredClone(Object.fromEntries(keys.map(k => [k, data[k]])))) },
      onChanged: event()
    }
  };
  const f = {
    chrome, data, server, secret, settings, authEvent, registrations, granted,
    matches: () => true, resetting: false,
    grant(name) { granted.add(name); chrome.permissions.onAdded.fire({ permissions: [name] }); },
    revoke(name) { granted.delete(name); chrome.permissions.onRemoved.fire({ permissions: [name] }); },
    ask(patch) { return new Promise(resolve => authEvent.fire({ ...challenge, ...patch }, resolve)); }
  };
  f.attach = auth.create({ chrome, matchesProxy: (...args) => f.matches(...args), isResetting: () => f.resetting }).attach;
  f.attach();
  return f;
}

test('exports, checked API registration, authorized asyncBlocking, fresh restart', async () => {
  assert.equal(globalThis.ProxySwitchProxyAuth, auth);
  for (let i = 0; i < 2; i++) {
    const f = fixture();
    assert.equal(f.authEvent.listeners.size, 0);
    f.attach();
    await tick();
    assert.equal(f.authEvent.listeners.size, 1);
    assert.deepEqual(f.registrations[0], { filter: { urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, options: ['asyncBlocking'], allowed: true });
    assert.deepEqual(await f.ask(), success);
  }
});

test('HTTP Digest, PAC, incognito and fresh data passed to matchesProxy', async () => {
  const f = fixture();
  await tick();
  f.settings.value.mode = 'pac_script';
  f.server.scheme = f.secret.scheme = 'HTTP';
  let inputs, options;
  f.matches = (...args) => { inputs = args; return true; };
  f.chrome.proxy.settings.get = async opts => { options = opts; return f.settings; };
  assert.deepEqual(await f.ask({ scheme: 'DIGEST', incognito: true }), success);
  assert.deepEqual(options, { incognito: true });
  assert.deepEqual(inputs, [f.settings, f.server, f.data]);
  f.secret.password = 'changed';
  assert.deepEqual(await f.ask({ requestId: 'r2' }), { authCredentials: { ...credentials, password: 'changed' } });
});

test('never cancels ordinary requests; ignores non-proxy, malformed, unsupported or wrong peers', async () => {
  const f = fixture();
  await tick();
  for (const patch of [
    { isProxy: false }, { isProxy: 1 }, { statusCode: 401 }, { statusCode: '407' },
    { scheme: 'ntlm' }, { scheme: undefined }, { requestId: '' }, { challenger: null },
    { challenger: { host: 'proxy.example.', port: 8080 } },
    { challenger: { host: 'proxy.example', port: 8081 } },
    { challenger: { host: 'proxy.example', port: '8080' } }
  ]) assert.deepEqual(await f.ask(patch), {});
  assert.deepEqual(await f.ask(), success);
  assert.deepEqual(await f.ask({ isProxy: false, statusCode: 401 }), {});
  assert.deepEqual(await f.ask(), { cancel: true });
});

test('fails closed for owner, mode, matcher, malformed or ambiguous config and stale binding', async () => {
  for (const change of [
    f => { f.settings.levelOfControl = 'controlled_by_other_extensions'; },
    f => { f.settings.value.mode = 'direct'; },
    f => { f.matches = () => false; }, f => { f.matches = () => { throw Error(); }; },
    f => { f.resetting = true; }, f => { delete f.data.activeServerId; },
    f => { f.data.serverList = []; }, f => { f.data.serverList.push(f.server); },
    f => { f.server.scheme = f.secret.scheme = 'SOCKS5'; },
    f => { f.server.port = '8080oops'; }, f => { f.server.host = 'other.example'; },
    f => { delete f.data.proxyCredentials; }, f => { f.data.proxyCredentials.push(f.secret); },
    f => { f.secret.id = 'b'; }, f => { f.secret.host = 'other.example'; },
    f => { f.secret.scheme = 'HTTP'; }, f => { f.secret.port = 8000; },
    f => { delete f.secret.username; }, f => { f.secret.password = ''; },
    f => { f.granted.delete(required[1]); },
    f => { f.chrome.storage.local.get = async () => { throw Error(); }; },
    f => { f.chrome.proxy.settings.get = (_, cb) => {
      f.chrome.runtime.lastError = { message: 'fixture' }; cb(f.settings); delete f.chrome.runtime.lastError;
    }; }
  ]) {
    const f = fixture();
    await tick();
    change(f);
    assert.deepEqual(await f.ask(), {}, String(change));
  }
});

test('partial permissions never attempt blocking; add/remove/regrant are idempotent', async () => {
  const f = fixture([]);
  await tick();
  assert.equal(f.registrations.length, 0);
  f.grant(required[0]);
  await tick();
  assert.equal(f.authEvent.listeners.size, 0);
  const partial = fixture([required[0]]);
  await tick();
  assert.equal(partial.authEvent.listeners.size, 0);
  assert.equal(partial.registrations.some(r => r.options), false);
  f.grant(required[1]); f.grant(required[1]);
  await tick();
  f.grant(required[1]);
  await tick();
  assert.equal(f.registrations.length, 1);
  assert.equal(f.registrations[0].allowed, true);
  f.revoke(required[0]);
  assert.equal(f.authEvent.listeners.size, 0);
  f.grant(required[0]);
  await tick();
  assert.deepEqual(await f.ask(), success);
});

test('stale permission check cannot reattach after removal', async () => {
  const f = fixture();
  f.revoke(required[1]);
  await tick();
  assert.equal(f.authEvent.listeners.size, 0);
  assert.equal(f.registrations.length, 0);
});

test('in-flight duplicates do not race; late storage callbacks cannot release old secrets', async () => {
  for (const invalidate of [
    f => f.chrome.storage.onChanged.fire({ proxyCredentials: {} }, 'local'),
    f => f.chrome.storage.onChanged.fire({ activeServerId: {} }, 'local'),
    f => f.chrome.proxy.settings.onChange.fire({}),
    f => f.revoke(required[1]),
    f => { f.resetting = true; }
  ]) {
    const f = fixture();
    await tick();
    let release;
    const replies = [];
    f.chrome.storage.local.get = (_, cb) => { release = () => cb(f.data); };
    f.authEvent.fire(challenge, r => replies.push(r));
    await tick();
    assert.deepEqual(await f.ask(), {});
    invalidate(f);
    release(); release();
    await tick();
    assert.deepEqual(replies, [{}]);
  }
});

test('last permission check cannot return a stale credential', async () => {
  const f = fixture();
  await tick();
  let release;
  f.matches = () => {
    f.chrome.permissions.contains = (_, cb) => { release = cb; };
    return true;
  };
  const result = f.ask();
  await tick();
  f.chrome.storage.onChanged.fire({ serverList: {} }, 'local');
  release(true);
  assert.deepEqual(await result, {});
});

test('bounded retry tracking refuses new work instead of evicting a live request', async () => {
  const f = fixture();
  await tick();
  for (let i = 0; i < 2048; i++) {
    assert.deepEqual(await f.ask({ requestId: String(i) }), success);
  }
  assert.deepEqual(await f.ask({ requestId: 'overflow' }), {});
  assert.deepEqual(await f.ask({ requestId: '0' }), { cancel: true });
});

test('timeout replies once, even if a late read overlaps a new attempt', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const f = fixture();
  await tick();
  const original = f.chrome.storage.local.get;
  let release;
  const replies = [];
  f.chrome.storage.local.get = (_, cb) => { release = cb; };
  f.authEvent.fire(challenge, r => replies.push(r));
  await tick();
  t.mock.timers.tick(3100);
  assert.deepEqual(replies, [{}]);
  f.chrome.storage.local.get = original;
  const next = f.ask();
  release(f.data);
  assert.deepEqual(await next, success);
  assert.deepEqual(replies, [{}]);
  assert.deepEqual(await f.ask(), { cancel: true });
  t.mock.timers.tick(301000);
  assert.deepEqual(await f.ask(), success);
});

test('final reads detect an unseen proxy takeover, active server switch or credential revision change', async () => {
  for (const change of [
    f => { f.settings.levelOfControl = 'controlled_by_other_extensions'; },
    f => { f.settings.value.mode = 'system'; },
    f => { f.data.activeServerId = 'another'; },
    f => { f.data.proxyAuthRevision = 2; f.data.proxyCredentials = []; },
    f => { f.granted.delete('webRequest'); },
  ]) {
    const f = fixture(); await tick(); f.data.proxyAuthRevision = 1;
    f.matches = () => { change(f); return true; };
    assert.deepEqual(await f.ask(), {}, String(change));
  }
});

test('a retry after a different challenge, a revocation or a login change is not cancelled or answered again', async () => {
  for (const change of [
    f => { f.data.proxyAuthRevision = 2; },
    f => { f.settings.levelOfControl = 'controlled_by_other_extensions'; },
    f => { f.revoke('webRequest'); f.grant('webRequest'); },
  ]) {
    const f = fixture(); await tick(); assert.deepEqual(await f.ask(), success);
    assert.deepEqual(await f.ask({ challenger: { host: 'other.example', port: 8080 } }), {});
    change(f); await tick(); assert.deepEqual(await f.ask(), {});
  }
});

test('queued credential save guard cannot outlive revocation even after a re-grant', async () => {
  const f = fixture(); await tick();
  const provider = auth.create({ chrome: f.chrome, matchesProxy: () => true });
  provider.attach(); await tick();
  const stale = provider.saveGuard();
  f.revoke('webRequest'); f.grant('webRequest'); await tick();
  assert.equal(await stale(), false);
  assert.equal(await provider.saveGuard()(), true);
});
