'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const annotations = require('../js/rule-annotations.js');
const configuration = require('../js/configuration.js');
const entry = (type = 'userRules', rule = 'example.com', note = 'Realtime connection', group = 'Work') => ({ type, rule, note, group });

test('annotations normalize rule identity, trim explicit text, and strip untrusted extra fields', () => {
  const input = { version: 1, entries: [{ ...entry('userRules', ' EXAMPLE.com ', '  note\nsecond line  ', ' Work '), url: 'https://private/path', firstSeen: 123 }], history: ['private'] };
  assert.deepEqual(annotations.validate(input), { version: 1, entries: [entry('userRules', 'example.com', 'note\nsecond line', 'Work')] });
  assert.equal(input.entries[0].firstSeen, 123, 'validation does not mutate source');
  assert.equal(annotations.key('userRules', '例子.测试'), 'userRules:xn--fsqu00a.xn--0zwm56d');
  assert.deepEqual(annotations.get(undefined, 'userRules', 'example.com'), { note: '', group: '' });
});

test('notes do not alter rules, distinguish lists, and clearing the form removes only its annotation', () => {
  const original = annotations.empty();
  const first = annotations.set(original, 'userRules', 'EXAMPLE.com', { note: '<b>not HTML</b>', group: 'Work' });
  const both = annotations.set(first, 'userWhitelist', 'example.com', { note: 'Direct exception', group: 'Personal' });
  assert.deepEqual(original, annotations.empty());
  assert.deepEqual(annotations.get(both, 'userRules', 'example.com'), { note: '<b>not HTML</b>', group: 'Work' });
  const cleared = annotations.set(both, 'userRules', 'example.com', { note: ' ', group: '' });
  assert.deepEqual(cleared.entries, [entry('userWhitelist', 'example.com', 'Direct exception', 'Personal')]);
});

test('annotations reject duplicate normalized identities, unsupported lists, malformed rules and control characters', () => {
  const malformed = [null, [], { version: 2, entries: [] }, { version: 1, entries: null },
    { version: 1, entries: [entry(), entry('userRules', 'EXAMPLE.com')] },
    { version: 1, entries: [entry('gfwDomains')] },
    { version: 1, entries: [entry('userWhitelist', '*.example.com')] },
    { version: 1, entries: [entry('userRules', 'https://example.com/path?token=secret')] },
    { version: 1, entries: [entry('userRules', 'example.com', 'bad\u0000note')] },
    { version: 1, entries: [entry('userRules', 'example.com', 'ok', 'two\nlines')] },
    { version: 1, entries: [entry('userRules', 'example.com', null)] }];
  for (const value of malformed) assert.throws(() => configuration.validateRuleAnnotations(value), error =>
    error.code === 'invalid_annotations' && error.message === 'invalid_annotations');
});

test('annotation storage has per-field, entry-count and aggregate text bounds', () => {
  const valid = { version: 1, entries: [entry('userRules', 'example.com', 'x'.repeat(300), 'g'.repeat(40))] };
  assert.equal(annotations.validate(valid).entries[0].note.length, 300);
  for (const bad of [entry('userRules', 'example.com', 'x'.repeat(301)), entry('userRules', 'example.com', '', 'g'.repeat(41))]) {
    assert.throws(() => annotations.validate({ version: 1, entries: [bad] }), /invalid_annotations/);
  }
  assert.throws(() => annotations.validate({ version: 1, entries: Array.from({ length: 1001 }, (_, i) => entry('userRules', i + '.example.com')) }), /invalid_annotations/);
  assert.throws(() => annotations.validate({ version: 1, entries: Array.from({ length: 500 }, (_, i) => entry('userRules', i + '.example.com', 'x'.repeat(300))) }), /invalid_annotations/);
});

test('dormant annotations stay available to undo, but group/search visibility follows current rules', () => {
  const value = { version: 1, entries: [entry(), entry('userRules', 'deleted.example', 'old', 'Dormant'), entry('tempRules', '*.session.example', 'temporary', 'Session')] };
  const config = { userRules: ['example.com'], userWhitelist: [], tempRules: ['*.session.example'] };
  assert.deepEqual(annotations.visible(value, config).entries.map(item => item.rule), ['example.com', '*.session.example']);
  assert.deepEqual(annotations.groups(value, config), ['Session', 'Work']);
  assert.equal(value.entries.length, 3);
  assert.equal(annotations.get(value, 'userRules', 'deleted.example').note, 'old');
});

test('renaming migrates an annotation atomically and never overwrites a different dormant note', () => {
  const source = { version: 1, entries: [entry()] };
  const renamed = annotations.rename(source, 'userRules', 'example.com', 'new.example');
  assert.deepEqual(renamed.entries, [entry('userRules', 'new.example')]);
  const collision = { version: 1, entries: [entry(), entry('userRules', 'new.example', 'different', 'Group')] };
  assert.throws(() => annotations.rename(collision, 'userRules', 'example.com', 'new.example'), { code: 'annotation_conflict' });
  assert.equal(collision.entries.length, 2);
  assert.deepEqual(annotations.rename(source, 'userRules', 'missing.example', 'example.com'), source);
  const same = { version: 1, entries: [entry(), entry('userRules', 'new.example')] };
  assert.deepEqual(annotations.rename(same, 'userRules', 'example.com', 'new.example').entries, [entry('userRules', 'new.example')]);
});

test('backup export includes only annotated current permanent rules and restore keeps local temporary notes', () => {
  const local = { version: 1, entries: [entry(), entry('userRules', 'old.example'), entry('tempRules', 'session.example', 'local only', 'Session')] };
  const exported = annotations.exportPermanent(local, { userRules: ['example.com'], userWhitelist: [] });
  assert.deepEqual(exported.entries, [entry()]);
  const remote = { version: 1, entries: [entry('userWhitelist', 'direct.example', 'remote', '')] };
  assert.deepEqual(annotations.mergePermanent(local, remote).entries, [remote.entries[0], local.entries[2]]);
  assert.deepEqual(configuration.validateBackup({ backupVer: 5, ruleAnnotations: local }).ruleAnnotations.entries, local.entries.slice(0, 2));
  assert.equal(configuration.validateBackup({ backupVer: 1, userRules: [] }).ruleAnnotations, undefined);
});
