#!/usr/bin/env node
/**
 * Does a fresh clone work, in a directory whose name it did not choose?
 *
 * `npm test` runs in the checkout you are sitting in, which is almost always
 * named after the package. That hides a whole class of mistake: a test that
 * asserts the package directory is called `dsh-self-restart` passes for the
 * author and fails for everyone who cloned into `restart-plugin`, or unpacked a
 * release tarball, or let their tooling append a suffix.
 *
 * So this clones the repository into a temporary directory under a deliberately
 * different name, checks that the published tree is what it should be, and runs
 * the full suite and the boundary checker there. It is the same check a
 * contributor gets by hand, minus the chance of forgetting it.
 *
 * It clones what is **committed**, not the working tree. That is deliberate: the
 * question is whether the state you are about to push stands on its own, and a
 * dirty working tree is not part of the answer.
 *
 * Nothing here writes into the repository: the clone lives in the system
 * temporary directory, or in a gitignored `.test-tmp/` when the platform refuses
 * to create directories under the system one.
 *
 * Usage: node tools/verify-fresh-clone.mjs [--keep]
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** This repository, derived from the script's own URL so the working directory does not matter. */
const ROOT = fileURLToPath(new URL('..', import.meta.url));

/**
 * The directory name for the clone.
 *
 * Deliberately wrong: nothing about this package may depend on being called
 * `dsh-self-restart`, so the check is only meaningful under another name.
 */
const CLONE_NAME = 'a-checkout-named-something-else';

/** Files that must never reach a clone. */
const FORBIDDEN_IN_CLONE = ['DESIGN.md', 'node_modules', 'config.json'];

/**
 * Pick a directory that can hold a temporary clone.
 *
 * @returns an existing, writable directory
 */
function temporaryRoot() {
  try {
    const probe = mkdtempSync(join(tmpdir(), 'dsh-self-restart-clone-probe-'));
    rmSync(probe, { recursive: true, force: true });
    return tmpdir();
  } catch {
    const fallback = join(ROOT, '.test-tmp');
    mkdirSync(fallback, { recursive: true });
    return fallback;
  }
}

/**
 * Run one command in the clone, inheriting its output.
 *
 * @param args - arguments to the current Node executable
 * @param cwd - where to run them
 */
function runNode(args, cwd) {
  execFileSync(process.execPath, args, { cwd, stdio: 'inherit' });
}

function main() {
  const keep = process.argv.includes('--keep');
  const work = mkdtempSync(join(temporaryRoot(), 'dsh-self-restart-clone-'));
  const target = join(work, CLONE_NAME);
  let failed = false;

  try {
    console.log(`verify-fresh-clone: cloning into ${target}`);
    execFileSync('git', ['clone', '--quiet', '--no-hardlinks', ROOT, target], { stdio: 'inherit' });

    const strays = FORBIDDEN_IN_CLONE.filter((name) => existsSync(join(target, name)));
    if (strays.length > 0) {
      console.error(`FAIL - a clone must not contain: ${strays.join(', ')}`);
      return 1;
    }

    // The test glob is expanded here rather than by a shell, so the same command
    // works on Windows and under a runner that has no shell.
    const tests = readdirSync(join(target, 'test'))
      .filter((name) => name.endsWith('.test.mjs'))
      .sort()
      .map((name) => join('test', name));
    if (tests.length === 0) {
      console.error('FAIL - the clone has no test files');
      return 1;
    }

    console.log(`verify-fresh-clone: running ${tests.length} test file(s) under a foreign directory name`);
    runNode(['--test', ...tests], target);

    console.log('verify-fresh-clone: checking the published boundary there too');
    runNode(['tools/verify-repo-boundary.mjs'], target);

    console.log('OK - a fresh clone passes its own suite and boundary check in a directory named anything.');
    return 0;
  } catch (error) {
    failed = true;
    console.error(`\nFAIL - ${error?.message ?? error}`);
    console.error('A fresh clone must pass. Fix the portability problem rather than this script.');
    return 1;
  } finally {
    if (keep) console.log(`verify-fresh-clone: kept ${work}`);
    else rmSync(work, { recursive: true, force: true });
    void failed;
  }
}

process.exitCode = main();
