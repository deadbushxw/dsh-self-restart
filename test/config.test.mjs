/**
 * Configuration: defaults, the one optional file, and the rule that a bad value is
 * reported and skipped rather than taking the plugin down with it.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { ConfigStore, SHAPE, coerce, defaultConfig, mergeLayer, normalizeConfig, readConfigFile } from '../lib/config.js';
import { recordingLogger } from './helpers.mjs';

test('the defaults are a complete, independent copy on every call', () => {
  const first = defaultConfig();
  assert.equal(first.enabled, true);
  assert.equal(first.restart.readyMode, 'turn-end');
  assert.equal(first.restart.deadlineMs, 90_000);
  assert.deepEqual(first.restart.appArgs, []);
  first.restart.appArgs.push('mutated');
  first.restart.deadlineMs = 1;
  const second = defaultConfig();
  assert.deepEqual(second.restart.appArgs, [], 'a default must not be shared mutable state');
  assert.equal(second.restart.deadlineMs, 90_000);
});

test('a candidate layer merges over the defaults and reports what it cannot use', () => {
  const { config, issues } = normalizeConfig({
    enabled: false,
    restart: { port: 1234, gracefulMs: 5_000, nonsense: 1 },
    staleness: { clientChanges: 'nope' },
    unknownSection: {},
  });
  assert.equal(config.enabled, false);
  assert.equal(config.restart.port, 1234);
  assert.equal(config.restart.gracefulMs, 5_000);
  assert.equal(config.restart.deadlineMs, 90_000, 'an untouched field keeps its default');
  assert.equal(config.staleness.clientChanges, 'auto', 'a rejected value keeps its default');
  assert.equal(issues.length, 3, issues.join(' | '));
  assert.match(issues.join(' '), /restart\.nonsense is not a setting/);
  assert.match(issues.join(' '), /staleness\.clientChanges: expected one of/);
  assert.match(issues.join(' '), /unknownSection is not a setting/);
});

test('the accepted type of every setting is described, not guessed', () => {
  assert.equal(coerce({ kind: 'boolean' }, true).ok, true);
  assert.equal(coerce({ kind: 'boolean' }, 'true').ok, false);
  assert.equal(coerce({ kind: 'string' }, '  x  ').value, 'x');
  assert.equal(coerce({ kind: 'string' }, 7).ok, false);
  assert.equal(coerce({ kind: 'stringList' }, ['a', 'b']).ok, true);
  assert.equal(coerce({ kind: 'stringList' }, 'a').ok, false);
  assert.equal(coerce({ kind: 'stringList' }, ['a', 1]).ok, false);

  // Zero is the meaningful spelling of "discover the port at run time".
  assert.equal(coerce({ kind: 'port' }, 0).value, 0);
  assert.equal(coerce({ kind: 'port' }, 65535).value, 65535);
  assert.equal(coerce({ kind: 'port' }, 65536).ok, false);
  assert.equal(coerce({ kind: 'port' }, -1).ok, false);

  const duration = { kind: 'duration', min: 1_000, max: 10_000 };
  assert.equal(coerce(duration, 1_000).ok, true);
  assert.equal(coerce(duration, 999).ok, false);
  assert.equal(coerce(duration, 10_001).ok, false);
  assert.equal(coerce(duration, 1.5).ok, false);

  assert.equal(coerce({ kind: 'enum', values: ['a', 'b'] }, 'b').ok, true);
  assert.equal(coerce({ kind: 'enum', values: ['a', 'b'] }, 'c').ok, false);
  assert.equal(coerce({ kind: 'nonsense' }, 1).ok, false);
});

test('a section that is not an object is refused rather than skipped', () => {
  const issues = [];
  const base = defaultConfig();
  mergeLayer(base, SHAPE, { restart: 'fast' }, '', issues);
  assert.equal(base.restart.readyMode, 'turn-end');
  assert.match(issues.join(' '), /restart must be an object/);
});

test('a configuration file is read as JSON, and its problems are named', () => {
  assert.deepEqual(readConfigFile('C:/x.json', () => { const error = new Error('E'); error.code = 'ENOENT'; throw error; }), { present: false });
  assert.match(String(readConfigFile('C:/x.json', () => '{ oops').error), /not valid JSON/);
  assert.match(String(readConfigFile('C:/x.json', () => '[1,2]').error), /must contain a JSON object/);
  assert.deepEqual(readConfigFile('C:/x.json', () => '{"enabled":false}'), { present: true, value: { enabled: false } });
});

test('the row layer is applied, and the file layer wins over it', () => {
  const logger = recordingLogger();
  const files = { 'C:/data/config.json': JSON.stringify({ restart: { port: 4242 } }) };
  const store = new ConfigStore({
    rowConfig: { restart: { port: 1234, gracefulMs: 4_000 } },
    filePath: 'C:/data/config.json',
    readFile: (path) => files[path],
    statFile: () => ({ mtimeMs: 1 }),
    log: logger,
  });
  assert.equal(store.config.restart.port, 4242, 'the file layer wins');
  assert.equal(store.config.restart.gracefulMs, 4_000, 'the row layer still contributes');
  assert.deepEqual(store.issues, []);
});

test('a broken configuration file is reported and then ignored', () => {
  const logger = recordingLogger();
  const store = new ConfigStore({
    rowConfig: { restart: { port: 1234 } },
    filePath: 'C:/data/config.json',
    readFile: () => '{ not json',
    statFile: () => ({ mtimeMs: 1 }),
    log: logger,
  });
  assert.equal(store.config.restart.port, 1234, 'the last good configuration stays in force');
  assert.equal(store.issues.length, 1);
  assert.match(store.issues[0], /not valid JSON/);
  assert.match(logger.text(), /ignoring its configuration file/);
});

test('the file layer is re-read when it changes and not when it has not', () => {
  let version = 1;
  let reads = 0;
  const store = new ConfigStore({
    rowConfig: {},
    filePath: 'C:/data/config.json',
    readFile: () => {
      reads += 1;
      return JSON.stringify({ restart: { port: version === 1 ? 1111 : 2222 } });
    },
    statFile: () => ({ mtimeMs: version }),
  });
  assert.equal(store.config.restart.port, 1111);
  assert.equal(reads, 1);
  assert.equal(store.config.restart.port, 1111);
  assert.equal(reads, 1, 'an unchanged file must not be re-read on every access');

  version = 2;
  assert.equal(store.config.restart.port, 2222);
  assert.equal(reads, 2);
});

test('a missing file is not an error, and a plugin with no file path still works', () => {
  const store = new ConfigStore({
    rowConfig: {},
    filePath: 'C:/data/config.json',
    readFile: () => {
      const error = new Error('E');
      error.code = 'ENOENT';
      throw error;
    },
    statFile: () => {
      throw new Error('E');
    },
  });
  assert.equal(store.config.enabled, true);
  assert.deepEqual(store.issues, []);

  const noFile = new ConfigStore({ rowConfig: {} });
  assert.equal(noFile.config.enabled, true);
  assert.deepEqual(noFile.issues, []);
});

test('row-layer problems are surfaced alongside file-layer ones', () => {
  const store = new ConfigStore({
    rowConfig: { restart: { gracefulMs: 1 } },
    filePath: 'C:/data/config.json',
    readFile: () => JSON.stringify({ staleness: { clientChanges: 'maybe' } }),
    statFile: () => ({ mtimeMs: 1 }),
  });
  assert.equal(store.issues.length, 2, store.issues.join(' | '));
  assert.match(store.issues.join(' '), /restart\.gracefulMs/);
  assert.match(store.issues.join(' '), /staleness\.clientChanges/);
});
