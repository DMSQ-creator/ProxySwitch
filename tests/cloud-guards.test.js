'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { create } = require('../js/cloud-sync.js');
const configuration = require('../js/configuration.js');
const subscriptions = require('../js/subscriptions.js');
const file = 'proxyswitch_config.json';
const hash = text => createHash('sha256').update(text).digest('hex');
const backup = rule => ({ backupVer: 5, userRules: [rule] });
const response = (status, text = '', etag = null) => ({ status, ok: status >= 200 && status < 300,
  headers: { get: key => key.toLowerCase() === 'etag' ? etag : null }, text: async () => text });

// Shared by otherwise independent devices. Model actual conditional writes,
// including another client winning a race after the last read.
function dav(initial, tags = 'strong') {
  let version = 0;
  const remote = {
    calls: [], writes: 0,
    replace(value) { this.text = value && JSON.stringify(value); version++; },
    get tag() { return tags ? `${tags === 'weak' ? 'W/' : ''}"v${version}"` : null; },
    async fetch(url, options) {
      const { method = 'GET', headers } = options;
      assert.equal(new URL(url).origin, 'https://dav.example');
      assert.equal(options.redirect, 'error');
      remote.calls.push({ method, headers });
      await remote.hook?.(method);
      if (method === 'MKCOL') return response(405);
      if (method === 'GET') return remote.text ? response(200, remote.text, remote.tag) : response(404);
      assert.equal(method, 'PUT');
      if (headers['If-Match'] && (!remote.text || headers['If-Match'] !== remote.tag) ||
          headers['If-None-Match'] === '*' && remote.text) return response(412);
      remote.text = options.body; remote.writes++; version++;
      return response(204, '', remote.tag);
    },
  };
  remote.replace(initial);
  return remote;
}
async function device(t, remote, initial = {}, failFirst = false) {
  const data = { cloudAccountRevision: 1, syncProvider: 'webdav', davUrl: 'https://dav.example/data',
    davUser: 'synthetic', davPass: 'local-dav', autoSync: true, userRules: ['local.example'],
    userWhitelist: [], serverList: [], activeServerId: '', ...structuredClone(initial) };
  const alarms = []; const writes = []; let fail = failFirst;
  const chrome = { runtime: {}, storage: { local: {
    get(keys, done) {
      if (fail) { fail = false; chrome.runtime.lastError = {}; done(); delete chrome.runtime.lastError; return; }
      done(structuredClone(keys ? Object.fromEntries(keys.filter(k => k in data).map(k => [k, data[k]])) : data));
    },
    set(items, done) { writes.push(structuredClone(items)); Object.assign(data, structuredClone(items)); done(); },
    remove(keys, done) { for (const key of keys) delete data[key]; done(); },
  } }, alarms: { create(name, info) { alarms.push({ name, ...info }); }, clear(_name, done) { done(); } } };
  const service = create({ chrome, configuration, subscriptions, now: () => 10000, fetch: remote.fetch });
  t.after(() => service.dispose());
  await service.ready;
  async function edit(key, value) {
    const oldValue = data[key]; data[key] = value;
    await service.changed({ [key]: { oldValue, newValue: value } });
  }
  async function restore() {
    const { previewId } = await service.preview(1);
    return service.apply(previewId, 1);
  }
  return { service, data, alarms, writes, edit, restore, failRead() { fail = true; } };
}
async function conflict(promise, device) {
  await assert.rejects(promise, error => error.code === 'cloud_conflict' && error.conflictId === device.data.cloudSyncConflict.id);
  return device.data.cloudSyncConflict.id;
}

test('two devices: stale conditional writes pause across restarts; confirmation is bound to exactly one remote version', async t => {
  const remote = dav(backup('original.example'));
  const a = await device(t, remote); const b = await device(t, remote);
  await a.restore(); await b.restore();
  assert.equal(a.data.cloudSyncBaseline.digest, hash(remote.text));
  assert.equal(a.data.cloudSyncBaseline.etag, remote.tag);
  await a.edit('userRules', ['a.example']); await a.service.flushAuto();
  assert.equal(remote.calls.at(-1).headers['If-Match'], '"v1"');
  assert.equal(a.data.cloudSyncBaseline.etag, remote.tag);
  await b.edit('userRules', ['b.example']);
  const first = await conflict(b.service.flushAuto(), b);
  assert.ok(b.data.cloudSyncPending);
  assert.equal(remote.writes, 1);
  assert.equal(b.data.cloudSyncConflict.version.etag, remote.tag);
  const wake = await device(t, remote, b.data);
  const count = remote.calls.length;
  await wake.service.flushAuto();
  await conflict(wake.service.upload(1), wake);
  await conflict(wake.service.upload(1, 'wrong'), wake);
  assert.equal(remote.calls.length, count); assert.deepEqual(wake.alarms, []);
  await a.edit('userRules', ['a2.example']); await a.service.upload(1);
  const second = await conflict(wake.service.upload(1, first), wake);
  assert.notEqual(first, second);
  assert.deepEqual(JSON.parse(remote.text).userRules, ['a2.example']);
  const allowed = remote.tag;
  await wake.service.upload(1, second);
  assert.equal(remote.calls.at(-1).headers['If-Match'], allowed);
  assert.equal(wake.data.cloudSyncConflict, null);
  assert.equal(wake.data.cloudSyncPending, undefined);
  assert.deepEqual(JSON.parse(remote.text).userRules, ['b.example']);
  await assert.rejects(wake.service.upload(1, second), { code: 'config_changed' });
});

test('no validator and weak validators use full content comparisons; preview alone cannot release a conflict', async t => {
  for (const tags of [null, 'weak']) {
    const remote = dav(backup('before.example'), tags);
    const a = await device(t, remote); await a.restore();
    assert.equal(a.data.cloudSyncBaseline.etag, null);
    await a.service.upload(1);
    assert.equal(a.data.cloudSyncBaseline.digest, hash(remote.text));
    assert.equal(remote.calls.at(-1).headers['If-Match'], undefined);
    remote.replace({ ...JSON.parse(remote.text), unknown: 'private-value' });
    const id = await conflict(a.service.upload(1), a);
    assert.doesNotMatch(JSON.stringify(a.data.cloudSyncConflict), /private-value/);
    remote.replace(backup('later.example'));
    const next = await conflict(a.service.upload(1, id), a);
    assert.notEqual(id, next); assert.equal(remote.writes, 1);
    const preview = await a.service.preview(1);
    assert.equal(a.data.cloudSyncConflict.id, next);
    await a.service.apply(preview.previewId, 1);
    assert.deepEqual(a.data.userRules, ['later.example']); assert.equal(a.data.cloudSyncConflict, null);
    assert.equal(a.data.cloudSyncBaseline.digest, hash(remote.text));
    await a.service.upload(1); assert.equal(remote.writes, 2);
  }
});

test('upgrade without a baseline cannot overwrite an existing backup; first explicit upload and conditional creation still work', async t => {
  const remote = dav(backup('other.example'), null);
  const old = await device(t, remote, { cloudSyncNeedsChoice: false, cloudSyncPending: { revision: 'legacy' } });
  await conflict(old.service.flushAuto(), old);
  const manual = await device(t, remote, { lastSyncTime: 'earlier' });
  await conflict(manual.service.upload(1), manual);
  assert.equal(remote.writes, 0);
  const first = await device(t, remote, { cloudSyncNeedsChoice: true });
  await first.service.upload(1); assert.equal(remote.writes, 1);
  const empty = dav(null);
  const a = await device(t, empty);
  await a.edit('userRules', ['mine.example']);
  empty.hook = method => { if (method === 'PUT') empty.replace(backup('racing.example')); };
  await conflict(a.service.flushAuto(), a);
  assert.equal(empty.calls.find(call => call.method === 'PUT').headers['If-None-Match'], '*');
  assert.equal(empty.writes, 0);
});

test('unversioned legacy alarm can only attempt create, even before a choice or sync time was recorded', async t => {
  const remote = dav(backup('saved.example'), null);
  const a = await device(t, remote, { cloudAccountRevision: undefined, cloudSyncPending: { revision: 'legacy' } });
  await conflict(a.service.flushAuto(), a);
  assert.equal(remote.calls.find(call => call.method === 'PUT').headers['If-None-Match'], '*');
  assert.equal(remote.writes, 0);
  assert.deepEqual(JSON.parse(remote.text).userRules, ['saved.example']);
});

test('an account switch invalidates queued actions, saved versions, conflicts and stale undo IDs', async t => {
  const remote = dav(backup('one.example'));
  const a = await device(t, remote);
  const old = await a.restore(); const next = await a.restore();
  assert.notEqual(old.receiptId, next.receiptId);
  assert.equal(a.data.cloudRestoreUndo.id, next.receiptId);
  await assert.rejects(a.service.undo(old.receiptId, 1), { code: 'undo_unavailable' });
  const preview = await a.service.preview(1);
  let release; const gate = new Promise(resolve => { release = resolve; });
  let start; const entered = new Promise(resolve => { start = resolve; });
  remote.hook = () => { start(); return gate; };
  const running = a.service.preview(1); await entered;
  const queued = [running, a.service.preview(1), a.service.apply(preview.previewId, 1), a.service.undo(next.receiptId, 1)];
  const calls = remote.calls.length;
  a.data.cloudAccountRevision = 3; release();
  await Promise.all(queued.map(action => assert.rejects(action, { code: 'config_changed' })));
  assert.equal(remote.calls.length, calls);
  await assert.rejects(a.service.apply(preview.previewId, 3), { code: 'config_changed' });
  await assert.rejects(a.service.undo(next.receiptId, 3), { code: 'config_changed' });
  await a.edit('userRules', ['other-account.example']);
  const id = await conflict(a.service.flushAuto(), a);
  assert.equal(a.data.cloudSyncConflict.accountRevision, 3);
  Object.assign(a.data, { cloudAccountRevision: 4, cloudSyncNeedsChoice: true });
  await assert.rejects(a.service.upload(4, id), { code: 'config_changed' });
  await a.service.upload(4); assert.equal(a.data.cloudSyncBaseline.accountRevision, 4);
});

test('summary contains only counts and policy flags; switching sources atomically suspends updates and undo checks the source generation', async t => {
  const server = id => ({ id, name: id, host: `${id}.example`, port: 8080, scheme: 'HTTP' });
  const first = server('first'); const gone = server('gone');
  const initial = { gfwAutoUpdate: true, gfwlistUrl: 'https://old.example/sub?key=private', gfwAppliedUrl: 'https://cache.example/',
    serverList: [first, gone], activeServerId: first.id,
    proxyCredentials: [first, gone].map(s => ({ ...s, username: 'only-here', password: 'not-exported' })) };
  const remote = dav({ ...backup('remote.example'), gfwlistUrl: 'https://new.example/path/token', proxyFallbackDirect: false,
    serverList: [{ ...first, port: 9999 }, server('added')], activeServerId: 'added' });
  const a = await device(t, remote, initial);
  const { previewId, summary } = await a.service.preview(1);
  assert.doesNotMatch(JSON.stringify(summary), /example|only-here|not-exported|token/);
  assert.doesNotMatch(JSON.stringify(a.data.cloudRestorePreview), /only-here|not-exported|key=private/);
  const counts = key => { const { added, removed, changed } = summary.fields.find(f => f.key === key); return [added, removed, changed]; };
  assert.deepEqual(counts('serverList'), [1, 1, 1]); assert.deepEqual(counts('userRules'), [1, 1, 0]);
  assert.equal(summary.credentialsCleared, 2); assert.equal(summary.activeServerChanged, true);
  assert.deepEqual(summary.fallback, { before: true, after: false });
  assert.equal(summary.sourceChanged, true); assert.equal(summary.disablesAutoUpdate, true);
  a.data.gfwAutoUpdate = false;
  await assert.rejects(a.service.apply(previewId, 1), { code: 'restore_modified' });
  a.data.gfwAutoUpdate = true;
  const { receiptId } = await a.service.apply(previewId, 1);
  const commit = a.writes.find(items => items.gfwlistUrl);
  assert.equal(commit.gfwAutoUpdate, false); assert.equal(commit.gfwSourceRevision, 1);
  assert.equal(a.data.gfwAppliedUrl, initial.gfwAppliedUrl);
  a.data.gfwAutoUpdate = true;
  await assert.rejects(a.service.undo(receiptId, 1), { code: 'restore_modified' });
  a.data.gfwAutoUpdate = false;
  const stale = await device(t, remote, { ...a.data, gfwSourceRevision: 3 });
  await assert.rejects(stale.service.undo(receiptId, 1), { code: 'restore_modified' });
  await a.service.undo(receiptId, 1);
  assert.equal(a.data.gfwAutoUpdate, true); assert.equal(a.data.gfwSourceRevision, 2);
  assert.equal(a.data.gfwlistUrl, initial.gfwlistUrl); assert.equal(a.data.gfwAppliedUrl, initial.gfwAppliedUrl);
  assert.deepEqual(a.data.proxyCredentials, []);
});

test('partial restore and undo retain unrelated pending fields without reflecting changes back, including on wake', async t => {
  const remote = dav(backup('new.example'));
  const a = await device(t, remote);
  await a.edit('userRules', ['edit.example']); await a.edit('userWhitelist', ['keep.example']);
  assert.deepEqual(a.data.cloudSyncPending.fields, ['userRules', 'userWhitelist']);
  const { receiptId } = await a.restore();
  assert.deepEqual(a.data.cloudSyncPending.fields, ['userWhitelist']);
  assert.equal(a.data.cloudSyncPending.paused, true);
  const wake = await device(t, remote, a.data);
  await wake.service.flushAuto(); await wake.service.undo(receiptId, 1); await wake.service.flushAuto();
  assert.deepEqual(wake.data.cloudSyncPending.fields, ['userWhitelist']);
  assert.equal(remote.writes, 0); assert.deepEqual(wake.alarms, []);
  await wake.edit('proxyFallbackDirect', false); await wake.service.flushAuto();
  assert.deepEqual(JSON.parse(remote.text).userWhitelist, ['keep.example']);
  assert.equal(wake.data.cloudSyncPending, undefined);
});

test('startup, alarm read and remote probe failures leave pending work and schedule a five-minute retry', async t => {
  const remote = dav(backup('other.example'));
  const a = await device(t, remote, { cloudSyncPending: { revision: 'pending' } }, true);
  a.failRead(); await assert.rejects(a.service.flushAuto(), { code: 'storage_failed' });
  remote.hook = method => { if (method === 'GET') throw new Error('offline'); };
  await assert.rejects(a.service.flushAuto(), /offline/);
  assert.deepEqual(a.alarms.map(alarm => alarm.when), [310000, 310000, 310000]);
  assert.ok(a.data.cloudSyncPending); assert.equal(remote.writes, 0);
});

test('private subscription paths, queries and fragments require boolean opt-in and are absent from cloud status', async t => {
  const remote = dav(null);
  const a = await device(t, remote);
  for (const value of ['https://sub.example/?private', 'https://sub.example/#private', 'https://sub.example/private',
    'https://sub.example/list/private', 'https://raw.githubusercontent.com/gfwlist/gfwlist/master/gfwlist.txt?private']) {
    a.data.gfwlistUrl = value; a.data.cloudIncludePrivateUrl = 'true'; await a.service.upload(1);
    assert.equal(JSON.parse(remote.text).gfwlistUrl, undefined);
    a.data.cloudIncludePrivateUrl = true; await a.service.upload(1);
    assert.equal(JSON.parse(remote.text).gfwlistUrl, value);
    assert.doesNotMatch(JSON.stringify([a.data.cloudSyncBaseline, a.data.cloudSyncConflict]), /private|sub\.example/);
  }
  a.data.cloudIncludePrivateUrl = false;
  for (const value of ['https://public.example/', 'https://raw.githubusercontent.com/gfwlist/gfwlist/master/gfwlist.txt']) {
    a.data.gfwlistUrl = value; await a.service.upload(1);
    assert.equal(JSON.parse(remote.text).gfwlistUrl, value);
  }
});

test('deleted backups and failed 412 probes cannot be replaced with a stale or unknown confirmation', async t => {
  const remote = dav(backup('old.example'));
  const a = await device(t, remote);
  await a.restore(); await a.edit('userRules', ['pending.example']);
  remote.replace(null);
  remote.hook = method => { if (method === 'GET') throw new Error('read failed'); };
  const first = await conflict(a.service.flushAuto(), a);
  assert.equal(a.data.cloudSyncConflict.version.unknown, true);
  assert.ok(a.data.cloudSyncPending);
  remote.hook = null;
  const second = await conflict(a.service.upload(1, first), a);
  assert.equal(a.data.cloudSyncConflict.version.missing, true);
  remote.replace(backup('back.example'));
  const third = await conflict(a.service.upload(1, second), a);
  assert.notEqual(second, third); assert.equal(remote.writes, 0);
  remote.replace(null);
  const fourth = await conflict(a.service.upload(1, third), a);
  await a.service.upload(1, fourth);
  assert.equal(remote.calls.at(-1).headers['If-None-Match'], '*'); assert.equal(remote.writes, 1);
});

test('revoking private URL consent during the remote read cancels the queued write', async t => {
  const remote = dav(null);
  const a = await device(t, remote, { cloudIncludePrivateUrl: true, gfwlistUrl: 'https://sub.example/private' });
  remote.hook = method => { if (method === 'GET') a.data.cloudIncludePrivateUrl = false; };
  await assert.rejects(a.service.upload(1), { code: 'config_changed' });
  assert.equal(remote.writes, 0);
});

test('Gist creation and updates preflight the raw content without API credentials, including on reconfirmation', async t => {
  let content; let writes = 0; let raw = 'https://gist.githubusercontent.com/synthetic/abc/raw/file';
  const remote = { async fetch(url, options) {
    assert.equal(options.redirect, 'error'); assert.equal(options.credentials, 'omit');
    if (url === raw) { assert.equal(options.headers, undefined); return response(200, content); }
    assert.equal(new URL(url).origin, 'https://api.github.com');
    assert.equal(options.headers.Authorization, 'Bearer synthetic');
    const gist = { id: 'abc', public: false, files: { [file]: { raw_url: raw } } };
    if (options.method === 'GET') return response(200, JSON.stringify(content ? [gist] : []));
    assert.equal(options.method, content ? 'PATCH' : 'POST');
    content = JSON.parse(options.body).files[file].content; writes++;
    return response(200, JSON.stringify(gist));
  } };
  const a = await device(t, remote, { syncProvider: 'github', gitToken: 'synthetic' });
  await a.service.upload(1); await a.service.upload(1); assert.equal(writes, 2);
  content = JSON.stringify(backup('other.example'));
  const id = await conflict(a.service.upload(1), a);
  content = JSON.stringify(backup('changed.example'));
  const next = await conflict(a.service.upload(1, id), a);
  assert.equal(writes, 2); await a.service.upload(1, next); assert.equal(writes, 3);
  raw = 'https://gist.githubusercontent.com.other.example/not-allowed';
  await assert.rejects(a.service.upload(1), { code: 'invalid_service_response' });
  assert.equal(writes, 3);
});

test('a partial restore stays suspended after unrelated edits; undo restores pending field names without auto-uploading', async t => {
  const remote = dav(backup('incoming.example'));
  const a = await device(t, remote);
  await a.edit('userRules', ['edited.example']); await a.edit('userWhitelist', ['kept.example']);
  const { receiptId } = await a.restore();
  await a.edit('proxyFallbackDirect', false); await a.service.flushAuto();
  assert.equal(remote.writes, 0); assert.equal(a.data.cloudSyncPending.paused, true);
  await a.edit('proxyFallbackDirect', undefined);
  await a.service.undo(receiptId, 1);
  assert.deepEqual(a.data.cloudSyncPending.restoredFields, ['userRules']);
  await a.service.flushAuto(); assert.equal(remote.writes, 0);
  await a.service.upload(1); assert.equal(remote.writes, 1);
  assert.deepEqual(JSON.parse(remote.text).userRules, ['edited.example']);
});

test('chunked cloud responses are cancelled as soon as they exceed 1 MiB', async t => {
  let reads = 0, cancelled = false, released = false;
  const remote = { fetch: async () => ({ ok: true, status: 200, body: { getReader: () => ({
    async read() { if (++reads > 2) throw new Error('extra read'); return { done: false, value: new Uint8Array(600000) }; },
    async cancel() { cancelled = true; }, releaseLock() { released = true; },
  }) } }) };
  const a = await device(t, remote);
  await assert.rejects(a.service.preview(1), { code: 'backup_too_large' });
  assert.equal(reads, 2); assert.ok(cancelled && released); assert.equal(a.data.cloudRestorePreview, undefined);
});

test('retry metadata survives a worker restart and resets after a successful upload', async t => {
  const remote = dav(null); const a = await device(t, remote);
  await a.edit('userRules', ['local-change.example']);
  remote.hook = () => { throw new Error('offline'); };
  await assert.rejects(a.service.flushAuto(), /offline/);
  assert.deepEqual(a.data.cloudSyncFailure, { count: 1, retryAt: 310000 });
  const wake = await device(t, remote, a.data);
  assert.equal(wake.alarms.at(-1).when, 310000);
  await assert.rejects(wake.service.flushAuto(), /offline/);
  assert.deepEqual(wake.data.cloudSyncFailure, { count: 2, retryAt: 610000 });
  remote.hook = null; await wake.service.flushAuto(); assert.equal(wake.data.cloudSyncFailure, null);
});

test('an embedded key in a subdomain is not a public mirror; known mirrors are included', async t => {
  const remote = dav(null); const a = await device(t, remote);
  a.data.gfwlistUrl = 'https://synthetic-key.private.example/'; await a.service.upload(1);
  assert.ok(!remote.text.includes('synthetic-key'));
  for (const url of ['https://cdn.jsdelivr.net/gh/gfwlist/gfwlist/gfwlist.txt', 'https://raw.gitmirror.com/gfwlist/gfwlist/master/gfwlist.txt']) {
    a.data.gfwlistUrl = url; await a.service.upload(1); assert.equal(JSON.parse(remote.text).gfwlistUrl, url);
  }
});

test('an unchanged old WebDAV response cannot acknowledge a revision-bound overwrite', async t => {
  const old = JSON.stringify(backup('other.example'));
  const remote = { fetch: async (_url, options) => response(options.method === 'MKCOL' ? 405 : 200, old) };
  const a = await device(t, remote, { cloudSyncNeedsChoice: true });
  await conflict(a.service.upload(1), a); assert.ok(!a.data.lastSyncTime);
});

// A DAV server can advertise a strong ETag yet reject all If-Match PUTs.
// Only a separate manual confirmation may use a content-checked write.
function rejectingDav(status = 412) {
  const remote = dav(backup('original.example'));
  const base = remote.fetch;
  remote.fetch = async (url, options) => {
    if (options.method === 'PUT' && options.headers['If-Match'] && !remote.allowMatch) {
      remote.calls.push({ method: 'PUT', headers: options.headers });
      if (remote.rotate) remote.replace(JSON.parse(remote.text));
      return response(status);
    }
    if (options.method === 'PUT' && remote.noOp) return response(204);
    return base(url, options);
  };
  return remote;
}

for (const status of [409, 412]) test(`DAV ${status}: only a separate confirmation can write without If-Match; verify bytes and resume guarded uploads`, async t => {
  const remote = rejectingDav(status);
  remote.rotate = status === 412;
  const a = await device(t, remote, { cloudSyncNeedsChoice: true, cloudSyncPending: { id: 'edit' },
    gfwlistUrl: 'https://example.org/sub?key=fixture-private', proxyCredentials: [{ password: 'local-only' }] });
  const first = await conflict(a.service.upload(1), a);
  assert.equal(a.data.cloudSyncConflict.reason, 'dav_condition_' + status);
  assert.equal(remote.writes, 0); assert.equal(a.data.cloudSyncNeedsChoice, true);
  const second = await conflict(a.service.upload(1, first), a);
  assert.equal(remote.writes, 0);
  assert.ok(remote.calls.filter(c => c.method === 'PUT').every(c => c.headers['If-Match']));
  const calls = remote.calls.length;
  await a.service.flushAuto();
  await conflict(a.service.upload(1, first, true), a);
  await assert.rejects(a.service.upload(undefined, second, true), { code: 'config_changed' });
  assert.equal(remote.calls.length, calls);
  await a.service.upload(1, second, true);
  assert.deepEqual(remote.calls.slice(-3).map(c => c.method), ['GET', 'PUT', 'GET']);
  assert.equal(remote.calls.at(-2).headers['If-Match'], undefined);
  assert.equal(remote.writes, 1); assert.deepEqual(JSON.parse(remote.text).userRules, ['local.example']);
  assert.doesNotMatch(remote.text, /fixture-private|local-only|local-dav|cloudSyncConflict/);
  assert.equal(a.data.cloudSyncBaseline.digest, hash(remote.text)); assert.equal(a.data.cloudSyncBaseline.etag, remote.tag);
  assert.equal(a.data.cloudSyncNeedsChoice, false); assert.equal(a.data.cloudSyncConflict, null);
  assert.equal(a.data.cloudSyncPending, undefined); assert.ok(a.data.lastSyncTime);
  await assert.rejects(a.service.upload(1, second, true), { code: 'config_changed' });
  remote.allowMatch = true;
  const previousTag = remote.tag;
  await a.edit('userRules', ['next.example']); await a.service.flushAuto();
  assert.equal(remote.calls.at(-1).headers['If-Match'], previousTag); assert.equal(remote.writes, 2);
});

test('DAV compatibility never writes over changed or deleted content and never accepts an ordinary conflict ID', async t => {
  for (const other of [backup('another-device.example'), null]) {
    const remote = rejectingDav(); const a = await device(t, remote, { cloudSyncNeedsChoice: true });
    const old = await conflict(a.service.upload(1), a); remote.replace(other);
    const fresh = await conflict(a.service.upload(1, old, true), a);
    assert.notEqual(old, fresh); assert.equal(a.data.cloudSyncConflict.reason, undefined);
    await assert.rejects(a.service.upload(1, fresh, true), { code: 'config_changed' });
    assert.equal(remote.writes, 0); assert.equal(remote.text, other && JSON.stringify(other));
  }
});

test('DAV compatibility stops on account, conflict or local edits during preflight, consumes stale consent', async t => {
  for (const change of [{ cloudAccountRevision: 2 }, { cloudSyncConflict: null }, { userRules: ['edited.example'] }]) {
    const remote = rejectingDav(); const a = await device(t, remote, { cloudSyncNeedsChoice: true });
    const id = await conflict(a.service.upload(1), a);
    remote.hook = method => { if (method === 'GET') Object.assign(a.data, change); };
    await assert.rejects(a.service.upload(1, id, true), { code: 'config_changed' });
    assert.equal(remote.writes, 0); assert.notEqual(a.data.cloudSyncConflict?.id, id);
  }
});

test('DAV compatibility checks actual server contents after success; failed reads and no-op responses do not clear pending edits', async t => {
  for (const failure of ['no-op', 'read', 'changed']) {
    const remote = rejectingDav(); const a = await device(t, remote, { cloudSyncNeedsChoice: true, cloudSyncPending: { id: 'pending' } });
    const id = await conflict(a.service.upload(1), a);
    remote.noOp = failure === 'no-op';
    remote.hook = method => {
      if (method !== 'GET' || !remote.writes) return;
      if (failure === 'read') throw new Error('offline');
      if (failure === 'changed') remote.replace(backup('other-writer.example'));
    };
    await conflict(a.service.upload(1, id, true), a);
    assert.equal(a.data.cloudSyncConflict.reason, 'dav_unverified');
    assert.equal(a.data.cloudSyncConflict.version.unknown, failure === 'read' ? true : undefined);
    assert.ok(a.data.cloudSyncPending); assert.ok(a.data.cloudSyncNeedsChoice);
    assert.ok(!a.data.lastSyncTime); assert.ok(!a.data.cloudSyncBaseline);
    assert.equal(remote.writes, failure === 'no-op' ? 0 : 1);
  }
});

test('DAV compatibility consumes an in-flight confirmation on a network failure and blocks duplicate submissions', async t => {
  const remote = rejectingDav(); const a = await device(t, remote, { cloudSyncNeedsChoice: true });
  const id = await conflict(a.service.upload(1), a); let attempts = 0;
  remote.hook = method => { if (method === 'PUT') { attempts++; throw new Error('offline'); } };
  const outcomes = await Promise.allSettled([a.service.upload(1, id, true), a.service.upload(1, id, true)]);
  assert.equal(outcomes[0].reason.message, 'offline'); assert.equal(outcomes[1].reason.code, 'cloud_conflict');
  assert.notEqual(a.data.cloudSyncConflict.id, id); assert.equal(attempts, 1); assert.equal(remote.writes, 0);
});

test('DAV failed creation and plain write rejection do not enable compatibility mode', async t => {
  for (const initial of [null, backup('initial.example')]) {
    const remote = dav(initial, false); const fetch = remote.fetch;
    remote.fetch = (url, options) => options.method === 'PUT' ? response(409) : fetch(url, options);
    const a = await device(t, remote, { cloudSyncNeedsChoice: true });
    const id = await conflict(a.service.upload(1), a);
    assert.equal(a.data.cloudSyncConflict.reason, 'dav_write_409');
    await assert.rejects(a.service.upload(1, id, true), { code: 'config_changed' });
    assert.equal(remote.writes, 0);
  }
});

test('DAV missing ETag after a conditional rejection cannot silently downgrade ordinary or scheduled writes', async t => {
  const remote = rejectingDav(412); const fetch = remote.fetch; let omitTag = false;
  remote.fetch = async (url, options) => {
    const result = await fetch(url, options);
    if (result.status === 412) omitTag = true;
    if (omitTag) result.headers.get = () => null;
    return result;
  };
  const a = await device(t, remote, { cloudSyncNeedsChoice: true });
  const id = await conflict(a.service.upload(1), a);
  assert.equal(a.data.cloudSyncConflict.version.requireMatch, true);
  const next = await conflict(a.service.upload(1, id), a);
  assert.equal(a.data.cloudSyncConflict.reason, 'dav_validator_lost'); assert.equal(remote.writes, 0);
  await a.service.upload(1, next, true); assert.equal(remote.writes, 1);
  assert.equal(a.data.cloudSyncBaseline.requireMatch, true);
  await a.edit('userRules', ['next.example']);
  const pending = await conflict(a.service.flushAuto(), a);
  assert.equal(remote.writes, 1); assert.ok(a.data.cloudSyncPending);
  omitTag = false; remote.allowMatch = true; const expected = remote.tag;
  await a.service.upload(1, pending); assert.equal(remote.writes, 2);
  assert.equal(remote.calls.at(-1).headers['If-Match'], expected);
});
