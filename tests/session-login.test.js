'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const configuration = require('../js/configuration.js');
const store = require('../js/configuration-store.js');
const auth = require('../js/proxy-auth.js');

const tick = () => new Promise(resolve => setImmediate(resolve));
const server = { id: 'a', name: 'Proxy', scheme: 'HTTPS', host: 'proxy.example', port: 8443 };
const login = { username: 'fixture-user', password: '  fixture-password ' };
const change = { id: server.id, ...login, sessionOnly: true };
function event() {
  const listeners = new Set();
  return {
    addListener(fn) { listeners.add(fn); },
    removeListener(fn) { listeners.delete(fn); },
    fire(...args) { for (const fn of [...listeners]) fn(...args); }
  };
}
function fixture() {
  const local = { serverList: [server], activeServerId: server.id };
  const session = { unrelated: { ...login } };
  const writes = [];
  const settings = { levelOfControl: 'controlled_by_this_extension', value: { mode: 'fixed_servers' } };
  const onAuthRequired = event();
  function area(data) {
    return {
      get(keys, done) {
        const selected = keys === null ? Object.keys(data) : keys;
        done(structuredClone(Object.fromEntries(selected.filter(key => Object.hasOwn(data, key)).map(key => [key, data[key]]))));
      },
      set(items, done) {
        if (data === local) writes.push(structuredClone(items));
        Object.assign(data, structuredClone(items));
        done();
      },
      remove(keys, done) { for (const key of keys) delete data[key]; done(); }
    };
  }
  const chrome = {
    runtime: {},
    storage: { local: area(local), session: area(session), onChanged: event() },
    permissions: { contains: (_, done) => done(true), onAdded: event(), onRemoved: event() },
    webRequest: { onAuthRequired },
    proxy: { settings: { get: (_, done) => done(structuredClone(settings)), onChange: event() } }
  };
  const config = store.create({ chrome, configuration });
  const provider = auth.create({ chrome, matchesProxy: () => true });
  provider.attach();
  function save(proxyAuth, serverList = local.serverList, guard = provider.saveGuard()) {
    const baseline = { serverList: { exists: true, value: local.serverList }, proxyAuthRevision: local.proxyAuthRevision ?
      { exists: true, value: local.proxyAuthRevision } : { exists: false } };
    return config.save({ serverList }, baseline, proxyAuth, guard);
  }
  let request = 0;
  function ask(requestId = String(++request)) {
    return new Promise(resolve => onAuthRequired.fire({ requestId, isProxy: true, statusCode: 407, scheme: 'Basic',
      challenger: { host: server.host, port: server.port } }, resolve));
  }
  function rejectWrite(_, done) {
    chrome.runtime.lastError = { message: 'private error' };
    try { done(); } finally { delete chrome.runtime.lastError; }
  }
  return { local, session, chrome, config, settings, writes, save, ask, rejectWrite };
}

test('only the committed reference enables a session login; replies and local writes contain no secret', async () => {
  const f = fixture();
  const commit = f.chrome.storage.local.set;
  let release;
  f.chrome.storage.local.set = (...args) => { release = () => commit(...args); };
  const saving = f.save(change);
  await tick();
  assert.equal(typeof release, 'function');
  assert.equal(Object.keys(f.session).length, 2);
  assert.deepEqual(await f.ask(), {});
  release();
  assert.deepEqual(await saving, { serverList: [server], proxyAuthRevision: 1 });
  const { id, scheme, host, port } = server;
  const [{ sessionKey }] = f.local.proxyCredentials;
  assert.ok(store.isSessionKey(sessionKey));
  assert.deepEqual(f.local.proxyCredentials, [{ id, scheme, host, port, sessionKey }]);
  assert.doesNotMatch(JSON.stringify(f.writes), /fixture-|username|password/);
  assert.deepEqual(f.session[sessionKey], login);
  assert.deepEqual(await f.ask('same'), { authCredentials: login });
  assert.deepEqual(await f.ask('same'), { cancel: true });
  delete f.session[sessionKey];
  assert.deepEqual(await f.ask(), {});
});

test('rotation preserves old login on failure and never reuses the previous key', async () => {
  const f = fixture();
  await f.save(change);
  const old = structuredClone(f.local);
  const key = old.proxyCredentials[0].sessionKey;
  const set = f.chrome.storage.local.set;
  f.chrome.storage.local.set = f.rejectWrite;
  const replacement = { ...change, password: 'new' };
  await assert.rejects(f.save(replacement), { code: 'storage_failed', message: 'storage_failed' });
  assert.deepEqual(f.local, old);
  assert.deepEqual(f.session, { unrelated: login, [key]: login });
  assert.deepEqual(await f.ask(), { authCredentials: login });
  f.chrome.storage.local.set = set;
  const [saved, stale] = await Promise.allSettled([f.save(replacement), f.save(change)]);
  assert.equal(saved.value.proxyAuthRevision, 2);
  assert.equal(stale.reason.code, 'config_changed');
  const next = f.local.proxyCredentials[0].sessionKey;
  assert.notEqual(key, next);
  assert.deepEqual(f.session, { unrelated: login, [next]: { ...login, password: 'new' } });
  assert.deepEqual(await f.ask(), { authCredentials: f.session[next] });
});

test('staging and rolling back a new key do not interrupt authentication with the committed key', async () => {
  const f = fixture();
  await f.save(change);
  const area = f.chrome.storage.session;
  const { get, set, remove } = area;
  let release;
  area.get = (keys, done) => {
    area.get = get;
    release = () => get(keys, done);
  };
  const pending = f.ask();
  await tick();
  area.set = (items, done) => {
    f.chrome.storage.onChanged.fire({ [Object.keys(items)[0]]: { newValue: login } }, 'session');
    set(items, done);
  };
  area.remove = (keys, done) => {
    f.chrome.storage.onChanged.fire({ [keys[0]]: { oldValue: login } }, 'session');
    remove(keys, done);
  };
  f.chrome.storage.local.set = f.rejectWrite;
  await assert.rejects(f.save({ ...change, password: 'new' }), { code: 'storage_failed' });
  release();
  assert.deepEqual(await pending, { authCredentials: login });
});

test('unsupported session, invalid input and failed staging never fall back to local credentials', async () => {
  const f = fixture();
  for (const patch of [{ sessionOnly: 'true' }, { username: 'x:y' }, { password: '' }, { clear: true },
    { sessionKey: 'unrelated' }, { id: 'missing' }]) {
    await assert.rejects(f.save({ ...change, ...patch }), { code: 'invalid_proxy_auth' });
  }
  await assert.rejects(f.save(change, [{ ...server, scheme: 'SOCKS5' }]), { code: 'invalid_proxy_auth' });
  f.chrome.storage.session.set = (items, done) => { Object.assign(f.session, items); f.rejectWrite(items, done); };
  await assert.rejects(f.save(change), { code: 'storage_failed' });
  delete f.chrome.storage.session;
  await assert.rejects(f.save(change), { code: 'session_unavailable' });
  assert.deepEqual(f.session, { unrelated: login });
  assert.equal(f.writes.length, 0);
  await f.save({ id: server.id, ...login });
  assert.deepEqual(await f.ask(), { authCredentials: login });
});

test('revocation and regrant during staging block publication and remove the staged key', async () => {
  const f = fixture();
  const set = f.chrome.storage.session.set;
  f.chrome.storage.session.set = (items, done) => {
    const change = { permissions: ['webRequest'] };
    f.chrome.permissions.onRemoved.fire(change);
    f.chrome.permissions.onAdded.fire(change);
    set(items, done);
  };
  await assert.rejects(f.save(change), { code: 'invalid_proxy_auth' });
  assert.equal(f.writes.length, 0);
  assert.deepEqual(f.session, { unrelated: login });
});

test('rename retains binding; clear, endpoint change, deletion or persistent replacement retire just that key', async () => {
  const other = { ...server, id: 'b' };
  for (const [edit, servers] of [
    [{ id: 'b', clear: true }], [undefined, [server, { ...other, port: 8080 }]],
    [undefined, [server]], [{ id: 'b', ...login }]
  ]) {
    const f = fixture();
    await f.save(change, [server, other]);
    await f.save({ ...change, id: 'b' });
    const [a, b] = f.local.proxyCredentials;
    assert.notEqual(a.sessionKey, b.sessionKey);
    await f.save(undefined, [server, { ...other, name: 'Renamed' }]);
    assert.equal(f.local.proxyAuthRevision, 2);
    assert.deepEqual(f.session[b.sessionKey], login);
    await f.save(edit, servers);
    assert.equal(f.local.proxyAuthRevision, 3);
    assert.deepEqual(f.session, { unrelated: login, [a.sessionKey]: login });
    assert.deepEqual(await f.ask(), { authCredentials: login });
  }
});

test('external restore diff and reset cleanup are confined to proxy session keys', async () => {
  const f = fixture();
  await f.save(change, [server, { ...server, id: 'b' }]);
  await f.save({ ...change, id: 'b' });
  const [a, b] = f.local.proxyCredentials;
  f.local.proxyCredentials = [b];
  f.chrome.storage.onChanged.fire({ proxyCredentials: {
    oldValue: [a, b, { sessionKey: 'unrelated' }], newValue: [b]
  } }, 'local');
  await tick();
  assert.deepEqual(f.session, { unrelated: login, [b.sessionKey]: login });
  delete f.local.proxyCredentials;
  await f.config.run(f.config.clearSessionLogins);
  assert.deepEqual(f.session, { unrelated: login });
});

test('no reply for missing, malformed, ambiguous or mismatched session records', async () => {
  for (const corrupt of [
    (f, record) => { record.host = 'different.example'; },
    (f, record) => { record.sessionKey = 'unrelated'; },
    (f, record) => { f.session[record.sessionKey].password = ''; },
    (f, record) => { Object.assign(record, login); delete f.session[record.sessionKey]; },
    (f, record) => { f.local.proxyCredentials.push(record); },
    f => { delete f.chrome.storage.session; },
    f => { f.chrome.storage.session.get = async () => { throw Error(); }; }
  ]) {
    const f = fixture();
    await f.save(change);
    corrupt(f, f.local.proxyCredentials[0]);
    assert.deepEqual(await f.ask(), {}, String(corrupt));
  }
});

test('late session callbacks cannot bypass permission, owner, binding, revision or session rechecks', async () => {
  for (const invalidate of [
    f => f.chrome.permissions.onRemoved.fire({ permissions: ['webRequest'] }),
    f => { f.chrome.permissions.contains = (_, done) => done(false); },
    f => { f.settings.levelOfControl = 'controlled_by_other_extensions'; },
    f => { f.local.proxyAuthRevision++; },
    f => { f.local.proxyCredentials = []; },
    f => { f.local.activeServerId = 'b'; },
    (f, key) => { delete f.session[key]; },
    (f, key) => f.chrome.storage.onChanged.fire({ [key]: { oldValue: login } }, 'session')
  ]) {
    const f = fixture();
    await f.save(change);
    const get = f.chrome.storage.session.get;
    f.chrome.storage.session.get = (keys, done) => get(keys, values => {
      f.chrome.storage.session.get = get;
      invalidate(f, keys[0]);
      done(values);
    });
    assert.deepEqual(await f.ask(), {}, String(invalidate));
  }
});
