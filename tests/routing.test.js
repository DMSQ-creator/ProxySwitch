'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const routing = require('../js/routing');
const server = { host: '127.0.0.1', port: 7897, scheme: 'HTTP' };
const config = { userRules: ['site.example', '*.proxy.example', 'cdn*.assets.example'], userWhitelist: ['direct.site.example'], gfwDomains: ['subscription.example'], tempRules: ['temp.example'] };
const prepared = routing.prepare(config);
function pacRoute(host, trial, now = Date.now()) {
  const context = vm.createContext({Date: {now: () => now}});
  vm.runInContext(routing.buildPac(server, prepared, trial), context);
  return context.FindProxyForURL('https://' + host + '/', host);
}
for (const [host,route,source] of [
  ['site.example','proxy','user'], ['sub.site.example','proxy','user'], ['direct.site.example','direct','whitelist'],
  ['proxy.example','proxy','user'], ['x.proxy.example','proxy','user'], ['cdn2.assets.example','proxy','user'],
  ['cdn.assets.example','proxy','user'], ['temp.example','proxy','temporary'], ['subscription.example','proxy','subscription'],
  ['challenges.cloudflare.com','direct','default'], ['other.example','direct','default'], ['constructor.example','direct','default'],
  ['10.20.30.40','direct','local'], ['172.16.2.3','direct','local'], ['192.168.4.5','direct','local'],
  ['printer.local','direct','local'], ['localhost','direct','local'], ['[::1]','direct','local'],
]) {
  test(`PAC and diagnostics agree: ${host}`,()=>{
    const result=routing.evaluate(host,prepared,{});
    assert.equal(result.route,route);assert.equal(result.source,source);
    assert.equal(pacRoute(host),route==='proxy'?'PROXY 127.0.0.1:7897; DIRECT':'DIRECT');
  });
}
test('trial is global to selected hostname suffix and enforces expiry inside PAC',()=>{
  const trial={hosts:['challenges.cloudflare.com'],direction:'proxy',expiresAt:2000};
  assert.match(pacRoute('challenges.cloudflare.com',trial,1999),/^PROXY/);
  assert.match(pacRoute('sub.challenges.cloudflare.com',trial,1999),/^PROXY/);
  assert.equal(pacRoute('cloudflare.com',trial,1999),'DIRECT');
  assert.equal(pacRoute('challenges.cloudflare.com',trial,2000),'DIRECT');
  assert.equal(routing.evaluate('challenges.cloudflare.com',prepared,{trial,now:2000}).route,'direct');
});
test('trial never overrides existing whitelist or private-network bypass',()=>{
  const trial={hosts:['site.example','10.20.30.40'],direction:'proxy',expiresAt:2000};
  assert.equal(pacRoute('direct.site.example',trial,1999),'DIRECT');
  assert.equal(pacRoute('10.20.30.40',trial,1999),'DIRECT');
});
test('direct trial overrides subscription and expiry restores it',()=>{
  const trial={hosts:['subscription.example'],direction:'direct',expiresAt:2000};
  assert.equal(pacRoute('subscription.example',trial,1999),'DIRECT');
  assert.match(pacRoute('subscription.example',trial,2000),/^PROXY/);
});
test('new explicit proxy rules take priority over a direct trial',()=>{
  const trial={hosts:['site.example','proxy.example'],direction:'direct',expiresAt:2000};
  assert.match(pacRoute('sub.site.example',trial,1999),/^PROXY/);
  assert.match(pacRoute('x.proxy.example',trial,1999),/^PROXY/);
});
test('manual conflict covers both parent and child scopes',()=>{
  assert.equal(routing.conflict('site.example',prepared,'proxy'),true);
  assert.equal(routing.conflict('a.direct.site.example',prepared,'proxy'),true);
  assert.equal(routing.conflict('assets.example',prepared,'direct'),true);
  assert.equal(routing.conflict('a.proxy.example',prepared,'direct'),true);
  assert.equal(routing.conflict('example',prepared,'direct'),true);
  assert.equal(routing.conflict('subscription.example',prepared,'direct'),false);
  assert.equal(routing.conflict('cloudflare.com',prepared,'proxy'),false);
});
test('actual modes are distinguished and no false PAC claim in system mode',()=>{
  for(const [mode,expected] of [['direct','direct'],['fixed_servers','proxy'],['system','system'],['other','unknown']])assert.equal(routing.evaluate('site.example',prepared,{mode}).route,expected);
});
test('trial domain input is strict and IDN-safe',()=>{
  for(const input of ['example.com/x','https://example.com','example.com:443','*.example.com','localhost','127.0.0.1','user@example.com','example.com?token=secret','example.com.'])assert.equal(routing.hostname(input),null,input);
  assert.equal(routing.hostname('CHALLENGES.cloudflare.com'),'challenges.cloudflare.com');
  assert.equal(routing.hostname('中文.com'),'xn--fiq228c.com');
});
test('malformed server cannot inject code into generated PAC',()=>{
  const context=vm.createContext({});
  vm.runInContext(routing.buildPac({host:'127.0.0.1";throw Error("bad");',port:7897,scheme:'HTTP'},prepared,null),context);
  assert.equal(context.FindProxyForURL('', 'site.example'),'PROXY 127.0.0.1:7897; DIRECT');
});
test('normalization does not broaden existing leading-dot rules',()=>{
  const rules=routing.prepare({userRules:[' .hidden.example ','*.中文.com'],userWhitelist:['direct.example']});
  assert.equal(routing.evaluate('hidden.example',rules).route,'direct');
  assert.equal(routing.evaluate('xn--fiq228c.com',rules).route,'proxy');
});

test('HTTPS proxy servers retain TLS transport in generated PAC',()=>{
  const context=vm.createContext({});
  vm.runInContext(routing.buildPac({host:'proxy.example',port:443,scheme:'HTTPS'},prepared,null),context);
  assert.equal(context.FindProxyForURL('https://site.example','site.example'),'HTTPS proxy.example:443; DIRECT');
});

test('public IPv6 is routable while loopback, link-local and private IPv6 bypass the proxy',()=>{
  const rules=routing.prepare({userRules:['*']});
  const context=vm.createContext({});
  vm.runInContext(routing.buildPac(server,rules,null),context);
  for(const host of ['2001:4860:4860::8888','[2606:4700:4700::1111]','2001:db8::1']){
    assert.equal(routing.localHost(host),false,host);
    assert.match(context.FindProxyForURL('',host),/^PROXY /,host);
  }
  for(const host of ['::1','[::1]','0:0:0:0:0:0:0:1','::','fc00::1','fd12:3456::1','fe80::1','febf::1','::ffff:192.168.1.2']){
    assert.equal(routing.localHost(host),true,host);
    assert.equal(context.FindProxyForURL('',host),'DIRECT',host);
  }
});

test('strict PAC fallback affects only proxy-selected hosts and preserves direct scopes and modes', () => {
  for (const scheme of ['HTTP', 'HTTPS', 'SOCKS4', 'SOCKS5']) {
    const context = vm.createContext({ Date: { now: () => 1000 } });
    vm.runInContext(routing.buildPac({ ...server, scheme }, prepared,
      { hosts: ['challenge.example'], direction: 'proxy', expiresAt: 2000 }, { proxyFallbackDirect: false }), context);
    for (const host of ['site.example', 'proxy.example', 'cdn2.assets.example', 'temp.example', 'subscription.example', 'challenge.example']) {
      assert.doesNotMatch(context.FindProxyForURL('wss://' + host + '/socket', host), /DIRECT/);
    }
    for (const host of ['direct.site.example', 'ordinary.example', '127.0.0.1', '10.1.1.1', 'printer.local', '[::1]']) {
      assert.equal(context.FindProxyForURL('https://' + host, host), 'DIRECT');
    }
    assert.equal(routing.evaluate('site.example', prepared, { mode: 'system', proxyFallbackDirect: false }).route, 'system');
    assert.equal(routing.evaluate('direct.site.example', prepared, { mode: 'fixed_servers', proxyFallbackDirect: false }).route, 'proxy');
  }
});

test('fallback defaults to the established DIRECT behavior and a direct trial stays direct', () => {
  for (const options of [undefined, {}, { proxyFallbackDirect: true }]) {
    const context = vm.createContext({});
    vm.runInContext(routing.buildPac(server, prepared, null, options), context);
    assert.equal(context.FindProxyForURL('', 'site.example'), 'PROXY 127.0.0.1:7897; DIRECT');
  }
  const context = vm.createContext({ Date: { now: () => 1 } });
  vm.runInContext(routing.buildPac(server, prepared,
    { hosts: ['subscription.example'], direction: 'direct', expiresAt: 2 }, { proxyFallbackDirect: false }), context);
  assert.equal(context.FindProxyForURL('', 'subscription.example'), 'DIRECT');
});

test('conflict details identify the actual opposing exact, parent and child suffix rule', () => {
  const rules = routing.prepare({ userWhitelist: ['example.com', 'api.example.com', 'cdn.api.example.com', 'otherexample.com'],
    userRules: ['service.com', 'child.service.com'] });
  assert.deepEqual(routing.findConflicts('api.example.com', rules, 'proxy'), [
    { rule: 'api.example.com', source: 'whitelist', relation: 'exact' },
    { rule: 'example.com', source: 'whitelist', relation: 'parent' },
    { rule: 'cdn.api.example.com', source: 'whitelist', relation: 'child' },
  ]);
  assert.deepEqual(routing.findConflicts('service.com', rules, 'direct'), [
    { rule: 'service.com', source: 'user', relation: 'exact' },
    { rule: 'child.service.com', source: 'user', relation: 'child' },
  ]);
  assert.deepEqual(routing.findConflicts('example.net', rules, 'proxy'), []);
});

test('conflict details prove glob overlaps in both directions, including synthetic-dot matches', () => {
  for (const [pattern, domain, expected] of [
    ['*.example.com', 'example.com', true], ['*.example.com', 'api.example.com', true],
    ['cdn*.assets.example', 'assets.example', true], ['cdn*.assets.example', 'other.assets.example', true],
    ['cdn*.assets.example', 'notassets.example', false], ['*.foo.example', 'bar.example', false],
    ['a.*.example', 'b.example', true], ['a.*.example', 'unrelated.test', false],
    ['?*foo.example', 'foo.example', true], ['.cdn*.example', 'example', true],
    ['*.中文.com', 'xn--fiq228c.com', true], ['*.example', 'printer.local', false],
  ]) {
    const rules = routing.prepare({ userRules: [pattern], userWhitelist: [domain] });
    const normalized = rules.wildcard[0];
    assert.deepEqual(routing.findConflicts(domain, rules, 'direct'), expected ?
      [{ rule: normalized, source: 'user', relation: 'overlap' }] : [], pattern + ' vs ' + domain);
    assert.deepEqual(routing.findConflicts(pattern, rules, 'proxy'), expected ?
      [{ rule: domain, source: 'whitelist', relation: 'overlap' }] : [], 'proposed ' + pattern);
  }
});

test('conflict explanations do not invent matches for inactive dot rules or malformed input', () => {
  const rules = routing.prepare({ userRules: ['.example.com'], userWhitelist: ['.example.com'] });
  for (const direction of ['proxy', 'direct']) {
    assert.deepEqual(routing.findConflicts('example.com', rules, direction), []);
    assert.deepEqual(routing.findConflicts('.example.com', rules, direction), []);
    assert.deepEqual(routing.findConflicts('https://example.com', rules, direction), []);
  }
  assert.deepEqual(routing.findConflicts('example.com', rules, 'invalid'), []);
  const local = routing.prepare({ userRules: ['printer.local', '*.local'], userWhitelist: ['printer.local', 'local'] });
  assert.deepEqual(routing.findConflicts('printer.local', local, 'proxy'), []);
  assert.deepEqual(routing.findConflicts('printer.local', local, 'direct'), []);
  assert.deepEqual(routing.findConflicts('*.local', local, 'proxy'), []);
});

test('conflict detail limits bound payloads and prioritize a late-list actual ancestor match', () => {
  const directRules = Array.from({ length: 10000 }, (_, index) => 'child' + index + '.example.com');
  directRules.push('example.com');
  const rules = routing.prepare({ userWhitelist: directRules });
  const conflicts = routing.findConflicts('api.example.com', rules, 'proxy', { limit: 3 });
  assert.deepEqual(conflicts, [{ rule: 'example.com', source: 'whitelist', relation: 'parent' }]);
  assert.equal(routing.findConflicts('example.com', rules, 'proxy', { limit: 3 }).length, 3);
  assert.equal(routing.findConflicts('example.com', rules, 'proxy').length, 20);
  assert.deepEqual(routing.findConflicts('example.com', rules, 'proxy', { limit: 0 }), []);
  assert.equal(routing.findConflicts('example.com', rules, 'proxy', { limit: 1000 }).length, 100);
});

test('wildcard descriptions stop when the requested sample is full, without weakening conflict guards', () => {
  const rules = routing.prepare({ userRules: ['*.example.com', 'a*.example.com', 'b*.example.com', 'c*.example.com'] });
  const limited = routing.findConflicts('example.com', rules, 'direct', { limit: 2 });
  assert.deepEqual(limited.map(item => item.rule), ['*.example.com', 'a*.example.com']);
  assert.equal(routing.conflict('example.com', rules, 'direct'), true);
});
