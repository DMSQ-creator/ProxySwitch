// Shared validation for untrusted imports and cloud configuration backups.
(function (root) {
  'use strict';
  const BACKUP_VERSION = 5;
  const BACKUP_FIELDS = ['userRules', 'userWhitelist', 'serverList', 'activeServerId', 'gfwlistUrl', 'proxyFallbackDirect', 'ruleAnnotations'];
  const ANNOTATION_TYPES = ['userRules', 'userWhitelist', 'tempRules'];
  const ANNOTATION_LIMITS = Object.freeze({ entries: 1000, note: 300, group: 40, text: 131072 });
  const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
  function reject(code, field, index) {
    const error = new Error(code);
    error.code = code;
    if (field) error.field = field;
    if (Number.isInteger(index)) error.index = index;
    throw error;
  }
  function normalizeHost(value, code = 'invalid_server') {
    if (typeof value !== 'string' || !value.trim() || value.length > 253 || /[\s/@?#*\\]/.test(value.trim())) reject(code, 'host');
    let host = value.trim().toLowerCase();
    try {
      // Bracketed IPv6 is supported; an unbracketed colon must not become a port.
      if (host.includes(':') && !/^\[[0-9a-f:.]+\]$/.test(host)) reject(code, 'host');
      host = new URL('http://' + host).hostname.toLowerCase();
    } catch (_) { reject(code, 'host'); }
    if (/^\[[0-9a-f:.]+\]$/.test(host)) return host;
    if (!host || host.length > 253 || host.endsWith('.') || !host.split('.').every(label =>
      label.length > 0 && label.length <= 63 && /^[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?$/.test(label))) reject(code, 'host');
    return host;
  }
  function normalizeRule(value, allowWildcards) {
    if (typeof value !== 'string' || !value.trim() || value.length > 255 || /[\s/@#:\\[\]]/.test(value.trim())) reject('invalid_rules');
    let rule = value.trim().toLowerCase();
    const prefix = rule.startsWith('.') ? '.' : '';
    if (prefix) rule = rule.slice(1);
    const wildcard = /[*?]/.test(rule);
    if (wildcard && (!allowWildcards || !rule.includes('*'))) reject('invalid_rules');
    if (!wildcard) return prefix + normalizeHost(rule, 'invalid_rules');
    // Normalize IDN labels without letting a URL parser consume glob syntax.
    const labels = rule.split('.').map(label => {
      if (!label || label.length > 63) reject('invalid_rules');
      if (/[^\x00-\x7f]/.test(label)) {
        if (/[*?]/.test(label)) reject('invalid_rules');
        label = normalizeHost(label, 'invalid_rules');
      }
      if (!/^[a-z0-9_*?-]+$/.test(label) || label.startsWith('-') || label.endsWith('-')) reject('invalid_rules');
      return label;
    });
    rule = labels.join('.');
    if (rule.length > 253) reject('invalid_rules');
    return prefix + rule;
  }
  function validateRules(list, options = {}) {
    if (!Array.isArray(list) || list.length > 100000) reject('invalid_rules');
    const rules = list.map((value, index) => {
      try { return normalizeRule(value, options.allowWildcards !== false); }
      catch (_) { reject('invalid_rules', 'rules', index); }
    });
    return [...new Set(rules)];
  }
  function validateServer(server) {
    if (!server || typeof server !== 'object' || Array.isArray(server)) reject('invalid_server');
    if (typeof server.id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(server.id)) reject('invalid_server', 'id');
    if (typeof server.name !== 'string' || !server.name.trim() || server.name.length > 200 || /[\u0000-\u001f\u007f]/.test(server.name)) reject('invalid_server', 'name');
    if (typeof server.scheme !== 'string' || !['HTTP', 'HTTPS', 'SOCKS4', 'SOCKS5'].includes(server.scheme.toUpperCase())) reject('invalid_server', 'scheme');
    if (!Number.isInteger(server.port) || server.port < 1 || server.port > 65535) reject('invalid_server', 'port');
    return { id: server.id, name: server.name.trim(), scheme: server.scheme.toUpperCase(), host: normalizeHost(server.host), port: server.port };
  }
  // Credentials are local-only. Never make them fields of a server, a PAC,
  // a cloud payload, or a restore/undo snapshot. A reused ID is not enough.
  function credentialMatches(server, entry) {
    return !!server && !!entry && ['HTTP', 'HTTPS'].includes(server.scheme) &&
      ['id', 'scheme', 'host', 'port'].every(key => server[key] === entry[key]);
  }
  function validProxyLogin(username, password) {
    return typeof username === 'string' && !!username.trim() && username.length <= 512 &&
      typeof password === 'string' && password.length > 0 && password.length <= 2048 &&
      !/[:\u0000-\u001f\u007f]/.test(username) && !/[\u0000-\u001f\u007f]/.test(password);
  }
  function updateProxyCredentials(local, servers, change) {
    if (!servers || (!change && !local.proxyCredentials?.length)) return {};
    const previous = Array.isArray(local.proxyCredentials) ? local.proxyCredentials : [];
    const byId = new Map(servers.map(server => [server.id, server]));
    const kept = previous.filter(entry => entry && entry.id !== change?.id && credentialMatches(byId.get(entry.id), entry));
    if (change !== undefined) {
      const server = byId.get(change?.id);
      if (!server || !change || typeof change !== 'object' || Array.isArray(change)) reject('invalid_proxy_auth');
      if (change.clear === true) {
        if (Object.keys(change).some(k => !['clear', 'id'].includes(k))) reject('invalid_proxy_auth');
      } else {
        const { id, scheme, host, port } = server;
        if (!['HTTP', 'HTTPS'].includes(scheme) || !validProxyLogin(change.username, change.password) ||
            Object.keys(change).some(k => !['id', 'username', 'password'].includes(k))) reject('invalid_proxy_auth');
        kept.push({ id, scheme, host, port, username: change.username, password: change.password });
      }
    } else if (kept.length === previous.length) return {};
    return { proxyCredentials: kept, proxyAuthRevision: (local.proxyAuthRevision || 0) + 1 };
  }
  function validateRuleAnnotations(value, options = {}) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 1 ||
        !Array.isArray(value.entries) || value.entries.length > ANNOTATION_LIMITS.entries) reject('invalid_annotations', 'ruleAnnotations');
    const entries = []; const seen = new Set(); let textLength = 0;
    for (const entry of value.entries) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry) || !ANNOTATION_TYPES.includes(entry.type) ||
          typeof entry.note !== 'string' || entry.note.length > ANNOTATION_LIMITS.note || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(entry.note) ||
          typeof entry.group !== 'string' || entry.group.length > ANNOTATION_LIMITS.group || /[\u0000-\u001f\u007f]/.test(entry.group)) reject('invalid_annotations', 'ruleAnnotations');
      let rule;
      try { rule = normalizeRule(entry.rule, entry.type !== 'userWhitelist'); }
      catch (_) { reject('invalid_annotations', 'ruleAnnotations'); }
      const key = entry.type + ':' + rule;
      if (seen.has(key)) reject('invalid_annotations', 'ruleAnnotations');
      seen.add(key);
      const note = entry.note.trim(); const group = entry.group.trim();
      textLength += note.length + group.length;
      if (textLength > ANNOTATION_LIMITS.text) reject('invalid_annotations', 'ruleAnnotations');
      if ((!options.permanentOnly || entry.type !== 'tempRules') && (note || group)) entries.push({ type: entry.type, rule, note, group });
    }
    return { version: 1, entries };
  }
  function exportPermanentAnnotations(value, config = {}) {
    const clean = validateRuleAnnotations(value === undefined ? { version: 1, entries: [] } : value, { permanentOnly: true });
    const active = Object.fromEntries(['userRules', 'userWhitelist'].map(type => [type,
      new Set(validateRules(config[type] || [], { allowWildcards: type === 'userRules' }))]));
    return { version: 1, entries: clean.entries.filter(entry => active[entry.type].has(entry.rule)) };
  }
  function mergePermanentAnnotations(local, remote) {
    const existing = validateRuleAnnotations(local === undefined ? { version: 1, entries: [] } : local);
    const incoming = validateRuleAnnotations(remote, { permanentOnly: true });
    return validateRuleAnnotations({ version: 1, entries: [...incoming.entries,
      ...existing.entries.filter(entry => entry.type === 'tempRules')] });
  }
  function validateGfwPrevious(value) {
    if (value === null) return null;
    if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 1 ||
        !Array.isArray(value.domains) || !value.domains.length ||
        typeof value.url !== 'string' || value.url.length > 4096 ||
        typeof value.lastUpdate !== 'string' || value.lastUpdate.length > 200 ||
        !Number.isSafeInteger(value.createdAt) || value.createdAt < 0) reject('invalid_configuration', 'gfwPrevious');
    let url = '';
    if (value.url) {
      try {
        const parsed = new URL(value.url);
        if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password) reject('invalid_configuration', 'gfwPrevious');
        url = parsed.href;
      } catch (_) { reject('invalid_configuration', 'gfwPrevious'); }
    }
    let domains;
    try { domains = validateRules(value.domains, { allowWildcards: false }); }
    catch (_) { reject('invalid_configuration', 'gfwPrevious'); }
    return { version: 1, domains, url, lastUpdate: value.lastUpdate, createdAt: value.createdAt };
  }
  function validateBackup(remote) {
    if (!remote || typeof remote !== 'object' || Array.isArray(remote)) reject('invalid_backup');
    // Versions 1–5 accept the same recognized core fields.
    // Unknown fields are discarded, not migrated into local extension settings.
    if (!own(remote, 'backupVer') || !Number.isInteger(remote.backupVer) || remote.backupVer < 1 || remote.backupVer > BACKUP_VERSION) reject('unsupported_backup_version');
    const config = {};
    for (const field of BACKUP_FIELDS) {
      if (!own(remote, field)) continue;
      try {
        if (field === 'userRules' || field === 'userWhitelist') config[field] = validateRules(remote[field], { allowWildcards: field === 'userRules' });
        else if (field === 'serverList') {
          if (!Array.isArray(remote[field]) || remote[field].length > 1000) reject('invalid_backup', field);
          config[field] = remote[field].map(validateServer);
          if (new Set(config[field].map(server => server.id)).size !== config[field].length) reject('invalid_backup', field);
        } else if (field === 'activeServerId') {
          if (typeof remote[field] !== 'string' || (remote[field] && !/^[a-zA-Z0-9_-]{1,128}$/.test(remote[field]))) reject('invalid_backup', field);
          config[field] = remote[field];
        } else if (field === 'ruleAnnotations') {
          config[field] = validateRuleAnnotations(remote[field], { permanentOnly: true });
        } else if (field === 'proxyFallbackDirect') {
          if (typeof remote[field] !== 'boolean') reject('invalid_backup', field);
          config[field] = remote[field];
        } else {
          if (typeof remote[field] !== 'string' || remote[field].length > 4096) reject('invalid_backup', field);
          if (remote[field]) {
            const parsed = new URL(remote[field]);
            if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password) reject('invalid_backup', field);
            config[field] = parsed.href;
          } else config[field] = '';
        }
      } catch (error) {
        reject('invalid_backup', field, error && error.index);
      }
    }
    if (!Object.keys(config).length) reject('invalid_backup');
    if (own(config, 'serverList')) {
      if (config.activeServerId && !config.serverList.some(server => server.id === config.activeServerId)) reject('invalid_backup', 'activeServerId');
      if (!own(config, 'activeServerId')) config.activeServerId = config.serverList[0] ? config.serverList[0].id : '';
    }
    return config;
  }
  function summarizeBackup(config, local = {}) {
    return { fields: BACKUP_FIELDS.filter(field => own(config, field)).map(field => ({
      key: field,
      previousCount: field === 'ruleAnnotations' ? (local[field] && Array.isArray(local[field].entries) ? local[field].entries.filter(entry => entry.type !== 'tempRules').length : 0) : Array.isArray(local[field]) ? local[field].length : null,
      count: field === 'ruleAnnotations' ? config[field].entries.length : Array.isArray(config[field]) ? config[field].length : null,
      clears: field === 'ruleAnnotations' ? config[field].entries.length === 0 : Array.isArray(config[field]) && config[field].length === 0,
    })) };
  }
  const api = { credentialMatches, validProxyLogin, updateProxyCredentials, BACKUP_VERSION, BACKUP_FIELDS, ANNOTATION_LIMITS, validateBackup, validateRules, validateServer, summarizeBackup,
    validateRuleAnnotations, exportPermanentAnnotations, mergePermanentAnnotations, validateGfwPrevious };
  root.ProxySwitchConfiguration = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
