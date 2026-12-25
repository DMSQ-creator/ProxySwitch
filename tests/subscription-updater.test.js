'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const configuration = require('../js/configuration.js');
const subscriptions = require('../js/subscriptions.js');
const { create: createStore } = require('../js/configuration-store.js');
const { create, ALARM } = require('../js/subscription-updater.js');
const clone = value => JSON.parse(JSON.stringify(value));
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
async function until(predicate) {
  for (let count = 0; count < 40 && !predicate(); count++) await tick();
  assert.ok(predicate(), 'the expected asynchronous operation started');
}
function fixture(t, initial = {}) {
  const data = { gfwAutoUpdate: true, gfwUpdateIntervalHours: 24,
    gfwlistUrl: 'https://source.example/list?key=private-source-key',
    gfwDomains: ['keep.example', 'old.example'], ruleCount: 2, lastUpdate: 'previous update',
    userRules: ['manual.example'], userWhitelist: ['direct.example'], tempRules: ['session.example'],
    proxyMode: 'pac_script', ...initial };
  let clock = 1700000000000;
  const state = { calls: [], writes: [], alarms: [], currentAlarms: new Map(), alarmReads: [], cleared: [], reports: [], refreshes: 0,
    body: '||keep.example\n||new.example', headers: {}, status: 200, onFetch: null, onText: null,
    failSet: false, failGet: false, onRead: null, holdWrite: false, heldWrites: [],
    holdEvents: false, heldEvents: [], refreshError: null };
  const alarmListeners = []; const storageListeners = [];
  function dispatch(changes) { for (const listener of storageListeners) listener(clone(changes), 'local'); }
  function change(items) {
    const changes = {};
    for (const [key, value] of Object.entries(items)) {
      if (JSON.stringify(data[key]) === JSON.stringify(value)) continue;
      changes[key] = { ...(data[key] === undefined ? {} : { oldValue: clone(data[key]) }),
        ...(value === undefined ? {} : { newValue: clone(value) }) };
      if (value === undefined) delete data[key]; else data[key] = clone(value);
    }
    if (state.holdEvents && (typeof state.holdEvents !== 'function' || state.holdEvents(changes))) state.heldEvents.push(changes);
    else dispatch(changes);
  }
  const chrome = { runtime: { lastError: null }, storage: { onChanged: {
    addListener(listener) { storageListeners.push(listener); },
  }, local: {
    get(keys, callback) {
      queueMicrotask(() => {
        if (state.failGet) {
          chrome.runtime.lastError = { message: 'private startup storage failure' };
          try { callback(); } finally { chrome.runtime.lastError = null; }
          return;
        }
        const fields = keys === null ? Object.keys(data) : typeof keys === 'string' ? [keys] : keys;
        const result = Object.fromEntries(fields.filter(key => data[key] !== undefined).map(key => [key, clone(data[key])]));
        state.onRead ? state.onRead(keys, result, callback) : callback(result);
      });
    },
    set(items, callback) {
      const commit = () => {
        const failed = state.failSet && (typeof state.failSet !== 'function' || state.failSet(items));
        chrome.runtime.lastError = failed ? { message: 'private storage failure' } : null;
        if (!chrome.runtime.lastError) { state.writes.push(clone(items)); change(items); }
        try { callback(); } finally { chrome.runtime.lastError = null; }
      };
      if (state.holdWrite && (typeof state.holdWrite !== 'function' || state.holdWrite(items))) { state.holdWrite = false; state.heldWrites.push(commit); }
      else queueMicrotask(commit);
    },
    remove(keys, callback) { queueMicrotask(() => { for (const key of keys) delete data[key]; callback(); }); },
  } }, alarms: {
    create(name, info) {
      state.alarms.push({ name, ...clone(info) });
      state.currentAlarms.set(name, { name, scheduledTime: info.when });
    },
    get(name, callback) {
      state.alarmReads.push(name);
      queueMicrotask(() => callback(state.currentAlarms.has(name) ? clone(state.currentAlarms.get(name)) : undefined));
    },
    clear(name, callback) { state.cleared.push(name); state.currentAlarms.delete(name); if (callback) callback(true); },
    onAlarm: { addListener(listener) { alarmListeners.push(listener); }, removeListener(listener) {
      const index = alarmListeners.indexOf(listener); if (index >= 0) alarmListeners.splice(index, 1);
    } },
  } };
  const store = createStore({ chrome, configuration });
  const fetcher = async (url, options) => {
    state.calls.push({ url, options });
    if (state.onFetch) await state.onFetch(url, options);
    return { ok: state.status >= 200 && state.status < 300, status: state.status,
      headers: { get: key => state.headers[key.toLowerCase()] || null }, text: async () => state.onText ? state.onText() : state.body };
  };
  const service = create({ chrome, configuration, subscriptions, fetch: fetcher,
    mutateConfiguration: fn => store.run(fn), now: () => clock, networkTimeout: 30,
    refresh: async () => { state.refreshes++; if (state.refreshError) throw state.refreshError; }, report: (...args) => { state.reports.push(args); } });
  t.after(async () => { if (service.dispose) await service.dispose(); else if (service.stopForReset) await service.stopForReset(); });
  return { data, state, service, store, chrome, change, dispatch, advance: milliseconds => { clock += milliseconds; }, now: () => clock,
    alarm: async name => { state.currentAlarms.delete(name); for (const listener of alarmListeners) await listener({ name }); },
    check: async () => { try { return await service.check({ force: true }); } catch (error) { return { error }; } } };
}

test('automatic subscriptions require explicit opt-in and a saved valid source, even for a forced check', async t => {
  for (const initial of [{ gfwAutoUpdate: false }, { gfwAutoUpdate: undefined }, { gfwlistUrl: '' },
    { gfwlistUrl: 'unfinished address' }, { gfwlistUrl: 'file:///private-list' },
    { gfwlistUrl: 'https://user:password@source.example/list' }]) {
    const f = fixture(t, initial); await f.service.ready; await f.check();
    assert.equal(f.state.calls.length, 0);
    assert.deepEqual(f.data.gfwDomains, ['keep.example', 'old.example']);
    assert.equal(f.state.refreshes, 0);
  }
});

test('first opt-in schedules one near-future alarm without downloading at worker startup', async t => {
  const f = fixture(t); await f.service.ready;
  assert.equal(ALARM, 'proxyswitch-gfw-update'); assert.equal(f.state.calls.length, 0);
  assert.equal(f.data.gfwAutoUpdateStatus.nextCheckAt, f.now() + 60000);
  assert.equal(f.state.alarms.at(-1).name, ALARM);
  assert.equal(f.state.alarms.at(-1).when, f.data.gfwAutoUpdateStatus.nextCheckAt);
  assert.ok(!JSON.stringify(f.data.gfwAutoUpdateStatus).includes('source.example'));
  await f.service.check(); assert.equal(f.state.calls.length, 0, 'a check before its due time must not fetch');
});

test('a transient startup read failure can recover on a later explicit check without restarting the worker', async t => {
  const f = fixture(t); f.state.failGet = true;
  await assert.rejects(f.service.ready, { code: 'storage_failed' });
  f.state.failGet = false; await f.check();
  assert.deepEqual(f.data.gfwDomains, ['keep.example', 'new.example']);
  assert.equal(f.data.gfwAutoUpdateStatus.result, 'updated'); assert.equal(f.state.refreshes, 1);
});

test('successful checks schedule the saved interval and disabling clears only the updater alarm', async t => {
  for (const hours of [6, 12, 24, 168]) {
    const f = fixture(t, { gfwUpdateIntervalHours: hours }); await f.service.ready; await f.check();
    assert.equal(f.data.gfwAutoUpdateStatus.nextCheckAt, f.now() + hours * 3600000);
    assert.equal(f.data.gfwAutoUpdateStatus.result, 'updated');
    f.data.gfwAutoUpdate = false; await f.service.reschedule();
    assert.ok(f.state.cleared.length > 0); assert.ok(f.state.cleared.every(name => name === ALARM));
    assert.equal(f.data.gfwAutoUpdateStatus.result, 'disabled');
  }
});

test('worker restart recreates a persisted missing alarm without issuing a duplicate download', async t => {
  const original = fixture(t); await original.service.ready; await original.check();
  const saved = clone(original.data.gfwAutoUpdateStatus);
  const resumed = fixture(t, { gfwAutoUpdateStatus: saved }); await resumed.service.ready;
  assert.equal(resumed.state.calls.length, 0);
  assert.equal(resumed.state.alarms.at(-1).when, saved.nextCheckAt);
  resumed.advance(saved.nextCheckAt - resumed.now()); await resumed.alarm(ALARM);
  await until(() => resumed.state.calls.length === 1);
  await until(() => resumed.data.gfwAutoUpdateStatus.result !== 'checking');
  assert.equal(resumed.data.gfwAutoUpdateStatus.result, 'updated');
});

test('a suspended in-flight check resumes with an interrupted status and delayed recovery alarm', async t => {
  const original = fixture(t); await original.service.ready;
  const saved = { ...original.data.gfwAutoUpdateStatus, result: 'checking', checkedAt: original.now() - 1000,
    nextCheckAt: original.now() + 5 * 60000 };
  const resumed = fixture(t, { gfwAutoUpdateStatus: saved }); await resumed.service.ready;
  assert.equal(resumed.state.calls.length, 0); assert.equal(resumed.data.gfwAutoUpdateStatus.result, 'failed');
  assert.equal(resumed.data.gfwAutoUpdateStatus.error, 'interrupted');
  assert.equal(resumed.state.alarms.at(-1).when, saved.nextCheckAt);
});

test('several missed intervals after browser sleep are merged into one delayed check', async t => {
  const original = fixture(t); await original.service.ready;
  const saved = { ...original.data.gfwAutoUpdateStatus, nextCheckAt: original.now() - 4 * 86400000 };
  const resumed = fixture(t, { gfwAutoUpdateStatus: saved }); await resumed.service.ready;
  assert.equal(resumed.state.calls.length, 0);
  assert.equal(resumed.state.alarms.at(-1).when, resumed.now() + 60000);
  resumed.advance(60000); await resumed.alarm(ALARM);
  await until(() => resumed.data.gfwAutoUpdateStatus.result === 'updated');
  assert.equal(resumed.state.calls.length, 1);
  assert.equal(resumed.state.alarms.at(-1).when, resumed.now() + 24 * 3600000);
});

test('repeated worker reconciliation reads and preserves an existing overdue alarm instead of postponing it', async t => {
  const original = fixture(t); await original.service.ready;
  const saved = { ...original.data.gfwAutoUpdateStatus, nextCheckAt: original.now() - 4 * 86400000 };
  const resumed = fixture(t, { gfwAutoUpdateStatus: saved }); await resumed.service.ready;
  const scheduledTime = resumed.state.currentAlarms.get(ALARM).scheduledTime;
  const initialCreations = resumed.state.alarms.length;
  for (let wake = 0; wake < 7; wake++) {
    resumed.advance(10000); await resumed.service.reschedule('startup');
    assert.equal(resumed.state.currentAlarms.get(ALARM).scheduledTime, scheduledTime);
    assert.equal(resumed.state.alarms.length, initialCreations);
  }
  assert.ok(resumed.state.alarmReads.length >= 8, 'every wake checks the actual browser alarm');
  assert.equal(resumed.state.calls.length, 0);
  await resumed.alarm(ALARM); await until(() => resumed.data.gfwAutoUpdateStatus.result === 'updated');
  assert.equal(resumed.state.calls.length, 1);
});

test('alarm read-back replaces an existing schedule outside the intended due-time window', async t => {
  const f = fixture(t); await f.service.ready;
  const due = f.data.gfwAutoUpdateStatus.nextCheckAt;
  for (const scheduledTime of [due - 2000, due + 2000]) {
    f.state.currentAlarms.set(ALARM, { name: ALARM, scheduledTime });
    const creations = f.state.alarms.length;
    await f.service.reschedule();
    assert.equal(f.state.alarms.length, creations + 1);
    assert.equal(f.state.currentAlarms.get(ALARM).scheduledTime, due);
  }
});

test('an ordinary update atomically saves its previous list and only changes subscription fields', async t => {
  const f = fixture(t); await f.service.ready; await f.check();
  assert.deepEqual(f.data.gfwDomains, ['keep.example', 'new.example']);
  assert.equal(f.data.ruleCount, 2);
  assert.deepEqual(f.data.gfwPrevious.domains, ['keep.example', 'old.example']);
  assert.equal(f.data.gfwPrevious.url, f.data.gfwlistUrl);
  assert.equal(f.data.gfwPrevious.lastUpdate, 'previous update');
  assert.equal(f.data.gfwPrevious.createdAt, f.now());
  const listWrites = f.state.writes.filter(items => Object.hasOwn(items, 'gfwDomains'));
  assert.equal(listWrites.length, 1);
  assert.ok(Object.hasOwn(listWrites[0], 'gfwPrevious'));
  assert.ok(Object.hasOwn(listWrites[0], 'lastUpdate'));
  assert.deepEqual(f.data.userRules, ['manual.example']); assert.deepEqual(f.data.userWhitelist, ['direct.example']);
  assert.deepEqual(f.data.tempRules, ['session.example']); assert.equal(f.data.proxyMode, 'pac_script');
  assert.equal(f.state.refreshes, 1);
  assert.equal(f.state.calls[0].url, f.data.gfwlistUrl);
  assert.equal(f.state.calls[0].options.credentials, 'omit');
  assert.equal(f.state.calls[0].options.cache, 'no-store');
  assert.equal(f.state.calls[0].options.referrerPolicy, 'no-referrer');
  assert.ok(!JSON.stringify(f.state.reports).includes('private-source-key'));
});

test('a large subscription decrease is held for manual review and preserves the usable cache', async t => {
  const before = Array.from({ length: 30 }, (_, index) => `old${index}.example`);
  const previous = { version: 1, domains: ['snapshot.example'], url: 'https://source.example/list', lastUpdate: 'snapshot time', createdAt: 1 };
  const f = fixture(t, { gfwDomains: before, ruleCount: before.length, gfwPrevious: previous });
  await f.service.ready; await f.check();
  assert.deepEqual(f.data.gfwDomains, before); assert.deepEqual(f.data.gfwPrevious, previous);
  assert.equal(f.data.gfwAutoUpdateStatus.result, 'review_required');
  assert.equal(f.data.gfwAutoUpdateStatus.count, before.length);
  assert.equal(f.state.writes.filter(items => Object.hasOwn(items, 'gfwDomains')).length, 0);
  assert.equal(f.state.refreshes, 0);
});

test('an unchanged download preserves the last update time and the useful previous snapshot', async t => {
  const previous = { version: 1, domains: ['snapshot.example'], url: 'https://source.example/list', lastUpdate: 'snapshot time', createdAt: 1 };
  const f = fixture(t, { gfwPrevious: previous }); f.state.body = '||old.example\n||keep.example\n||keep.example';
  await f.service.ready; await f.check();
  assert.deepEqual(f.data.gfwDomains, ['keep.example', 'old.example']);
  assert.equal(f.data.lastUpdate, 'previous update'); assert.deepEqual(f.data.gfwPrevious, previous);
  assert.equal(f.state.writes.filter(items => Object.hasOwn(items, 'gfwDomains')).length, 0);
  assert.equal(f.state.refreshes, 0);
});

test('replacing most domains with equally many unrelated domains still requires review', async t => {
  const before = Array.from({ length: 30 }, (_, index) => `before${index}.example`);
  const f = fixture(t, { gfwDomains: before, ruleCount: before.length });
  f.state.body = Array.from({ length: 30 }, (_, index) => `after${index}.example`).join('\n');
  await f.service.ready; await f.check();
  assert.deepEqual(f.data.gfwDomains, before);
  assert.equal(f.state.writes.filter(items => Object.hasOwn(items, 'gfwDomains')).length, 0);
  assert.equal(f.state.refreshes, 0);
});

test('empty, HTML, oversized and HTTP error responses never replace the last usable list', async t => {
  for (const response of [{ body: '' }, { body: '<!DOCTYPE html><html>login page</html>' },
    { body: 'good.example', headers: { 'content-type': 'text/html' } },
    { headers: { 'content-length': String(subscriptions.MAX_BYTES + 1) } }, { status: 503 }]) {
    const f = fixture(t); Object.assign(f.state, response);
    await f.service.ready; await f.check();
    assert.deepEqual(f.data.gfwDomains, ['keep.example', 'old.example']);
    assert.equal(f.data.lastUpdate, 'previous update'); assert.equal(f.data.gfwPrevious, undefined);
    assert.equal(f.state.refreshes, 0);
    assert.ok(!JSON.stringify(f.state.reports).includes('login page'));
  }
});

test('parallel manual checks share one download rather than issuing duplicate requests', async t => {
  const f = fixture(t); await f.service.ready;
  const downloaded = deferred(); f.state.onFetch = () => downloaded.promise;
  const first = f.check(); await until(() => f.state.calls.length === 1);
  const second = f.check(); await tick();
  assert.equal(f.state.calls.length, 1); downloaded.resolve(); await Promise.all([first, second]);
  assert.equal(f.state.calls.length, 1); assert.equal(f.state.refreshes, 1);
});

test('late complete events from consecutive subscription commits do not cancel the next check or postpone its alarm', async t => {
  const f = fixture(t); await f.service.ready;
  f.state.holdEvents = changes => Object.hasOwn(changes, 'gfwDomains');
  await f.check();
  f.advance(1000); f.state.body = 'keep.example\nnew.example\nsecond.example'; await f.check();
  assert.equal(f.state.heldEvents.length, 2);
  assert.ok(f.state.heldEvents.every(changes => Object.hasOwn(changes, 'gfwAutoUpdateStatus')),
    'deferred browser events include their commit status as well as cache changes');
  f.advance(1000); f.state.body = 'keep.example\nnew.example\nsecond.example\nthird.example';
  const downloaded = deferred(); f.state.onFetch = () => downloaded.promise;
  const pending = f.check(); await until(() => f.state.calls.length === 3);
  const recoveryAlarm = f.state.currentAlarms.get(ALARM).scheduledTime;
  while (f.state.heldEvents.length) f.dispatch(f.state.heldEvents.shift());
  await tick();
  assert.equal(f.state.calls[2].options.signal.aborted, false);
  assert.equal(f.data.gfwAutoUpdateStatus.result, 'checking');
  assert.equal(f.state.currentAlarms.get(ALARM).scheduledTime, recoveryAlarm);
  downloaded.resolve(); await pending;
  f.state.holdEvents = false;
  while (f.state.heldEvents.length) f.dispatch(f.state.heldEvents.shift());
  await tick();
  assert.deepEqual(f.data.gfwDomains, ['keep.example', 'new.example', 'second.example', 'third.example']);
  assert.equal(f.data.gfwAutoUpdateStatus.result, 'updated'); assert.equal(f.state.refreshes, 3);
  assert.equal(f.data.gfwAutoUpdateStatus.nextCheckAt, f.now() + 24 * 3600000);
  assert.equal(f.state.currentAlarms.get(ALARM).scheduledTime, f.data.gfwAutoUpdateStatus.nextCheckAt);
});

test('browser-reordered object properties in an own commit event preserve its updated result and original schedule', async t => {
  const f = fixture(t); await f.service.ready;
  f.state.holdEvents = changes => Object.hasOwn(changes, 'gfwDomains'); await f.check();
  assert.equal(f.state.heldEvents.length, 1);
  const expectedNextCheck = f.data.gfwAutoUpdateStatus.nextCheckAt;
  const creations = f.state.alarms.length;
  const changes = f.state.heldEvents.shift();
  function reverseObjectKeys(value) {
    if (Array.isArray(value)) return value.map(reverseObjectKeys);
    if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).reverse().map(key => [key, reverseObjectKeys(value[key])]));
    return value;
  }
  const reordered = reverseObjectKeys(changes);
  assert.notDeepEqual(Object.keys(reordered.gfwPrevious.newValue), Object.keys(changes.gfwPrevious.newValue));
  assert.deepEqual(reordered.gfwPrevious.newValue, changes.gfwPrevious.newValue);
  assert.deepEqual(reordered.gfwDomains.newValue, changes.gfwDomains.newValue, 'domain array ordering is preserved');
  f.advance(5000); f.state.holdEvents = false; f.dispatch(reordered); await tick();
  assert.equal(f.data.gfwAutoUpdateStatus.result, 'updated');
  assert.equal(f.data.gfwAutoUpdateStatus.nextCheckAt, expectedNextCheck);
  assert.equal(f.state.currentAlarms.get(ALARM).scheduledTime, expectedNextCheck);
  assert.equal(f.state.alarms.length, creations); assert.equal(f.state.refreshes, 1);
});

test('opt-out, source replacement and a manually replaced cache during download invalidate its result', async t => {
  for (const mutate of [data => { data.gfwAutoUpdate = false; },
    data => { data.gfwlistUrl = 'https://other.example/list'; },
    data => { data.gfwUpdateIntervalHours = 6; },
    data => { data.gfwDomains = ['manual-cache.example']; data.ruleCount = 1; data.lastUpdate = 'manual time'; },
    data => { data.gfwPrevious = { version: 1, domains: ['changed-snapshot.example'], url: '', lastUpdate: '', createdAt: 2 }; }]) {
    const f = fixture(t); await f.service.ready;
    const downloaded = deferred(); f.state.onFetch = () => downloaded.promise;
    const pending = f.check(); await until(() => f.state.calls.length === 1);
    mutate(f.data); const expected = clone(f.data); downloaded.resolve(); await pending;
    assert.deepEqual(f.data.gfwDomains, expected.gfwDomains);
    assert.deepEqual(f.data.gfwPrevious, expected.gfwPrevious);
    assert.equal(f.data.gfwlistUrl, expected.gfwlistUrl);
    assert.equal(f.data.lastUpdate, expected.lastUpdate);
    assert.equal(f.state.refreshes, 0);
  }
});

test('unrelated manual rule edits during a download remain intact after the subscription update', async t => {
  const f = fixture(t); await f.service.ready;
  f.state.onFetch = async () => { f.data.userRules.push('during.example'); f.data.userWhitelist = ['new-direct.example']; };
  await f.check();
  assert.deepEqual(f.data.gfwDomains, ['keep.example', 'new.example']);
  assert.deepEqual(f.data.userRules, ['manual.example', 'during.example']);
  assert.deepEqual(f.data.userWhitelist, ['new-direct.example']); assert.equal(f.data.proxyMode, 'pac_script');
});

test('turning scheduling off and on during a download still invalidates the old task', async t => {
  const f = fixture(t); await f.service.ready;
  const downloaded = deferred(); f.state.onFetch = () => downloaded.promise;
  const pending = f.check(); await until(() => f.state.calls.length === 1);
  f.change({ gfwAutoUpdate: false }); await f.service.reschedule();
  f.change({ gfwAutoUpdate: true }); await f.service.reschedule();
  downloaded.resolve(); await pending;
  assert.deepEqual(f.data.gfwDomains, ['keep.example', 'old.example']); assert.equal(f.state.refreshes, 0);
});

test('a completed download rechecks opt-in under the shared mutation lease before it can commit', async t => {
  const f = fixture(t); await f.service.ready;
  const downloaded = deferred(); f.state.onFetch = () => downloaded.promise;
  const check = f.check(); await until(() => f.state.calls.length === 1);
  const held = deferred(); let entered = false;
  const lease = f.store.run(async () => { entered = true; await held.promise; f.data.gfwAutoUpdate = false; });
  await until(() => entered);
  downloaded.resolve(); await tick();
  assert.equal(f.state.writes.filter(items => Object.hasOwn(items, 'gfwDomains')).length, 0);
  held.resolve(); await Promise.all([lease, check]);
  assert.deepEqual(f.data.gfwDomains, ['keep.example', 'old.example']); assert.equal(f.state.refreshes, 0);
});

test('reset fences an already downloaded response so it cannot repopulate cleared data', async t => {
  const f = fixture(t); await f.service.ready;
  const downloaded = deferred(); f.state.onFetch = () => downloaded.promise;
  const pending = f.check(); await until(() => f.state.calls.length === 1);
  const reset = f.service.stopForReset();
  f.data.gfwAutoUpdate = false; f.data.gfwlistUrl = ''; f.data.gfwDomains = []; f.data.ruleCount = 0;
  delete f.data.gfwPrevious; delete f.data.gfwAutoUpdateStatus;
  downloaded.resolve(); await reset; await pending;
  assert.deepEqual(f.data.gfwDomains, []); assert.equal(f.data.gfwPrevious, undefined);
  assert.equal(f.data.gfwAutoUpdateStatus, undefined, 'a late check must not recreate runtime state after reset');
  assert.equal(f.state.refreshes, 0);
});

test('storage failure keeps the old cache and never claims an applied proxy update', async t => {
  const f = fixture(t); await f.service.ready;
  f.state.failSet = items => Object.hasOwn(items, 'gfwDomains'); await f.check();
  assert.equal(f.state.calls.length, 1);
  assert.deepEqual(f.data.gfwDomains, ['keep.example', 'old.example']);
  assert.equal(f.data.lastUpdate, 'previous update'); assert.equal(f.data.gfwPrevious, undefined);
  assert.equal(f.data.gfwAutoUpdateStatus.result, 'failed');
  assert.equal(f.data.gfwAutoUpdateStatus.error, 'storage_failed');
  assert.equal(f.data.gfwAutoUpdateStatus.failureCount, 1);
  assert.equal(f.data.gfwAutoUpdateStatus.nextCheckAt, f.now() + 15 * 60000);
  assert.equal(f.state.currentAlarms.get(ALARM).scheduledTime, f.data.gfwAutoUpdateStatus.nextCheckAt);
  assert.equal(f.state.refreshes, 0);
});

test('a proxy refresh failure preserves the updated cache and reports only a safe operation code', async t => {
  const f = fixture(t); await f.service.ready;
  f.state.refreshError = new Error('private proxy detail https://secret.example/?token=private-refresh-token');
  await f.check();
  assert.deepEqual(f.data.gfwDomains, ['keep.example', 'new.example']);
  assert.equal(f.data.gfwAutoUpdateStatus.result, 'updated');
  assert.equal(f.state.refreshes, 1);
  assert.deepEqual(f.state.reports, [[{ code: 'proxy_failed' }]]);
});

test('a late subscription write retains its mutation lease until the browser acknowledges it', async t => {
  const f = fixture(t); await f.service.ready;
  f.state.holdWrite = items => Object.hasOwn(items, 'gfwDomains');
  const pending = f.check(); await until(() => f.state.heldWrites.length === 1);
  let edited = false;
  const userEdit = f.store.run(async () => {
    f.data.gfwDomains = ['manual-cache.example']; f.data.ruleCount = 1; edited = true;
  });
  await tick(); assert.equal(edited, false, 'later user edits must wait for the unacknowledged subscription write');
  f.state.heldWrites.shift()(); await Promise.all([pending, userEdit]);
  assert.deepEqual(f.data.gfwDomains, ['manual-cache.example']); assert.equal(f.data.ruleCount, 1);
});

test('network timeout aborts the request, preserves its cache and schedules a delayed retry', async t => {
  const f = fixture(t); await f.service.ready;
  let aborted = false;
  f.state.onFetch = (_url, options) => new Promise((_resolve, reject) => {
    options.signal.addEventListener('abort', () => { aborted = true; reject(Object.assign(new Error('private upstream error'), { name: 'AbortError' })); }, { once: true });
  });
  const previousAlarms = f.state.alarms.length; await f.check();
  assert.equal(aborted, true); assert.deepEqual(f.data.gfwDomains, ['keep.example', 'old.example']);
  assert.equal(f.state.refreshes, 0);
  const retry = f.state.alarms.slice(previousAlarms).at(-1);
  assert.ok(retry && retry.when >= f.now() + 60000, 'retry is a future alarm, never an immediate network loop');
  assert.ok(!JSON.stringify(f.state.reports).includes('private upstream error'));
});

test('repeated failures back off through alarms and never retry faster than the configured bounds', async t => {
  const f = fixture(t, { gfwUpdateIntervalHours: 24 }); f.state.status = 503; await f.service.ready;
  for (const [index, minutes] of [15, 30, 60, 120, 240, 360, 360].entries()) {
    await f.check();
    assert.equal(f.state.calls.length, index + 1);
    assert.equal(f.data.gfwAutoUpdateStatus.result, 'failed');
    assert.equal(f.data.gfwAutoUpdateStatus.failureCount, index + 1);
    assert.equal(f.data.gfwAutoUpdateStatus.nextCheckAt, f.now() + minutes * 60000);
    assert.equal(f.state.alarms.at(-1).when, f.data.gfwAutoUpdateStatus.nextCheckAt);
    f.advance(60000);
  }
  assert.deepEqual(f.data.gfwDomains, ['keep.example', 'old.example']); assert.equal(f.state.refreshes, 0);
});

test('the deadline also bounds a hung fetch or response body that ignores the abort signal', async t => {
  for (const field of ['onFetch', 'onText']) {
    const f = fixture(t); await f.service.ready;
    f.state[field] = () => new Promise(() => {});
    await f.check();
    assert.equal(f.data.gfwAutoUpdateStatus.result, 'failed');
    assert.equal(f.data.gfwAutoUpdateStatus.error, 'timeout');
    assert.deepEqual(f.data.gfwDomains, ['keep.example', 'old.example']);
    assert.equal(f.state.refreshes, 0);
  }
});


test('automatic update from a different saved source keeps the old cache tied to its original URL', async t => {
  const f = fixture(t, { gfwAppliedUrl: 'https://a.example/list', gfwlistUrl: 'https://b.example/list' });
  await f.service.ready; await f.check();
  assert.equal(f.data.gfwPrevious.url, 'https://a.example/list');
  assert.equal(f.data.gfwAppliedUrl, 'https://b.example/list');
  assert.equal(f.data.gfwAutoUpdateStatus.result, 'updated');
  assert.ok(!JSON.stringify(f.data.gfwAutoUpdateStatus).includes('https:'));
});

test('19 to 1 requires manual review; proxy failures are separate from download progress', async t => {
  const domains = Array.from({ length: 19 }, (_, i) => `page${i}.example`);
  const f = fixture(t, { gfwDomains: domains, ruleCount: domains.length }); await f.service.ready;
  f.state.body = domains[0];
  assert.equal((await f.check()).status.result, 'review_required');
  assert.deepEqual(f.data.gfwDomains, domains);
  f.state.body = [...domains, 'addition.example'].join('\n');
  f.state.refreshError = new Error('not for export');
  const result = await f.check();
  assert.equal(result.status.result, 'updated'); assert.equal(result.status.error, 'proxy_failed');
  assert.equal(f.data.gfwAutoUpdateStatus.error, 'proxy_failed');
  assert.doesNotMatch(JSON.stringify(result), /not for export/);
});

test('preflight includes total usage and the rollback snapshot without deleting the previous list', async t => {
  const f = fixture(t); await f.service.ready;
  f.chrome.storage.local.QUOTA_BYTES = 10485760;
  f.chrome.storage.local.getBytesInUse = (keys, done) => done(keys ? 100 : 10485600);
  assert.equal((await f.check()).status.error, 'storage_quota');
  assert.deepEqual(f.data.gfwDomains, ['keep.example', 'old.example']);
  assert.equal(f.state.refreshes, 0);
});
