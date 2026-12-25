// Shared, deterministic routing for PAC generation and request diagnostics.
// Functions embedded into the PAC deliberately use ES5 syntax and no browser APIs.
(function (root) {
  'use strict';
  function normalizeRule(value) {
    if (typeof value !== 'string') return '';
    let rule = value.trim().toLowerCase();
    let prefix = '';
    if (rule.indexOf('*.') === 0) { prefix = '*.'; rule = rule.slice(2); }
    else if (rule.indexOf('.') === 0) { prefix = '.'; rule = rule.slice(1); }
    if (/[^\x00-\x7f]/.test(rule)) {
      try { rule = new URL('http://' + rule).hostname; } catch (_) { return ''; }
    }
    return rule ? prefix + rule : '';
  }
  function eachRule(values, add) {
    if (!values || typeof values === 'string' || typeof values[Symbol.iterator] !== 'function') return;
    for (const value of values) {
      const rule = normalizeRule(value);
      if (rule) add(rule);
    }
  }
  function normalizeRules(values) {
    const unique = new Set();
    eachRule(values, rule => unique.add(rule));
    return Array.from(unique);
  }
  function mapOf(values) {
    const map = Object.create(null);
    eachRule(values, rule => { map[rule] = 1; });
    return map;
  }
  function prepare(config) {
    config = config || {};
    const user = Object.create(null), wildcard = [];
    for (const rule of normalizeRules(config.userRules)) {
      if (rule.includes('*')) wildcard.push(rule);
      else user[rule] = 1;
    }
    const rules = {
      user, wildcard,
      whitelist: mapOf(config.userWhitelist),
      subscription: mapOf(config.gfwDomains),
      temporary: mapOf(config.tempRules),
    };
    indexesFor(rules);
    return rules;
  }
  function suffixRule(host, map) {
    if (!map) return '';
    var part = host;
    while (part) {
      if (Object.prototype.hasOwnProperty.call(map, part)) return part;
      var index = part.indexOf('.');
      if (index < 0) break;
      part = part.substring(index + 1);
    }
    return '';
  }
  // Match the old regexp dot (one code unit, except line terminators).
  function globChar(text, i) {
    var code = text.charCodeAt(i);
    return code !== 10 && code !== 13 && code !== 8232 && code !== 8233;
  }
  // ES5, shared with the PAC. Retry only the most recent star; unlike a
  // generated regexp this needs neither compilation nor recursive backtracking.
  function globMatch(text, pattern, start) {
    var i = 0, j = start, star = -1, retry = 0;
    while (i < text.length) {
      var token = pattern.charAt(j);
      if (token === '*') {
        star = j++;
        retry = i;
      } else if (token === '?' ? globChar(text, i) : token === text.charAt(i)) {
        i++;
        j++;
      } else if (star >= 0 && globChar(text, retry)) {
        i = ++retry;
        j = star + 1;
      } else return false;
    }
    while (pattern.charAt(j) === '*') j++;
    return j === pattern.length;
  }
  function wildcardMatch(host, pattern) {
    return globMatch(host, pattern, 0) || globMatch('.' + host, pattern, 0);
  }
  // Only complete literal labels after the last wildcard are mandatory.
  function wildcardAnchor(pattern) {
    var last = Math.max(pattern.lastIndexOf('*'), pattern.lastIndexOf('?'));
    var dot = pattern.indexOf('.', last + 1);
    return dot < 0 ? '' : pattern.slice(dot + 1);
  }
  function groupWildcards(patterns) {
    var groups = Object.create(null);
    for (var i = 0; i < patterns.length; i++) {
      var key = wildcardAnchor(patterns[i]);
      if (groups[key]) groups[key].push(i);
      else groups[key] = [i];
    }
    return groups;
  }
  function firstWildcard(host, rules) {
    var patterns = rules.wildcard, best = patterns.length;
    if (!best) return '';
    var groups = wildcardGroups(rules), part = host;
    // Check all applicable buckets, including unanchored globs. The earliest
    // configured match wins, not necessarily the most specific anchor.
    while (true) {
      var ids = groups[part];
      if (ids) {
        for (var i = 0; i < ids.length && ids[i] < best; i++) {
          if (wildcardMatch(host, patterns[ids[i]])) { best = ids[i]; break; }
        }
      }
      if (!part || best === 0) break;
      var dot = part.indexOf('.');
      part = dot < 0 ? '' : part.slice(dot + 1);
    }
    return best < patterns.length ? patterns[best] : '';
  }
  function localHost(host) {
    return isLocal(String(host || '').toLowerCase());
  }
  function isLocal(host) {
    if (host.charAt(0) === '[' || host.charAt(host.length - 1) === ']') host = host.replace(/^\[|\]$/g, '');
    if (host.indexOf(':') >= 0) {
      // IPv6 literals are not plain local hostnames. Only local address ranges bypass proxy rules.
      var embedded = host.match(/^(?:::ffff:)([0-9.]+)$/);
      if (embedded) return localHost(embedded[1]);
      var halves = host.split('::');
      if (halves.length > 2) return false;
      var left = halves[0] ? halves[0].split(':') : [];
      var right = halves.length > 1 && halves[1] ? halves[1].split(':') : [];
      var groups = left.concat(right);
      if (groups.some(function (part) { return !/^[0-9a-f]{1,4}$/.test(part); })) return false;
      if (halves.length === 1 && groups.length !== 8 || groups.length > 8) return false;
      while (left.length + right.length < 8) left.push('0');
      groups = left.concat(right).map(function (part) { return parseInt(part, 16); });
      var first = groups[0];
      return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 ||
        groups.slice(0, 7).every(function (part) { return part === 0; }) && (groups[7] === 0 || groups[7] === 1);
    }
    if (host.indexOf('.') < 0 || /\.local$/.test(host)) return true;
    if (!/^(?:[0-9]{1,3}\.){3}[0-9]{1,3}$/.test(host)) return false;
    var octets = host.split('.').map(Number);
    if (octets.some(function (part) { return part > 255; })) return false;
    return octets[0] === 10 || octets[0] === 127 ||
      (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
      (octets[0] === 192 && octets[1] === 168);
  }
  function suffixOf(host, domain) {
    return host === domain || host.slice(-(domain.length + 1)) === '.' + domain;
  }
  function activeTrial(trial, now) {
    return !!(trial && Array.isArray(trial.hosts) && trial.hosts.length &&
      (trial.direction === 'proxy' || trial.direction === 'direct') &&
      typeof trial.expiresAt === 'number' && trial.expiresAt > now);
  }
  function evaluate(host, rules, options) {
    options = options || {};
    var mode = options.mode || 'pac_script';
    if (mode !== 'pac_script') {
      return { route: mode === 'fixed_servers' ? 'proxy' : mode === 'direct' ? 'direct' : mode === 'system' ? 'system' : 'unknown', source: 'mode', rule: mode };
    }
    host = String(host || '').toLowerCase();
    if (!host) return { route: 'unknown', source: 'default', rule: '' };
    if (isLocal(host)) return { route: 'direct', source: 'local', rule: '' };
    // Walk the labels once. Remember the most specific match in each lower
    // tier, but only a whitelist hit can short-circuit the remaining parents.
    var part = host, user = '', temporary = '', subscription = '';
    var own = Object.prototype.hasOwnProperty;
    while (part) {
      if (rules.whitelist && own.call(rules.whitelist, part)) return { route: 'direct', source: 'whitelist', rule: part };
      if (!user && rules.user && own.call(rules.user, part)) user = part;
      if (!user && !temporary && rules.temporary && own.call(rules.temporary, part)) temporary = part;
      if (!user && !temporary && !subscription && rules.subscription && own.call(rules.subscription, part)) subscription = part;
      var dot = part.indexOf('.');
      if (dot < 0) break;
      part = part.slice(dot + 1);
    }
    var match = firstWildcard(host, rules) || user;
    if (match) return { route: 'proxy', source: 'user', rule: match };
    // Explicit rules added during a trial also win, without relying on a timer.
    if (options.trial && activeTrial(options.trial, typeof options.now === 'number' ? options.now : Date.now())) {
      for (var t = 0; t < options.trial.hosts.length; t++) {
        if (suffixOf(host, options.trial.hosts[t])) return { route: options.trial.direction, source: 'trial', rule: options.trial.hosts[t] };
      }
    }
    if (temporary) return { route: 'proxy', source: 'temporary', rule: temporary };
    if (subscription) return { route: 'proxy', source: 'subscription', rule: subscription };
    return { route: 'direct', source: 'default', rule: '' };
  }
  function hostname(value) {
    if (typeof value !== 'string' || value.length > 253 || !value || /[\s/@?#:*\\\[\]]/.test(value)) return null;
    try {
      const parsed = new URL('https://' + value).hostname.toLowerCase();
      return parsed && parsed.indexOf('.') >= 0 && !localHost(parsed) && !parsed.endsWith('.') &&
        parsed.split('.').every(label => /^[a-z0-9_-]+$/.test(label) && label.length <= 63) ? parsed : null;
    } catch (_) { return null; }
  }
  function explain(host, rules, options = {}) {
    // Explanations reuse the PAC evaluator and its matching functions. They do
    // not send traffic or infer the network path actually taken by the browser.
    const automatic = evaluate(host, rules, { ...options, mode: 'pac_script' });
    const matches = [];
    const add = (route, source, rule = '') => {
      if (matches.length < 12) matches.push({ route, source, rule,
        winner: automatic.route === route && automatic.source === source && automatic.rule === rule });
    };
    if (localHost(host)) add('direct', 'local');
    const direct = suffixRule(host, rules.whitelist);
    if (direct) add('direct', 'whitelist', direct);
    let wildcardCount = 0;
    for (const rule of rules.wildcard || []) {
      if (wildcardMatch(host, rule)) { add('proxy', 'user', rule); if (++wildcardCount === 3) break; }
    }
    const user = suffixRule(host, rules.user);
    if (user) add('proxy', 'user', user);
    if (activeTrial(options.trial, typeof options.now === 'number' ? options.now : Date.now())) {
      const rule = options.trial.hosts.find(value => suffixOf(host, value));
      if (rule) add(options.trial.direction, 'trial', rule);
    }
    for (const source of ['temporary', 'subscription']) {
      const rule = suffixRule(host, rules[source]);
      if (rule) add('proxy', source, rule);
    }
    add('direct', 'default');
    return { current: evaluate(host, rules, options), automatic, matches };
  }
  // These are snapshots, not part of the serialized rules or PAC. Rebuild
  // lazily for callers that pass a JSON round-trip of prepare()'s result.
  const indexes = new WeakMap();
  function validSuffix(rule) {
    return /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/.test(rule) && rule !== 'local' && !rule.endsWith('.local');
  }
  function suffixIndex(values, groups) {
    const children = Object.create(null);
    const exact = groups || Object.create(null);
    for (let i = 0; i < values.length; i++) {
      let part = groups ? wildcardAnchor(values[i]) : values[i];
      if (!groups) exact[part] = [i];
      for (let dot = part.indexOf('.'); dot >= 0; dot = part.indexOf('.')) {
        part = part.slice(dot + 1);
        if (!part) break;
        if (children[part]) children[part].push(i);
        else children[part] = [i];
      }
    }
    return { values, exact, children };
  }
  function indexesFor(rules) {
    let cached = indexes.get(rules);
    if (!cached) {
      const patterns = rules.wildcard || [];
      cached = {
        user: suffixIndex(Object.keys(rules.user || {}).filter(validSuffix)),
        whitelist: suffixIndex(Object.keys(rules.whitelist || {}).filter(validSuffix)),
        wildcard: suffixIndex(patterns, groupWildcards(patterns)),
      };
      indexes.set(rules, cached);
    }
    return cached;
  }
  function wildcardGroups(rules) {
    return indexesFor(rules).wildcard.exact;
  }
  // A glob's mandatory labels and a suffix rule must be equal or nested.
  // Merge the applicable lists by original position without sorting or
  // copying a potentially huge subtree just to return its first few hits.
  function* overlapping(index, domain) {
    if (!domain) { yield* index.values; return; }
    const lists = [];
    function include(ids) {
      if (ids) lists.push({ ids, cursor: 0 });
    }
    include(index.children[domain]);
    include(index.exact['']);
    for (let part = domain; part; ) {
      include(index.exact[part]);
      const dot = part.indexOf('.');
      if (dot < 0) break;
      part = part.slice(dot + 1);
    }
    while (lists.length) {
      let first = 0;
      for (let i = 1; i < lists.length; i++) {
        if (lists[i].ids[lists[i].cursor] < lists[first].ids[lists[first].cursor]) first = i;
      }
      const list = lists[first];
      yield index.values[list.ids[list.cursor++]];
      if (list.cursor === list.ids.length) lists.splice(first, 1);
    }
  }
  function wildcardSuffixOverlap(pattern, domain) {
    const tail = pattern.slice(Math.max(pattern.lastIndexOf('*'), pattern.lastIndexOf('?')) + 1);
    if (tail && !domain.endsWith(tail) && !tail.endsWith(domain)) return false;
    if (wildcardMatch(domain, pattern) && !localHost(domain)) return true;
    const suffix = '.' + domain;
    const maxPrefix = 253 - suffix.length;
    if (maxPrefix < 1 || domain.split('.').some(label => label.length > 63)) return false;

    // Split a possible child into a nonempty prefix and the fixed suffix.
    // For each final label length, only the shortest prefix matters. A star
    // at the split can consume both prefix and suffix characters.
    pattern = pattern.replace(/\*+/g, '*');
    let lengths = [0];
    for (let i = 0; i < pattern.length; i++) {
      const token = pattern[i];
      const next = token === '*' ? lengths : [];
      function keep(label, size) {
        if (size <= maxPrefix && (next[label] === undefined || size < next[label])) next[label] = size;
      }
      if (token === '*') {
        // The star may finish a label, start another, and still consume
        // part of the suffix. Further complete labels only add length.
        for (let n = 1; n < lengths.length; n++) keep(0, lengths[n] + 1);
        for (let n = 0; n < 63; n++) keep(n + 1, lengths[n] + 1);
      }
      // The suffix excludes .local. Even a private IPv4 child admits a
      // nonlocal witness: expand '*' with an extra label before the suffix,
      // repeating the consumed suffix prefix if the star is inside it.
      if (lengths.length > 1 && (token === '.' || token === '?' || token === '*') && globMatch(suffix, pattern, i)) return true;
      if (token === '*') continue;
      // Only one synthetic dot is available, before the first real label.
      if ((token === '.' || token === '?') && (i === 0 || i === 1 && pattern[0] === '*')) keep(0, 0);
      for (let n = 0; n < lengths.length; n++) {
        if (lengths[n] === undefined) continue;
        if (n && (token === '.' || token === '?')) keep(0, lengths[n] + 1);
        if (token !== '.' && n < 63) keep(n + 1, lengths[n] + 1);
      }
      if (!next.length) return false;
      lengths = next;
    }
    return false;
  }
  function conflict(host, rules, direction) {
    return findConflicts(host, rules, direction, { limit: 1 }).length !== 0;
  }
  function findConflicts(value, rules, direction, options = {}) {
    const candidate = normalizeRule(value);
    if (!candidate || !rules || !['proxy', 'direct'].includes(direction)) return [];
    const limit = Number.isInteger(options && options.limit) ? Math.max(0, Math.min(100, options.limit)) : 20;
    const glob = candidate.includes('*');
    if (!limit || (glob ? direction !== 'proxy' || !/^[a-z0-9_.*?-]+$/.test(candidate) : !validSuffix(candidate))) return [];
    const source = direction === 'proxy' ? 'whitelist' : 'user';
    const cache = indexesFor(rules), opposite = cache[source];
    const found = [];
    function add(rule, relation) {
      found.push({ rule, source, relation });
      return found.length >= limit;
    }
    if (glob) {
      for (const rule of overlapping(opposite, wildcardAnchor(candidate))) {
        if (wildcardSuffixOverlap(candidate, rule) && add(rule, 'overlap')) break;
      }
      return found;
    }
    for (let part = candidate; part; ) {
      if (opposite.exact[part] && add(part, part === candidate ? 'exact' : 'parent')) return found;
      const dot = part.indexOf('.');
      if (dot < 0) break;
      part = part.slice(dot + 1);
    }
    for (const id of opposite.children[candidate] || []) {
      if (add(opposite.values[id], 'child')) return found;
    }
    if (direction === 'direct') {
      for (const rule of overlapping(cache.wildcard, candidate)) {
        if (/^[a-z0-9_.*?-]+$/.test(rule) && wildcardSuffixOverlap(rule, candidate) && add(rule, 'overlap')) break;
      }
    }
    return found;
  }
  function safeTrial(trial) {
    if (!trial || !activeTrial(trial, 0)) return null;
    const hosts = Array.from(new Set(trial.hosts.map(hostname).filter(Boolean))).slice(0, 200);
    return hosts.length ? { hosts, direction: trial.direction, expiresAt: trial.expiresAt } : null;
  }
  function pacEndpoint(server, options = {}) {
    if (!server) return '';
    let host = String(server.host || '127.0.0.1').trim();
    if (/[^\x00-\x7f]/.test(host)) {
      try { host = new URL('http://' + host).hostname; } catch (_) { host = '127.0.0.1'; }
    }
    if (!/^[a-zA-Z0-9._:\[\]-]+$/.test(host)) host = '127.0.0.1';
    let port = parseInt(server.port, 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) port = 1080;
    const scheme = String(server.scheme || 'SOCKS5').toUpperCase();
    const protocol = scheme === 'HTTPS' ? 'HTTPS' : scheme === 'HTTP' ? 'PROXY' : scheme === 'SOCKS4' ? 'SOCKS' : 'SOCKS5';
    return protocol + ' ' + host + ':' + port + (options.proxyFallbackDirect === false ? '' : '; DIRECT');
  }
  function buildPac(server, rules, trial, options = {}) {
    const proxy = pacEndpoint(server, options);
    if (!proxy) return '';
    return [
      'var psRules = ' + JSON.stringify(rules) + ';',
      'var psTrial = ' + JSON.stringify(safeTrial(trial)) + ';',
      'var Proxy = ' + JSON.stringify(proxy) + ';',
      globChar.toString(), globMatch.toString(), wildcardMatch.toString(), wildcardAnchor.toString(),
      groupWildcards.toString(), firstWildcard.toString(), localHost.toString(), isLocal.toString(), suffixOf.toString(),
      activeTrial.toString(), evaluate.toString(),
      'var psGroups = groupWildcards(psRules.wildcard);',
      'function wildcardGroups() { return psGroups; }',
      'function FindProxyForURL(url, host) { return evaluate(host, psRules, { trial: psTrial }).route === "proxy" ? Proxy : "DIRECT"; }',
    ].join('\n');
  }
  const api = { normalizeRules, prepare, evaluate, explain, conflict, findConflicts, buildPac, pacEndpoint, hostname, localHost, activeTrial, safeTrial };
  root.ProxySwitchRouting = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
