/**
 * The staleness judgement: which change needs which action, and why the answer is
 * allowed to be "do nothing".
 */

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { after } from 'node:test';

import {
  ACTIONS,
  SYNC,
  classifyChanges,
  compareTrees,
  describeAction,
  hashFiles,
  isClientArtifact,
  isHostArtifact,
  isInert,
  normalizePath,
  sameFileIdentity,
  sha256File,
  strongest,
} from '../lib/staleness.js';
import { cleanupTempDirs, makeTempDir } from './helpers.mjs';

after(cleanupTempDirs);

test('paths that leave the package are refused, not normalized into a surprise', () => {
  assert.equal(normalizePath('lib/index.js'), 'lib/index.js');
  assert.equal(normalizePath('./lib\\client.js'), 'lib/client.js');
  assert.equal(normalizePath('/lib/index.js'), 'lib/index.js');
  assert.equal(normalizePath('lib/../lib/index.js'), 'lib/index.js');
  assert.equal(normalizePath('../secrets.txt'), undefined);
  assert.equal(normalizePath(''), undefined);
  assert.equal(normalizePath('a\0b'), undefined);
  assert.equal(normalizePath(7), undefined);
});

test('the three file kinds are told apart', () => {
  assert.equal(isClientArtifact('lib/client.js'), true);
  assert.equal(isClientArtifact('lib/index.js'), false);
  assert.equal(isHostArtifact('lib/index.js'), true);
  assert.equal(isHostArtifact('lib/client.js'), false, 'the client half is not Host code');
  assert.equal(isHostArtifact('lib/ticket.js'), true);
  assert.equal(isInert('tools/restarter.ps1'), true, 'the restarter is read fresh from disk on each run');
  assert.equal(isInert('cordis.patch.yml'), true);
  assert.equal(isInert('locale/zh.json'), true);
  assert.equal(isInert('test/helpers.mjs'), true);
  assert.equal(isInert('lib/index.js'), false);
});

test('Host code needs a new process, and the reason says why', () => {
  const verdict = classifyChanges({ paths: ['lib/index.js'] });
  assert.equal(verdict.action, 'restart');
  assert.match(verdict.reasons.join(' '), /Host module watching is off/);
});

test('package.json needs a new process even though it is only metadata', () => {
  const verdict = classifyChanges({ paths: ['package.json'] });
  assert.equal(verdict.action, 'restart');
  assert.match(verdict.reasons.join(' '), /remembers dsh\.client/);
});

test('a client-only change is not escalated to a restart', () => {
  const withReload = classifyChanges({ paths: ['lib/client.js'], clientChanges: 'auto' });
  assert.equal(withReload.action, 'reload-ui');
  assert.match(withReload.reasons.join(' '), /dsh-client-hmr/);

  const withHmrOnly = classifyChanges({ paths: ['lib/client.js'], clientChanges: 'none' });
  assert.equal(withHmrOnly.action, 'none', 'the hot reloader already covers this');
});

test('a change the loader applies by itself needs no action at all', () => {
  assert.equal(classifyChanges({ paths: ['cordis.patch.yml'] }).action, 'none');
  assert.equal(classifyChanges({ paths: ['locale/zh.json', 'icon.svg'] }).action, 'none');
  assert.equal(classifyChanges({ paths: ['tools/restarter.ps1'] }).action, 'none');
  assert.equal(classifyChanges({ paths: [] }).action, 'none');
});

test('a path this tool does not understand is treated as needing a restart, and says so', () => {
  const verdict = classifyChanges({ paths: ['weird/thing.bin'] });
  assert.equal(verdict.action, 'restart');
  assert.match(verdict.reasons.join(' '), /not part of a plugin layout this tool knows/);
  assert.deepEqual(verdict.groups.unknown, ['weird/thing.bin']);
});

test('a failed client entry is repaired by the module loader, not by a restart', () => {
  const verdict = classifyChanges({ entriesFailed: true });
  assert.equal(verdict.action, 'entries-retry');
  assert.match(verdict.reasons.join(' '), /retry/);

  // But it must not mask a real Host change: one restart loads everything.
  assert.equal(classifyChanges({ paths: ['lib/index.js'], entriesFailed: true }).action, 'restart');
});

test('an installed copy that has drifted outranks every other action', () => {
  const verdict = classifyChanges({ paths: ['lib/index.js'], diverged: true });
  assert.equal(verdict.action, SYNC);
  assert.match(verdict.reasons[0], /differs from the source directory/);
});

test('the strongest action wins, and the ordering is the declaration order', () => {
  assert.deepEqual(ACTIONS, ['none', 'entries-retry', 'reload-ui', 'restart']);
  assert.equal(strongest(['none', 'reload-ui', 'none']), 'reload-ui');
  assert.equal(strongest(['reload-ui', 'restart']), 'restart');
  assert.equal(strongest([]), 'none');
});

test('every action a tool can report has a sentence a reader can act on', () => {
  for (const action of [...ACTIONS, SYNC]) {
    const sentence = describeAction(action);
    assert.equal(typeof sentence, 'string');
    assert.ok(sentence.length > 30, `${action} needs a real explanation`);
    assert.notEqual(sentence, 'Unknown action.');
  }
  assert.equal(describeAction('nonsense'), 'Unknown action.');
});

test('hashing names absent files instead of hiding them', () => {
  const dir = makeTempDir();
  writeFileSync(join(dir, 'present.txt'), 'hello');
  const hashed = hashFiles(dir, ['present.txt', 'absent.txt']);
  assert.deepEqual(Object.keys(hashed).sort(), ['absent.txt', 'present.txt']);
  assert.equal(hashed['present.txt'], sha256File(join(dir, 'present.txt')));
  assert.equal(hashed['absent.txt'], null, 'a vanished file is an observation, not an omission');
  // And a path that tries to leave the package is dropped rather than hashed.
  assert.deepEqual(Object.keys(hashFiles(dir, ['../escape.txt'])), []);
});

test('a drifted installed copy is reported as a delta, not as an identity', () => {
  const source = makeTempDir();
  const installed = makeTempDir();
  mkdirSync(join(source, 'lib'), { recursive: true });
  mkdirSync(join(installed, 'lib'), { recursive: true });
  writeFileSync(join(source, 'lib', 'index.js'), 'export const a = 1;\n');
  writeFileSync(join(installed, 'lib', 'index.js'), 'export const a = 1;\n');
  writeFileSync(join(source, 'package.json'), '{}\n');

  const same = compareTrees({ sourceDir: source, installedDir: installed, files: ['lib/index.js'] });
  assert.equal(same.diverged, false);

  writeFileSync(join(installed, 'lib', 'index.js'), 'export const a = 2;\n');
  const drifted = compareTrees({ sourceDir: source, installedDir: installed, files: ['lib/index.js'] });
  assert.equal(drifted.diverged, true);
  assert.equal(drifted.deltas.length, 1);
  assert.equal(drifted.deltas[0].file, 'lib/index.js');
  assert.notEqual(drifted.deltas[0].source, drifted.deltas[0].installed);

  // Pnpm hard-links rather than copies, so the two paths can be the same file.
  // That is a different question from "are the bytes equal", and the comparison
  // reports it separately.
  assert.equal(sameFileIdentity(join(source, 'lib', 'index.js'), join(source, 'lib', 'index.js')), true);
  assert.equal(sameFileIdentity(join(source, 'lib', 'index.js'), join(installed, 'lib', 'index.js')), false);
  assert.equal(sameFileIdentity(join(source, 'nope'), join(source, 'nope')), false);
});

test('a source file that was never installed shows up as a delta', () => {
  const source = makeTempDir();
  const installed = makeTempDir();
  writeFileSync(join(source, 'new.js'), 'x\n');
  const result = compareTrees({ sourceDir: source, installedDir: installed, files: ['new.js'] });
  assert.equal(result.diverged, true);
  assert.equal(result.deltas[0].installed, null);
});
