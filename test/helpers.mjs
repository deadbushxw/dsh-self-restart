/**
 * Shared test fixtures.
 *
 * Fixtures go to the system temporary directory, so a test run cannot dirty the
 * working tree. Some environments - a sandboxed agent, a locked-down CI image -
 * refuse `mkdtemp` under `%TEMP%`; there this falls back to a gitignored
 * `.test-tmp/` beside the package, and `DSH_SELF_RESTART_TEST_TMP` overrides both.
 *
 * Nothing here starts a process or touches DSH.
 */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The package root, used only for the fallback directory. */
const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** Directories created by `makeTempDir`, removed by `cleanupTempDirs`. */
const created = [];

/**
 * Pick a directory that can actually hold a temporary directory.
 *
 * @returns an existing, writable directory
 */
function temporaryRoot() {
  const override = process.env.DSH_SELF_RESTART_TEST_TMP;
  if (typeof override === 'string' && override.trim() !== '') {
    mkdirSync(override.trim(), { recursive: true });
    return override.trim();
  }
  try {
    const probe = mkdtempSync(join(tmpdir(), 'dsh-self-restart-probe-'));
    rmSync(probe, { recursive: true, force: true });
    return tmpdir();
  } catch {
    const fallback = join(ROOT, '.test-tmp');
    mkdirSync(fallback, { recursive: true });
    return fallback;
  }
}

/**
 * Create a temporary directory that the suite will remove afterwards.
 *
 * @param prefix - directory name prefix
 * @returns the absolute path
 */
export function makeTempDir(prefix = 'dsh-self-restart-') {
  const dir = mkdtempSync(join(temporaryRoot(), prefix));
  created.push(dir);
  return dir;
}

/** Remove every temporary directory this module created. */
export function cleanupTempDirs() {
  for (const dir of created.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort: a leaked temp directory is not a test failure */
    }
  }
}

/**
 * A logger that records instead of printing.
 *
 * @returns the logger plus its accumulated text
 */
export function recordingLogger() {
  const entries = [];
  const record = (level) => (message) => entries.push({ level, message: String(message) });
  return {
    entries,
    debug: record('debug'),
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
    text: () => entries.map((entry) => `${entry.level}: ${entry.message}`).join('\n'),
  };
}

/**
 * A clock this test controls.
 *
 * @param start - the initial epoch in milliseconds
 * @returns the clock and a way to move it
 */
export function fakeClock(start = 1_760_000_000_000) {
  let value = start;
  return {
    now: () => value,
    advance: (ms) => {
      value += ms;
      return value;
    },
    set: (ms) => {
      value = ms;
      return value;
    },
  };
}

/**
 * A minimal, valid ticket, so a test only states the field it is about.
 *
 * @param overrides - fields to replace
 * @returns the ticket document
 */
export function ticket(overrides = {}) {
  return {
    v: 1,
    ticketId: '20261001T221500-7f3a',
    createdAt: 1_760_000_000_000,
    reason: 'a Host module changed',
    sessionId: 'session-00000000-0000-4000-8000-000000000000',
    resumeText: '',
    resumeHint: 'finish the module split',
    expect: { plugin: 'dsh-self-restart', files: { 'lib/index.js': 'a'.repeat(64) } },
    shellPid: 4384,
    hostPid: 16932,
    appPath: 'C:/example/application.exe',
    appArgs: [],
    appCwd: 'C:/example',
    port: 19387,
    readyMode: 'turn-end',
    closeMode: 'graceful-then-force',
    deadlineMs: 90_000,
    bootMs: 120_000,
    gracefulMs: 15_000,
    flushBeforeKill: true,
    createdBy: 'agent tool call',
    callId: 'call-1',
    ...overrides,
  };
}
