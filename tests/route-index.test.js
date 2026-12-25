'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const routing = require('../js/routing');

function check(rules, value, direction, expected) {
  assert.deepEqual(routing.findConflicts(value, rules, direction), expected, value);
  assert.equal(routing.conflict(value, rules, direction), !!expected.length, value);
  assert.deepEqual(routing.findConflicts(value, rules, direction, { limit: 1 }), expected.slice(0, 1));
}

test('the 4501st whitelist entry is a child, not a budget miss', () => {
  const other = Array.from({ length: 4500 }, (_, i) => `n${i}.notlast.test`);
  const rules = routing.prepare({ userWhitelist: [...other, 'x.last.test'], userRules: [...other, 'y.last.test'] });
  check(rules, ' LAST.TEST ', 'proxy', [{ rule: 'x.last.test', source: 'whitelist', relation: 'child' }]);
  check(rules, 'last.test', 'direct', [{ rule: 'y.last.test', source: 'user', relation: 'child' }]);
  check(rules, '*.last.test', 'proxy', [{ rule: 'x.last.test', source: 'whitelist', relation: 'overlap' }]);
  check(rules, 'ast.test', 'proxy', []);
  assert.deepEqual(routing.findConflicts('last.test', rules, 'proxy', { limit: 0 }), []);
  assert.equal(routing.conflict('last.test', rules, 'proxy'), true);
});

test('irrelevant wildcard candidates cannot exhaust a shared search budget', () => {
  const patterns = Array.from({ length: 4500 }, (_, i) => `*other${i}.test`);
  const domains = Array.from({ length: 4500 }, (_, i) => `other${i}.test`);
  const rules = routing.prepare({ userRules: [...patterns, 'cdn*last.test'], userWhitelist: [...domains, 'last.test'] });
  check(rules, 'last.test', 'direct', [{ rule: 'cdn*last.test', source: 'user', relation: 'overlap' }]);
  check(rules, 'cdn*last.test', 'proxy', [{ rule: 'last.test', source: 'whitelist', relation: 'overlap' }]);
});

test('details prioritize exact and nearest ancestors, then retain input order across buckets', () => {
  const rules = routing.prepare({ userRules: ['z.d.test', '*.z.d.test', 'test', 'a.d.test', 'a*', 'd.test', '*.test', '*.d.test'],
    userWhitelist: ['z.d.test', 'test', 'a.d.test', 'd.test'] });
  const names = ['d.test', 'test', 'z.d.test', 'a.d.test', '*.z.d.test', 'a*', '*.test', '*.d.test'];
  const relations = ['exact', 'parent', 'child', 'child', 'overlap', 'overlap', 'overlap', 'overlap'];
  check(rules, 'd.test', 'direct', names.map((rule, i) => ({ rule, source: 'user', relation: relations[i] })));
  check(rules, '*.d.test', 'proxy', ['z.d.test', 'test', 'a.d.test', 'd.test'].map(rule =>
    ({ rule, source: 'whitelist', relation: 'overlap' })));
});

test('both guards exclude inert rules, malformed candidates, local scopes and nonmanual sources', () => {
  const inert = ['.hidden.test', 'printer.local', 'local'];
  const rules = routing.prepare({ userRules: [...inert, '*.local'], userWhitelist: inert,
    gfwDomains: ['feed.test'], tempRules: ['temp.test'] });
  for (const direction of ['proxy', 'direct']) {
    for (const value of [...inert, 'hidden.test', 'https://hidden.test', 'feed.test', 'temp.test', 'test', '']) {
      check(rules, value, direction, []);
    }
  }
  check(rules, '*.local', 'proxy', []);
  check(rules, '*.local', 'direct', []);
  check(rules, 'hidden.test', 'invalid', []);
});

test('overlap requires a real hostname, including label and synthetic dot boundaries', () => {
  for (const [pattern, domain, expected] of [
    ['..*.example', 'example', false], ['.cdn*.example', 'example', true],
    ['*.a..example', 'example', false], ['*?a.example', 'a.example', true],
    ['a'.repeat(64) + '*.example', 'example', false],
    ['a'.repeat(63) + '*.example', 'other.example', true],
    ['*' + 'x'.repeat(60) + '.' + 'y'.repeat(60) + '.example', 'example', true],
    // 10.0.0.1 is local, but 10.0.0.x.0.0.1 is a valid child in both scopes.
    ['*.10.0.0.1', '1', true], ['10.0.0.*', '0.0.1', true], ['*foo.test', 'notfoo.test', true],
    ['*.foo.test', 'notfoo.test', false], ['a*.example', 'a'.repeat(63) + '.example', true],
  ]) {
    const rules = routing.prepare({ userRules: [pattern], userWhitelist: [domain] });
    check(rules, domain, 'direct', expected ? [{ rule: pattern, source: 'user', relation: 'overlap' }] : []);
    check(rules, pattern, 'proxy', expected ? [{ rule: domain, source: 'whitelist', relation: 'overlap' }] : []);
  }
});

test('a more specific lower tier cannot mask a parent in a higher tier', () => {
  const rules = routing.prepare({ userWhitelist: ['direct.test'],
    userRules: ['api.direct.test', 'user.test', 'api.user.test'], tempRules: ['temp.test', 'x.api.user.test'],
    gfwDomains: ['x.temp.test', 'x.api.user.test', 'x.api.direct.test'] });
  const trial = { hosts: ['test'], direction: 'direct', expiresAt: 2000 };
  for (const [host, now, source, rule] of [
    ['x.api.direct.test', 1000, 'whitelist', 'direct.test'],
    ['x.api.user.test', 1000, 'user', 'api.user.test'],
    ['x.temp.test', 1000, 'trial', 'test'],
    ['x.temp.test', 2000, 'temporary', 'temp.test'],
  ]) {
    const result = routing.evaluate(host, rules, { trial, now });
    assert.equal(result.source, source);
    assert.equal(result.rule, rule);
  }
});

test('PAC and diagnostics use ordered wildcard matches without dynamic compilation', () => {
  const rules = routing.prepare({ userRules: ['.hidden.test', '?.only.test', 'a*b?.test', '*.x.test', 'a.x.test',
    '.*.dots.test', '*+literal.test', '*.constructor', '*.中文.com', 'a*'], userWhitelist: ['direct.x.test'] });
  const pac = routing.buildPac({ host: '127.0.0.1', port: 7897 }, rules);
  assert.doesNotMatch(pac, /=>|\b(?:const|let|WeakMap|Set|Map|RegExp|Function|eval)\b|\.includes\(|\.endsWith\(/);
  const context = vm.createContext({ RegExp: undefined }, { codeGeneration: { strings: false, wasm: false } });
  vm.runInContext(pac, context);
  for (const [host, source, rule] of [
    ['hidden.test', 'default', ''], ['x.hidden.test', 'default', ''], ['x.only.test', 'default', ''],
    ['a.x.test', 'user', '*.x.test'], ['a.b1.test', 'user', 'a*b?.test'], ['ab.test', 'user', 'a*'],
    ['direct.x.test', 'whitelist', 'direct.x.test'], ['x.dots.test', 'user', '.*.dots.test'],
    ['x+literal.test', 'user', '*+literal.test'], ['x.constructor', 'user', '*.constructor'],
    ['xn--fiq228c.com', 'user', '*.xn--fiq228c.com'], ['printer.local', 'local', ''],
  ]) {
    const result = routing.evaluate(host, rules);
    assert.equal(result.source, source, host);
    assert.equal(result.rule, rule, host);
    assert.equal(routing.explain(host, rules).matches.find(match => match.winner).rule, rule, host);
    for (let i = 0; i < 3; i++) {
      assert.equal(context.FindProxyForURL('', host), source === 'user' ? 'SOCKS5 127.0.0.1:7897; DIRECT' : 'DIRECT', host);
    }
  }
});

test('indexes are private, per snapshot and recoverable after a JSON round trip', () => {
  const rules = routing.prepare({ userWhitelist: new Set(['a.site.test']), userRules: ['*.site.test'],
    gfwDomains: (function* () { for (let i = 0; i < 100000; i++) yield `s${i}.feed.test`; })() });
  assert.deepEqual(Object.keys(rules), ['user', 'wildcard', 'whitelist', 'subscription', 'temporary']);
  const copy = JSON.parse(JSON.stringify(rules));
  assert.equal(routing.evaluate('s99999.feed.test', copy).source, 'subscription');
  assert.equal(routing.evaluate('site.test', copy).rule, '*.site.test');
  check(copy, 'site.test', 'proxy', [{ rule: 'a.site.test', source: 'whitelist', relation: 'child' }]);
  check(copy, 'feed.test', 'direct', []);
  check(routing.prepare({}), 'site.test', 'proxy', []);
});
