/**
 * The file contract: ids, atomic writes, the ticket schema, and the lifecycle
 * classification that every other part of the plugin reads its answer from.
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { after } from 'node:test';

import {
  DEFAULT_TTL_MS,
  FILES,
  TicketStore,
  appendJsonLine,
  isExpired,
  isTicketId,
  newTicketId,
  normalizeTicket,
  phaseOf,
  readJson,
  readJsonLines,
  safeTicketId,
  sanitizeHint,
  writeJsonAtomic,
} from '../lib/ticket.js';
import { cleanupTempDirs, fakeClock, makeTempDir, ticket } from './helpers.mjs';

after(cleanupTempDirs);

test('a ticket id sorts chronologically and is safe to use as a directory name', () => {
  const id = newTicketId(Date.UTC(2026, 9, 1, 22, 15, 0), () => Buffer.from([0x7f, 0x3a]));
  assert.equal(id, '20261001T221500-7f3a');
  assert.equal(isTicketId(id), true);
  assert.equal(safeTicketId(id), id);

  // A later ticket always sorts after an earlier one, which is what lets the
  // queue drain oldest first with a plain string comparison.
  const later = newTicketId(Date.UTC(2026, 9, 2, 0, 0, 0), () => Buffer.from([0x00, 0x01]));
  assert.equal(later < id, false);
});

test('anything that is not a ticket id is refused rather than joined onto a path', () => {
  for (const value of ['', '.', '..', 'a/b', '20261001T221500-7f3a/../../etc', '20261001-7f3a', null, 42]) {
    assert.equal(isTicketId(value), false, `${JSON.stringify(value)} must not be a ticket id`);
    assert.equal(safeTicketId(value), undefined);
  }
});

test('an atomic write leaves no temporary file behind', () => {
  const dir = makeTempDir();
  const file = join(dir, 'ticket.json');
  writeJsonAtomic(file, { hello: 'world' });
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { hello: 'world' });
  assert.deepEqual(readdirSync(dir), ['ticket.json'], 'the .tmp sibling must be renamed away, not left');
});

test('reading JSON distinguishes absent from unreadable', () => {
  const dir = makeTempDir();
  const missing = readJson(join(dir, 'missing.json'));
  assert.equal(missing.found, false);

  const broken = join(dir, 'broken.json');
  writeFileSync(broken, '{ not json');
  const unreadable = readJson(broken);
  assert.equal(unreadable.found, true);
  assert.equal(unreadable.ok, false);
  assert.match(String(unreadable.error), /not valid JSON/);
});

test('a torn trailing line in the trail is skipped, not fatal', () => {
  const dir = makeTempDir();
  const file = join(dir, FILES.log);
  appendJsonLine(file, { phase: 'start' });
  appendJsonLine(file, { phase: 'ready' });
  writeFileSync(file, `${readFileSync(file, 'utf8')}{"phase":"tor`, 'utf8');
  const parsed = readJsonLines(file);
  assert.deepEqual(
    parsed.entries.map((entry) => entry.phase),
    ['start', 'ready'],
  );
  assert.equal(parsed.skipped, 1);
});

test('a ticket is accepted when every field the restarter needs is present', () => {
  const result = normalizeTicket(ticket());
  assert.equal(result.ok, true);
  assert.equal(result.ticket.shellPid, 4384);
  assert.equal(result.ticket.readyMode, 'turn-end');
  assert.equal(result.ticket.closeMode, 'graceful-then-force');
  // A ticket with no working directory still has to be runnable, so the
  // executable's own directory is the fallback.
  const withoutCwd = normalizeTicket(ticket({ appCwd: '' }));
  assert.equal(withoutCwd.ticket.appCwd, 'C:/example');
});

test('a ticket missing anything the restarter needs is refused, and says what', () => {
  for (const [field, value, expected] of [
    ['sessionId', undefined, /sessionId/],
    ['appPath', '', /appPath/],
    ['shellPid', 0, /shellPid/],
    ['hostPid', -1, /hostPid/],
    ['createdAt', 'now', /createdAt/],
    ['ticketId', 'nope', /ticketId/],
    ['port', 70000, /port/],
    ['gracefulMs', 10, /gracefulMs/],
    ['deadlineMs', 0, /deadlineMs/],
  ]) {
    const result = normalizeTicket(ticket({ [field]: value }));
    assert.equal(result.ok, false, `${field}=${JSON.stringify(value)} must be refused`);
    assert.match(result.error, expected);
  }
  assert.equal(normalizeTicket(null).ok, false);
  assert.equal(normalizeTicket([]).ok, false);
});

test('a malformed expectation block is dropped instead of poisoning the fingerprint check', () => {
  const result = normalizeTicket(
    ticket({
      expect: { plugin: 7, files: { 'lib/index.js': 'not-a-hash', '../escape.js': 'a'.repeat(64), 'lib/client.js': 'b'.repeat(64) } },
    }),
  );
  assert.equal(result.ok, true);
  assert.deepEqual(Object.keys(result.ticket.expect.files), ['lib/client.js']);
  assert.equal(result.ticket.expect.plugin, undefined);
});

test('a port of zero is a real answer, not a missing one', () => {
  // The Host writes 0 when it cannot work out which port it serves, and the
  // restarter resolves it from the process table. Rejecting it here refused every
  // restart on the first deployment this plugin was pointed at.
  const zero = normalizeTicket(ticket({ port: 0 }));
  assert.equal(zero.ok, true, zero.error);
  assert.equal(zero.ticket.port, 0);

  const known = normalizeTicket(ticket({ port: 19387 }));
  assert.equal(known.ticket.port, 19387);

  // An absent port means the same thing, and is also fine.
  const absent = normalizeTicket(ticket({ port: undefined }));
  assert.equal(absent.ok, true);
  assert.equal(absent.ticket.port, undefined);

  for (const bad of [-1, 65536, 1.5, '19387']) {
    const result = normalizeTicket(ticket({ port: bad }));
    assert.equal(result.ok, false, `port ${JSON.stringify(bad)} must be refused`);
    assert.match(result.error, /port must be a TCP port/);
  }
});

test('a handover hint is collapsed to one bounded line', () => {
  assert.equal(sanitizeHint('  a\n\nb\tc  '), 'a b c');
  assert.equal(sanitizeHint(''), undefined);
  assert.equal(sanitizeHint(7), undefined);
  assert.equal(sanitizeHint('x'.repeat(900)).length, 600);
});

test('expiry is measured against the ticket, not the clock', () => {
  const normalized = normalizeTicket(ticket()).ticket;
  assert.equal(isExpired(normalized, normalized.createdAt + DEFAULT_TTL_MS), false);
  assert.equal(isExpired(normalized, normalized.createdAt + DEFAULT_TTL_MS + 1), true);
  assert.equal(isExpired({}, 1), true, 'a ticket with no creation time is never actionable');
});

test('the phase names the furthest step a restart reached', () => {
  assert.equal(phaseOf({}), 'requested');
  assert.equal(phaseOf({ ready: {} }), 'ready');
  assert.equal(phaseOf({ ready: {}, receipt: { phase: 'done' } }), 'released');
  assert.equal(phaseOf({ ready: {}, receipt: { phase: 'failed' } }), 'failed');
  assert.equal(phaseOf({ ready: {}, receipt: { phase: 'done' }, boot: {} }), 'booted');
  assert.equal(phaseOf({ delivered: {} }), 'delivered');
});

test('the store round-trips a ticket and its receipt through the directory', () => {
  const root = makeTempDir();
  const clock = fakeClock();
  const store = new TicketStore({ root, now: clock.now });
  const normalized = normalizeTicket(ticket()).ticket;

  store.create(normalized);
  assert.equal(store.read(normalized.ticketId).value.ticketId, normalized.ticketId);

  store.appendLog(normalized.ticketId, { phase: 'start', actor: 'restarter' });
  assert.equal(store.readLog(normalized.ticketId).entries[0].phase, 'start');
  assert.equal(store.readLog(normalized.ticketId).entries[0].ts, clock.now());

  store.write(normalized.ticketId, FILES.ready, { readyAt: clock.now(), flushed: true });
  store.write(normalized.ticketId, FILES.receipt, { phase: 'done' });
  store.write(normalized.ticketId, FILES.boot, { hostPid: 999 });

  const [entry] = store.list();
  assert.equal(entry.phase, 'booted');
  assert.equal(entry.expired, false);
  assert.equal(entry.ticket.hostPid, 16932);
});

test('the store refuses an unsafe id and tolerates a missing root', () => {
  const store = new TicketStore({ root: join(makeTempDir(), 'never-created') });
  assert.equal(store.dirOf('../etc'), undefined);
  assert.throws(() => store.create(ticket({ ticketId: '../etc' })), /unsafe ticket id/);
  assert.deepEqual(store.list(), []);
});

test('only tickets that can still be acted on are offered as pending', () => {
  const root = makeTempDir();
  const clock = fakeClock();
  const store = new TicketStore({ root, now: clock.now });

  const deliverable = normalizeTicket(ticket({ ticketId: '20261001T221500-0001', createdAt: clock.now() })).ticket;
  const delivered = normalizeTicket(ticket({ ticketId: '20261001T221500-0002', createdAt: clock.now() })).ticket;
  const expired = normalizeTicket(ticket({ ticketId: '20261001T221500-0003', createdAt: clock.now() - DEFAULT_TTL_MS - 1 })).ticket;
  const neverReady = normalizeTicket(ticket({ ticketId: '20261001T221500-0004', createdAt: clock.now() })).ticket;
  const failed = normalizeTicket(ticket({ ticketId: '20261001T221500-0005', createdAt: clock.now() })).ticket;

  for (const entry of [deliverable, delivered, expired, neverReady, failed]) store.create(entry);
  store.write(deliverable.ticketId, FILES.ready, { readyAt: clock.now() });
  store.write(delivered.ticketId, FILES.ready, { readyAt: clock.now() });
  store.write(delivered.ticketId, FILES.delivered, { requestId: 'r' });
  store.write(expired.ticketId, FILES.ready, { readyAt: clock.now() });
  // `neverReady` deliberately has no ready.json and no receipt.json: the restarter
  // never got as far as writing either, so the request was abandoned.
  store.write(failed.ticketId, FILES.ready, { readyAt: clock.now() });
  store.write(failed.ticketId, FILES.receipt, { phase: 'failed' });

  const pending = store.pending().map((entry) => entry.ticketId);
  // A ticket the restarter never started is still offered when a receipt exists
  // saying it finished: the restarter may have been killed by the shutdown it
  // caused, in which case its receipt is the last thing it wrote.
  assert.deepEqual(pending, [deliverable.ticketId]);
});

test('a ticket the restarter released is offered even without a readiness file', () => {
  const root = makeTempDir();
  const clock = fakeClock();
  const store = new TicketStore({ root, now: clock.now });
  const forced = normalizeTicket(ticket({ ticketId: '20261001T221500-0006', createdAt: clock.now() })).ticket;
  store.create(forced);
  store.write(forced.ticketId, FILES.receipt, { phase: 'done', forced: true });

  const pending = store.pending();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].receipt.forced, true);
});

test('a ticket directory whose ticket.json cannot be read is still listed', () => {
  const root = makeTempDir();
  const store = new TicketStore({ root });
  const dir = join(root, '20261001T221500-0007');
  writeJsonAtomic(join(dir, FILES.ticket), { nonsense: true });

  const [entry] = store.list();
  assert.equal(entry.ticketId, '20261001T221500-0007');
  assert.equal(entry.ticket, undefined);
  assert.equal(entry.expired, true, 'a ticket that cannot be trusted must never be actionable');
  assert.equal(existsSync(join(dir, FILES.ticket)), true);
});

test('junk in the restarts directory is ignored rather than parsed', () => {
  const root = makeTempDir();
  writeJsonAtomic(join(root, 'not-a-ticket', FILES.ticket), ticket());
  writeFileSync(join(root, 'loose-file.txt'), 'hello');
  const store = new TicketStore({ root });
  assert.deepEqual(store.list(), []);
});

test('the ticket remembers which primitive created the restarter', () => {
  // The restarter records the primitive in its own trail, so reading
  // "primitive: ''" beside a restarter pid told a reader nothing about how it was
  // started. The Host knows; the ticket has to carry it.
  const withPrimitive = normalizeTicket(ticket({ primitive: 'wmi' }));
  assert.equal(withPrimitive.ok, true);
  assert.equal(withPrimitive.ticket.primitive, 'wmi');

  const without = normalizeTicket(ticket({ primitive: undefined }));
  assert.equal(without.ticket.primitive, undefined);
  assert.equal(normalizeTicket(ticket({ primitive: '' })).ticket.primitive, undefined);
});
