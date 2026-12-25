// On-demand rule explanation. Input and results remain in this settings tab.
(function (root) {
  'use strict';
  function hostname(value) {
    const raw = typeof value === 'string' ? value.trim() : '';
    if (!raw || raw.length > 2048 || /[\s*\\]/.test(raw)) throw new Error('invalid_query');
    const url = new URL(raw.includes('://') ? raw : 'https://' + raw);
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol) || url.username || url.password ||
        !url.hostname || url.hostname.length > 253 || url.hostname.endsWith('.')) throw new Error('invalid_query');
    const host = url.hostname.toLowerCase();
    if (!/^\[[0-9a-f:]+\]$/.test(host) && !host.split('.').every(label =>
      label.length <= 63 && /^[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?$/.test(label))) throw new Error('invalid_query');
    return host;
  }
  function inspect(value, config, settings, routing, now = Date.now()) {
    const host = hostname(value);
    const mode = settings && settings.value && settings.value.mode || 'unknown';
    const own = settings && settings.levelOfControl === 'controlled_by_this_extension';
    const prepared = routing.prepare(config);
    const result = routing.explain(host, prepared, { mode, trial: config.diagnosticTrial, now });
    // Chromium bypasses loopback/link-local literals before PAC/manual proxy
    // resolution. Private LAN ranges in Global mode do not share this bypass.
    const bare = host.replace(/^\[|\]$/g, '');
    const implicit = host === 'localhost' || host.endsWith('.localhost') || bare === '::1' ||
      /^127\.\d+\.\d+\.\d+$/.test(host) || /^169\.254\.\d+\.\d+$/.test(host) || /^fe[89ab][0-9a-f]:/.test(bare) ||
      host === 'loopback' && root.navigator && /Win/i.test(root.navigator.platform || '');
    const browserBypass = !!(own && ['pac_script', 'fixed_servers'].includes(mode) && implicit);
    if (browserBypass) result.current = { route: 'direct', source: 'browser', rule: '' };
    const server = (config.serverList || []).find(item => item.id === config.activeServerId) || (config.serverList || [])[0];
    const actual = settings?.value;
    let unconfirmed = own && ['pac_script', 'fixed_servers'].includes(mode) &&
      ['failed', 'pending', 'external'].includes(config.proxyRuntimeStatus?.applyState);
    if (own && mode === 'pac_script' && (actual.pacScript || config.proxyRuntimeStatus)) {
      const expected = routing.buildPac(server, prepared, config.diagnosticTrial, config);
      unconfirmed ||= !expected || actual.pacScript?.data !== expected || (actual.pacScript?.mandatory === true) !== (config.proxyFallbackDirect === false);
    }
    if (own && mode === 'fixed_servers' && (actual.rules || config.proxyRuntimeStatus)) {
      const rules = actual.rules, endpoint = rules?.singleProxy;
      unconfirmed ||= !server || !endpoint || endpoint.host !== server.host || endpoint.port !== server.port ||
        endpoint.scheme !== server.scheme.toLowerCase() || !!(rules.bypassList?.length || rules.proxyForHttp || rules.proxyForHttps || rules.fallbackProxy);
    }
    if (unconfirmed && !browserBypass) result.current = { route: 'unknown', source: 'mode', rule: '' };
    return { host, mode, own, unconfirmed, browserBypass, ...result,
      endpoint: own && result.current.route === 'proxy' && server ?
        { scheme: server.scheme, host: server.host, port: server.port } : null };
  }
  function mount({ document, chrome, getConfiguration, t }) {
    const panel = document.getElementById('ruleQuery');
    if (!panel) return;
    const input = document.getElementById('ruleQueryInput');
    const button = document.getElementById('ruleQueryBtn');
    const output = document.getElementById('ruleQueryResult');
    let sequence = 0;
    let disposed = false;
    let queried = false;
    const node = (tag, className, text) => {
      const item = document.createElement(tag); item.className = className || '';
      if (text !== undefined) item.textContent = text;
      return item;
    };
    const format = (key, values) => Object.entries(values || {}).reduce((text, [name, value]) => text.replace('%' + name + '%', value), t(key));
    const sourceKey = source => ({ mode: 'querySourceMode', local: 'querySourceLocal', whitelist: 'selUserWhitelist',
      user: 'selUserRules', trial: 'querySourceTrial', temporary: 'selTempRules', subscription: 'menuGfw', default: 'querySourceDefault' })[source];
    const routeLabel = route => t(({ proxy: 'queryProxy', direct: 'queryDirect', system: 'querySystem', unknown: 'msgUnknownRoute' })[route] || 'msgUnknownRoute');
    const modeLabel = mode => t(({ pac_script: 'popModeAuto', fixed_servers: 'popModeGlobal', direct: 'popModeDirect', system: 'popModeSystem' })[mode] || 'msgUnknownRoute');
    function settings() {
      return new Promise((resolve, reject) => {
        let done = false;
        const timer = setTimeout(() => { if (!done) { done = true; reject(new Error('settings_unavailable')); } }, 3000);
        try { chrome.proxy.settings.get({}, value => {
          if (done) return; done = true; clearTimeout(timer);
          if (chrome.runtime.lastError) reject(new Error('settings_unavailable')); else resolve(value);
        }); } catch (error) { if (!done) { done = true; clearTimeout(timer); reject(error); } }
      });
    }
    function render(result) {
      output.replaceChildren();
      output.hidden = false;
      output.appendChild(node('strong', 'rule-query-host', result.host));
      output.appendChild(node('p', 'help-text', format('queryCurrentMode', { MODE: modeLabel(result.mode) })));
      if (result.unconfirmed) output.appendChild(node('p', 'rule-query-notice', t('applyUnconfirmed')));
      if (!result.own) output.appendChild(node('p', 'rule-query-notice', t('queryExternal')));
      const prediction = result.own ? result.current : result.automatic;
      output.appendChild(node('p', 'rule-query-route ' + prediction.route,
        format(result.own ? 'queryCurrentRoute' : 'queryAutomaticRoute', { ROUTE: routeLabel(prediction.route) })));
      if (result.browserBypass) output.appendChild(node('p', 'help-text', t('queryBrowserBypass')));
      if (result.endpoint) output.appendChild(node('p', 'help-text',
        format('queryEndpoint', { ADDRESS: result.endpoint.scheme + '://' + result.endpoint.host + ':' + result.endpoint.port })));
      if (result.unconfirmed || result.mode !== 'pac_script' || !result.own || result.browserBypass) output.appendChild(node('p', 'help-text', t('queryAutomaticChain')));
      const chain = node('ol', 'rule-query-chain');
      for (const match of result.matches) {
        const row = node('li', match.winner ? 'rule-query-winner' : 'rule-query-shadowed');
        row.appendChild(node('span', 'rule-query-source', t(sourceKey(match.source))));
        if (match.rule) row.appendChild(node('code', '', match.rule));
        row.appendChild(node('span', 'rule-query-state', t(match.winner ? 'queryWinner' : 'queryLowerPriority')));
        const type = ({ whitelist: 'userWhitelist', user: 'userRules', temporary: 'tempRules' })[match.source];
        if (type && match.rule) {
          const link = node('a', '', t('queryViewRule'));
          link.href = 'options.html?ruleType=' + encodeURIComponent(type) + '&rule=' + encodeURIComponent(match.rule) + '#rules';
          link.target = '_blank'; link.rel = 'noopener'; row.appendChild(link);
        }
        chain.appendChild(row);
      }
      output.appendChild(chain);
      output.appendChild(node('p', 'help-text', t('queryDisclaimer')));
    }
    async function run() {
      const raw = input.value;
      const token = ++sequence;
      try { hostname(raw); } catch (_) { button.disabled = false; output.hidden = false; output.textContent = t('queryInvalid'); input.focus(); return; }
      queried = true; button.disabled = true;
      output.hidden = false; output.textContent = t('queryWorking');
      try {
        const [config, setting] = await Promise.all([getConfiguration(), settings()]);
        if (!config) throw new Error('configuration_unavailable');
        if (!disposed && token === sequence) render(inspect(raw, config, setting, root.ProxySwitchRouting));
      } catch (_) { if (!disposed && token === sequence) output.textContent = t('queryUnavailable'); }
      finally { if (!disposed && token === sequence) button.disabled = false; }
    }
    button.addEventListener('click', run);
    input.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); run(); } });
    input.addEventListener('input', () => {
      if (!queried) return;
      sequence++; button.disabled = false; output.hidden = true;
    });
    try { chrome.storage.onChanged.addListener((changes, area) => {
      if (!disposed && queried && area === 'local' && Object.keys(changes).some(key =>
        ['userRules', 'userWhitelist', 'tempRules', 'gfwDomains', 'activeServerId', 'serverList', 'diagnosticTrial', 'proxyRuntimeStatus'].includes(key))) {
        sequence++; button.disabled = false; output.hidden = false; output.textContent = t('queryChanged');
      }
    }); } catch (_) {}
    if (document.defaultView) document.defaultView.addEventListener('pagehide', () => { disposed = true; sequence++; });
  }
  const api = { hostname, inspect, mount };
  root.ProxySwitchRuleQuery = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
