'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const configuration = require('../js/configuration.js');
const { create } = require('../js/configuration-store.js');
const { create: createCloud } = require('../js/cloud-sync.js');
const clone = value => JSON.parse(JSON.stringify(value));
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture(initial = {}) {
  const data = { userRules: ['old.example'], userWhitelist: [], serverList: [], activeServerId: '', ...initial };
  const state = { reads: 0, writes: [], hold: false, held: [], fail: null };
  const chrome = { runtime: { lastError: null }, storage: { local: {
    get(keys, callback) {
      state.reads++;
      queueMicrotask(() => {
        chrome.runtime.lastError = state.fail === 'get' ? { message: 'private storage detail' } : null;
        const selected = keys === null ? Object.keys(data) : keys;
        const result = Object.fromEntries(selected.filter(key => Object.hasOwn(data, key)).map(key => [key, clone(data[key])]));
        try { callback(result); } finally { chrome.runtime.lastError = null; }
      });
    },
    set(items, callback) {
      const commit = () => {
        chrome.runtime.lastError = state.fail === 'set' ? { message: 'private storage detail' } : null;
        if (!chrome.runtime.lastError) { Object.assign(data, clone(items)); state.writes.push(clone(items)); }
        try { callback(); } finally { chrome.runtime.lastError = null; }
      };
      if (state.hold) { state.hold = false; state.held.push(commit); }
      else queueMicrotask(commit);
    },
    remove(keys, callback) {
      queueMicrotask(() => { for (const key of keys) delete data[key]; callback(); });
    },
  } } };
  const store = create({ chrome, configuration });
  const expected = keys => Object.fromEntries(keys.map(key => [key, Object.hasOwn(data, key) ?
    { exists: true, value: clone(data[key]) } : { exists: false }]));
  return { data, state, chrome, store, expected };
}

test('configuration save validates and compares an exact per-field baseline before writing', async () => {
  const f = fixture();
  const saved = await f.store.save({ userRules: [' EXAMPLE.com ', 'example.com'] }, f.expected(['userRules']));
  assert.deepEqual(saved.userRules, ['example.com']);
  assert.deepEqual(f.data.userRules, ['example.com']);
  await assert.rejects(f.store.save({ userRules: ['stale.example'] }, { userRules: { exists: true, value: ['old.example'] } }), { code: 'config_changed' });
  assert.deepEqual(f.data.userRules, ['example.com']);
  assert.equal(f.state.writes.length, 1);
});

test('absent, present-null and reordered object baseline values are distinguished correctly', async () => {
  const f = fixture({ davUser: null, serverList: [{ id: 'main', name: 'Proxy', scheme: 'HTTP', host: '127.0.0.1', port: 7890 }], activeServerId: 'main' });
  await assert.rejects(f.store.save({ davUser: 'user' }, { davUser: { exists: false } }), { code: 'config_changed' });
  await f.store.save({ davUser: 'user', theme: 'dark' }, { davUser: { exists: true, value: null }, theme: { exists: false } });
  const server = f.data.serverList[0];
  const reversed = Object.fromEntries(Object.entries(server).reverse());
  await f.store.save({ serverList: [server] }, { serverList: { exists: true, value: [reversed] } });
  assert.equal(f.data.davUser, 'user');
  assert.equal(f.data.theme, 'dark');
});

test('internal diagnostic/runtime/undo keys and unknown keys reject the entire credential write', async () => {
  for (const key of ['diagnosticSession', 'diagnosticRuleUndo', 'diagnosticUiState', 'diagnosticAutoCapture', 'diagnosticAutoRecords', 'proxyRuntimeStatus', 'cloudRestoreUndo', 'pacScriptData', '__proto__', 'unknown']) {
    const f = fixture();
    const items = JSON.parse(JSON.stringify({ gitToken: 'private-token', [key]: 'injected' }));
    await assert.rejects(f.store.save(items, { gitToken: { exists: false }, [key]: { exists: false } }), { code: 'invalid_configuration' });
    assert.equal(f.data.gitToken, undefined);
    assert.equal(f.state.writes.length, 0);
  }
});

test('known credentials and preferences have bounded types without logging their contents', async () => {
  const f = fixture();
  const items = { gitToken: 'private-token', davUrl: 'https://backup.example/dav/', davUser: 'user', davPass: 'private-password',
    syncProvider: 'webdav', autoSync: true, theme: 'light', appLanguage: 'zh_CN' };
  await f.store.save(items, f.expected(Object.keys(items)));
  assert.equal(f.data.davPass, 'private-password');
  for (const [key, value] of [['gitToken', 123], ['davPass', 'x'.repeat(4097)], ['theme', 'invalid'], ['autoSync', 'yes']]) {
    await assert.rejects(f.store.save({ [key]: value }, f.expected([key])), error =>
      error.code === 'invalid_configuration' && error.message === 'invalid_configuration' && !error.message.includes('private'));
  }
});

test('fallback policy and local-only setup/test preferences use validated serialized saves', async () => {
  const f = fixture({ serverSetupPending: true });
  const items = { proxyFallbackDirect: false, serverSetupPending: false, latencyTestUrl: 'https://test.example/check' };
  await f.store.save(items, f.expected(Object.keys(items)));
  assert.equal(f.data.proxyFallbackDirect, false);
  assert.equal(f.data.serverSetupPending, false);
  assert.equal(f.data.latencyTestUrl, 'https://test.example/check');
  await f.store.save({ latencyTestUrl: '' }, f.expected(['latencyTestUrl']));
  assert.equal(f.data.latencyTestUrl, '');
  for (const [key, value] of [['proxyFallbackDirect', 'false'], ['proxyFallbackDirect', null],
    ['serverSetupPending', true], ['latencyTestUrl', 'http://test.example/'],
    ['latencyTestUrl', 'https://user:password@test.example/'], ['latencyTestUrl', 'https://test.example/#token'],
    ['latencyTestUrl', 'not a URL']]) {
    await assert.rejects(f.store.save({ [key]: value }, f.expected([key])), { code: 'invalid_configuration' });
  }
  await assert.rejects(f.store.save({ proxyFallbackDirect: true }, { proxyFallbackDirect: { exists: false } }), { code: 'config_changed' });
  assert.equal(f.data.proxyFallbackDirect, false);
});

test('empty server lists and active IDs are valid, while invalid IDs and malformed rules are rejected', async () => {
  const f = fixture();
  await f.store.save({ serverList: [], activeServerId: '', tempRules: ['temporary.example'], gfwlistUrl: 'https://partially-typed' },
    f.expected(['serverList', 'activeServerId', 'tempRules', 'gfwlistUrl']));
  assert.deepEqual(f.data.serverList, []);
  assert.equal(f.data.gfwlistUrl, 'https://partially-typed');
  await assert.rejects(f.store.save({ activeServerId: 'missing' }, f.expected(['activeServerId'])), { code: 'invalid_configuration' });
  await assert.rejects(f.store.save({ userRules: ['valid.example', 123] }, f.expected(['userRules'])), { code: 'invalid_rules' });
  await f.store.save({ gfwlistUrl: 'h' }, f.expected(['gfwlistUrl']));
  assert.equal(f.data.gfwlistUrl, 'h');
});

test('subscription metadata and all required optimistic-baseline fields are checked', async () => {
  const f = fixture();
  await assert.rejects(f.store.save({ userRules: [] }, {}), { code: 'invalid_configuration' });
  await assert.rejects(f.store.save({ userRules: [] }, { userRules: { exists: true } }), { code: 'invalid_configuration' });
  await assert.rejects(f.store.save({ gfwDomains: ['site.example'], ruleCount: 2 },
    f.expected(['gfwDomains', 'ruleCount'])), { code: 'invalid_configuration' });
  await f.store.save({ gfwDomains: ['site.example'], ruleCount: 1, lastUpdate: '2026-10-13' }, f.expected(['gfwDomains', 'ruleCount', 'lastUpdate']));
  assert.equal(f.data.ruleCount, 1);
});

test('automatic subscription preferences are bounded and require the saved source under the same lease', async () => {
  const f = fixture({ gfwlistUrl: 'https://source.example/list' });
  const items = { gfwAutoUpdate: true, gfwUpdateIntervalHours: 24 };
  await assert.rejects(f.store.save(items, f.expected(Object.keys(items))), { code: 'invalid_configuration', field: 'gfwlistUrl' });
  await f.store.save(items, f.expected([...Object.keys(items), 'gfwlistUrl']));
  assert.equal(f.data.gfwAutoUpdate, true);
  for (const [key, value] of [['gfwAutoUpdate', 'true'], ['gfwUpdateIntervalHours', 0], ['gfwUpdateIntervalHours', '24'], ['gfwUpdateIntervalHours', 25], ['gfwAutoUpdateStatus', { result: 'updated' }]]) {
    await assert.rejects(f.store.save({ [key]: value }, f.expected([key])), { code: 'invalid_configuration' });
  }
  const before = f.expected(['gfwAutoUpdate', 'gfwlistUrl']);
  f.data.gfwlistUrl = 'https://new-source.example/list';
  await assert.rejects(f.store.save({ gfwAutoUpdate: true }, before), { code: 'config_changed', field: 'gfwlistUrl' });
  for (const source of ['', 'not a URL', 'file:///list', 'https://user:secret@source.example/list']) {
    f.data.gfwlistUrl = source;
    await assert.rejects(f.store.save({ gfwAutoUpdate: true }, f.expected(['gfwAutoUpdate', 'gfwlistUrl'])), { code: 'invalid_configuration', field: 'gfwlistUrl' });
  }
  await f.store.save({ gfwAutoUpdate: false, gfwUpdateIntervalHours: 168 }, f.expected(['gfwAutoUpdate', 'gfwUpdateIntervalHours']));
  assert.equal(f.data.gfwAutoUpdate, false, 'disabling remains possible with a missing or invalid source');
});

test('a cloud-style mutation holds its lease from reading until its delayed commit; stale UI saves wait then reject', async () => {
  const f = fixture();
  const baseline = f.expected(['userRules']);
  f.state.hold = true;
  const restore = f.store.run(async () => {
    const before = await new Promise(resolve => f.chrome.storage.local.get(['userRules'], resolve));
    await new Promise(resolve => f.chrome.storage.local.set({ userRules: ['cloud.example'], cloudRestoreUndo: { before } }, resolve));
  });
  await tick();
  assert.equal(f.state.held.length, 1);
  const reads = f.state.reads;
  let done = false;
  const save = f.store.save({ userRules: ['old.example', 'ui.example'] }, baseline).finally(() => { done = true; });
  // Attach a rejection handler now; the delayed lease must not cause an unhandled rejection.
  const rejected = assert.rejects(save, { code: 'config_changed' });
  await tick();
  assert.equal(done, false);
  assert.equal(f.state.reads, reads, 'UI cannot read-and-write inside a restore commit lease');
  f.state.held.shift()();
  await restore;
  await rejected;
  assert.deepEqual(f.data.userRules, ['cloud.example']);
  assert.ok(f.data.cloudRestoreUndo);
  assert.equal(f.state.writes.length, 1);
});

test('a delayed UI write blocks every later configuration mutation until Chrome confirms it', async () => {
  const f = fixture();
  f.state.hold = true;
  const first = f.store.save({ userRules: ['first.example'] }, f.expected(['userRules']));
  await tick();
  let entered = false;
  const later = f.store.run(() => { entered = true; });
  await tick();
  assert.equal(entered, false);
  f.state.held.shift()();
  await first; await later;
  assert.equal(entered, true);
});

test('failed read/write operations report only a safe category and permit a later retry', async () => {
  for (const method of ['get', 'set']) {
    const f = fixture(); f.state.fail = method;
    await assert.rejects(f.store.save({ userRules: ['new.example'] }, f.expected(['userRules'])), { code: 'storage_failed', message: 'storage_failed' });
    f.state.fail = null;
    await f.store.save({ userRules: ['new.example'] }, f.expected(['userRules']));
    assert.deepEqual(f.data.userRules, ['new.example']);
  }
});

for (const phase of ['apply', 'undo']) {
  test(`real cloud ${phase} and UI SAVE share the same delayed-commit mutation lease`, async t => {
    const f = fixture({ syncProvider: 'webdav', davUrl: 'https://backup.example/dav/', davUser: 'user', davPass: 'private' });
    const service = createCloud({ chrome: f.chrome, configuration, mutateConfiguration: fn => f.store.run(fn),
      fetch: async () => ({ ok: true, status: 200, headers: { get: () => null },
        text: async () => JSON.stringify({ backupVer: 5, userRules: ['cloud.example'] }) }),
      uuid: () => 'cloud-id', refresh: async () => {}, report() {} });
    t.after(() => service.dispose());
    await service.ready;
    const preview = await service.preview();
    if (phase === 'undo') await service.apply(preview.previewId);
    const baseline = f.expected(['userRules']);
    f.state.hold = true;
    const cloudOperation = phase === 'apply' ? service.apply(preview.previewId) : service.undo();
    await tick();
    assert.equal(f.state.held.length, 1);
    const reads = f.state.reads;
    let uiFinished = false;
    const uiSave = f.store.save({ userRules: ['ui.example'] }, baseline).finally(() => { uiFinished = true; });
    const rejected = assert.rejects(uiSave, { code: 'config_changed' });
    await tick();
    assert.equal(uiFinished, false);
    assert.equal(f.state.reads, reads, 'UI comparison must wait until the cloud write truly commits');
    f.state.held.shift()();
    await cloudOperation;
    await rejected;
    assert.deepEqual(f.data.userRules, [phase === 'apply' ? 'cloud.example' : 'old.example']);
  });
}

test('read timeouts safely release the queue and a late read cannot dispatch an obsolete write', async () => {
  const f = fixture();
  let lateRead; let reads = 0;
  const originalGet = f.chrome.storage.local.get;
  f.chrome.storage.local.get = (keys, callback) => {
    if (++reads === 1) lateRead = callback;
    else originalGet(keys, callback);
  };
  const store = create({ chrome: f.chrome, configuration, readTimeout: 15 });
  const first = store.save({ userRules: ['stale.example'] }, f.expected(['userRules']));
  const rejected = assert.rejects(first, { code: 'storage_timeout' });
  const second = store.save({ userRules: ['latest.example'] }, f.expected(['userRules']));
  await rejected; await second;
  lateRead({ userRules: ['old.example'] });
  await tick();
  assert.deepEqual(f.data.userRules, ['latest.example']);
  assert.equal(f.state.writes.length, 1);
});

test('explicit annotations use exact CAS baselines and never replace a newer note', async () => {
  const f = fixture();
  const first = { version: 1, entries: [{ type: 'userRules', rule: 'old.example', note: 'First note', group: 'Work' }] };
  const baseline = f.expected(['ruleAnnotations', 'userRules', 'userWhitelist', 'tempRules']);
  await f.store.save({ ruleAnnotations: first }, baseline);
  assert.deepEqual(f.data.ruleAnnotations, first);
  await assert.rejects(f.store.save({ ruleAnnotations: { version: 1, entries: [] } }, baseline), { code: 'config_changed' });
  assert.deepEqual(f.data.ruleAnnotations, first);
  await assert.rejects(f.store.save({ ruleAnnotations: { version: 1, entries: [{ ...first.entries[0], note: 'x'.repeat(301) }] } },
    f.expected(['ruleAnnotations'])), { code: 'invalid_annotations' });
  assert.equal(f.state.writes.length, 1);
});

test('rule dependency baselines protect note edits from simultaneous rule deletion', async () => {
  const f = fixture();
  const expected = f.expected(['ruleAnnotations', 'userRules', 'userWhitelist', 'tempRules']);
  f.data.userRules = [];
  await assert.rejects(f.store.save({ ruleAnnotations: { version: 1, entries: [{ type: 'userRules', rule: 'old.example', note: 'draft', group: '' }] } }, expected), { code: 'config_changed' });
  assert.equal(f.data.ruleAnnotations, undefined);
});

test('last-good subscription snapshots commit atomically with the list and reject stale replacements', async () => {
  const f = fixture({ gfwDomains: ['old.example'], ruleCount: 1, lastUpdate: 'before', gfwlistUrl: 'https://rules.example/list' });
  const snapshot = { version: 1, domains: ['old.example'], url: f.data.gfwlistUrl, lastUpdate: 'before', createdAt: 100 };
  const expected = f.expected(['gfwDomains', 'ruleCount', 'lastUpdate', 'gfwlistUrl', 'gfwPrevious']);
  await f.store.save({ gfwDomains: ['new.example'], ruleCount: 1, lastUpdate: 'after', gfwPrevious: snapshot }, expected);
  assert.deepEqual(f.data.gfwPrevious, snapshot);
  assert.deepEqual(f.data.gfwDomains, ['new.example']);
  assert.equal(f.state.writes.length, 1);
  await assert.rejects(f.store.save({ gfwPrevious: null }, { gfwPrevious: { exists: false } }), { code: 'config_changed' });
  await assert.rejects(f.store.save({ gfwPrevious: { ...snapshot, domains: [] } }, f.expected(['gfwPrevious'])), { code: 'invalid_configuration' });
});


test('first auto-upload consent and a new destination fence old pending work atomically', async () => {
  const f = fixture({ cloudSyncPending: { revision: 'old' }, cloudRestorePreview: { id: 'old' } });
  await f.store.save({ autoSync: true }, f.expected(['autoSync']));
  assert.deepEqual(f.state.writes, [{ autoSync: true, cloudSyncNeedsChoice: true, cloudSyncPending: null, cloudRestorePreview: null }]);
  f.data.cloudSyncNeedsChoice = false;
  await f.store.save({ autoSync: true }, f.expected(['autoSync']));
  assert.equal(f.data.cloudSyncNeedsChoice, false);
  await f.store.save({ gitToken: 'fixture' }, f.expected(['gitToken']));
  assert.equal(f.data.cloudSyncNeedsChoice, true);
  f.data.cloudSyncNeedsChoice = false;
  await f.store.save({ davUrl: 'https://unused.example/' }, f.expected(['davUrl']));
  assert.equal(f.data.cloudSyncNeedsChoice, false, 'inactive provider is not a destination change');
  await f.store.save({ syncProvider: 'webdav' }, f.expected(['syncProvider']));
  assert.equal(f.data.cloudSyncNeedsChoice, true);
  await assert.rejects(f.store.save({ cloudSyncNeedsChoice: false }, f.expected(['cloudSyncNeedsChoice'])), { code: 'invalid_configuration' });
});

test('applied subscription source is local metadata and must not accept an unsafe URL', async () => {
  const f = fixture();
  for (const source of ['javascript:bad', 'https://user:pass@x.example/rules']) {
    await assert.rejects(f.store.save({ gfwAppliedUrl: source }, f.expected(['gfwAppliedUrl'])), { code: 'invalid_configuration' });
  }
  const data = { backupVer: 5, gfwlistUrl: 'https://a.example/', gfwAppliedUrl: 'https://b.example/' };
  assert.deepEqual(configuration.validateBackup(data), { gfwlistUrl: data.gfwlistUrl });
});

test('a new account cannot be raced by a delayed preview commit from the old account', async t => {
  const f = fixture({ syncProvider: 'webdav', davUrl: 'https://backup.example/', davUser: 'old' });
  const cloud = createCloud({ chrome: f.chrome, configuration, mutateConfiguration: f.store.run,
    fetch: async () => ({ ok: true, text: async () => JSON.stringify({ backupVer: 5, userRules: ['remote.example'] }) }) });
  t.after(() => cloud.dispose()); await cloud.ready;
  f.state.hold = true;
  const pending = cloud.preview(); await tick();
  assert.equal(f.state.held.length, 1);
  const save = f.store.save({ davUser: 'new' }, f.expected(['davUser'])); await tick();
  assert.equal(f.data.davUser, 'old');
  f.state.held.shift()(); const { previewId } = await pending; await save;
  assert.equal(f.data.cloudRestorePreview, null); assert.equal(f.data.cloudSyncNeedsChoice, true);
  await assert.rejects(cloud.apply(previewId), { code: 'preview_expired' });
  assert.deepEqual(f.data.userRules, ['old.example']);
});

test('account revisions fence stale pages and retire only the previous destination’s undo record', async () => {
  const f = fixture({ syncProvider: 'webdav', davUser: 'A', cloudRestoreUndo: { before: { userRules: [] } }, lastSyncTime: 'old' });
  const stale = f.expected(['davUser', 'cloudAccountRevision']);
  await f.store.save({ gitToken: 'unused' }, f.expected(['gitToken']));
  assert.ok(f.data.cloudRestoreUndo); assert.equal(f.data.cloudAccountRevision, undefined);
  const first = await f.store.save({ davUser: 'B' }, stale);
  assert.equal(first.cloudAccountRevision, 1); assert.equal(f.data.cloudRestoreUndo, null);
  assert.equal(f.data.lastSyncTime, null);
  const second = await f.store.save({ davUser: 'A' }, f.expected(['davUser', 'cloudAccountRevision']));
  assert.equal(second.cloudAccountRevision, 2); assert.equal(f.data.cloudSyncNeedsChoice, true);
  await assert.rejects(f.store.save({ davUser: 'C' }, stale), { code: 'config_changed' });
  await assert.rejects(f.store.save({ cloudAccountRevision: 1 }, f.expected(['cloudAccountRevision'])), { code: 'invalid_configuration' });
});

const authServer = { id: 'proxy-a', name: 'A', scheme: 'HTTPS', host: 'proxy.example', port: 8443 };
const login = { id: authServer.id, username: 'fixture-username', password: '  fixture-password  ' };
const authKeys = ['serverList', 'proxyAuthRevision'];

test('proxy login and server are committed together with revision-only replies and stale editor protection', async () => {
  const f = fixture({ serverList: [authServer], activeServerId: authServer.id });
  const baseline = f.expected(authKeys);
  const save = change => f.store.save({ serverList: [authServer] }, baseline, change);
  const [first, second] = await Promise.allSettled([save(login), save({ ...login, password: 'new' })]);
  assert.deepEqual(first.value, { serverList: [authServer], proxyAuthRevision: 1 });
  assert.equal(second.reason.code, 'config_changed');
  assert.equal(f.state.writes.length, 1);
  assert.equal(f.state.writes[0].proxyCredentials[0].password, login.password);
  assert.deepEqual(f.data.serverList, [authServer]);
  assert.doesNotMatch(JSON.stringify(first), /fixture-/);
  const renamed = { ...authServer, name: 'new name' };
  await f.store.save({ serverList: [renamed] }, f.expected(authKeys));
  assert.equal(f.data.proxyCredentials[0].password, login.password);
  f.state.fail = 'set';
  await assert.rejects(f.store.save({ serverList: [authServer] }, f.expected(authKeys), { id: login.id, clear: true }), { code: 'storage_failed' });
  assert.equal(f.data.proxyAuthRevision, 1); assert.equal(f.data.proxyCredentials.length, 1);
  f.state.fail = null;
  await f.store.save({ serverList: [renamed] }, f.expected(authKeys), { id: login.id, clear: true });
  assert.equal(f.data.proxyAuthRevision, 2); assert.deepEqual(f.data.proxyCredentials, []);
});

test('login binding never follows a changed endpoint, a deleted server or another server sharing the address', async () => {
  for (const patch of [{ scheme: 'HTTP' }, { scheme: 'SOCKS5' }, { host: 'other.example' }, { port: 8444 }, null]) {
    const other = { ...authServer, id: 'proxy-b' };
    const serverList = [authServer, other];
    const f = fixture({ serverList, activeServerId: other.id });
    await f.store.save({ serverList }, f.expected(authKeys), login);
    await f.store.save({ serverList }, f.expected(authKeys), { ...login, id: other.id, username: 'other-user' });
    await f.store.save({ serverList: patch ? [{ ...authServer, ...patch }, other] : [other] }, f.expected(authKeys));
    assert.deepEqual(f.data.proxyCredentials.map(item => item.username), ['other-user']);
    assert.equal(f.data.proxyAuthRevision, 3);
  }
});

test('invalid proxy credentials, stale revision-free updates and raw internal keys fail without a partial write', async () => {
  const f = fixture({ serverList: [authServer], activeServerId: authServer.id });
  const items = { serverList: [authServer] };
  for (const patch of [{ id: 'missing' }, { username: '    ' }, { username: 'a:b' }, { username: 'u\n' }, { password: '' },
    { password: 'pw\r' }, { password: 'x'.repeat(2049) }, { username: 'x'.repeat(513) }, { clear: true }, { host: 'evil.example' }]) {
    await assert.rejects(f.store.save(items, f.expected(authKeys), { ...login, ...patch }), { code: 'invalid_proxy_auth' });
  }
  await assert.rejects(f.store.save(items, f.expected(['serverList']), login), { code: 'invalid_proxy_auth' });
  await assert.rejects(f.store.save({ serverList: [{ ...authServer, scheme: 'SOCKS4' }] }, f.expected(authKeys), login), { code: 'invalid_proxy_auth' });
  for (const key of ['proxyAuthRevision', 'proxyCredentials']) {
    await assert.rejects(f.store.save({ [key]: 1 }, f.expected([key])), { code: 'invalid_configuration' });
  }
  assert.equal(f.state.writes.length, 0);
});

test('a legacy server edit cannot erase a newer login and an expired queued grant cannot write one', async () => {
  const f = fixture({ serverList: [authServer], activeServerId: authServer.id });
  const items = { serverList: [authServer] };
  const legacy = f.expected(['serverList']);
  await f.store.save(items, f.expected(authKeys), login);
  await assert.rejects(f.store.save({ serverList: [{ ...authServer, host: 'new.example' }] }, legacy), { code: 'config_changed' });
  let permitted = true, release;
  const held = f.store.run(() => new Promise(resolve => { release = resolve; }));
  await tick();
  const saving = f.store.save(items, f.expected(authKeys), { ...login, password: 'new-password' }, () => permitted);
  permitted = false; release(); await held;
  await assert.rejects(saving, { code: 'invalid_proxy_auth' });
  assert.equal(f.state.writes.length, 1); assert.equal(f.data.proxyCredentials[0].password, login.password);
});

test('private URL consent is scoped to the displayed account; a new WebDAV address cannot inherit a password', async () => {
  const f = fixture({ syncProvider: 'webdav', davUrl: 'https://backup.example/', davUser: 'u', davPass: 'synthetic', cloudAccountRevision: 1 });
  const stale = f.expected(['cloudIncludePrivateUrl', 'cloudAccountRevision']);
  await assert.rejects(f.store.save({ davUrl: 'https://other.example/' }, f.expected(['davUrl', 'cloudAccountRevision'])), { code: 'dav_password_required' });
  assert.equal(f.data.davUrl, 'https://backup.example/');
  const consent = await f.store.save({ cloudIncludePrivateUrl: true }, stale);
  assert.equal(consent.cloudAccountRevision, 2);
  await f.store.save({ davUrl: 'https://other.example/', davPass: 'new-fixture' }, f.expected(['davUrl', 'davPass', 'cloudAccountRevision']));
  assert.equal(f.data.cloudIncludePrivateUrl, false);
  await assert.rejects(f.store.save({ cloudIncludePrivateUrl: true }, stale), { code: 'config_changed' });
});

test('source A → B → A and changing the cache each invalidate in-flight downloads', async () => {
  const f = fixture({ gfwlistUrl: 'https://a.example/' });
  for (const url of ['https://b.example/', 'https://a.example/']) await f.store.save({ gfwlistUrl: url }, f.expected(['gfwlistUrl']));
  assert.equal(f.data.gfwSourceRevision, 2);
  await f.store.save({ gfwDomains: ['one.example'] }, f.expected(['gfwDomains']));
  assert.equal(f.data.gfwSourceRevision, 3);
});
