/**
 * The on-disk contract between three parties that never run at the same time.
 *
 * A restart is the one operation in a DSH plugin that cannot be a function call:
 * the caller does not survive it. So the request, the readiness gate, the
 * execution trail, the result, and the evidence that the *next* process generation
 * really loaded the new code are all written to files, and each party reads what
 * the previous one left behind:
 *
 * ```
 * <DSH_HOME>/plugin-data/dsh-self-restart/restarts/<ticketId>/
 *   ticket.json      Host half, before the tool returns    the request
 *   ready.json       Host half, once the session is flushed the readiness gate
 *   restarter.log    restarter, append-only JSON lines      the execution trail
 *   receipt.json     restarter, at the end                  the outcome
 *   boot.json        next generation's Host half            proof it booted
 *   delivered.json   next generation's Host half            proof it resumed
 * ```
 *
 * This module owns the file names, the atomic write, the append-only log, the
 * ticket schema, and the lifecycle classification. It has no DSH dependency and no
 * clock of its own, so every rule below is directly testable.
 *
 * @module dsh-self-restart/ticket
 */

import { randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync, fsyncSync, appendFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Schema version of `ticket.json`. Bump only for a breaking field change. */
export const TICKET_VERSION = 1;

/** File names inside one ticket directory. */
export const FILES = {
  ticket: 'ticket.json',
  ready: 'ready.json',
  log: 'restarter.log',
  receipt: 'receipt.json',
  boot: 'boot.json',
  delivered: 'delivered.json',
};

/** Default ticket lifetime. A stale request must not surface days later. */
export const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

/** Two lowercase hex characters per random byte in a ticket id. */
const TICKET_RANDOM_BYTES = 2;

/** One path segment that is safe to join onto a directory or echo into a report. */
const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/u;

/**
 * Whether a string is a safe, relative, forward-slash path.
 *
 * Used for the file names a ticket records. A ticket is data on disk that another
 * process reads and that a resume message quotes, so a value containing `..` or an
 * absolute path is refused at the boundary rather than normalized into something
 * surprising later.
 *
 * @param value - candidate path
 * @returns true when it is a plain relative path
 */
export function isSafeRelativePath(value) {
  if (typeof value !== 'string' || value === '' || value.length > 300) return false;
  if (value.includes('\\') || value.includes('\0') || value.startsWith('/')) return false;
  return value.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..' && SAFE_SEGMENT.test(segment));
}

/**
 * Build a ticket id that sorts chronologically and reads as a timestamp.
 *
 * The id is the directory name, the RPC request id suffix, and the human handle
 * in the resume message, so it has to be short, unique, and filename-safe.
 *
 * @param now - epoch milliseconds
 * @param randomBytes - injectable randomness, for deterministic tests
 * @returns e.g. `20261001T221500-7f3a`
 */
export function newTicketId(now, randomBytesSource = randomBytes) {
  const stamp = new Date(now)
    .toISOString()
    .replace(/[-:]/gu, '')
    .replace(/\.\d+Z$/u, '')
    .replace('T', 'T');
  const suffix = [...randomBytesSource(TICKET_RANDOM_BYTES)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${stamp}-${suffix}`;
}

/**
 * Whether a string is usable as a ticket id and a single path segment.
 *
 * @param value - candidate
 * @returns true when safe to join onto the restarts directory
 */
export function isTicketId(value) {
  return typeof value === 'string' && /^\d{8}T\d{6}-[0-9a-f]{4}$/u.test(value);
}

/**
 * Build the atomic-write temporary path for a target file.
 *
 * @param file - final path
 * @returns sibling temporary path
 */
export function tempPathOf(file) {
  return `${file}.tmp`;
}

/**
 * Write JSON so a reader never observes a half-written file.
 *
 * Write to a sibling, flush it, then rename over the target. `rename` replaces
 * atomically on both NTFS and POSIX, which is what makes a ticket readable by a
 * process that may start at any moment.
 *
 * @param file - destination
 * @param value - JSON-serializable value
 */
export function writeJsonAtomic(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  const temp = tempPathOf(file);
  const handle = openSync(temp, 'w');
  try {
    writeFileSync(handle, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
  renameSync(temp, file);
}

/**
 * Read JSON without throwing, distinguishing "absent" from "unreadable".
 *
 * The distinction is the whole diagnostic value here: an absent `receipt.json`
 * means the restarter never finished, while an unreadable one means it wrote
 * something broken, and those are different bugs.
 *
 * @param file - source path
 * @returns a result describing what was found
 */
export function readJson(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    return error?.code === 'ENOENT' ? { found: false, ok: false } : { found: false, ok: false, error: String(error?.message ?? error) };
  }
  try {
    return { found: true, ok: true, value: JSON.parse(text) };
  } catch (error) {
    return { found: true, ok: false, error: `not valid JSON: ${String(error?.message ?? error)}` };
  }
}

/**
 * Append one JSON line to an append-only log.
 *
 * The restarter is a separate process that may be killed at any point; a single
 * `appendFileSync` of one line is the strongest durability a portable script can
 * offer, and a torn final line is still readable up to the last complete entry.
 *
 * @param file - log path
 * @param entry - JSON-serializable record
 */
export function appendJsonLine(file, entry) {
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8');
}

/**
 * Parse an append-only JSON-line log, skipping a torn trailing line.
 *
 * @param file - log path
 * @returns the records that parsed, plus how many lines were dropped
 */
export function readJsonLines(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return { entries: [], skipped: 0 };
  }
  const entries = [];
  let skipped = 0;
  for (const line of text.split(/\r?\n/u)) {
    if (line.trim() === '') continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
      skipped += 1;
    }
  }
  return { entries, skipped };
}

/**
 * Whether a ticket id may be joined onto a directory.
 *
 * @param value - candidate id
 * @returns the id when valid, otherwise undefined
 */
export function safeTicketId(value) {
  return isTicketId(value) ? value : undefined;
}

/**
 * Normalize and validate a raw ticket.
 *
 * Every field the restarter needs is required here, because the restarter runs
 * after this process is dead: a missing `appPath` or `shellPid` cannot be
 * recovered later, it can only be reported as a failed restart.
 *
 * @param raw - parsed JSON
 * @returns `{ ok: true, ticket }` or `{ ok: false, error }`
 */
export function normalizeTicket(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'ticket is not an object' };
  const errors = [];
  const requireString = (field) => {
    const value = raw[field];
    if (typeof value !== 'string' || value === '') {
      errors.push(`${field} must be a non-empty string`);
      return undefined;
    }
    return value;
  };
  const requirePid = (field) => {
    const value = raw[field];
    if (!Number.isInteger(value) || value <= 0) {
      errors.push(`${field} must be a positive integer process id`);
      return undefined;
    }
    return value;
  };
  const requirePositiveMs = (field, fallback, min = 1) => {
    const value = raw[field];
    if (value === undefined) return fallback;
    if (!Number.isInteger(value) || value < min) {
      errors.push(`${field} must be an integer number of milliseconds of at least ${min}`);
      return undefined;
    }
    return value;
  };

  const ticketId = raw.ticketId === undefined ? undefined : safeTicketId(raw.ticketId);
  if (ticketId === undefined) errors.push('ticketId must look like 20261001T221500-7f3a');
  const sessionId = requireString('sessionId');
  const reason = typeof raw.reason === 'string' ? raw.reason : '';
  const appPath = requireString('appPath');
  const shellPid = requirePid('shellPid');
  const hostPid = requirePid('hostPid');
  const resumeText = typeof raw.resumeText === 'string' ? raw.resumeText : '';
  const createdAt = Number.isInteger(raw.createdAt) ? raw.createdAt : undefined;
  if (createdAt === undefined) errors.push('createdAt must be an integer epoch in milliseconds');

  // Zero is a legitimate value, not a missing one: it is how the Host says "I
  // could not work out which port this instance serves", and the restarter then
  // resolves it from the process table before it closes anything. Rejecting it
  // here would refuse every restart on a deployment whose Host has no published
  // origin to read - which is exactly what happened the first time this plugin
  // was asked to restart a real DSH.
  const port = Number.isInteger(raw.port) && raw.port >= 0 && raw.port < 65536 ? raw.port : undefined;
  if (raw.port !== undefined && port === undefined) errors.push('port must be a TCP port, or 0 to mean "resolve it at restart time"');

  const readyMode = raw.readyMode === 'immediate' ? 'immediate' : 'turn-end';
  const closeMode = raw.closeMode === 'force' ? 'force' : 'graceful-then-force';

  const ticket = {
    v: TICKET_VERSION,
    ticketId,
    createdAt,
    reason,
    sessionId,
    resumeText,
    // Kept beside the rendered text so the message can be re-rendered at delivery
    // time, when the receipt and the new boot record are finally known.
    resumeHint: sanitizeHint(raw.resumeHint),
    expect: normalizeExpect(raw.expect),
    shellPid,
    hostPid,
    appPath,
    appArgs: Array.isArray(raw.appArgs) ? raw.appArgs.filter((value) => typeof value === 'string') : [],
    appCwd: typeof raw.appCwd === 'string' && raw.appCwd !== '' ? raw.appCwd : dirname(String(appPath ?? '')),
    port,
    readyMode,
    closeMode,
    deadlineMs: requirePositiveMs('deadlineMs', 90_000, 1_000),
    bootMs: requirePositiveMs('bootMs', 120_000, 1_000),
    gracefulMs: requirePositiveMs('gracefulMs', 15_000, 1_000),
    flushBeforeKill: raw.flushBeforeKill !== false,
    createdBy: typeof raw.createdBy === 'string' ? raw.createdBy : 'unknown',
    callId: typeof raw.callId === 'string' ? raw.callId : undefined,
    // Which primitive created the restarter. Carried through so the restarter can
    // name it in its own trail: reading "primitive: '' " next to a restarter pid is
    // exactly the kind of gap that costs an hour when a restart goes wrong.
    primitive: typeof raw.primitive === 'string' && raw.primitive !== '' ? raw.primitive : undefined,
  };

  if (errors.length > 0) return { ok: false, error: errors.join('; ') };
  return { ok: true, ticket };
}

/**
 * Collapse a handover hint to one bounded, single-line string.
 *
 * The hint is authored by the model in the session being restarted, so it is not
 * an adversarial input; it is unbounded, though, and a resume message that grows
 * to a thousand lines is a worse conversation than one that drops the excess.
 * Control characters are removed so a hint cannot restructure the template that
 * carries the self-check instructions around it.
 *
 * @param value - candidate text
 * @returns the cleaned text, or undefined
 */
export function sanitizeHint(value) {
  if (typeof value !== 'string') return undefined;
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/gu, ' ').replace(/\s+/gu, ' ').trim();
  return cleaned === '' ? undefined : cleaned.slice(0, 600);
}

/**
 * Normalize the optional "what should have changed" evidence block.
 *
 * @param raw - candidate expectation
 * @returns `{ plugin?, files: { [relative]: sha256 } }`
 */
export function normalizeExpect(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { files: {} };
  const files = {};
  const source = raw.files;
  if (source !== null && typeof source === 'object' && !Array.isArray(source)) {
    for (const [key, value] of Object.entries(source)) {
      if (isSafeRelativePath(key) && typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value)) {
        files[key] = value;
      }
    }
  }
  return {
    plugin: typeof raw.plugin === 'string' ? raw.plugin : undefined,
    files,
  };
}

/**
 * Whether a ticket has outlived its usefulness.
 *
 * `now` is a parameter, not a clock read, so the rule is testable and the caller
 * decides what "now" means for a boot that may be replayed.
 *
 * @param ticket - normalized ticket
 * @param now - epoch milliseconds
 * @param ttlMs - lifetime
 * @returns true when the request must not be acted on any more
 */
export function isExpired(ticket, now, ttlMs = DEFAULT_TTL_MS) {
  if (!Number.isInteger(ticket?.createdAt)) return true;
  return now - ticket.createdAt > ttlMs;
}

/**
 * The lifecycle phase of one ticket directory.
 *
 * Only one of these is true at a time, and the order is the order things happen,
 * so the phase alone tells a reader how far the restart got.
 *
 * @param entry - the ticket directory's contents
 * @returns one of the phase names documented in README.md
 */
export function phaseOf(entry) {
  if (entry.delivered !== undefined) return 'delivered';
  if (entry.boot !== undefined) return 'booted';
  if (entry.receipt !== undefined) return entry.receipt?.phase === 'done' ? 'released' : 'failed';
  if (entry.ready !== undefined) return 'ready';
  return 'requested';
}

/**
 * Read and write one restarts directory.
 *
 * The store is deliberately dumb: no caching, no background work, and no DSH
 * imports. Every read re-derives its answer from the files, so two processes -
 * the old generation, the restarter, the new generation - can share it without a
 * protocol beyond the files themselves.
 */
export class TicketStore {
  /**
   * @param options - wiring
   * @param options.root - the `restarts` directory
   * @param options.now - clock, for deterministic tests
   * @param options.log - optional logger with `warn`
   */
  constructor({ root, now = () => Date.now(), log } = {}) {
    if (typeof root !== 'string' || root === '') throw new TypeError('TicketStore needs a root directory');
    this.root = root;
    this.now = now;
    this.log = log;
  }

  /**
   * Directory of one ticket.
   *
   * @param ticketId - ticket identity
   * @returns absolute path, or undefined when the id is not safe to join
   */
  dirOf(ticketId) {
    const safe = safeTicketId(ticketId);
    return safe === undefined ? undefined : join(this.root, safe);
  }

  /**
   * Path of one named file inside a ticket directory.
   *
   * @param ticketId - ticket identity
   * @param name - file name from {@link FILES}
   * @returns absolute path, or undefined when the id is not safe
   */
  pathOf(ticketId, name) {
    const dir = this.dirOf(ticketId);
    return dir === undefined ? undefined : join(dir, name);
  }

  /**
   * Create a ticket directory and write its request.
   *
   * @param ticket - a normalized ticket
   * @returns the written ticket
   */
  create(ticket) {
    const dir = this.dirOf(ticket.ticketId);
    if (dir === undefined) throw new TypeError(`unsafe ticket id: ${ticket.ticketId}`);
    writeJsonAtomic(join(dir, FILES.ticket), ticket);
    return ticket;
  }

  /**
   * Read one ticket.
   *
   * @param ticketId - ticket identity
   * @returns `{ found, ok, value?, error? }` as from {@link readJson}
   */
  read(ticketId) {
    const path = this.pathOf(ticketId, FILES.ticket);
    if (path === undefined) return { found: false, ok: false, error: 'unsafe ticket id' };
    return readJson(path);
  }

  /**
   * Write one named file inside a ticket directory.
   *
   * @param ticketId - ticket identity
   * @param name - file name from {@link FILES}
   * @param value - JSON-serializable value
   * @returns the path written
   */
  write(ticketId, name, value) {
    const path = this.pathOf(ticketId, name);
    if (path === undefined) throw new TypeError(`unsafe ticket id: ${ticketId}`);
    writeJsonAtomic(path, value);
    return path;
  }

  /**
   * Append one record to a ticket's execution trail.
   *
   * @param ticketId - ticket identity
   * @param entry - record; `phase` and `ts` are added when absent
   * @returns the recorded entry
   */
  appendLog(ticketId, entry) {
    const path = this.pathOf(ticketId, FILES.log);
    if (path === undefined) throw new TypeError(`unsafe ticket id: ${ticketId}`);
    const record = { ts: this.now(), ...entry };
    appendJsonLine(path, record);
    return record;
  }

  /**
   * Read a ticket's execution trail.
   *
   * @param ticketId - ticket identity
   * @returns the parsed records plus a torn-line count
   */
  readLog(ticketId) {
    const path = this.pathOf(ticketId, FILES.log);
    return path === undefined ? { entries: [], skipped: 0 } : readJsonLines(path);
  }

  /**
   * List every ticket directory, newest first.
   *
   * A directory whose `ticket.json` is unreadable is still listed: hiding it would
   * hide the failure, and reporting it is the point of keeping state on disk.
   *
   * @param options - filtering
   * @param options.ttlMs - lifetime used to mark a ticket expired
   * @returns summaries, newest first
   */
  list({ ttlMs = DEFAULT_TTL_MS } = {}) {
    let names;
    try {
      names = readdirSync(this.root, { withFileTypes: true });
    } catch {
      return [];
    }
    const now = this.now();
    const entries = [];
    for (const name of names) {
      if (!name.isDirectory() || !isTicketId(name.name)) continue;
      const dir = join(this.root, name.name);
      const ticket = readJson(join(dir, FILES.ticket));
      const normalized = ticket.ok ? normalizeTicket(ticket.value) : { ok: false, error: ticket.error ?? 'no ticket.json' };
      const entry = {
        ticketId: name.name,
        dir,
        ticket: normalized.ok ? normalized.ticket : undefined,
        ticketError: normalized.ok ? undefined : normalized.error,
        ready: readJson(join(dir, FILES.ready)).value,
        receipt: readJson(join(dir, FILES.receipt)).value,
        boot: readJson(join(dir, FILES.boot)).value,
        delivered: readJson(join(dir, FILES.delivered)).value,
        modifiedAt: mtimeOf(dir),
      };
      entry.expired = normalized.ok ? isExpired(normalized.ticket, now, ttlMs) : true;
      entry.phase = phaseOf(entry);
      entries.push(entry);
    }
    entries.sort((a, b) => String(b.ticketId).localeCompare(String(a.ticketId)));
    return entries;
  }

  /**
   * The tickets the next generation should act on.
   *
   * A ticket qualifies when it parsed, is inside its lifetime, no delivery is
   * recorded, and either the restarter reported success or the restarter reported
   * nothing at all (it may have been killed by the very shutdown it caused).
   *
   * @param options - filtering
   * @param options.ttlMs - lifetime
   * @returns actionable tickets, oldest first so a queue drains in order
   */
  pending({ ttlMs = DEFAULT_TTL_MS } = {}) {
    return this.list({ ttlMs })
      .filter((entry) => entry.ticket !== undefined)
      .filter((entry) => !entry.expired)
      .filter((entry) => entry.delivered === undefined)
      .filter((entry) => entry.receipt === undefined || entry.receipt?.phase === 'done')
      .filter((entry) => entry.ready !== undefined || entry.receipt !== undefined)
      .sort((a, b) => String(a.ticketId).localeCompare(String(b.ticketId)));
  }
}

/**
 * Modification time of a directory, or 0 when it cannot be read.
 *
 * @param path - directory
 * @returns epoch milliseconds
 */
function mtimeOf(path) {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}
