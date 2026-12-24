// Optional cloud backup. All restores are validated, previewed and locally undoable.
(function (root) {
  'use strict';
  const CORE = ['userRules', 'userWhitelist', 'serverList', 'activeServerId', 'gfwlistUrl', 'proxyFallbackDirect', 'ruleAnnotations'];
  const DIRTY = 'cloudSyncPending';
  const PREVIEW = 'cloudRestorePreview';
  const CHOICE = 'cloudSyncNeedsChoice';
  const AUTO = ['autoSync', DIRTY, CHOICE, PREVIEW, 'serverSetupPending'];
  const ACCOUNT = ['cloudAccountRevision', 'syncProvider', 'gitToken', 'davUrl', 'davUser', 'davPass'];
  const UNDO = 'cloudRestoreUndo';
  const ALARM = 'proxyswitch-cloud-sync';
  const PREVIEW_ALARM = 'proxyswitch-cloud-preview';
  const FILE = 'proxyswitch_config.json';
  const PREVIEW_MS = 5 * 60000;
  const MAX_BYTES = 1024 * 1024;
  function create({ chrome, configuration, subscriptions = root.ProxySwitchSubscriptions, fetch: fetcher, refresh = async () => {}, mutateConfiguration = fn => fn(), now = Date.now,
    uuid = () => crypto.randomUUID(), report = () => {}, networkTimeout = 20000 }) {
    let queue = Promise.resolve();
    let active = false;
    let lastRestore = null;
    let autoTimer = null;
    let previewTimer = null;
    const fail = code => { throw Object.assign(new Error(code), { code }); };
    // Chrome may return object properties in a different order. Array order is significant.
    const stable = value => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item) ?
      Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
    const same = (a, b) => stable(a) === stable(b);
    // The local revision is a concurrency guard only. Never include a login
    // in a signature, preview, undo snapshot or outbound backup. Keep legacy
    // signatures valid on profiles that have never set proxy credentials.
    const signature = data => {
      const values = CORE.map(key => [key, data[key] === undefined ? null : data[key]]);
      if (data.proxyAuthRevision !== undefined) values.push(['loginRevision', data.proxyAuthRevision]);
      return stable(values);
    };
    function matchesSignature(data, saved) {
      const current = signature(data);
      if (current === saved) return true;
      // Older previews and undo records used ordinary JSON.stringify.
      try { return current === stable(JSON.parse(saved)); } catch (_) { return false; }
    }
    function call(name, argument) {
      return new Promise((resolve, reject) => {
        let finished = false;
        // A write whose callback is late may still commit. Keep it serialized;
        // only reads can safely time out and allow another operation to start.
        const timer = name === 'get' ? setTimeout(() => finish(Object.assign(new Error('storage_timeout'), { code: 'storage_timeout' })), 8000) : null;
        function finish(error, value) {
          if (finished) return;
          finished = true; if (timer) clearTimeout(timer);
          error ? reject(error) : resolve(value);
        }
        try { chrome.storage.local[name](argument, value => finish(chrome.runtime.lastError ?
          Object.assign(new Error('storage_failed'), { code: 'storage_failed' }) : null, value)); }
        catch (_) { finish(Object.assign(new Error('storage_failed'), { code: 'storage_failed' })); }
      });
    }
    const read = keys => call('get', keys);
    const write = value => call('set', value);
    const remove = keys => call('remove', keys);
    function serialize(fn) {
      const result = queue.then(async () => { active = true; try { return await fn(); } finally { active = false; } });
      queue = result.catch(() => {});
      return result;
    }
    async function network(fn) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), networkTimeout);
      try { return await fn(controller.signal); }
      catch (error) {
        if (controller.signal.aborted) fail('network_timeout');
        throw error;
      } finally { clearTimeout(timer); }
    }
    async function request(url, options, signal) {
      const response = await fetcher(url, { ...options, signal, cache: 'no-store', redirect: 'error' });
      if (!response.ok) fail('http_' + response.status);
      return response;
    }
    async function json(response) {
      const size = Number(response.headers && response.headers.get('content-length'));
      if (size > MAX_BYTES) fail('backup_too_large');
      const text = await response.text();
      if (text.length > MAX_BYTES || new TextEncoder().encode(text).length > MAX_BYTES) fail('backup_too_large');
      try { return JSON.parse(text); } catch (_) { fail('invalid_backup'); }
    }
    function githubOptions(token, method = 'GET', body) {
      if (!token) fail('missing_credentials');
      return { method, headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) };
    }
    async function findGist(token, signal) {
      for (let page = 1; page <= 10; page++) {
        const list = await json(await request('https://api.github.com/gists?per_page=100&page=' + page,
          githubOptions(token), signal));
        if (!Array.isArray(list)) fail('invalid_service_response');
        const found = list.find(gist => gist.files && gist.files[FILE]);
        if (found) {
          if (found.public) fail('public_gist');
          return found;
        }
        if (list.length < 100) return null;
      }
      fail('gist_search_limit');
    }
    function dav(config) {
      let url;
      try { url = new URL(config.davUrl); } catch (_) { fail('invalid_backup_url'); }
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) fail('invalid_backup_url');
      // Local HTTP servers remain supported. Remote credentials must use TLS.
      if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) fail('insecure_backup_url');
      let auth;
      try { auth = 'Basic ' + btoa(config.davUser + ':' + config.davPass); } catch (_) { fail('invalid_credentials'); }
      return { base: url.href.replace(/\/$/, '') + '/ProxySwitch/', headers: { Authorization: auth } };
    }
    async function uploadNetwork(config, backup, signal) {
      const content = JSON.stringify(backup, null, 2);
      if (new TextEncoder().encode(content).length > MAX_BYTES) fail('backup_too_large');
      if (config.syncProvider === 'webdav') {
        const target = dav(config);
        const folder = await fetcher(target.base, { method: 'MKCOL', headers: target.headers, signal, redirect: 'error' });
        if (!folder.ok && ![403, 405, 501].includes(folder.status)) fail('http_' + folder.status);
        await request(target.base + FILE, { method: 'PUT', headers: { ...target.headers,
          'Content-Type': 'application/json' }, body: content }, signal);
      } else {
        const gist = await findGist(config.gitToken, signal);
        if (gist && !/^[a-f0-9]+$/i.test(gist.id || '')) fail('invalid_service_response');
        const body = { description: 'ProxySwitch Configuration Backup', public: false, files: { [FILE]: { content } } };
        await request('https://api.github.com/gists' + (gist ? '/' + gist.id : ''),
          githubOptions(config.gitToken, gist ? 'PATCH' : 'POST', body), signal);
      }
    }
    async function downloadNetwork(config, signal) {
      if (config.syncProvider === 'webdav') {
        const target = dav(config);
        return json(await request(target.base + FILE, { headers: target.headers }, signal));
      }
      const gist = await findGist(config.gitToken, signal);
      if (!gist) fail('backup_not_found');
      const raw = gist.files[FILE].raw_url;
      let url;
      try { url = new URL(raw); } catch (_) { fail('invalid_service_response'); }
      if (url.protocol !== 'https:' || url.hostname !== 'gist.githubusercontent.com') fail('invalid_service_response');
      return json(await request(url.href, {}, signal));
    }
    const legacySetup = data => data[CHOICE] === undefined && data.serverSetupPending === true && data[DIRTY];
    function canAuto(data) {
      return data.autoSync && data[DIRTY] && !data[CHOICE] && !legacySetup(data) &&
        !(data[PREVIEW] && data[PREVIEW].expiresAt > now());
    }
    function scheduleAuto() {
      if (autoTimer) clearTimeout(autoTimer);
      autoTimer = setTimeout(() => { autoTimer = null; flushAuto().catch(report); }, 10000);
      if (chrome.alarms) chrome.alarms.create(ALARM, { when: now() + 60000 });
    }
    const sameAccount = (a, b) => a.cloudAccountRevision === b.cloudAccountRevision &&
      (a.syncProvider || 'github') === (b.syncProvider || 'github') &&
      (a.syncProvider === 'webdav' ? ['davUrl', 'davUser', 'davPass'] : ['gitToken']).every(key => a[key] === b[key]);
    async function changed(changes) {
      // Restore and undo change UNDO in the same set as CORE, even when the
      // event arrives after the callback or wakes a new worker.
      if (changes[UNDO] || changes[CHOICE]?.newValue || changes.serverSetupPending?.newValue === true) return;
      const relevant = CORE.filter(key => changes[key] && !same(changes[key].oldValue, changes[key].newValue) &&
        (key !== 'ruleAnnotations' ||
          !same(configuration.validateRuleAnnotations(changes[key].oldValue || { version: 1, entries: [] }, { permanentOnly: true }),
            configuration.validateRuleAnnotations(changes[key].newValue || { version: 1, entries: [] }, { permanentOnly: true }))));
      if (!relevant.length && !changes.autoSync?.newValue) return;
      await mutateConfiguration(async () => {
        const settings = await read([...AUTO, ...relevant]);
        if (!settings.autoSync) { lastRestore = null; return; }
        if (relevant.length) {
          // Also tolerate split notifications. Never re-dirty a restored value
          // or an earlier write superseded while waiting for the mutation lease.
          if (relevant.every(key => !same(settings[key], changes[key].newValue) ||
            (lastRestore && Object.hasOwn(lastRestore, key) && same(lastRestore[key], changes[key].newValue)))) return;
          lastRestore = null;
          settings[DIRTY] = { revision: uuid(), changedAt: now() };
          await write({ [DIRTY]: settings[DIRTY] });
        }
        if (canAuto(settings)) scheduleAuto();
      });
    }
    async function manualUpload(expectedRevision) {
      // Bind the click to its original destination before waiting behind network work.
      const requested = await read(ACCOUNT);
      if (expectedRevision !== undefined && expectedRevision !== (requested.cloudAccountRevision || 0)) fail('config_changed');
      return serialize(() => upload(false, requested));
    }
    async function upload(automatic, requested) {
      const config = await read([...CORE, ...AUTO, ...ACCOUNT]);
      if (requested && !sameAccount(requested, config)) fail('config_changed');
      // Read the guard, preview, account and backup contents from one snapshot
      // inside the queue, not just when the timer fires.
      if (automatic && !canAuto(config)) return;
      const marker = config[DIRTY];
      // An unconfigured device can still back up rules, but must not export
      // instructions to clear the destination's servers or a dangling ID.
      const servers = config.serverList || [];
      if (!Array.isArray(servers) || !servers.length && config.activeServerId) fail('invalid_backup');
      const backup = { ...configuration.validateBackup({ backupVer: 5,
        userRules: config.userRules || [], userWhitelist: config.userWhitelist || [],
        ...(servers.length && { serverList: servers, activeServerId: config.activeServerId || servers[0]?.id }),
        gfwlistUrl: config.gfwlistUrl || '',
        proxyFallbackDirect: config.proxyFallbackDirect !== false,
        ruleAnnotations: configuration.exportPermanentAnnotations(config.ruleAnnotations, config) }),
        backupVer: 5, updatedAt: new Date(now()).toISOString() };
      await network(signal => uploadNetwork(config, backup, signal));
      const time = new Date(now()).toLocaleString();
      return mutateConfiguration(async () => {
        const latest = await read([...AUTO, ...ACCOUNT]);
        // A completed request for a previous account must not choose upload
        // for a newly saved account or clear its pending edits.
        if (!sameAccount(config, latest) || config[CHOICE] !== latest[CHOICE]) return null;
        const completed = { lastSyncTime: time, ...(!automatic && { [CHOICE]: false, [PREVIEW]: null }) };
        const edited = !same(latest[DIRTY], marker);
        if (!edited) await remove([DIRTY]);
        await write(completed);
        if (!automatic) lastRestore = null;
        // An edit during the first PUT is dirty but was not schedulable until
        // the user-selected upload completed and released the choice guard.
        if (edited && canAuto({ ...latest, ...completed })) scheduleAuto();
        return time;
      });
    }
    async function flushAuto() {
      if (active) {
        if (canAuto(await read(AUTO))) scheduleAuto();
        return;
      }
      const config = await read(['autoSync', DIRTY]);
      if (!config.autoSync || !config[DIRTY]) {
        if (chrome.alarms) chrome.alarms.clear(ALARM, () => {});
        return;
      }
      return serialize(() => upload(true)).catch(error => { scheduleAutoRetry(); throw error; });
    }
    function scheduleAutoRetry() {
      // Persisted dirty state survives worker suspension; retry slowly, not a network loop.
      if (chrome.alarms) chrome.alarms.create(ALARM, { when: now() + 5 * 60000 });
    }
    function validateRestore(remote, local) {
      const config = configuration.validateBackup(remote);
      if (!Object.keys(config).length || config.serverList?.length === 0) fail('invalid_backup');
      if (Object.hasOwn(config, 'activeServerId')) {
        const servers = config.serverList || local.serverList;
        if (!config.activeServerId || !Array.isArray(servers) ||
          !servers.some(server => server && server.id === config.activeServerId)) fail('invalid_backup');
      }
      return config;
    }
    async function expirePreview(id) {
      const data = await read(AUTO);
      const saved = data[PREVIEW];
      if (!saved || (id && saved.id !== id) || saved.expiresAt > now()) return;
      await remove([PREVIEW]);
      if (canAuto(data)) scheduleAuto();
    }
    async function preview() {
      const local = await read([...CORE, ...ACCOUNT, 'proxyAuthRevision']);
      const remote = await network(signal => downloadNetwork(local, signal));
      const previewId = uuid();
      // Leave the network outside the write queue. A destination change must
      // either invalidate this read or clear the committed preview, never race it.
      const summary = await mutateConfiguration(async () => {
        const latest = await read([...CORE, ...ACCOUNT, 'proxyAuthRevision']);
        const config = validateRestore(remote, latest);
        const localSignature = signature(latest);
        if (!sameAccount(local, latest) || localSignature !== signature(local)) fail('restore_modified');
        await write({ [PREVIEW]: { id: previewId, expiresAt: now() + PREVIEW_MS, config, localSignature } });
        return configuration.summarizeBackup(config, latest);
      });
      if (previewTimer) clearTimeout(previewTimer);
      previewTimer = setTimeout(() => {
        previewTimer = null;
        serialize(() => expirePreview(previewId)).catch(report);
      }, PREVIEW_MS);
      if (chrome.alarms) chrome.alarms.create(PREVIEW_ALARM, { when: now() + PREVIEW_MS });
      return { previewId, summary };
    }
    // Cloud backups carry the next URL, not the cached domains. When upgrading
    // a legacy cache, do not relabel it with a restored download target.
    function pinLegacySource(local, values) {
      if (!Object.hasOwn(values, 'gfwlistUrl') || local.gfwAppliedUrl !== undefined || !local.gfwDomains?.length) return {};
      return { gfwAppliedUrl: subscriptions.appliedUrl(local) };
    }
    async function writeRestore(local, values, metadata) {
      const previous = lastRestore;
      lastRestore = values;
      try {
        const auth = configuration.updateProxyCredentials(local, values.serverList);
        if (metadata[UNDO]) metadata[UNDO].afterSignature = signature({ ...local, ...values, ...auth });
        await write({ ...values, ...metadata, ...auth, [DIRTY]: null });
      }
      catch (error) { lastRestore = previous; throw error; }
    }
    async function apply(previewId) {
      const local = await read(null);
      const saved = local[PREVIEW];
      if (!saved || saved.id !== previewId || saved.expiresAt <= now()) fail('preview_expired');
      const config = validateRestore({ ...saved.config, backupVer: 5 }, local);
      if (!matchesSignature(local, saved.localSignature)) fail('restore_modified');
      if (Object.prototype.hasOwnProperty.call(config, 'ruleAnnotations')) {
        config.ruleAnnotations = configuration.mergePermanentAnnotations(local.ruleAnnotations, config.ruleAnnotations);
      }
      const before = {};
      Object.keys(config).forEach(key => {
        before[key] = local[key] === undefined ? (key === 'ruleAnnotations' ? { version: 1, entries: [] } : key === 'proxyFallbackDirect' ? true :
          ['userRules', 'userWhitelist', 'serverList'].includes(key) ? [] : '') : local[key];
      });
      const undo = { before, createdAt: now() };
      const time = new Date(now()).toLocaleString();
      await writeRestore(local, config, { ...pinLegacySource(local, config), [UNDO]: undo, [CHOICE]: false, [PREVIEW]: null, lastSyncTime: time });
      await remove([PREVIEW]).catch(report);
      let applyPending = false;
      try { await refresh(); } catch (_) { applyPending = true; }
      return { time, applyPending };
    }
    async function undo() {
      const local = await read(null);
      const saved = local[UNDO];
      if (!saved || !saved.before) fail('undo_unavailable');
      if (!matchesSignature(local, saved.afterSignature)) fail('restore_modified');
      const before = Object.fromEntries(Object.entries(saved.before).filter(([key]) => CORE.includes(key)));
      await writeRestore(local, before, { ...pinLegacySource(local, before), [UNDO]: null });
      await remove([UNDO]).catch(report);
      let applyPending = false;
      try { await refresh(); } catch (_) { applyPending = true; }
      return { applyPending };
    }
    if (chrome.alarms && chrome.alarms.onAlarm) chrome.alarms.onAlarm.addListener(alarm => {
      if (alarm.name === ALARM) flushAuto().catch(report);
      if (alarm.name === PREVIEW_ALARM) serialize(() => expirePreview()).catch(report);
    });
    const ready = read(AUTO).then(async data => {
      // Old installs marked the default server dirty before sync was enabled.
      // Keep the choice explicit even if server setup finishes before the next alarm.
      if (legacySetup(data)) await mutateConfiguration(async () => {
        if (legacySetup(await read(AUTO))) await write({ [CHOICE]: true, [DIRTY]: null });
      });
      if (data[PREVIEW] && data[PREVIEW].expiresAt <= now()) return serialize(() => expirePreview());
      if (data[PREVIEW] && chrome.alarms) chrome.alarms.create(PREVIEW_ALARM, { when: data[PREVIEW].expiresAt });
      if (canAuto(data)) scheduleAuto();
    }).catch(report);
    return { ready, changed, flushAuto, upload: manualUpload, preview: () => serialize(preview),
      apply: id => serialize(() => mutateConfiguration(() => apply(id))),
      undo: () => serialize(() => mutateConfiguration(undo)),
      dispose() { if (autoTimer) clearTimeout(autoTimer); if (previewTimer) clearTimeout(previewTimer); } };
  }
  root.ProxySwitchCloudSync = { create };
  if (typeof module !== 'undefined' && module.exports) module.exports = { create };
})(typeof globalThis !== 'undefined' ? globalThis : this);
