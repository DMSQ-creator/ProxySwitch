// Domain-only subscription parsing and staged, optimistic replacement.
(function (root) {
  'use strict';
  const configuration = root.ProxySwitchConfiguration || (typeof require === 'function' ? require('./configuration.js') : null);
  const MAX_BYTES = 4 * 1024 * 1024;
  const MAX_LINES = 200000;
  const KEYS = ['gfwDomains', 'ruleCount', 'lastUpdate', 'gfwlistUrl', 'gfwAppliedUrl', 'gfwPrevious', 'gfwSourceRevision'];
  const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
  const clone = value => JSON.parse(JSON.stringify(value));
  function fail(code) { const error = new Error(code); error.code = code; throw error; }
  function bytes(value) {
    let length = 0;
    for (let index = 0; index < value.length; index++) {
      const code = value.charCodeAt(index);
      if (code < 128) length++;
      else if (code < 2048) length += 2;
      else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length && value.charCodeAt(index + 1) >= 0xdc00 && value.charCodeAt(index + 1) <= 0xdfff) { length += 4; index++; }
      else length += 3;
      if (length > MAX_BYTES) fail('too_large');
    }
    return length;
  }
  function decode(input) {
    if (typeof input !== 'string' || !input.trim()) fail('empty_list');
    if (input.length > MAX_BYTES) fail('too_large');
    bytes(input);
    const compact = input.replace(/\s/g, '');
    // Only attempt base64 for an entirely base64-shaped payload, never for a
    // line in an otherwise plain-text subscription.
    if (compact.length >= 8 && /^[A-Za-z0-9+/]+={0,2}$/.test(compact) && compact.length % 4 === 0) {
      try {
        const raw = atob(compact);
        input = typeof TextDecoder === 'function'
          ? new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(raw, char => char.charCodeAt(0))) : raw;
      } catch (_) { fail('invalid_encoding'); }
    }
    if (/<\s*(?:!doctype|html|head|body|script)\b/i.test(input.slice(0, 2048))) fail('html_response');
    return input;
  }
  function parse(input) {
    const text = decode(input);
    const lines = text.split(/\r?\n/);
    if (lines.length > MAX_LINES) fail('too_many_lines');
    const domains = new Set();
    const stats = { accepted: 0, ignored: 0, duplicates: 0, unsupported: 0, invalid: 0 };
    const examples = [];
    const skip = (kind, line) => { stats[kind]++; if (examples.length < 5) examples.push({ kind, line: line.slice(0, 140) }); };
    for (const raw of lines) {
      let line = raw.trim();
      if (!line || line.startsWith('!') || /^\[[^\]]*\]$/.test(line)) { stats.ignored++; continue; }
      if (line.length > 4096 || line.startsWith('@@') || /[*?$#]/.test(line) || line.startsWith('/') || line.includes('\\')) { skip('unsupported', line); continue; }
      const original = line;
      line = line.replace(/^\|\|?/, '').replace(/\|$/, '').replace(/\^$/, '');
      if (/^https?:\/\//i.test(line)) {
        try {
          const url = new URL(line);
          if (url.username || url.password || url.port || (url.pathname && url.pathname !== '/') || url.search || url.hash) { skip('unsupported', original); continue; }
          line = url.hostname;
        } catch (_) { skip('invalid', original); continue; }
      } else {
        line = line.replace(/^\.+/, '').replace(/\/$/, '');
        if (/[/:|^]/.test(line)) { skip('unsupported', original); continue; }
      }
      try {
        if (!line.includes('.')) throw new Error();
        const domain = configuration.validateRules([line], { allowWildcards: false })[0];
        if (domains.has(domain)) stats.duplicates++;
        else domains.add(domain);
        if (domains.size > 100000) fail('too_many_lines');
      } catch (error) { if (error.code === 'too_many_lines') throw error; skip('invalid', original); }
    }
    if (!domains.size) fail('empty_list');
    stats.accepted = domains.size;
    return { domains: [...domains].sort(), stats, examples };
  }
  function normalize(list) { return configuration.validateRules(list || [], { allowWildcards: false }); }
  function diff(before, after) {
    const previous = new Set(normalize(before)); const next = new Set(normalize(after));
    let added = 0; let removed = 0; let unchanged = 0;
    const addedExamples = []; const removedExamples = [];
    for (const domain of next) {
      if (previous.has(domain)) unchanged++;
      else { added++; if (addedExamples.length < 5) addedExamples.push(domain); }
    }
    for (const domain of previous) if (!next.has(domain)) { removed++; if (removedExamples.length < 5) removedExamples.push(domain); }
    return { before: previous.size, after: next.size, added, removed, unchanged, addedExamples, removedExamples,
      largeDecrease: previous.size >= 3 && next.size < previous.size * 0.5 };
  }
  function capture(data) {
    return Object.fromEntries(KEYS.map(key => [key, own(data, key) ? { exists: true, value: clone(data[key]) } : { exists: false }]));
  }
  function same(expected, data) {
    return KEYS.every(key => own(data, key) === expected[key].exists && (!expected[key].exists || JSON.stringify(data[key]) === JSON.stringify(expected[key].value)));
  }
  function stage(data, candidate, kind = 'update') {
    const domains = normalize(candidate.domains);
    if (!domains.length) fail('empty_list');
    const url = candidate.url || '';
    if (url) { let parsed; try { parsed = new URL(url); } catch (_) { fail('invalid_url'); }
      if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password || url.length > 4096) fail('invalid_url'); }
    return { kind, domains, url, lastUpdate: candidate.lastUpdate || '', stats: candidate.stats || null, examples: candidate.examples || [],
      expected: capture(data), diff: diff(data.gfwDomains || [], domains) };
  }
  // Old releases had only the saved source. Pin that value before the first
  // source-only edit; an explicitly unknown source must stay unknown.
  function appliedUrl(data) {
    const value = own(data, 'gfwAppliedUrl') ? data.gfwAppliedUrl : data.gfwlistUrl;
    if (typeof value !== 'string' || value.length > 4096) return '';
    try {
      const url = new URL(value);
      if (/^https?:$/.test(url.protocol) && !url.username && !url.password) return value;
    } catch (_) {}
    return '';
  }
  function mutation(preview, data, now = Date.now()) {
    if (!same(preview.expected, data)) fail('config_changed');
    const domains = normalize(preview.domains);
    if (!domains.length) fail('empty_list');
    const before = normalize(data.gfwDomains || []);
    // Older versions could persist a partially typed source. Keep its valid
    // cache recoverable without turning that draft into a trusted URL.
    const previousUrl = appliedUrl(data);
    return { gfwDomains: domains, ruleCount: domains.length,
      lastUpdate: preview.kind === 'restore' ? preview.lastUpdate : new Date(now).toLocaleString(),
      gfwlistUrl: preview.url, gfwAppliedUrl: preview.url,
      gfwPrevious: before.length ? { version: 1, domains: before, url: previousUrl,
        lastUpdate: typeof data.lastUpdate === 'string' ? data.lastUpdate.slice(0, 200) : '', createdAt: now } : null };
  }
  // Estimate the replacement, not total usage + both copies. The existing
  // rollback list remains intact when a proposed update would exceed quota.
  async function preflight(chrome, items) {
    const storage = chrome.storage.local;
    if (!Array.isArray(items.gfwDomains) || !storage.getBytesInUse || !storage.QUOTA_BYTES) return;
    const size = keys => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Object.assign(new Error('storage_timeout'), { code: 'storage_timeout' })), 2000);
      try {
        storage.getBytesInUse(keys, count => {
          clearTimeout(timer);
          if (chrome.runtime.lastError || !Number.isSafeInteger(count) || count < 0) reject(Object.assign(new Error('storage_failed'), { code: 'storage_failed' }));
          else resolve(count);
        });
      } catch (error) { clearTimeout(timer); reject(error); }
    });
    const [total, replacing] = await Promise.all([size(null), size(Object.keys(items))]);
    const encoder = new TextEncoder();
    const incoming = Object.entries(items).reduce((sum, [key, value]) => sum + encoder.encode(key + JSON.stringify(value)).length, 0);
    const estimate = total - replacing + incoming + 4096;
    if (estimate + 1024 * 1024 <= storage.QUOTA_BYTES && incoming < 512 * 1024) return;
    // The PAC is derived data. Drop it in the same transaction as both lists,
    // never as a separate "make room" write that could outlive a failed save.
    const replaced = await size([...Object.keys(items), 'pacScriptData', 'pacCacheCompact']);
    if (total - replaced + incoming + 4096 > storage.QUOTA_BYTES) fail('storage_quota');
    return { pacScriptData: null, pacCacheCompact: true };
  }
  async function readResponse(response) {
    const header = response.headers && response.headers.get('content-length');
    if (header && /^\d+$/.test(header) && Number(header) > MAX_BYTES) fail('too_large');
    const type = response.headers && response.headers.get('content-type') || '';
    if (/text\/html|application\/xhtml/i.test(type)) fail('html_response');
    if (!response.body || typeof response.body.getReader !== 'function') {
      const text = await response.text(); bytes(text); return text;
    }
    const reader = response.body.getReader(); const decoder = new TextDecoder('utf-8', { fatal: true });
    let total = 0; let text = '';
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        total += part.value.byteLength;
        if (total > MAX_BYTES) fail('too_large');
        try { text += decoder.decode(part.value, { stream: true }); } catch (_) { fail('invalid_encoding'); }
      }
      try { text += decoder.decode(); } catch (_) { fail('invalid_encoding'); }
      return text;
    } catch (error) { try { await reader.cancel(); } catch (_) {} throw error; }
    finally { reader.releaseLock(); }
  }
  const api = { MAX_BYTES, MAX_LINES, KEYS, parse, diff, capture, same, stage, appliedUrl, mutation, preflight, readResponse };
  root.ProxySwitchSubscriptions = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
