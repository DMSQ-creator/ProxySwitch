'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const subscriptions = require('../js/subscriptions.js');
const rules = require('../js/configuration.js');

test('domain subscriptions normalize supported forms, deduplicate and count skipped syntax', () => {
  const parsed = subscriptions.parse('[AutoProxy 0.2.9]\n! comment\n||EXAMPLE.com^\nexample.com\n|https://other.example/|\n.third.example\n@@||direct.example\n/path/\n||*.wild.example\nurl.example/path\n||option.example$script\nnot-a-domain');
  assert.deepEqual(parsed.domains, ['example.com', 'other.example', 'third.example']);
  assert.deepEqual(parsed.stats, { accepted: 3, ignored: 2, duplicates: 1, unsupported: 5, invalid: 1 });
  assert.equal(parsed.examples.length, 5);
});

test('UTF-8 base64 input preserves internationalized domains', () => {
  const parsed = subscriptions.parse(Buffer.from('||例子.中国\n||example.com').toString('base64'));
  assert.deepEqual(parsed.domains, ['example.com', 'xn--fsqu00a.xn--fiqs8s']);
});

test('HTML, empty or unsupported-only responses cannot replace a valid list', () => {
  for (const [source, code] of [['<!DOCTYPE html><html>login', 'html_response'], ['', 'empty_list'], ['@@||direct.example\n/path/', 'empty_list'], ['a'.repeat(subscriptions.MAX_BYTES + 1), 'too_large']]) {
    assert.throws(() => subscriptions.parse(source), error => error.code === code);
  }
});

test('path rules and URL credentials are never silently widened to full-domain rules', () => {
  const parsed = subscriptions.parse('good.example\n|https://path.example/specific\nhttps://user:pass@secret.example/\nhttp://port.example:1234/\n||limited.example/path^\n||query.example?a=1');
  assert.deepEqual(parsed.domains, ['good.example']);
  assert.equal(parsed.stats.unsupported, 5);
});

test('diff counts set membership and bounds examples; a large decrease is explicit', () => {
  const before = Array.from({ length: 30 }, (_, index) => `before${index}.example`);
  const after = ['before0.example', 'added.example', 'added.example'];
  const diff = subscriptions.diff(before, after);
  assert.equal(diff.added, 1); assert.equal(diff.removed, 29); assert.equal(diff.unchanged, 1);
  assert.equal(diff.after, 2); assert.equal(diff.removedExamples.length, 5); assert.equal(diff.largeDecrease, true);
  assert.equal(subscriptions.diff(['a.example'], ['b.example']).largeDecrease, false);
});

test('preview is in memory and commit atomically carries previous list with full CAS dependencies', () => {
  const data = { gfwDomains: ['old.example'], ruleCount: 1, gfwlistUrl: 'https://old.example/list', lastUpdate: 'yesterday' };
  const preview = subscriptions.stage(data, { domains: ['new.example'], url: 'https://new.example/list' });
  assert.deepEqual(data.gfwDomains, ['old.example']);
  const write = subscriptions.mutation(preview, data, 12345);
  assert.deepEqual(write.gfwDomains, ['new.example']);
  assert.deepEqual(write.gfwPrevious, { version: 1, domains: ['old.example'], url: 'https://old.example/list', lastUpdate: 'yesterday', createdAt: 12345 });
  assert.deepEqual(Object.keys(preview.expected), subscriptions.KEYS);
  assert.deepEqual(rules.validateGfwPrevious(write.gfwPrevious), write.gfwPrevious);
});

test('a preview rejects a change to any dependency, including restore snapshot and URL', () => {
  const data = { gfwDomains: ['old.example'], ruleCount: 1, gfwlistUrl: '', lastUpdate: '' };
  const preview = subscriptions.stage(data, { domains: ['new.example'], url: '' });
  for (const key of subscriptions.KEYS) {
    const changed = { ...data, [key]: key === 'gfwDomains' ? ['other.example'] : key === 'gfwPrevious' ? null : key === 'ruleCount' ? 2 : 'changed' };
    assert.throws(() => subscriptions.mutation(preview, changed), error => error.code === 'config_changed');
  }
});

test('restore stages previous metadata and swaps one local snapshot without broad config rollback', () => {
  const data = { gfwDomains: ['current.example'], ruleCount: 1, gfwlistUrl: 'https://current.example/list', lastUpdate: 'today', userRules: ['user.example'],
    gfwPrevious: { version: 1, domains: ['previous.example'], url: 'https://previous.example/list', lastUpdate: 'yesterday', createdAt: 123 } };
  const previous = data.gfwPrevious;
  const preview = subscriptions.stage(data, { domains: previous.domains, url: previous.url, lastUpdate: previous.lastUpdate }, 'restore');
  const write = subscriptions.mutation(preview, data, 456);
  assert.equal(write.lastUpdate, 'yesterday'); assert.equal(write.gfwlistUrl, previous.url);
  assert.deepEqual(write.gfwPrevious.domains, ['current.example']); assert.equal(write.userRules, undefined);
});

test('first valid update has no fabricated previous snapshot', () => {
  const preview = subscriptions.stage({}, { domains: ['new.example'], url: '' });
  assert.equal(subscriptions.mutation(preview, {}, 100).gfwPrevious, null);
});

test('legacy malformed source drafts do not prevent recovery of their valid cache', () => {
  const data = { gfwDomains: ['old.example'], ruleCount: 1, gfwlistUrl: 'https://unfinished', lastUpdate: 'previous' };
  data.gfwlistUrl = 'not a finished URL';
  const preview = subscriptions.stage(data, { domains: ['new.example'], url: 'https://valid.example/list' });
  const write = subscriptions.mutation(preview, data, 123);
  assert.equal(write.gfwPrevious.url, ''); assert.deepEqual(write.gfwPrevious.domains, ['old.example']);
  assert.deepEqual(rules.validateGfwPrevious(write.gfwPrevious), write.gfwPrevious);
});

test('bounded response reader rejects advertised huge responses and HTML before reading', async () => {
  for (const [headers, code] of [[{ 'content-length': String(subscriptions.MAX_BYTES + 1) }, 'too_large'], [{ 'content-type': 'text/html; charset=utf-8' }, 'html_response']]) {
    let read = false;
    const response = { headers: { get: key => headers[key] || null }, text: async () => { read = true; return 'good.example'; } };
    await assert.rejects(subscriptions.readResponse(response), error => error.code === code); assert.equal(read, false);
  }
});

test('stream reader enforces actual size, cancels and releases over-limit response', async () => {
  let canceled = 0; let released = 0;
  const reader = { read: async () => ({ done: false, value: new Uint8Array(subscriptions.MAX_BYTES + 1) }), cancel: async () => canceled++, releaseLock: () => released++ };
  await assert.rejects(subscriptions.readResponse({ body: { getReader: () => reader } }), error => error.code === 'too_large');
  assert.equal(canceled, 1); assert.equal(released, 1);
});

test('UTF-8 stream decoder joins split multibyte characters and surfaces interrupted transfers', async () => {
  const body = new TextEncoder().encode('例子.中国'); const chunks = [body.slice(0, 1), body.slice(1)];
  const reader = { read: async () => chunks.length ? { value: chunks.shift() } : { done: true }, releaseLock() {} };
  assert.equal(await subscriptions.readResponse({ body: { getReader: () => reader } }), '例子.中国');
  let canceled = false;
  await assert.rejects(subscriptions.readResponse({ body: { getReader: () => ({ read: async () => { throw new TypeError('terminated'); }, cancel: async () => { canceled = true; }, releaseLock() {} }) } }));
  assert.equal(canceled, true);
});

test('a truncated UTF-8 sequence is rejected with an encoding explanation', async () => {
  const chunks = [new Uint8Array([0xe4, 0xbe])];
  const reader = { read: async () => chunks.length ? { value: chunks.shift() } : { done: true }, cancel: async () => {}, releaseLock() {} };
  await assert.rejects(subscriptions.readResponse({ body: { getReader: () => reader } }), error => error.code === 'invalid_encoding');
});

test('a full old PAC is replaceable in the same commit, but rollback data is never expendable', async () => {
  const proposal = { gfwDomains: ['new.example'], gfwPrevious: { domains: ['old.example'] } };
  let canFree = true;
  const chrome = { runtime: {}, storage: { local: { QUOTA_BYTES: 10485760, getBytesInUse(keys, cb) {
    cb(!keys ? 10485740 : keys.includes('pacScriptData') && canFree ? 3000000 : 5);
  } } } };
  const cache = await subscriptions.preflight(chrome, proposal);
  assert.deepEqual(cache, { pacScriptData: null, pacCacheCompact: true });
  canFree = false;
  await assert.rejects(subscriptions.preflight(chrome, proposal), { code: 'storage_quota' });
  assert.deepEqual(proposal.gfwPrevious.domains, ['old.example']);
});
