'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const configuration = require('../js/configuration.js');
const { create } = require('../js/cloud-sync.js');
const clone = value => JSON.parse(JSON.stringify(value));
function fixture(t, remote = { backupVer: 5, userRules: [], userWhitelist: [] }, initial = {}) {
  const data = { userRules: ['old.example'], userWhitelist: ['direct.example'], serverList: [],
    activeServerId: '', gfwlistUrl: '', syncProvider: 'webdav', davUrl: 'https://backup.example/dav/',
    davUser: 'user', davPass: 'private', ...initial };
  let clock = 100000; let id = 0; let refreshes = 0;
  const calls = []; const alarms = []; let alarmListener;
  let nextFailure = null; let onFetch = null; let onWrite = null; let onRead = null;
  const chrome = { runtime: { lastError: null }, storage: { local: {
    get(keys, callback) {
      const value = clone(keys === null ? data : Object.fromEntries(keys.filter(key => data[key] !== undefined).map(key => [key, data[key]])));
      queueMicrotask(() => onRead ? onRead(keys, value, callback) : callback(value));
    },
    set(items, callback) { queueMicrotask(() => {
      if (nextFailure === 'set') { nextFailure = null; chrome.runtime.lastError = { message: 'failed' }; }
      else { Object.assign(data, clone(items)); if (onWrite) onWrite(items); }
      callback(); chrome.runtime.lastError = null;
    }); },
    remove(keys, callback) { queueMicrotask(() => { for (const key of keys) delete data[key]; callback(); }); },
  } }, alarms: { create(name, info) { alarms.push({ name, ...info }); }, clear(_name, callback) { callback(); },
    onAlarm: { addListener(listener) { alarmListener = listener; } } } };
  const fetcher = async (url, options) => {
    calls.push({ url, options });
    if (onFetch) await onFetch(url, options);
    return { ok: true, status: 200, headers: { get() { return null; } }, text: async () => JSON.stringify(remote) };
  };
  const service = create({ chrome, configuration, subscriptions: require('../js/subscriptions.js'), fetch: fetcher, now: () => clock, uuid: () => 'id-' + (++id),
    refresh: async () => { refreshes++; }, report() {}, networkTimeout: 30 });
  t.after(() => service.dispose());
  return { data, service, calls, alarms, advance: ms => { clock += ms; }, refreshes: () => refreshes,
    failSet: () => { nextFailure = 'set'; }, onFetch: fn => { onFetch = fn; }, onWrite: fn => { onWrite = fn; },
    onRead: fn => { onRead = fn; },
    alarm: name => alarmListener({ name }) };
}
test('cloud restore requires a preview, accepts empty lists and preserves unrelated local settings', async t => {
  const f = fixture(t, { backupVer: 5, userRules: [], userWhitelist: [], tempRules: ['ignored.example'],
    appLanguage: 'en', gitToken: 'remote-secret', diagnosticSession: { invalid: true } },
  { tempRules: ['session.example'], appLanguage: 'zh_CN', gitToken: 'local-secret' });
  await f.service.ready;
  await assert.rejects(f.service.apply('unknown'), { code: 'preview_expired' });
  const preview = await f.service.preview();
  assert.equal(preview.summary.fields[0].clears, true);
  assert.deepEqual(f.data.userRules, ['old.example']);
  assert.equal((await f.service.apply(preview.previewId)).applyPending, false);
  assert.deepEqual(f.data.userRules, []); assert.deepEqual(f.data.userWhitelist, []);
  assert.deepEqual(f.data.tempRules, ['session.example']); assert.equal(f.data.gitToken, 'local-secret');
  assert.equal(f.data.appLanguage, 'zh_CN'); assert.equal(f.data.diagnosticSession, undefined);
  assert.equal(f.data.cloudRestorePreview, undefined); assert.ok(f.data.cloudRestoreUndo);
  assert.equal(f.refreshes(), 1);
  await f.service.undo();
  assert.deepEqual(f.data.userRules, ['old.example']); assert.deepEqual(f.data.userWhitelist, ['direct.example']);
  assert.equal(f.data.cloudRestoreUndo, undefined);
});
test('cloud preview never applies invalid data, credentials, unknown keys or unsupported versions', async t => {
  for (const remote of [{ backupVer: 5, userRules: [123] }, { backupVer: 99, userRules: [] },
    { backupVer: 5, autoSync: true }, { userRules: [] }]) {
    const f = fixture(t, remote); await f.service.ready;
    await assert.rejects(f.service.preview());
    assert.deepEqual(f.data.userRules, ['old.example']); assert.equal(f.data.cloudRestoreUndo, undefined);
  }
});
test('stale preview and undo never overwrite edits made after a preview or restore', async t => {
  const f = fixture(t); await f.service.ready;
  const first = await f.service.preview(); f.data.userRules.push('new.example');
  await assert.rejects(f.service.apply(first.previewId), { code: 'restore_modified' });
  const second = await f.service.preview(); await f.service.apply(second.previewId);
  f.data.userRules.push('after.example');
  await assert.rejects(f.service.undo(), { code: 'restore_modified' });
  assert.deepEqual(f.data.userRules, ['after.example']);
});
test('expired restore preview is rejected and failed storage keeps existing local settings', async t => {
  const f = fixture(t); await f.service.ready;
  let preview = await f.service.preview(); f.advance(5 * 60000);
  await assert.rejects(f.service.apply(preview.previewId), { code: 'preview_expired' });
  preview = await f.service.preview(); f.failSet();
  await assert.rejects(f.service.apply(preview.previewId), { code: 'storage_failed' });
  assert.deepEqual(f.data.userRules, ['old.example']); assert.equal(f.data.cloudRestoreUndo, undefined);
});
test('backup upload has a strict schema and excludes temporary rules, undo and diagnostic records', async t => {
  const f = fixture(t, undefined, { tempRules: ['temporary.example'], diagnosticSession: { hostname: 'private.example' },
    diagnosticRuleUndo: { hosts: ['private.example'], afterDigest: 'private' }, diagnosticUiState: { pendingMutation: { actionId: 'private' } },
    diagnosticAutoCapture: true, diagnosticAutoRecords: { records: [{ hostname: 'private.example' }] },
    cloudRestoreUndo: { before: { userRules: ['undo.example'] } }, autoSync: false,
    proxyFallbackDirect: false, serverSetupPending: true, latencyTestUrl: 'https://private-check.example/' });
  await f.service.ready; await f.service.upload();
  const body = JSON.parse(f.calls.find(call => call.options.method === 'PUT').options.body);
  assert.equal(body.backupVer, 5); assert.deepEqual(body.userRules, ['old.example']);
  assert.equal(body.proxyFallbackDirect, false);
  for (const key of ['tempRules', 'davPass', 'gitToken', 'diagnosticSession', 'diagnosticRuleUndo', 'diagnosticUiState', 'diagnosticAutoCapture', 'diagnosticAutoRecords', 'cloudRestoreUndo', 'serverSetupPending', 'latencyTestUrl']) assert.equal(body[key], undefined);
});

test('cloud restore and undo carry fallback policy and keep setup/test preferences local', async t => {
  const f = fixture(t, { backupVer: 5, proxyFallbackDirect: false, serverSetupPending: true,
    latencyTestUrl: 'https://remote-test.example/' },
  { serverSetupPending: false, latencyTestUrl: 'https://local-test.example/' });
  await f.service.ready;
  const preview = await f.service.preview();
  assert.deepEqual(preview.summary.fields.map(field => field.key), ['proxyFallbackDirect']);
  await f.service.apply(preview.previewId);
  assert.equal(f.data.proxyFallbackDirect, false);
  assert.equal(f.data.serverSetupPending, false);
  assert.equal(f.data.latencyTestUrl, 'https://local-test.example/');
  assert.equal(f.data.cloudRestoreUndo.before.proxyFallbackDirect, true, 'an absent legacy preference means fallback allowed');
  await f.service.undo();
  assert.equal(f.data.proxyFallbackDirect, true);
  assert.equal(f.refreshes(), 2);
});

test('restoring a legacy backup preserves strict fallback and policy edits invalidate preview and undo', async t => {
  const legacy = fixture(t, { backupVer: 1, userRules: ['old-backup.example'] }, { proxyFallbackDirect: false });
  await legacy.service.ready;
  await legacy.service.apply((await legacy.service.preview()).previewId);
  assert.equal(legacy.data.proxyFallbackDirect, false);
  await legacy.service.undo();
  assert.equal(legacy.data.proxyFallbackDirect, false);
  const f = fixture(t, { backupVer: 5, proxyFallbackDirect: false }, { proxyFallbackDirect: true });
  await f.service.ready;
  const first = await f.service.preview();
  f.data.proxyFallbackDirect = false;
  await assert.rejects(f.service.apply(first.previewId), { code: 'restore_modified' });
  f.data.proxyFallbackDirect = true;
  await f.service.apply((await f.service.preview()).previewId);
  f.data.proxyFallbackDirect = true;
  await assert.rejects(f.service.undo(), { code: 'restore_modified' });
});

test('fallback edits trigger backup synchronization while setup/test preferences do not', async t => {
  const f = fixture(t, undefined, { autoSync: true });
  await f.service.ready;
  await f.service.changed({ latencyTestUrl: { newValue: 'https://test.example/' }, serverSetupPending: { newValue: false } });
  assert.equal(f.data.cloudSyncPending, undefined);
  f.data.proxyFallbackDirect = false;
  await f.service.changed({ proxyFallbackDirect: { newValue: false } });
  assert.ok(f.data.cloudSyncPending);
  await f.service.flushAuto();
  assert.equal(JSON.parse(f.calls.find(call => call.options.method === 'PUT').options.body).proxyFallbackDirect, false);
});
test('editing during upload retains a durable pending marker and a later upload includes the edit', async t => {
  const f = fixture(t, undefined, { autoSync: true }); await f.service.ready;
  await f.service.changed({ userRules: { newValue: f.data.userRules } });
  let first = true;
  f.onFetch(async (_url, options) => {
    if (options.method === 'PUT' && first) {
      first = false; f.data.userRules.push('during.example');
      await f.service.changed({ userRules: { newValue: f.data.userRules } });
    }
  });
  await f.service.upload(); assert.ok(f.data.cloudSyncPending);
  await f.service.upload(); assert.equal(f.data.cloudSyncPending, undefined);
  assert.deepEqual(JSON.parse(f.calls.filter(c => c.options.method === 'PUT')[1].options.body).userRules,
    ['old.example', 'during.example']);
});
test('worker restart re-arms persisted auto-upload without starting a page capture', async t => {
  const f = fixture(t, undefined, { autoSync: true, cloudSyncPending: { revision: 'old', changedAt: 1 } });
  await f.service.ready; assert.ok(f.alarms.some(alarm => alarm.name === 'proxyswitch-cloud-sync'));
  await f.service.flushAuto(); assert.equal(f.data.cloudSyncPending, undefined);
  assert.ok(f.calls.some(call => call.options.method === 'PUT'));
});
test('remote WebDAV HTTP credentials are refused, and network abort leaves pending sync retryable', async t => {
  const f = fixture(t, undefined, { davUrl: 'http://remote.example/dav/' }); await f.service.ready;
  await assert.rejects(f.service.upload(), { code: 'insecure_backup_url' }); assert.equal(f.calls.length, 0);
  const g = fixture(t, undefined, { cloudSyncPending: { revision: 'pending' } }); await g.service.ready;
  g.onFetch((_url, options) => new Promise((_resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(Object.assign(new Error('Abort'), { name: 'AbortError' })), { once: true });
  }));
  await assert.rejects(g.service.upload(), { code: 'network_timeout' }); assert.ok(g.data.cloudSyncPending);
});

test('queued automatic upload rechecks opt-out after a preceding manual operation', async t => {
  const f = fixture(t, undefined, { autoSync: true, cloudSyncPending: { revision: 'pending' } });
  await f.service.ready;
  let releaseFlags; let releaseDownload;
  f.onRead((keys, value, callback) => {
    if (keys && keys.length === 2 && keys[0] === 'autoSync' && !releaseFlags) releaseFlags = () => callback(value);
    else callback(value);
  });
  const auto = f.service.flushAuto();
  await Promise.resolve(); await Promise.resolve();
  f.onFetch(() => new Promise(resolve => { releaseDownload = resolve; }));
  const preview = f.service.preview();
  for (let count = 0; count < 20 && !releaseDownload; count++) await Promise.resolve();
  assert.equal(typeof releaseDownload, 'function');
  f.data.autoSync = false;
  releaseFlags(); releaseDownload();
  await Promise.all([auto, preview]);
  assert.equal(f.calls.filter(call => call.options.method === 'PUT').length, 0);
  assert.ok(f.data.cloudSyncPending);
});

test('cloud upload exports current permanent notes but excludes temporary/dormant notes and local snapshots', async t => {
  const annotation = (type, rule, note) => ({ type, rule, note, group: 'Work' });
  const current = annotation('userRules', 'old.example', 'Explicitly written note');
  const f = fixture(t, undefined, { ruleAnnotations: { version: 1, entries: [current,
    annotation('userRules', 'deleted.example', 'Dormant note'), annotation('tempRules', 'session.example', 'Session only')] },
  gfwPrevious: { version: 1, domains: ['prior.example'], url: '', lastUpdate: '', createdAt: 10 } });
  await f.service.ready; await f.service.upload();
  const body = JSON.parse(f.calls.find(call => call.options.method === 'PUT').options.body);
  assert.deepEqual(body.ruleAnnotations, { version: 1, entries: [current] });
  assert.equal(body.gfwPrevious, undefined);
});

test('annotation restore keeps local temporary notes, supports undo and preserves annotations with legacy backups', async t => {
  const local = { version: 1, entries: [
    { type: 'userRules', rule: 'old.example', note: 'local', group: '' },
    { type: 'tempRules', rule: 'session.example', note: 'local session', group: 'Session' },
  ] };
  const remote = { version: 1, entries: [{ type: 'userWhitelist', rule: 'direct.example', note: 'remote', group: 'Work' }] };
  const f = fixture(t, { backupVer: 5, ruleAnnotations: remote }, { ruleAnnotations: local, tempRules: ['session.example'] });
  await f.service.ready;
  const preview = await f.service.preview();
  assert.deepEqual(preview.summary.fields.map(item => item.key), ['ruleAnnotations']);
  await f.service.apply(preview.previewId);
  assert.deepEqual(f.data.ruleAnnotations.entries, [...remote.entries, local.entries[1]]);
  await f.service.undo();
  assert.deepEqual(f.data.ruleAnnotations, local);
  const legacy = fixture(t, { backupVer: 1, userRules: ['new.example'] }, { ruleAnnotations: local });
  await legacy.service.ready;
  await legacy.service.apply((await legacy.service.preview()).previewId);
  assert.deepEqual(legacy.data.ruleAnnotations, local);
});

test('temporary note-only edits stay local while permanent note edits schedule backup and invalidate stale restore', async t => {
  const temporary = { type: 'tempRules', rule: 'session.example', note: 'session', group: '' };
  const f = fixture(t, { backupVer: 5, ruleAnnotations: { version: 1, entries: [] } }, { autoSync: true });
  await f.service.ready;
  const onlyTemp = { version: 1, entries: [temporary] };
  await f.service.changed({ ruleAnnotations: { oldValue: undefined, newValue: onlyTemp } });
  assert.equal(f.data.cloudSyncPending, undefined);
  f.data.ruleAnnotations = onlyTemp;
  const preview = await f.service.preview();
  const permanent = { version: 1, entries: [temporary, { type: 'userRules', rule: 'old.example', note: 'new note', group: '' }] };
  f.data.ruleAnnotations = permanent;
  await f.service.changed({ ruleAnnotations: { oldValue: onlyTemp, newValue: permanent } });
  assert.ok(f.data.cloudSyncPending);
  await assert.rejects(f.service.apply(preview.previewId), { code: 'restore_modified' });
});

const server = id => ({ id, name: id, scheme: 'SOCKS5', host: '127.0.0.1', port: 1080 });
const writesToCloud = f => f.calls.filter(c => c.options.method === 'PUT');
const settle = () => new Promise(resolve => setImmediate(resolve));

test('installation stays clean and saved auto-sync settings require a choice before download or after cancellation', async t => {
  const f = fixture(t, undefined, { autoSync: false, serverSetupPending: true,
    serverList: [server('default')], activeServerId: 'default' });
  await f.service.ready;
  await f.service.changed({ serverList: { newValue: f.data.serverList }, activeServerId: { newValue: 'default' } });
  assert.equal(f.data.cloudSyncPending, undefined);
  // The settings store saves these together, before the user clicks Download.
  Object.assign(f.data, { autoSync: true, cloudSyncNeedsChoice: true, cloudSyncPending: null });
  await f.service.changed({ autoSync: { newValue: true }, cloudSyncNeedsChoice: { newValue: true } });
  f.data.userRules.push('edited.example');
  await f.service.changed({ userRules: { newValue: f.data.userRules } });
  await f.service.flushAuto();
  assert.equal(f.calls.length, 0);
  const { previewId } = await f.service.preview();
  f.failSet();
  await assert.rejects(f.service.apply(previewId), { code: 'storage_failed' });
  f.advance(5 * 60000);
  f.alarm('proxyswitch-cloud-preview');
  await settle();
  assert.equal(f.data.cloudRestorePreview, undefined);
  assert.equal(f.data.cloudSyncNeedsChoice, true);
  await f.service.flushAuto();
  assert.equal(f.alarms.some(a => a.name === 'proxyswitch-cloud-sync'), false);
  assert.equal(writesToCloud(f).length, 0);
  const next = await f.service.preview();
  await f.service.apply(next.previewId);
  assert.equal(f.data.cloudSyncNeedsChoice, false);
  assert.equal(f.data.autoSync, true);
  assert.equal(f.data.cloudSyncPending, null);
  assert.equal(writesToCloud(f).length, 0);
});

test('legacy installation and protected account cannot retry on wake; only successful manual upload opts in', async t => {
  for (const state of [{ serverSetupPending: true }, { cloudSyncNeedsChoice: true }]) {
    const f = fixture(t, undefined, { ...state, autoSync: true, cloudSyncPending: { revision: 'old' } });
    await f.service.ready;
    assert.equal(f.alarms.length, 0);
    f.data.serverSetupPending = false;
    f.alarm('proxyswitch-cloud-sync');
    await settle();
    assert.equal(f.calls.length, 0);
    f.onFetch(() => { throw new Error('offline'); });
    await assert.rejects(f.service.upload(), /offline/);
    assert.equal(f.data.cloudSyncNeedsChoice, true);
    f.onFetch(null);
    await f.service.flushAuto();
    assert.equal(writesToCloud(f).length, 0);
    await f.service.upload();
    assert.equal(f.data.cloudSyncNeedsChoice, false);
    assert.equal(writesToCloud(f).length, 1);
    f.data.userRules = ['new.example'];
    await f.service.changed({ userRules: { newValue: f.data.userRules } });
    await f.service.flushAuto();
    assert.equal(writesToCloud(f).length, 2);
  }
});

test('queued auto-sync rechecks the choice and a previous account upload cannot clear it', async t => {
  const f = fixture(t, undefined, { autoSync: true, cloudSyncPending: { revision: 'old' } });
  await f.service.ready;
  f.onRead((keys, value, callback) => {
    if (keys && keys[0] === 'autoSync') f.data.cloudSyncNeedsChoice = true;
    callback(value);
  });
  await f.service.flushAuto();
  assert.equal(f.calls.length, 0);
  f.onRead(null);
  f.onFetch((_url, options) => {
    if (options.method === 'PUT') Object.assign(f.data, { davUser: 'other', cloudSyncNeedsChoice: true, cloudSyncPending: null });
  });
  await f.service.upload();
  assert.equal(f.data.cloudSyncNeedsChoice, true);
});

test('a pending edit cannot upload during preview, including on wake, and resumes on ordinary preview expiry', async t => {
  const f = fixture(t, undefined, { autoSync: true, cloudSyncPending: { revision: 'edit' } });
  await f.service.ready;
  await f.service.preview();
  await f.service.flushAuto();
  assert.equal(writesToCloud(f).length, 0);
  const wake = fixture(t, undefined, clone(f.data));
  await wake.service.ready;
  assert.deepEqual(wake.alarms.map(a => a.name), ['proxyswitch-cloud-preview']);
  await wake.service.flushAuto();
  assert.equal(wake.calls.length, 0);
  wake.advance(5 * 60000);
  wake.alarm('proxyswitch-cloud-preview');
  await settle();
  assert.ok(wake.alarms.some(a => a.name === 'proxyswitch-cloud-sync'));
  await wake.service.flushAuto();
  assert.equal(writesToCloud(wake).length, 1);
});

test('restore and undo atomically discard old uploads, tolerate late reordered events and still upload real edits', async t => {
  const f = fixture(t, { backupVer: 5, serverList: [server('remote')] },
    { autoSync: true, serverList: [server('local')], activeServerId: 'local', cloudSyncPending: { revision: 'old' } });
  await f.service.ready;
  const reorder = () => { f.data.serverList = f.data.serverList.map(s => Object.fromEntries(Object.entries(s).reverse())); };
  const legacySignature = () => JSON.stringify(configuration.BACKUP_FIELDS.map(key => [key, f.data[key] ?? null]));
  const events = [];
  f.onWrite(items => {
    if (!items.serverList) return;
    assert.equal(items.cloudSyncPending, null);
    assert.equal(Object.hasOwn(items, 'autoSync'), false);
    reorder();
    events.push(Object.fromEntries(Object.keys(items).map(key => [key, { newValue: f.data[key] }])));
  });
  const { previewId } = await f.service.preview();
  f.data.cloudRestorePreview.localSignature = legacySignature();
  reorder();
  await f.service.apply(previewId);
  assert.equal(f.data.activeServerId, 'remote');
  await f.service.changed(events[0]);
  await f.service.changed({ serverList: events[0].serverList });
  await f.service.flushAuto();
  assert.equal(f.data.cloudSyncPending, null);
  f.data.cloudRestoreUndo.afterSignature = legacySignature();
  reorder();
  f.data.cloudSyncPending = { revision: 'before-undo' };
  await f.service.undo();
  assert.equal(f.data.activeServerId, 'local');
  await f.service.changed(events[1]);
  await f.service.changed({ serverList: events[1].serverList });
  await f.service.flushAuto();
  assert.equal(f.data.cloudSyncPending, null);
  assert.equal(writesToCloud(f).length, 0);
  f.data.serverList[0].port = 1081;
  await f.service.changed({ serverList: { newValue: f.data.serverList } });
  assert.ok(f.data.cloudSyncPending);
  await f.service.flushAuto();
  assert.equal(JSON.parse(writesToCloud(f)[0].options.body).serverList[0].port, 1081);
});

test('preview and apply reject missing active servers and explicit server removal, but allow a local target', async t => {
  const initial = { serverList: [server('first'), server('second')], activeServerId: 'first' };
  for (const config of [{ activeServerId: 'missing' }, { activeServerId: '' }, { serverList: [] }]) {
    const invalid = fixture(t, { backupVer: 5, ...config }, initial);
    await invalid.service.ready;
    await assert.rejects(invalid.service.preview(), { code: 'invalid_backup' });
    assert.equal(invalid.data.cloudRestorePreview, undefined);
    const f = fixture(t, undefined, initial);
    await f.service.ready;
    const { previewId } = await f.service.preview();
    f.data.cloudRestorePreview.config = config;
    await assert.rejects(f.service.apply(previewId), { code: 'invalid_backup' });
    assert.equal(f.data.activeServerId, 'first');
    assert.deepEqual(f.data.serverList, initial.serverList);
    assert.equal(f.refreshes(), 0);
  }
  const f = fixture(t, { backupVer: 5, activeServerId: 'second' }, initial);
  await f.service.ready;
  await f.service.apply((await f.service.preview()).previewId);
  assert.equal(f.data.activeServerId, 'second');
});

test('cloud source changes cannot relabel a legacy local list or include its applied URL in uploads', async t => {
  const source = 'https://a.example/list';
  const f = fixture(t, { backupVer: 5, gfwlistUrl: 'https://b.example/list' },
    { gfwDomains: ['a.example'], gfwlistUrl: source, serverList: [server('main')], activeServerId: 'main' });
  await f.service.ready;
  await f.service.apply((await f.service.preview()).previewId);
  assert.equal(f.data.gfwAppliedUrl, source); assert.equal(f.data.gfwlistUrl, 'https://b.example/list');
  await f.service.upload();
  const body = JSON.parse(writesToCloud(f)[0].options.body);
  assert.equal(body.gfwAppliedUrl, undefined); assert.equal(body.gfwlistUrl, f.data.gfwlistUrl);
  await f.service.undo(); assert.equal(f.data.gfwlistUrl, source);
});

test('a real edit during first manual upload gets its own alarm after choosing the upload direction', async t => {
  const f = fixture(t, undefined, { autoSync: true, cloudSyncNeedsChoice: true });
  await f.service.ready;
  f.onFetch(async (_url, options) => {
    if (options.method !== 'PUT') return;
    f.data.userRules = ['edited-during-put.example'];
    await f.service.changed({ userRules: { newValue: f.data.userRules } });
    assert.equal(f.alarms.length, 0);
  });
  await f.service.upload(); f.onFetch(null);
  assert.ok(f.alarms.some(a => a.name === 'proxyswitch-cloud-sync'));
  f.alarm('proxyswitch-cloud-sync'); await settle();
  assert.deepEqual(writesToCloud(f).map(c => JSON.parse(c.options.body).userRules),
    [['old.example'], ['edited-during-put.example']]);
  assert.equal(f.data.cloudSyncPending, undefined);
});

test('a rules-only backup round-trips without clearing the destination server', async t => {
  const source = fixture(t); await source.service.ready; await source.service.upload();
  const payload = JSON.parse(writesToCloud(source)[0].options.body);
  assert.equal(payload.serverList, undefined); assert.equal(payload.activeServerId, undefined);
  const target = fixture(t, payload, { serverList: [server('local')], activeServerId: 'local', userRules: [] });
  await target.service.ready; await target.service.apply((await target.service.preview()).previewId);
  assert.deepEqual(target.data.userRules, ['old.example']); assert.equal(target.data.activeServerId, 'local');
});

test('manual upload queued behind a download cannot target a newly selected account', async t => {
  const f = fixture(t, undefined, { cloudAccountRevision: 1 }); await f.service.ready;
  let release;
  f.onFetch((_url, options) => {
    if (!options.method) return new Promise(resolve => { release = resolve; });
  });
  const preview = assert.rejects(f.service.preview(), { code: 'restore_modified' });
  await settle(); assert.equal(typeof release, 'function');
  const upload = assert.rejects(f.service.upload(1), { code: 'config_changed' });
  await settle();
  Object.assign(f.data, { davUser: 'changed', cloudAccountRevision: 2, cloudSyncNeedsChoice: true });
  release(); await Promise.all([preview, upload]);
  await assert.rejects(f.service.upload(1), { code: 'config_changed' });
  assert.equal(f.calls.length, 1); assert.equal(f.data.cloudSyncNeedsChoice, true);
});

test('an old request cannot resolve a new choice after the account changes away and back', async t => {
  const f = fixture(t, undefined, { autoSync: true, cloudSyncNeedsChoice: true, cloudAccountRevision: 1 });
  await f.service.ready;
  f.onFetch((_url, options) => {
    if (options.method === 'PUT') Object.assign(f.data, { cloudAccountRevision: 3, cloudSyncNeedsChoice: true });
  });
  assert.equal(await f.service.upload(1), null);
  assert.equal(f.data.cloudSyncNeedsChoice, true); assert.equal(f.data.lastSyncTime, undefined);
  assert.equal(JSON.parse(writesToCloud(f)[0].options.body).cloudAccountRevision, undefined);
});

test('proxy credentials never enter manual or alarm-triggered backup, preview or undo; restoring a changed endpoint forgets its login', async t => {
  const a = { ...server('a'), scheme: 'HTTP' }, b = { ...server('b'), scheme: 'HTTPS', port: 4443 };
  const secret = item => ({ ...item, username: 'only-local-user', password: 'only-local-password' });
  const f = fixture(t, { backupVer: 5, serverList: [{ ...a, host: 'new.example', ...{ password: 'injected' } }, b], activeServerId: 'a',
    proxyCredentials: [{ ...secret(a), username: 'injected' }], proxyAuthRevision: 900 },
  { autoSync: true, serverList: [a, b], activeServerId: 'a', proxyCredentials: [secret(a), secret(b)], proxyAuthRevision: 5 });
  const forbidden = /only-local|injected|proxyCredentials|proxyAuthRevision|username|password/;
  await f.service.ready; await f.service.upload();
  await f.service.changed({ proxyCredentials: { newValue: f.data.proxyCredentials }, proxyAuthRevision: { newValue: 5 } });
  assert.ok(!f.data.cloudSyncPending);
  f.data.userRules = ['changed.example'];
  await f.service.changed({ userRules: { newValue: f.data.userRules } });
  const alarm = f.alarms.find(alarm => alarm.name === 'proxyswitch-cloud-sync'); assert.ok(alarm);
  f.alarm(alarm.name); await new Promise(resolve => setImmediate(resolve));
  assert.equal(writesToCloud(f).length, 2);
  for (const call of writesToCloud(f)) assert.doesNotMatch(call.options.body, forbidden);
  const preview = await f.service.preview();
  assert.doesNotMatch(JSON.stringify([preview, f.data.cloudRestorePreview]), forbidden);
  await f.service.apply(preview.previewId);
  assert.doesNotMatch(JSON.stringify([f.data.cloudRestoreUndo, f.data.serverList]), forbidden);
  assert.equal(f.data.proxyAuthRevision, 6); assert.deepEqual(f.data.proxyCredentials, [secret(b)]);
  assert.equal(f.data.serverList[0].host, 'new.example');
  await f.service.undo();
  assert.deepEqual(f.data.serverList, [a, b]); assert.deepEqual(f.data.proxyCredentials, [secret(b)]);
});

test('a login changed after preview or after restore invalidates destructive cloud actions', async t => {
  const local = { ...server('a'), scheme: 'HTTPS' };
  const remote = { ...local, port: 8443 };
  const f = fixture(t, { backupVer: 5, serverList: [remote], activeServerId: 'a' }, { serverList: [local], activeServerId: 'a' });
  await f.service.ready;
  const first = await f.service.preview();
  const change = { id: 'a', username: 'local-only', password: 'private-fixture' };
  Object.assign(f.data, configuration.updateProxyCredentials(f.data, f.data.serverList, change));
  await assert.rejects(f.service.apply(first.previewId), { code: 'restore_modified' });
  assert.equal(f.data.proxyCredentials[0].port, local.port);
  const next = await f.service.preview(); await f.service.apply(next.previewId);
  assert.deepEqual(f.data.proxyCredentials, []);
  Object.assign(f.data, configuration.updateProxyCredentials(f.data, f.data.serverList, change));
  await assert.rejects(f.service.undo(), { code: 'restore_modified' });
  assert.equal(f.data.proxyCredentials[0].port, remote.port);
  assert.doesNotMatch(JSON.stringify(f.data.cloudRestoreUndo), /local-only|private-fixture/);
});
