// Optional cloud backup. All restores are validated, previewed and locally undoable.
(function (root) {
  'use strict';
  const CORE = ['userRules', 'userWhitelist', 'serverList', 'activeServerId', 'gfwlistUrl', 'proxyFallbackDirect', 'ruleAnnotations'];
  const DIRTY = 'cloudSyncPending';
  const PREVIEW = 'cloudRestorePreview';
  const CHOICE = 'cloudSyncNeedsChoice';
  const BASELINE = 'cloudSyncBaseline';
  const CONFLICT = 'cloudSyncConflict';
  const PRIVATE = 'cloudIncludePrivateUrl';
  const AUTO = ['autoSync', DIRTY, 'cloudSyncFailure', CHOICE, PREVIEW, 'serverSetupPending', CONFLICT, 'cloudAccountRevision'];
  const ACCOUNT = ['cloudAccountRevision', 'syncProvider', 'gitToken', 'davUrl', 'davUser', 'davPass'];
  const RESTORE = [...CORE, ...ACCOUNT, DIRTY, 'proxyAuthRevision', 'gfwAutoUpdate', 'gfwSourceRevision'];
  const UNDO = 'cloudRestoreUndo';
  const ALARM = 'proxyswitch-cloud-sync';
  const PREVIEW_ALARM = 'proxyswitch-cloud-preview';
  const FILE = 'proxyswitch_config.json';
  const PREVIEW_MS = 5 * 60000;
  const MAX_BYTES = 1024 * 1024;
  const PUBLIC_SOURCES = new Set([
    'https://raw.githubusercontent.com/gfwlist/gfwlist/master/gfwlist.txt',
    'https://cdn.jsdelivr.net/gh/gfwlist/gfwlist@master/gfwlist.txt',
    'https://cdn.jsdelivr.net/gh/gfwlist/gfwlist/gfwlist.txt',
    'https://raw.gitmirror.com/gfwlist/gfwlist/master/gfwlist.txt',
  ]);
  function publicSource(value, legacyList) {
    if (!value) return true;
    try {
      const url = new URL(value);
      return /^https?:$/.test(url.protocol) && !url.username && !url.password && !/[?#]/.test(url.href) &&
        ((url.pathname === '/' && /^[a-z0-9-]+\.[a-z]{2,}$/i.test(url.hostname) && !url.port) ||
          (legacyList && url.pathname === '/list') || PUBLIC_SOURCES.has(url.href));
    } catch (_) { return false; }
  }
  async function digest(text) {
    if (typeof module !== 'undefined' && module.exports) {
      return require('node:crypto').createHash('sha256').update(text).digest('hex');
    }
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
  }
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
    const revision = data => data.cloudAccountRevision ?? 0;
    const scoped = (data, key) => data[key]?.accountRevision === revision(data) ? data[key] : null;
    function checkRevision(data, expected, saved) {
      if ((expected !== undefined && expected !== revision(data)) ||
          (saved && (saved.accountRevision ?? 0) !== revision(data))) fail('config_changed');
    }
    const same = (a, b) => stable(a) === stable(b);
    // The local revision is a concurrency guard only. Never include a login
    // in a signature, preview, undo snapshot or outbound backup. Keep legacy
    // signatures valid on profiles that have never set proxy credentials.
    const signature = data => {
      const values = CORE.map(key => [key, data[key] === undefined ? null : data[key]]);
      if (data.proxyAuthRevision !== undefined) values.push(['loginRevision', data.proxyAuthRevision]);
      return stable(values);
    };
    async function matchesSignature(data, saved) {
      const current = signature(data);
      if (current === saved || await digest(current) === saved) return true;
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
    async function request(url, options, signal, allowed = []) {
      const response = await fetcher(url, { ...options, signal, cache: 'no-store', redirect: 'error', credentials: 'omit' });
      if (!response.ok && !allowed.includes(response.status)) fail('http_' + response.status);
      return response;
    }
    async function readText(response) {
      const size = Number(response.headers?.get?.('content-length'));
      if (size > MAX_BYTES) { await response.body?.cancel?.().catch(() => {}); fail('backup_too_large'); }
      if (response.body?.getReader) {
        const reader = response.body.getReader();
        const decoder = new TextDecoder('utf-8', { fatal: true });
        let total = 0, text = '';
        try {
          while (true) {
            const part = await reader.read();
            if (part.done) break;
            total += part.value.byteLength;
            if (total > MAX_BYTES) fail('backup_too_large');
            text += decoder.decode(part.value, { stream: true });
          }
          return text + decoder.decode();
        } catch (error) {
          try { await reader.cancel(); } catch (_) {}
          if (error.code === 'backup_too_large') throw error;
          fail('invalid_service_response');
        } finally { reader.releaseLock(); }
      }
      const text = await response.text();
      if (text.length > MAX_BYTES || new TextEncoder().encode(text).length > MAX_BYTES) fail('backup_too_large');
      return text;
    }
    function parse(text) {
      try { return JSON.parse(text); } catch (_) { fail('invalid_backup'); }
    }
    function strongTag(response) {
      const value = response.headers?.get?.('etag');
      return typeof value === 'string' && /^"[\x21\x23-\x7e\x80-\xff]*"$/.test(value) ? value : null;
    }
    function githubOptions(token, method = 'GET', body) {
      if (!token) fail('missing_credentials');
      return { method, headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) };
    }
    async function findGist(token, signal) {
      for (let page = 1; page <= 10; page++) {
        const list = parse(await readText(await request('https://api.github.com/gists?per_page=100&page=' + page,
          githubOptions(token), signal)));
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
    // Versions describe the entire wire content, not just the fields this
    // release understands. Never persist downloaded bytes as conflict state.
    async function downloadNetwork(config, signal) {
      let response; let gistId = null; let etag = null;
      if (config.syncProvider === 'webdav') {
        const target = dav(config);
        response = await request(target.base + FILE, { headers: target.headers }, signal, [404]);
        if (response.status === 404) return { version: { missing: true } };
        etag = strongTag(response);
      } else {
        const gist = await findGist(config.gitToken, signal);
        if (!gist) return { version: { missing: true } };
        if (typeof gist.id !== 'string' || !/^[a-f0-9]+$/i.test(gist.id)) fail('invalid_service_response');
        gistId = gist.id;
        let url;
        try { url = new URL(gist.files[FILE].raw_url); } catch (_) { fail('invalid_service_response'); }
        if (url.protocol !== 'https:' || url.origin !== 'https://gist.githubusercontent.com' || url.username || url.password) fail('invalid_service_response');
        // Do not reuse the API headers on the raw content host.
        response = await request(url.href, {}, signal);
      }
      const text = await readText(response);
      return { text, gistId, version: { digest: await digest(text), etag, gistDigest: gistId && await digest(gistId) } };
    }
    function sameVersion(expected, current) {
      if (expected.missing) return current.missing === true;
      return !!expected.digest && expected.digest === current.digest && expected.gistDigest === current.gistDigest;
    }
    // A rejected If-Match is not proof of a remote edit. Keep automatic
    // writes guarded; only a new, explicit user action may request one
    // digest-checked PUT against a known existing representation.
    function canUseCompatibility(conflict) {
      return ['dav_condition_409', 'dav_condition_412', 'dav_validator_lost'].includes(conflict?.reason) &&
        !!conflict.version?.digest && !!(conflict.version.etag || conflict.version.requireMatch) &&
        !conflict.version.missing && !conflict.version.unknown;
    }
    async function uploadNetwork(config, backup, automatic, expected, signal, boundRequest, compatibility) {
      const content = JSON.stringify(backup, null, 2);
      if (new TextEncoder().encode(content).length > MAX_BYTES) fail('backup_too_large');
      const hash = await digest(content);
      const target = config.syncProvider === 'webdav' ? dav(config) : null;
      let current = expected; let gistId;
      // Do not downgrade a previously protected resource just because the
      // server stopped returning validators after rejecting a conditional PUT.
      const protect = version => target && !version.etag && !version.missing &&
        (expected?.etag || expected?.requireMatch || current?.etag || current?.requireMatch)
        ? { ...version, requireMatch: true } : version;
      if (target && !compatibility) await request(target.base, { method: 'MKCOL', headers: target.headers }, signal, [403, 405, 501]);
      // Legacy unversioned automatic jobs may only create, never replace.
      // For known accounts probe first, even on DAV servers without validators.
      const legacy = config.cloudAccountRevision === undefined && config[CHOICE] === undefined && !config.lastSyncTime;
      const firstChoice = !automatic && (config[CHOICE] === true || legacy);
      if (target && !expected && automatic && legacy) current = { missing: true };
      else if (compatibility || !target || !expected?.etag) {
        ({ version: current, gistId } = await downloadNetwork(config, signal));
        current = protect(current);
        if (expected ? !sameVersion(expected, current) : !firstChoice && !current.missing) return { conflict: current };
        if (!compatibility && current.requireMatch) return { conflict: current, reason: 'dav_validator_lost' };
      }
      // A change of destination, consent or direction while probing must not
      // turn into a write. Do not hold the configuration lease over the wire.
      const latest = await read([...AUTO, ...ACCOUNT, PRIVATE, ...(compatibility ? CORE : [])]);
      if (!sameAccount(config, latest) || config[CHOICE] !== latest[CHOICE] || config[PRIVATE] !== latest[PRIVATE] ||
          (automatic && !canAuto(latest))) fail('config_changed');
      if (compatibility) {
        if (!same(config[CONFLICT], latest[CONFLICT]) || CORE.some(key => !same(config[key], latest[key]))) fail('config_changed');
        if (signal.aborted) fail('network_timeout');
      }
      if (!target) {
        const body = { description: 'ProxySwitch Configuration Backup', public: false, files: { [FILE]: { content } } };
        const response = await request('https://api.github.com/gists' + (gistId ? '/' + gistId : ''),
          githubOptions(config.gitToken, gistId ? 'PATCH' : 'POST', body), signal);
        if (gistId) return { digest: hash, gistDigest: current.gistDigest, etag: null };
        const created = parse(await readText(response));
        if (typeof created?.id !== 'string' || !/^[a-f0-9]+$/i.test(created.id)) fail('invalid_service_response');
        return { digest: hash, gistDigest: await digest(created.id), etag: null };
      }
      const condition = current.missing ? { 'If-None-Match': '*' } : !compatibility && current.etag ? { 'If-Match': current.etag } : {};
      const response = await request(target.base + FILE, { method: 'PUT', headers: { ...target.headers,
        ...condition, 'Content-Type': 'application/json' }, body: content }, signal, [409, 412]);
      if (!response.ok) {
        // A failed precondition never authorizes an unconditional retry. If
        // the follow-up GET fails, pause even though there is no version yet.
        let observed;
        try { observed = protect((await downloadNetwork(config, signal)).version); }
        catch (_) { return { conflict: protect({ unknown: true }) }; }
        if (sameVersion(current, observed)) {
          const guarded = condition['If-Match'] && observed.digest;
          return { conflict: observed, reason: guarded ? 'dav_condition_' + response.status : 'dav_write_' + response.status };
        }
        return { conflict: observed };
      }
      if (compatibility) {
        // The server may acknowledge a no-op. Never advance the baseline or
        // resume scheduled backups until we have read back the exact bytes.
        let observed;
        try { observed = protect((await downloadNetwork(config, signal)).version); }
        catch (_) { return { conflict: protect({ unknown: true }), reason: 'dav_unverified' }; }
        if (observed.digest !== hash) return { conflict: observed, reason: 'dav_unverified' };
        return observed;
      }
      const etag = strongTag(response);
      // A 200 with the old representation can be a gateway acknowledging a
      // no-op. Verify before advancing the baseline of a revision-bound client.
      if (!etag && response.status === 200 &&
          current.digest && !current.etag && response.text) {
        const text = await readText(response);
        if (text && await digest(text) === current.digest && current.digest !== hash) {
          const stored = (await downloadNetwork(config, signal)).version;
          if (stored.digest !== hash && (boundRequest || config.cloudAccountRevision !== undefined || !sameVersion(current, stored))) return { conflict: stored };
          return stored;
        }
      }
      return { digest: hash, etag, gistDigest: null };
    }
    const legacySetup = data => data[CHOICE] === undefined && data.serverSetupPending === true && data[DIRTY];
    function canAuto(data) {
      return data.autoSync && data[DIRTY] && !data[DIRTY].paused && !data[CHOICE] && !legacySetup(data) &&
        !scoped(data, CONFLICT) && !((data[PREVIEW]?.accountRevision ?? 0) === revision(data) && data[PREVIEW]?.expiresAt > now());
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
      try { await trackChanges(changes); }
      catch (error) {
        if (['storage_failed', 'storage_timeout'].includes(error.code)) scheduleAutoRetry();
        throw error;
      }
    }
    async function trackChanges(changes) {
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
          const edits = relevant.filter(key => same(settings[key], changes[key].newValue) &&
            !(lastRestore && Object.hasOwn(lastRestore, key) && same(lastRestore[key], changes[key].newValue)));
          if (!edits.length) return;
          lastRestore = null;
          const pending = settings[DIRTY];
          const fields = new Set([...(pending?.fields || []), ...(pending?.restoredFields || []), ...edits]);
          // An unrelated edit is not permission to upload data excluded by a
          // partial restore. Only a manual upload, another restore or undo can
          // resolve the restore hold.
          settings[DIRTY] = { revision: uuid(), changedAt: now(), fields: CORE.filter(key => fields.has(key)),
            ...(pending?.holdForRestore && { paused: true, holdForRestore: true }) };
          await write({ [DIRTY]: settings[DIRTY] });
        }
        if (canAuto(settings)) scheduleAuto();
      });
    }
    async function manualUpload(expectedRevision, conflictId, compatibility = false) {
      // Bind the click to its original destination before waiting behind network work.
      const requested = await read(ACCOUNT);
      checkRevision(requested, expectedRevision);
      return serialize(() => upload(false, requested, conflictId, expectedRevision !== undefined, compatibility === true));
    }
    function conflictError(id, reason) {
      throw Object.assign(new Error('cloud_conflict'), { code: 'cloud_conflict', conflictId: id, reason });
    }
    async function upload(automatic, requested, conflictId, boundRequest, compatibility = false) {
      const config = await read([...CORE, ...AUTO, ...ACCOUNT, PRIVATE, BASELINE, 'lastSyncTime']);
      if (requested && !sameAccount(requested, config)) fail('config_changed');
      // Read the guard, preview, account and backup contents from one snapshot
      // inside the queue, not just when the timer fires.
      if (automatic && !canAuto(config)) return;
      const marker = config[DIRTY];
      const conflict = scoped(config, CONFLICT);
      if (conflict && conflict.id !== conflictId) conflictError(conflict.id, conflict.reason);
      if (!conflict && conflictId !== undefined) fail('config_changed');
      if (compatibility && (automatic || !boundRequest || !conflictId || config.syncProvider !== 'webdav' ||
          !canUseCompatibility(conflict))) fail('config_changed');
      const expected = conflict ? conflict.version : scoped(config, BASELINE);
      // An unconfigured device can still back up rules, but must not export
      // instructions to clear the destination's servers or a dangling ID.
      const servers = config.serverList || [];
      if (!Array.isArray(servers) || !servers.length && config.activeServerId) fail('invalid_backup');
      // A legacy public /list endpoint can round-trip to the same account,
      // never to another destination or after a local source edit.
      const legacyList = config[PRIVATE] === undefined && expected?.publicListDigest &&
        expected.publicListDigest === await digest(config.gfwlistUrl || '');
      const backup = { ...configuration.validateBackup({ backupVer: 5,
        userRules: config.userRules || [], userWhitelist: config.userWhitelist || [],
        ...(servers.length && { serverList: servers, activeServerId: config.activeServerId || servers[0]?.id }),
        ...((config[PRIVATE] === true || publicSource(config.gfwlistUrl, legacyList)) && { gfwlistUrl: config.gfwlistUrl || '' }),
        proxyFallbackDirect: config.proxyFallbackDirect !== false,
        ruleAnnotations: configuration.exportPermanentAnnotations(config.ruleAnnotations, config) }),
        backupVer: 5, updatedAt: new Date(now()).toISOString() };
      if (compatibility) {
        // Consume the confirmation even if a network request then fails. A
        // queued duplicate from another tab must not replay this permission.
        await mutateConfiguration(async () => {
          const live = await read([...ACCOUNT, CONFLICT, PRIVATE, CHOICE]);
          if (!sameAccount(config, live) || !same(live[CONFLICT], conflict) || live[PRIVATE] !== config[PRIVATE] ||
              live[CHOICE] !== config[CHOICE]) fail('config_changed');
          config[CONFLICT] = { ...conflict, id: uuid() };
          await write({ [CONFLICT]: config[CONFLICT] });
        });
      }
      const result = await network(signal => uploadNetwork(config, backup, automatic, expected, signal, boundRequest, compatibility));
      const time = new Date(now()).toLocaleString();
      return mutateConfiguration(async () => {
        const latest = await read([...AUTO, ...ACCOUNT]);
        // A completed request for a previous account must not choose upload
        // for a newly saved account or clear its pending edits.
        if (!sameAccount(config, latest) || config[CHOICE] !== latest[CHOICE] ||
            (compatibility && !same(config[CONFLICT], latest[CONFLICT]))) return null;
        const accountRevision = revision(config);
        if (result.conflict) {
          const id = uuid();
          await write({ [CONFLICT]: { id, accountRevision, detectedAt: now(), version: result.conflict,
            ...(result.reason && { reason: result.reason }) } });
          conflictError(id, result.reason);
        }
        const completed = { cloudSyncFailure: null, lastSyncTime: time, [BASELINE]: { ...result, accountRevision }, [CONFLICT]: null,
          ...(!automatic && { [CHOICE]: false, [PREVIEW]: null }) };
        const edited = !same(latest[DIRTY], marker);
        if (!edited) completed[DIRTY] = null;
        await write(completed);
        if (!edited) await remove([DIRTY]).catch(report);
        if (!automatic) lastRestore = null;
        // An edit during the first PUT is dirty but was not schedulable until
        // the user-selected upload completed and released the choice guard.
        if (edited && canAuto({ ...latest, ...completed })) scheduleAuto();
        return time;
      });
    }
    async function flushAuto() {
      let attempt;
      try {
        if (active) {
          if (canAuto(await read(AUTO))) scheduleAuto();
          return;
        }
        const config = await read(['autoSync', DIRTY]);
        if (!config.autoSync || !config[DIRTY]) {
          if (chrome.alarms) chrome.alarms.clear(ALARM, () => {});
          return;
        }
        return await serialize(async () => {
          // Capture the actual account and revision only once the queue reaches us.
          attempt = await read(AUTO);
          if (!canAuto(attempt)) return;
          return upload(true);
        });
      } catch (error) {
        if (error.code !== 'cloud_conflict') {
          const count = Math.min(7, (attempt?.cloudSyncFailure?.count || 0) + 1);
          const retryAt = scheduleAutoRetry(count);
          if (attempt && canAuto(attempt)) await mutateConfiguration(async () => {
            const latest = await read(AUTO);
            if (revision(latest) === revision(attempt) && same(latest[DIRTY], attempt[DIRTY]) && canAuto(latest)) {
              await write({ cloudSyncFailure: { count, retryAt } });
            }
          }).catch(report);
        }
        throw error;
      }
    }
    function scheduleAutoRetry(count = 1) {
      // Do not let a pending debounce timer bypass the alarm backoff.
      if (autoTimer) { clearTimeout(autoTimer); autoTimer = null; }
      const retryAt = now() + Math.min(240, 5 * 2 ** (count - 1)) * 60000;
      if (chrome.alarms) chrome.alarms.create(ALARM, { when: retryAt });
      return retryAt;
    }
    function previewFailure(error) {
      if (chrome.alarms) chrome.alarms.create(PREVIEW_ALARM, { when: now() + 5 * 60000 });
      report(error);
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
    const sourceChanged = (local, config) => Object.hasOwn(config, 'gfwlistUrl') &&
      config.gfwlistUrl !== (local.gfwlistUrl || '');
    function sourceGuard(data) {
      return { auto: data.gfwAutoUpdate === true, revision: data.gfwSourceRevision ?? 0 };
    }
    function summarize(config, local) {
      const summary = configuration.summarizeBackup(config, local);
      for (const field of summary.fields) {
        const key = field.key;
        if (!['serverList', 'userRules', 'userWhitelist'].includes(key)) continue;
        const index = list => new Map(list.map(item => [key === 'serverList' ? item.id : item, item]));
        const before = index(local[key] || []); const after = index(config[key]);
        field.added = field.removed = field.changed = 0;
        for (const [id, item] of after) {
          if (!before.has(id)) field.added++;
          else if (!same(before.get(id), item)) field.changed++;
        }
        for (const id of before.keys()) if (!after.has(id)) field.removed++;
      }
      const auth = configuration.updateProxyCredentials(local, config.serverList);
      const fallback = local.proxyFallbackDirect !== false;
      return { ...summary,
        pendingFields: pendingAfterRestore(local[DIRTY], config)?.fields || [],
        activeServerChanged: Object.hasOwn(config, 'activeServerId') && config.activeServerId !== local.activeServerId,
        fallback: { before: fallback, after: config.proxyFallbackDirect ?? fallback },
        sourceChanged: sourceChanged(local, config),
        disablesAutoUpdate: sourceChanged(local, config) && local.gfwAutoUpdate === true,
        credentialsCleared: auth.proxyCredentials ? local.proxyCredentials.length - auth.proxyCredentials.length : 0 };
    }
    async function preview(expectedRevision) {
      const local = await read(RESTORE);
      checkRevision(local, expectedRevision);
      const remote = await network(signal => downloadNetwork(local, signal));
      if (remote.version.missing) fail(local.syncProvider === 'webdav' ? 'http_404' : 'backup_not_found');
      const previewId = uuid();
      // Leave the network outside the write queue. A destination change must
      // either invalidate this read or clear the committed preview, never race it.
      const summary = await mutateConfiguration(async () => {
        const latest = await read([...RESTORE, 'proxyCredentials']);
        checkRevision(latest, expectedRevision);
        if (!sameAccount(local, latest) || signature(latest) !== signature(local) ||
            !same(sourceGuard(latest), sourceGuard(local))) fail('restore_modified');
        const config = validateRestore(parse(remote.text), latest);
        const result = summarize(config, latest);
        if (latest.cloudAccountRevision === undefined && config.gfwlistUrl &&
            new URL(config.gfwlistUrl).pathname === '/list' && publicSource(config.gfwlistUrl, true)) {
          remote.version.publicListDigest = await digest(config.gfwlistUrl);
        }
        await write({ [PREVIEW]: { id: previewId, expiresAt: now() + PREVIEW_MS, config,
          accountRevision: revision(latest), version: remote.version, source: sourceGuard(latest),
          localSignature: await digest(signature(latest)) } });
        return result;
      });
      if (previewTimer) clearTimeout(previewTimer);
      previewTimer = setTimeout(() => {
        previewTimer = null;
        serialize(() => expirePreview(previewId)).catch(previewFailure);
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
    function pendingAfterRestore(marker, values) {
      const fields = CORE.filter(key => (marker?.fields?.includes(key) || marker?.restoredFields?.includes(key)) && !Object.hasOwn(values, key));
      return fields.length ? { revision: marker.revision, changedAt: marker.changedAt, fields, paused: true, holdForRestore: true } : null;
    }
    async function writeRestore(local, values, metadata) {
      const previous = lastRestore;
      lastRestore = values;
      try {
        const auth = configuration.updateProxyCredentials(local, values.serverList);
        const undo = metadata[UNDO];
        if (sourceChanged(local, values)) {
          metadata.gfwSourceRevision = (local.gfwSourceRevision ?? 0) + 1;
          if (undo && local.gfwAutoUpdate === true) {
            undo.before.gfwAutoUpdate = true;
            metadata.gfwAutoUpdate = false;
          }
          if (undo) undo.source = sourceGuard({ ...local, ...metadata });
        }
        let pending = pendingAfterRestore(local[DIRTY], values);
        if (undo) {
          undo.afterSignature = await digest(signature({ ...local, ...values, ...auth }));
          const replaced = CORE.filter(key => Object.hasOwn(values, key) &&
            (local[DIRTY]?.fields?.includes(key) || local[DIRTY]?.restoredFields?.includes(key)));
          if (replaced.length) undo.pendingFields = replaced;
        } else {
          // Undo restores local edits, not permission to immediately overwrite
          // the remote. A fresh edit can resume the pre-restore upload policy.
          const restoredFields = CORE.filter(key => local[UNDO]?.pendingFields?.includes(key));
          if (pending) delete pending.holdForRestore;
          if (restoredFields.length) {
            pending ||= { revision: uuid(), changedAt: now(), fields: [], paused: true };
            pending.restoredFields = restoredFields;
          }
        }
        await write({ ...values, ...metadata, ...auth, [DIRTY]: pending });
      }
      catch (error) { lastRestore = previous; throw error; }
    }
    async function apply(previewId, expectedRevision) {
      const local = await read(null);
      const saved = local[PREVIEW];
      checkRevision(local, expectedRevision, saved);
      if (!saved || saved.id !== previewId || saved.expiresAt <= now()) fail('preview_expired');
      const config = validateRestore({ ...saved.config, backupVer: 5 }, local);
      if (!await matchesSignature(local, saved.localSignature) ||
          (saved.source && !same(saved.source, sourceGuard(local)))) fail('restore_modified');
      if (Object.prototype.hasOwnProperty.call(config, 'ruleAnnotations')) {
        config.ruleAnnotations = configuration.mergePermanentAnnotations(local.ruleAnnotations, config.ruleAnnotations);
      }
      const before = {};
      Object.keys(config).forEach(key => {
        before[key] = local[key] === undefined ? (key === 'ruleAnnotations' ? { version: 1, entries: [] } : key === 'proxyFallbackDirect' ? true :
          ['userRules', 'userWhitelist', 'serverList'].includes(key) ? [] : '') : local[key];
      });
      // Drop unknown legacy server properties (including embedded logins)
      // from the local rollback snapshot as well as from the wire format.
      if (before.serverList) before.serverList = before.serverList.map(configuration.validateServer);
      const undo = { id: uuid(), accountRevision: revision(local), before, createdAt: now() };
      const time = new Date(now()).toLocaleString();
      await writeRestore(local, config, { ...pinLegacySource(local, config), [UNDO]: undo, [CHOICE]: false,
        [BASELINE]: saved.version ? { ...saved.version, accountRevision: revision(local) } : null,
        [CONFLICT]: null, [PREVIEW]: null, cloudSyncFailure: null, lastSyncTime: time });
      await remove([PREVIEW]).catch(report);
      let applyPending = false;
      try { await refresh(); } catch (_) { applyPending = true; }
      return { time, applyPending, receiptId: undo.id };
    }
    async function undo(receiptId, expectedRevision) {
      const local = await read(null);
      const saved = local[UNDO];
      checkRevision(local, expectedRevision, saved);
      const id = saved?.id || (saved?.createdAt ? 'legacy:' + saved.createdAt : null);
      if (!saved?.before || (receiptId !== undefined && receiptId !== id)) fail('undo_unavailable');
      if (!await matchesSignature(local, saved.afterSignature) ||
          (saved.source && !same(saved.source, sourceGuard(local)))) fail('restore_modified');
      const before = Object.fromEntries(Object.entries(saved.before).filter(([key]) => CORE.includes(key)));
      if (sourceChanged(local, before)) {
        if (!saved.source && local.gfwAutoUpdate === true) fail('restore_modified');
        if (saved.source && saved.before.gfwAutoUpdate === true) {
          if (!subscriptions.appliedUrl({ gfwlistUrl: before.gfwlistUrl })) fail('restore_modified');
          before.gfwAutoUpdate = true;
        }
      }
      await writeRestore(local, before, { ...pinLegacySource(local, before), [UNDO]: null });
      await remove([UNDO]).catch(report);
      let applyPending = false;
      try { await refresh(); } catch (_) { applyPending = true; }
      return { applyPending };
    }
    if (chrome.alarms && chrome.alarms.onAlarm) chrome.alarms.onAlarm.addListener(alarm => {
      if (alarm.name === ALARM) flushAuto().catch(report);
      if (alarm.name === PREVIEW_ALARM) serialize(() => expirePreview()).catch(previewFailure);
    });
    const ready = read(AUTO).then(async data => {
      // Old installs marked the default server dirty before sync was enabled.
      // Keep the choice explicit even if server setup finishes before the next alarm.
      if (legacySetup(data)) await mutateConfiguration(async () => {
        if (legacySetup(await read(AUTO))) await write({ [CHOICE]: true, [DIRTY]: null });
      });
      if (data[PREVIEW] && data[PREVIEW].expiresAt <= now()) return serialize(() => expirePreview());
      if (data[PREVIEW] && chrome.alarms) chrome.alarms.create(PREVIEW_ALARM, { when: data[PREVIEW].expiresAt });
      if (canAuto(data)) {
        if (chrome.alarms && data.cloudSyncFailure?.retryAt > now()) chrome.alarms.create(ALARM, { when: data.cloudSyncFailure.retryAt });
        else scheduleAuto();
      }
    }).catch(error => { scheduleAutoRetry(); report(error); });
    return { ready, changed, flushAuto, upload: manualUpload, preview: rev => serialize(() => preview(rev)),
      apply: (id, rev) => serialize(() => mutateConfiguration(() => apply(id, rev))),
      undo: (id, rev) => serialize(() => mutateConfiguration(() => undo(id, rev))),
      dispose() { if (autoTimer) clearTimeout(autoTimer); if (previewTimer) clearTimeout(previewTimer); } };
  }
  root.ProxySwitchCloudSync = { create };
  if (typeof module !== 'undefined' && module.exports) module.exports = { create };
})(typeof globalThis !== 'undefined' ? globalThis : this);
