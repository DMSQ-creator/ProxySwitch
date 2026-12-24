// Shared, deterministic routing for PAC generation and request diagnostics.
// Functions embedded into the PAC deliberately use ES5 syntax and no browser APIs.
(function (root) {
  'use strict';
  function normalizeRules(values) {
    if (!values || typeof values[Symbol.iterator] !== 'function' || typeof values === 'string') return [];
    return Array.from(new Set(Array.from(values).filter(value => typeof value === 'string').map(value => {
      let rule = value.trim().toLowerCase();
      let prefix = '';
      if (rule.indexOf('*.') === 0) { prefix = '*.'; rule = rule.slice(2); }
      else if (rule.indexOf('.') === 0) { prefix = '.'; rule = rule.slice(1); }
      if (/[^\x00-\x7f]/.test(rule)) {
        try { rule = new URL('http://' + rule).hostname; } catch (_) { return ''; }
      }
      return rule ? prefix + rule : '';
    }).filter(Boolean)));
  }
  function mapOf(values) {
    const map = Object.create(null);
    values.forEach(value => { map[value] = 1; });
    return map;
  }
  function prepare(config) {
    config = config || {};
    const userRules = normalizeRules(config.userRules);
    return {
      user: mapOf(userRules.filter(rule => rule.indexOf('*') < 0)),
      wildcard: userRules.filter(rule => rule.indexOf('*') >= 0),
      whitelist: mapOf(normalizeRules(config.userWhitelist)),
      subscription: mapOf(normalizeRules(config.gfwDomains)),
      temporary: mapOf(normalizeRules(config.tempRules)),
    };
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
  function wildcardMatch(host, pattern) {
    var escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
    var regex = new RegExp('^' + escaped + '$');
    return regex.test(host) || regex.test('.' + host);
  }
  function localHost(host) {
    host = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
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
    var now = typeof options.now === 'number' ? options.now : Date.now();
    if (mode !== 'pac_script') {
      return { route: mode === 'fixed_servers' ? 'proxy' : mode === 'direct' ? 'direct' : mode === 'system' ? 'system' : 'unknown', source: 'mode', rule: mode };
    }
    host = String(host || '').toLowerCase();
    if (!host) return { route: 'unknown', source: 'default', rule: '' };
    if (localHost(host)) return { route: 'direct', source: 'local', rule: '' };
    var match = suffixRule(host, rules.whitelist);
    // Existing explicit direct rules retain their established priority.
    if (match) return { route: 'direct', source: 'whitelist', rule: match };
    for (var w = 0; w < rules.wildcard.length; w++) {
      if (wildcardMatch(host, rules.wildcard[w])) return { route: 'proxy', source: 'user', rule: rules.wildcard[w] };
    }
    match = suffixRule(host, rules.user);
    if (match) return { route: 'proxy', source: 'user', rule: match };
    // Explicit rules added during a trial also win, without relying on a timer.
    if (activeTrial(options.trial, now)) {
      for (var t = 0; t < options.trial.hosts.length; t++) {
        if (suffixOf(host, options.trial.hosts[t])) return { route: options.trial.direction, source: 'trial', rule: options.trial.hosts[t] };
      }
    }
    var sources = ['temporary', 'subscription'];
    for (var i = 0; i < sources.length; i++) {
      match = suffixRule(host, rules[sources[i]]);
      if (match) return { route: 'proxy', source: sources[i], rule: match };
    }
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
  function conflict(host, rules, direction) {
    // Saving a suffix rule must not silently override an explicit child rule either.
    const opposite = direction === 'proxy' ? rules.whitelist : rules.user;
    if (Object.keys(opposite).some(rule => suffixOf(host, rule) || suffixOf(rule, host))) return true;
    if (direction === 'direct') {
      return rules.wildcard.some(rule => {
        if (wildcardMatch(host, rule)) return true;
        const suffix = rule.substring(rule.lastIndexOf('*') + 1).replace(/^\./, '');
        return !suffix || suffixOf(suffix, host) || suffixOf(host, suffix);
      });
    }
    return false;
  }
  function wildcardSuffixOverlap(pattern, domain, budget) {
    // Report an overlap only after finding a hostname that actually matches both
    // rules. A shared textual suffix alone does not prove two rule scopes meet.
    if (domain === 'local' || domain.endsWith('.local')) return false;
    if (wildcardMatch(domain, pattern) && !localHost(domain)) return true;
    const tail = pattern.slice(Math.max(pattern.lastIndexOf('*'), pattern.lastIndexOf('?')) + 1);
    if (tail && !domain.endsWith(tail) && !tail.endsWith(domain)) return false;
    // wildcardMatch also tests '.' + host. Its derivatives after that synthetic
    // dot let the same search cover leading-dot and ? patterns without inventing
    // a leading dot in the actual hostname.
    const patterns = new Set([pattern]);
    let first = 0;
    while (pattern[first] === '*') { patterns.add(pattern.slice(first)); first++; }
    if (pattern[first] === '.' || pattern[first] === '?') patterns.add(pattern.slice(first + 1));
    const suffix = '*.' + domain;
    for (const candidate of patterns) {
      const queue = [[0, 0, 0, '']];
      const visited = new Set();
      let cursor = 0;
      while (cursor < queue.length && budget.remaining > 0) {
        const [left, right, labelLength, text] = queue[cursor++];
        const key = left + ':' + right + ':' + labelLength;
        if (visited.has(key)) continue;
        visited.add(key);
        budget.remaining--;
        if (left === candidate.length && right === suffix.length) {
          if (labelLength && suffixOf(text, domain) && !localHost(text) && wildcardMatch(text, pattern)) return true;
          continue;
        }
        const a = candidate[left], b = suffix[right];
        if (a === '*') queue.push([left + 1, right, labelLength, text]);
        if (b === '*') queue.push([left, right + 1, labelLength, text]);
        if (!a || !b || text.length >= 253) continue;
        const wildA = a === '*' || a === '?', wildB = b === '*' || b === '?';
        const letters = !wildA ? [a] : !wildB ? [b] : ['a', '.'];
        for (const letter of letters) {
          if ((!wildA && a !== letter) || (!wildB && b !== letter) || !/^[a-z0-9_.-]$/.test(letter)) continue;
          if (letter === '.' ? labelLength === 0 : labelLength >= 63) continue;
          queue.push([a === '*' ? left : left + 1, b === '*' ? right : right + 1,
            letter === '.' ? 0 : labelLength + 1, text + letter]);
        }
      }
    }
    // Extremely complex patterns stay unclassified. The existing conservative
    // conflict() guard still protects mutation paths that cannot prove safety.
    return false;
  }
  function findConflicts(value, rules, direction, options = {}) {
    const candidate = normalizeRules([value])[0];
    if (!candidate || !rules || !['proxy', 'direct'].includes(direction)) return [];
    const limit = Number.isInteger(options && options.limit) ? Math.max(0, Math.min(100, options.limit)) : 20;
    if (!limit) return [];
    // Details are intentionally a bounded sample, not a second exhaustive rules
    // engine. The boolean mutation guard remains independent of these UI limits.
    const budget = { remaining: 4096 };
    const glob = candidate.includes('*');
    const validSuffix = rule => /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/.test(rule);
    if (glob ? !/^[a-z0-9_.*?-]+$/.test(candidate) : !validSuffix(candidate)) return [];
    if (direction === 'direct' && glob) return [];
    if (!glob && (candidate === 'local' || candidate.endsWith('.local'))) return [];
    const source = direction === 'proxy' ? 'whitelist' : 'user';
    const opposite = direction === 'proxy' ? rules.whitelist || {} : rules.user || {};
    const found = [];
    const matched = new Set();
    if (!glob) {
      // Find actual exact/ancestor blockers first even in a very large rules list.
      let parent = candidate;
      while (parent) {
        if (Object.prototype.hasOwnProperty.call(opposite, parent)) {
          found.push({ rule: parent, source, relation: parent === candidate ? 'exact' : 'parent' });
          matched.add(parent);
          if (found.length >= limit) return found;
        }
        const dot = parent.indexOf('.');
        if (dot < 0) break;
        parent = parent.slice(dot + 1);
      }
    }
    for (const rule in opposite) {
      if (budget.remaining-- <= 0) break;
      if (matched.has(rule) || !Object.prototype.hasOwnProperty.call(opposite, rule)) continue;
      // Leading-dot non-glob rules are inert in the established PAC semantics.
      if (!validSuffix(rule)) continue;
      if (glob) {
        if (wildcardSuffixOverlap(candidate, rule, budget)) found.push({ rule, source, relation: 'overlap' });
      } else if (suffixOf(rule, candidate)) found.push({ rule, source, relation: 'child' });
      if (found.length >= limit) return found;
    }
    if (direction === 'direct') for (const rule of rules.wildcard || []) {
      if (budget.remaining-- <= 0) break;
      if (wildcardSuffixOverlap(rule, candidate, budget)) found.push({ rule, source, relation: 'overlap' });
      if (found.length >= limit) return found;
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
      suffixRule.toString(), wildcardMatch.toString(), localHost.toString(), suffixOf.toString(), activeTrial.toString(), evaluate.toString(),
      'function FindProxyForURL(url, host) { return evaluate(host, psRules, { trial: psTrial, now: Date.now() }).route === "proxy" ? Proxy : "DIRECT"; }',
    ].join('\n');
  }
  const api = { normalizeRules, prepare, evaluate, explain, conflict, findConflicts, buildPac, pacEndpoint, hostname, localHost, activeTrial, safeTrial };
  root.ProxySwitchRouting = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
