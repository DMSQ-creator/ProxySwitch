// Opt-in, alarm-driven subscription maintenance. Only the saved source is used.
(function (root) {
  'use strict';
  const ALARM = 'proxyswitch-gfw-update';
  const STATUS = 'gfwAutoUpdateStatus';
  const INTERVALS = [6, 12, 24, 168];
  const MINUTE = 60000;
  function create({ chrome, configuration, subscriptions, fetch: fetcher, mutateConfiguration = fn => fn(),
    refresh = async () => {}, now = Date.now, report = () => {}, networkTimeout = 20000 }) {
    const KEYS = [...subscriptions.KEYS, 'gfwAutoUpdate', 'gfwUpdateIntervalHours', STATUS];
    let generation = 0; let blocked = false; let controller = null; let active = null;
    const ownCommits = []; let scheduleTail = Promise.resolve();
    const fail = code => { throw Object.assign(new Error(code), { code }); };
    // Chrome storage may reorder object properties. Field order is not a
    // configuration change (array order remains significant).
    function same(a, b) {
      if (a === b) return true;
      if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
      if (Array.isArray(a)) return a.length === b.length && a.every((value, index) => same(value, b[index]));
      const keys = Object.keys(a);
      return keys.length === Object.keys(b).length && keys.every(key => Object.prototype.hasOwnProperty.call(b, key) && same(a[key], b[key]));
    }
    const safeReport = code => { try { report({ code }); } catch (_) {} };
    function call(method, argument) {
      return new Promise((resolve, reject) => {
        let done = false; let timer;
        const finish = (error, value) => {
          if (done) return; done = true; if (timer) clearTimeout(timer);
          error ? reject(Object.assign(new Error('storage_failed'), { code: 'storage_failed' })) : resolve(value);
        };
        if (method === 'get') timer = setTimeout(() => finish(true), 8000);
        try { chrome.storage.local[method](argument, value => finish(chrome.runtime.lastError, value)); }
        catch (_) { finish(true); }
      });
    }
    const read = () => call('get', KEYS);
    const write = items => call('set', items);
    const valid = token => !blocked && token === generation;
    function preferences(data) {
      let url = '';
      try {
        if (typeof data.gfwlistUrl !== 'string' || data.gfwlistUrl.length > 4096) throw new Error();
        const parsed = new URL(data.gfwlistUrl);
        if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password) throw new Error();
        url = parsed.href;
      } catch (_) { /* A draft or absent source never becomes an automatic URL. */ }
      return { enabled: data.gfwAutoUpdate === true, intervalHours: INTERVALS.includes(data.gfwUpdateIntervalHours) ? data.gfwUpdateIntervalHours : 24, url };
    }
    function sourceKey(url) {
      // A scheduling identity, never a URL in status or the fault report. Actual
      // commit safety additionally compares the complete saved source and cache.
      let a = 2166136261; let b = 5381;
      for (let i = 0; i < url.length; i++) { a = Math.imul(a ^ url.charCodeAt(i), 16777619); b = Math.imul(b, 33) ^ url.charCodeAt(i); }
      return (a >>> 0).toString(16) + '-' + (b >>> 0).toString(16) + '-' + url.length;
    }
    function oldStatus(data) {
      const value = data[STATUS];
      if (!value || value.version !== 1) return {};
      const result = ['idle', 'checking', 'updated', 'unchanged', 'review_required', 'failed', 'disabled'].includes(value.result) ? value.result : 'idle';
      const clean = { version: 1, result };
      for (const key of ['checkedAt', 'nextCheckAt', 'lastSuccessAt', 'failureCount', 'added', 'removed', 'count']) {
        if (Number.isSafeInteger(value[key]) && value[key] >= 0) clean[key] = value[key];
      }
      if (typeof value.sourceKey === 'string' && /^[a-f0-9-]{1,64}$/.test(value.sourceKey)) clean.sourceKey = value.sourceKey;
      if (INTERVALS.includes(value.intervalHours)) clean.intervalHours = value.intervalHours;
      if (['network_failed', 'timeout', 'http_failed', 'empty_list', 'too_large', 'too_many_lines', 'html_response', 'invalid_encoding', 'interrupted', 'invalid_source', 'storage_failed', 'storage_quota', 'proxy_failed'].includes(value.error)) clean.error = value.error;
      return clean;
    }
    function reply(data) {
      const pref = preferences(data);
      return { enabled: pref.enabled, intervalHours: pref.intervalHours,
        status: data[STATUS] ? oldStatus(data) : { version: 1, result: pref.enabled ? 'idle' : 'disabled', checkedAt: 0, nextCheckAt: 0 } };
    }
    async function clearAlarm() {
      if (!chrome.alarms) return;
      try {
        await new Promise((resolve, reject) => {
          let done = false;
          const finish = error => { if (done) return; done = true; error ? reject(error) : resolve(); };
          const result = chrome.alarms.clear(ALARM, () => finish(chrome.runtime.lastError));
          if (result && typeof result.then === 'function') result.then(() => finish(), finish);
        });
      } catch (_) { safeReport('alarm_failed'); }
    }
    async function arm(status, token) {
      if (!valid(token)) return;
      if (!status.nextCheckAt) { await clearAlarm(); return; }
      try {
        const when = Math.max(now() + MINUTE, status.nextCheckAt);
        if (chrome.alarms.get) {
          const existing = await new Promise((resolve, reject) => {
            try { chrome.alarms.get(ALARM, value => chrome.runtime.lastError ? reject(new Error('alarm_failed')) : resolve(value)); }
            catch (error) { reject(error); }
          });
          if (!valid(token)) return;
          // Repeated worker wakes must not keep postponing an overdue alarm.
          if (existing && existing.scheduledTime >= status.nextCheckAt - 1000 && existing.scheduledTime <= when + 1000) return;
        }
        const result = chrome.alarms.create(ALARM, { when });
        // Chrome 95 supports create without the Promise added in Chrome 111.
        if (result && typeof result.then === 'function') await result;
      } catch (_) { safeReport('alarm_failed'); fail('alarm_failed'); }
    }
    async function reconcile(reason) {
      const token = generation;
      if (blocked) { await clearAlarm(); return reply({}); }
      return mutateConfiguration(async () => {
        const data = await read();
        if (!valid(token)) return reply(data);
        const pref = preferences(data); const old = oldStatus(data); let status;
        if (!pref.enabled) {
          status = { ...old, version: 1, result: 'disabled', checkedAt: old.checkedAt || 0, nextCheckAt: 0 };
        } else if (!pref.url) {
          status = { version: 1, result: 'failed', error: 'invalid_source', checkedAt: 0, nextCheckAt: 0 };
        } else {
          const identity = sourceKey(pref.url);
          const reusable = old.sourceKey === identity && old.intervalHours === pref.intervalHours && old.nextCheckAt > 0;
          status = reusable ? { ...old } : { version: 1, result: 'idle', checkedAt: 0, nextCheckAt: now() + MINUTE, failureCount: 0 };
          if (reason === 'cache') status = { ...status, result: 'idle', nextCheckAt: now() + pref.intervalHours * 3600000, failureCount: 0 };
          if (status.result === 'checking' && !active) status = { ...status, result: 'failed', error: 'interrupted' };
          status.sourceKey = identity; status.intervalHours = pref.intervalHours;
        }
        if (!valid(token)) return reply(data);
        if (!same(data[STATUS], status)) await write({ [STATUS]: status });
        await arm(status, token);
        return reply({ ...data, [STATUS]: status });
      });
    }
    function reschedule(reason = 'settings') {
      const job = scheduleTail.then(() => reconcile(reason));
      scheduleTail = job.catch(error => safeReport(error.code || 'storage_failed'));
      return job;
    }
    const ready = reschedule('startup');
    ready.catch(() => {});
    async function finishFailure(token, captured, pref, code) {
      return mutateConfiguration(async () => {
        const data = await read();
        if (!valid(token) || !subscriptions.same(captured, data)) return reply(data);
        if (!pref.enabled || !pref.url || !same(preferences(data), pref)) return reply(data);
        const old = oldStatus(data); const failures = Math.min(8, (old.failureCount || 0) + 1);
        const delay = Math.min(pref.intervalHours * 3600000, 6 * 3600000, 15 * MINUTE * Math.pow(2, failures - 1));
        const status = { ...old, version: 1, result: 'failed', checkedAt: now(), nextCheckAt: now() + delay,
          failureCount: failures, error: code };
        if (!valid(token)) return reply(data);
        await write({ [STATUS]: status }); await arm(status, token);
        safeReport(code); return reply({ ...data, [STATUS]: status });
      });
    }
    async function perform(force) {
      await ready.catch(() => {}); await scheduleTail;
      if (blocked) return reply({});
      const token = generation; const initial = await read(); const pref = preferences(initial);
      if (!valid(token)) return reply(initial);
      if (!pref.enabled || !pref.url) return reschedule();
      const old = oldStatus(initial);
      if (!force && old.nextCheckAt > now()) return reply(initial);
      const captured = subscriptions.capture(initial);
      const started = await mutateConfiguration(async () => {
        const data = await read();
        if (!valid(token) || !subscriptions.same(captured, data) || !same(preferences(data), pref)) return false;
        const status = { ...oldStatus(data), version: 1, sourceKey: sourceKey(pref.url), intervalHours: pref.intervalHours,
          result: 'checking', checkedAt: now(), nextCheckAt: now() + 15 * MINUTE };
        await write({ [STATUS]: status }); await arm(status, token);
        return valid(token);
      });
      if (!started || !valid(token)) return reply(await read());
      const currentController = new AbortController(); controller = currentController;
      let timeout;
      const deadline = new Promise((_, reject) => { timeout = setTimeout(() => { currentController.abort(); reject(Object.assign(new Error('timeout'), { code: 'timeout' })); }, networkTimeout); });
      let parsed;
      try {
        parsed = await Promise.race([deadline, (async () => {
          const response = await fetcher(pref.url, { signal: currentController.signal, cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' });
          if (!response.ok) fail('http_failed');
          return subscriptions.parse(await subscriptions.readResponse(response));
        })()]);
      } catch (error) {
        if (!valid(token)) return reply(await read());
        const known = ['http_failed', 'empty_list', 'too_large', 'too_many_lines', 'html_response', 'invalid_encoding'];
        const code = currentController.signal.aborted ? 'timeout' : known.includes(error && error.code) ? error.code : 'network_failed';
        return finishFailure(token, captured, pref, code);
      } finally { clearTimeout(timeout); if (controller === currentController) controller = null; }
      if (!valid(token)) return reply(await read());
      let committed = false;
      let result;
      try { result = await mutateConfiguration(async () => {
        const data = await read();
        if (!valid(token) || !subscriptions.same(captured, data) || !same(preferences(data), pref)) return reply(data);
        const preview = subscriptions.stage(data, { ...parsed, url: pref.url });
        const diff = preview.diff;
        // A replacement of many domains can be destructive even if count is stable.
        const review = diff.largeDecrease || diff.before >= 20 && diff.removed >= Math.ceil(diff.before * 0.25);
        const changed = diff.added > 0 || diff.removed > 0;
        const status = { version: 1, sourceKey: sourceKey(pref.url), intervalHours: pref.intervalHours,
          result: review ? 'review_required' : changed ? 'updated' : 'unchanged', checkedAt: now(),
          nextCheckAt: now() + pref.intervalHours * 3600000, failureCount: 0,
          added: diff.added, removed: diff.removed, count: review ? diff.before : diff.after,
          lastSuccessAt: review ? oldStatus(data).lastSuccessAt || 0 : now() };
        const items = review || !changed ? { [STATUS]: status } : { ...subscriptions.mutation(preview, data, now()), [STATUS]: status };
        if (!valid(token)) return reply(data);
        if (changed && !review) {
          items.gfwSourceRevision = (data.gfwSourceRevision || 0) + 1;
          Object.assign(items, await subscriptions.preflight(chrome, items));
        }
        if (!valid(token)) return reply(data);
        let marker;
        if (changed && !review) {
          // Match the complete event (including its status), not an arbitrary
          // subset of cache fields. A delayed event may follow the next write.
          marker = { values: Object.fromEntries(Object.entries(items).filter(([key, value]) => KEYS.includes(key) && !same(data[key], value))), expires: now() + 2 * MINUTE };
          ownCommits.push(marker);
          if (ownCommits.length > 8) ownCommits.shift();
        }
        try { await write(items); } catch (error) {
          const index = ownCommits.indexOf(marker); if (index >= 0) ownCommits.splice(index, 1);
          throw error;
        }
        committed = changed && !review;
        await arm(status, token);
        return reply({ ...data, ...items });
      }); } catch (error) {
        if (!valid(token)) return reply(await read());
        return finishFailure(token, captured, pref, error.code === 'storage_quota' ? 'storage_quota' : 'storage_failed');
      }
      if (committed && valid(token)) {
        try { await refresh(); } catch (_) {
          safeReport('proxy_failed');
          // Keep the successful download and rollback snapshot. Don't overwrite a
          // later manual check, opt-out, or a status for a different source.
          await mutateConfiguration(async () => {
            const data = await read();
            if (!valid(token) || !same(oldStatus(data), result.status)) return;
            const status = { ...result.status, error: 'proxy_failed' };
            await write({ [STATUS]: status });
            result = reply({ ...data, [STATUS]: status });
          });
        }
      }
      return result;
    }
    function check(options = {}) {
      if (active) return active;
      const task = perform(options.force === true);
      active = task;
      task.finally(() => { if (active === task) active = null; }).catch(() => {});
      return task;
    }
    chrome.alarms.onAlarm.addListener(alarm => {
      if (alarm.name === ALARM) return check().catch(error => safeReport(error.code || 'storage_failed'));
    });
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      const relevant = Object.keys(changes).filter(key => KEYS.includes(key)).sort();
      for (let index = ownCommits.length - 1; index >= 0; index--) {
        const marker = ownCommits[index];
        if (marker.expires < now()) { ownCommits.splice(index, 1); continue; }
        if (same(relevant, Object.keys(marker.values).sort()) && relevant.every(key => same(changes[key].newValue, marker.values[key]))) {
          ownCommits.splice(index, 1); return;
        }
      }
      const keys = relevant.filter(key => key !== STATUS);
      if (!keys.length) return;
      generation++; if (controller) controller.abort();
      if (blocked) return;
      const cache = keys.some(key => ['gfwDomains', 'lastUpdate', 'gfwPrevious', 'ruleCount'].includes(key));
      reschedule(cache ? 'cache' : 'settings').catch(() => {});
    });
    if (chrome.runtime.onStartup) chrome.runtime.onStartup.addListener(() => { reschedule('startup').catch(() => {}); });
    function stopForReset() {
      blocked = true; generation++; ownCommits.length = 0; if (controller) controller.abort();
      return clearAlarm();
    }
    function finishReset(success = false) {
      if (success) return clearAlarm();
      blocked = false; generation++; return reschedule('startup');
    }
    return { ready, reschedule, check, stopForReset, finishReset };
  }
  const api = { create, ALARM, STATUS, INTERVALS };
  root.ProxySwitchSubscriptionUpdater = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
