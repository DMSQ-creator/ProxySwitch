'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const query = require('../js/rule-query');
const routing = require('../js/routing');
const own = mode => ({ value: { mode }, levelOfControl: 'controlled_by_this_extension' });
const config = { userRules: ['site.example', '*.site.example'], userWhitelist: ['api.site.example'],
  tempRules: ['site.example'], gfwDomains: ['site.example'], activeServerId: 'one',
  serverList: [{ id: 'one', scheme: 'SOCKS5', host: '127.0.0.1', port: 1080 }] };

test('arbitrary domain input normalizes IDN and URL hosts without accepting rules or credentials', () => {
  assert.equal(query.hostname('wss://API.Site.Example:443/socket?secret=not-retained'), 'api.site.example');
  assert.equal(query.hostname('例子.测试'), 'xn--fsqu00a.xn--0zwm56d');
  assert.equal(query.hostname('localhost'), 'localhost');
  assert.equal(query.hostname('[::1]'), '[::1]');
  for (const value of ['', '*.site.example', 'a b.example', 'https://name:pass@site.example', 'file:///tmp/a', 'https://site.example.', 'https://-a.example', 'https://a..example']) {
    assert.throws(() => query.hostname(value), undefined, value);
  }
});
test('rule explanation preserves PAC precedence and identifies lower-priority matches', () => {
  const result = query.inspect('api.site.example', config, own('pac_script'), routing);
  assert.deepEqual(result.current, { route: 'direct', source: 'whitelist', rule: 'api.site.example' });
  assert.equal(result.endpoint, null);
  assert.deepEqual(result.matches.map(item => item.source), ['whitelist', 'user', 'user', 'temporary', 'subscription', 'default']);
  assert.equal(result.matches.filter(item => item.winner).length, 1);
  assert.equal(result.matches[0].winner, true);
  const proxy = query.inspect('other.site.example', config, own('pac_script'), routing);
  assert.equal(proxy.current.rule, '*.site.example');
  assert.equal(proxy.endpoint.port, 1080);
});
test('non-Auto and externally controlled settings cannot be mistaken for applied automatic rules', () => {
  const direct = query.inspect('site.example', config, own('direct'), routing);
  assert.equal(direct.current.route, 'direct'); assert.equal(direct.automatic.route, 'proxy'); assert.equal(direct.endpoint, null);
  const external = query.inspect('site.example', config, { value: { mode: 'fixed_servers' }, levelOfControl: 'controlled_by_other_extensions' }, routing);
  assert.equal(external.own, false); assert.equal(external.endpoint, null); assert.equal(external.automatic.source, 'user');
});
test('rule queries handle local priority and expired trial without visiting the domain', () => {
  const local = query.inspect('localhost', { ...config, userRules: ['localhost'] }, own('pac_script'), routing);
  assert.equal(local.matches[0].source, 'local'); assert.equal(local.matches[0].winner, true);
  const trialConfig = { diagnosticTrial: { hosts: ['trial.example'], direction: 'proxy', expiresAt: 500 } };
  assert.equal(query.inspect('trial.example', trialConfig, own('pac_script'), routing, 499).current.source, 'trial');
  assert.equal(query.inspect('trial.example', trialConfig, own('pac_script'), routing, 500).current.source, 'default');
});
test('Chromium implicit bypass is distinguished from PAC rules and ordinary private LAN ranges', () => {
  for (const host of ['localhost', 'test.localhost', '127.0.0.2', '169.254.10.20', '[::1]', '[fe80::42]']) {
    const result = query.inspect(host, config, own('fixed_servers'), routing);
    assert.equal(result.browserBypass, true, host); assert.equal(result.current.route, 'direct'); assert.equal(result.endpoint, null);
  }
  const lan = query.inspect('192.168.1.20', config, own('fixed_servers'), routing);
  assert.equal(lan.browserBypass, false); assert.equal(lan.current.route, 'proxy');
  for (const host of ['127.example.com', '169.254.example.com']) {
    const domain = query.inspect(host, config, own('fixed_servers'), routing);
    assert.equal(domain.browserBypass, false, 'numeric DNS labels are not IP literals'); assert.equal(domain.current.route, 'proxy');
  }
  const external = query.inspect('localhost', config, { value: { mode: 'fixed_servers' }, levelOfControl: 'controlled_by_other_extensions' }, routing);
  assert.equal(external.browserBypass, false, 'foreign manual bypass exceptions are not assumed');
});

test('Chrome settings inconsistent with the configured PAC or fixed endpoint are not presented as a known route', () => {
  const settings = own('pac_script');
  settings.value.pacScript = { data: 'function FindProxyForURL(){return "DIRECT";}' };
  for (const current of [settings, { ...own('fixed_servers'), value: { mode: 'fixed_servers', rules: { singleProxy: { scheme: 'socks5', host: 'other.example', port: 8030 } } } }]) {
    const result = query.inspect('site.example', config, current, routing);
    assert.equal(result.current.route, 'unknown'); assert.equal(result.automatic.route, 'proxy');
    assert.equal(result.endpoint, null); assert.equal(result.unconfirmed, true);
  }
  settings.value.pacScript.data = routing.buildPac(config.serverList[0], routing.prepare(config));
  assert.equal(query.inspect('site.example', config, settings, routing).current.route, 'proxy');
  settings.value.pacScript.mandatory = true;
  assert.equal(query.inspect('site.example', config, settings, routing).current.route, 'unknown');
});
