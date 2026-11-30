// User-authored rule notes only. This module does not observe browsing or affect PAC routing.
(function (root) {
  'use strict';
  const configuration = root.ProxySwitchConfiguration || (typeof require === 'function' ? require('./configuration.js') : null);
  const TYPES = ['userRules', 'userWhitelist', 'tempRules'];
  const empty = () => ({ version: 1, entries: [] });
  const fail = code => { throw Object.assign(new Error(code), { code }); };
  const validate = (value, options) => configuration.validateRuleAnnotations(value === undefined ? empty() : value, options);
  function normalized(type, rule) {
    if (!TYPES.includes(type)) fail('invalid_annotations');
    return configuration.validateRules([rule], { allowWildcards: type !== 'userWhitelist' })[0];
  }
  const key = (type, rule) => type + ':' + normalized(type, rule);
  function get(value, type, rule) {
    const wanted = key(type, rule);
    const found = validate(value).entries.find(entry => key(entry.type, entry.rule) === wanted);
    return found ? { note: found.note, group: found.group } : { note: '', group: '' };
  }
  function set(value, type, rule, annotation) {
    rule = normalized(type, rule);
    const entries = validate(value).entries.filter(entry => !(entry.type === type && entry.rule === rule));
    if (!annotation || typeof annotation !== 'object') fail('invalid_annotations');
    entries.push(...validate({ version: 1, entries: [{ type, rule, note: annotation.note, group: annotation.group }] }).entries);
    return validate({ version: 1, entries });
  }
  function rename(value, type, oldRule, newRule) {
    oldRule = normalized(type, oldRule); newRule = normalized(type, newRule);
    const clean = validate(value);
    if (oldRule === newRule) return clean;
    const source = clean.entries.find(entry => entry.type === type && entry.rule === oldRule);
    if (!source) return clean;
    const target = clean.entries.find(entry => entry.type === type && entry.rule === newRule);
    if (target && (target.note !== source.note || target.group !== source.group)) fail('annotation_conflict');
    return validate({ version: 1, entries: clean.entries.filter(entry => !(entry.type === type &&
      (entry.rule === oldRule || entry.rule === newRule))).concat({ ...source, rule: newRule }) });
  }
  function visible(value, config = {}, options = {}) {
    const active = new Map(TYPES.map(type => [type, new Set(configuration.validateRules(config[type] || [],
      { allowWildcards: type !== 'userWhitelist' }))]));
    return { version: 1, entries: validate(value, options).entries.filter(entry => active.get(entry.type).has(entry.rule)) };
  }
  const groups = (value, config) => [...new Set(visible(value, config).entries.map(entry => entry.group).filter(Boolean))]
    .sort((left, right) => left.localeCompare(right));
  const api = { TYPES, empty, validate, key, get, set, rename, visible, groups,
    exportPermanent: configuration.exportPermanentAnnotations, mergePermanent: configuration.mergePermanentAnnotations,
    LIMITS: configuration.ANNOTATION_LIMITS };
  root.ProxySwitchRuleAnnotations = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
