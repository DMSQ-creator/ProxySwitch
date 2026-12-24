(function (root) {
  'use strict';

  const configuration = root.ProxySwitchConfiguration || (typeof require === 'function' ? require('./configuration.js') : null);
  const permissions = ['webRequest', 'webRequestAuthProvider'];
  const loginKeys = ['serverList', 'activeServerId', 'proxyCredentials', 'proxyAuthRevision'];
  const keys = [...loginKeys, 'pacScriptData', 'proxyFallbackDirect'];
  const filter = { urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] };
  const timeout = 3000;
  const lifetime = 5 * 60 * 1000;
  const limit = 2048;

  function endpoint(record) {
    const { scheme, host, port } = record || {};
    if (typeof scheme !== 'string' || !/^(http|https)$/i.test(scheme) ||
        typeof host !== 'string' || !host || /[\s/@?#\\]/.test(host)) return;
    const n = typeof port === 'string' && /^\d+$/.test(port) ? Number(port) : port;
    if (Number.isInteger(n) && n > 0 && n <= 65535) {
      return { scheme: scheme.toUpperCase(), host: host.toLowerCase(), port: n };
    }
  }

  function unique(records, id) {
    if (!Array.isArray(records)) return;
    const found = records.filter(item => item && item.id === id);
    if (found.length === 1) return found[0];
  }

  function create({ chrome, matchesProxy, isResetting = () => false }) {
    const pending = new Map();
    const answered = new Map();
    let attached = false;
    let generation = 0;
    let revocations = 0;
    let listening;

    // Consume lastError even for a callback arriving after timeout or revocation.
    function read(api, method, arg) {
      return new Promise((resolve, reject) => {
        const result = api[method](arg, value => chrome.runtime?.lastError ? reject() : resolve(value));
        if (result?.then) result.then(resolve, reject);
      });
    }

    async function allowed() {
      try {
        return await read(chrome.permissions, 'contains', { permissions }) === true;
      } catch {
        return false;
      }
    }

    async function lookup(challenger, incognito, current) {
      if (!await allowed() || !current()) return;
      const settings = await read(chrome.proxy.settings, 'get', { incognito });
      if (!current() || settings?.levelOfControl !== 'controlled_by_this_extension' ||
          !['fixed_servers', 'pac_script'].includes(settings.value?.mode)) return;
      const { proxyAuthRevision, ...data } = await read(chrome.storage.local, 'get', settings.value.mode === 'pac_script' ? keys : loginKeys);
      if (!current()) return;
      const id = data.activeServerId;
      if (typeof id !== 'string' || !id.trim()) return;
      const server = unique(data.serverList, id);
      const target = endpoint(server);
      if (!target || target.host !== challenger.host || target.port !== challenger.port) return;
      const secret = unique(data.proxyCredentials, id);
      const bound = endpoint(secret);
      if (!bound || bound.scheme !== target.scheme || bound.host !== target.host || bound.port !== target.port ||
          !configuration.validProxyLogin(secret.username, secret.password) ||
          matchesProxy(settings, server, data) !== true) return;
      // Change events can arrive after API callbacks. Re-read both the owner
      // and the local revision before answering, without fetching secrets again.
      const [granted, latest, selection] = await Promise.all([
        allowed(), read(chrome.proxy.settings, 'get', { incognito }),
        read(chrome.storage.local, 'get', ['activeServerId', 'proxyAuthRevision']),
      ]);
      if (!current() || !granted || selection.activeServerId !== id || selection.proxyAuthRevision !== proxyAuthRevision ||
          latest?.levelOfControl !== 'controlled_by_this_extension' || latest.value?.mode !== settings.value.mode ||
          matchesProxy(latest, server, data) !== true) return;
      return { binding: JSON.stringify([revocations, incognito, id, target.scheme, target.host, target.port, proxyAuthRevision]),
        credentials: { username: secret.username, password: secret.password } };
    }

    function onAuth({ requestId: id, challenger, scheme, isProxy, statusCode, incognito }, callback) {
      if (!listening || isProxy !== true || statusCode !== 407 ||
          typeof scheme !== 'string' || !/^(basic|digest)$/i.test(scheme) ||
          typeof id !== 'string' || !id || typeof challenger?.host !== 'string' ||
          !challenger.host || !Number.isInteger(challenger.port)) return callback({});

      const now = Date.now();
      for (const [key, { expires }] of answered) {
        if (expires > now) break;
        answered.delete(key);
      }
      const retry = answered.get(id);
      // Never evict a live retry guard to make room for another request.
      if (pending.has(id) || (!retry && pending.size + answered.size >= limit)) return callback({});

      const request = { finish };
      const timer = setTimeout(finish, timeout);
      pending.set(id, request);
      function current() {
        return pending.get(id) === request && Date.now() < now + timeout && !isResetting();
      }
      function finish(response = {}) {
        if (pending.get(id) !== request) return;
        clearTimeout(timer);
        pending.delete(id);
        try { callback(response); } catch { /* The request may have disappeared. */ }
      }
      async function respond() {
        try {
          if (!current()) return;
          const peer = { host: challenger.host.toLowerCase(), port: challenger.port };
          const result = await lookup(peer, incognito === true, current);
          if (!result || !current()) return;
          // Never submit a second login or cancel a different proxy's challenge.
          if (retry) return finish(retry.binding === result.binding ? { cancel: true } : {});
          answered.set(id, { expires: Date.now() + lifetime, binding: result.binding });
          finish({ authCredentials: result.credentials });
        } finally {
          finish();
        }
      }
      void respond().catch(() => {});
    }

    function invalidate() {
      for (const request of [...pending.values()]) request.finish();
    }

    function detach() {
      ++generation;
      ++revocations;
      const event = listening;
      listening = undefined;
      try { event?.removeListener(onAuth); } catch { /* Permission already gone. */ }
      invalidate();
    }
    function listen() {
      if (listening) return;
      try {
        const event = chrome.webRequest?.onAuthRequired;
        if (!event) return;
        event.addListener(onAuth, filter, ['asyncBlocking']);
        listening = event;
      } catch { detach(); }
    }
    async function register() {
      const attempt = ++generation;
      const granted = await allowed();
      if (attempt !== generation) return;
      if (granted) listen();
      else detach();
    }

    function relevant(change) {
      return change?.permissions?.some(name => permissions.includes(name));
    }
    function attach() {
      if (attached) return;
      attached = true;
      chrome.permissions.onAdded.addListener(change => { if (relevant(change)) void register(); });
      chrome.permissions.onRemoved.addListener(change => { if (relevant(change)) detach(); });
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local' && keys.some(key => key in changes)) invalidate();
      });
      chrome.proxy.settings.onChange.addListener(invalidate);
      // The provider capability is declared in our manifest on Chrome 108+.
      // webRequest itself only exists after an explicit optional grant. Bind
      // synchronously on worker wake so the very first challenge isn't missed.
      // Check both permissions again on each challenge and after any grant.
      const version = /(?:Chrome|Chromium)\/(\d+)/.exec(root.navigator?.userAgent || '');
      if (version && Number(version[1]) >= 108 &&
          chrome.runtime.getManifest?.().permissions?.includes('webRequestAuthProvider')) listen();
      void register();
    }
    // Capture before entering the configuration queue. Regranting after a
    // revocation must not authorize an older queued credential write.
    function saveGuard() {
      const stamp = revocations;
      return async () => {
        let timer;
        try {
          const expired = new Promise(resolve => { timer = setTimeout(() => resolve(false), timeout); });
          if (!await Promise.race([allowed(), expired]) || stamp !== revocations || isResetting()) return false;
          listen();
          return !!listening;
        } finally { clearTimeout(timer); }
      };
    }
    return { attach, saveGuard };
  }

  root.ProxySwitchProxyAuth = { create };
  if (typeof module !== 'undefined' && module.exports) module.exports = root.ProxySwitchProxyAuth;
})(globalThis);
