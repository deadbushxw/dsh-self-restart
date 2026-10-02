/**
 * dsh-self-restart - the Host half.
 *
 * It registers five tools, owns the ticket files, and - the part that makes the
 * feature more than a to-do list - delivers the resume message into the *same*
 * session when the next generation boots.
 *
 * The whole design follows from one fact: a restart cannot be a function call,
 * because the caller does not survive it. So the request goes to disk before the
 * tool returns, a process outside DSH's job object picks it up, and the next
 * generation reads what the previous one left behind. Every step writes what it
 * did, so a reader can always tell how far things got.
 *
 * Nothing here imports a `@deepseek-ai/*` runtime package. Those resolve from the
 * DSH installation rather than from a profile-installed plugin, and a second copy
 * would be a different module instance whose constants and `instanceof` checks
 * disagree with the running Host's. The tool definitions below are therefore the
 * plain object shape `ctx.tools.register` accepts directly, with ordinary JSON
 * Schema instead of the authoring DSL `defineTool` compiles.
 *
 * @module dsh-self-restart
 */

import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { CHANNEL, createRpcRoute, fail, ok } from './channel.js';
import { ConfigStore } from './config.js';
import { JobEscape } from './detect.js';
import { PLUGIN_ID, describeIdentity, dshHome, identityOf, pluginDataDir, pluginRoot, restartsDir } from './identity.js';
import { classifyChanges, compareTrees, describeAction, strongest } from './staleness.js';
import { FILES, TicketStore, newTicketId, normalizeTicket, readJson, writeJsonAtomic } from './ticket.js';
import { normalizeLocale, resumeText } from './template.js';

/** Package name; also the Loader row id. */
export const name = PLUGIN_ID;

/**
 * Services this plugin cannot work without.
 *
 * `tools` to register its surface, `sessions` to flush a session before its
 * process is replaced, and `sessionController` to admit the resume message after
 * the restart. A profile missing any of them leaves the plugin inactive rather
 * than half-working.
 */
export const inject = ['tools', 'sessions', 'sessionController'];

/** Default wait for the browser half to confirm a reload, in milliseconds. */
const RELOAD_ACK_WAIT_MS = 20_000;

/** How long the browser half's long poll is held before it is answered empty. */
const RELOAD_POLL_HOLD_MS = 15_000;

/** How long after boot to wait before delivering, so the agent loop is ready. */
const DELIVER_DELAY_MS = 2_000;

/** How long to wait for a launched restarter to prove it is alive. */
const RESTARTER_PROOF_MS = 8_000;

/** How often the undelivered-ticket watchdog runs. */
const WATCHDOG_MS = 60_000;

/**
 * The restarter's own fixed wait for the replaced instance to disappear.
 *
 * It comes from `tools/restarter.ps1` step 4 and is the one wait in that script
 * that is not read from the ticket. Mirrored here because the budget below has to
 * cover the whole life of a healthy restarter.
 */
export const RESTARTER_GONE_WAIT_MS = 30_000;

/** Slack added to that budget, for process creation, file I/O and clock granularity. */
const RESTARTER_BUDGET_SLACK_MS = 5_000;

/** Where `@deepseek-ai/dsh-sandbox` would be, if this deployment can resolve it. */
const SANDBOX_PACKAGE = '@deepseek-ai/dsh-sandbox';

/**
 * Resolve a logger without assuming one exists.
 *
 * @param ctx - plugin context
 * @returns a logger-shaped object
 */
function resolveLogger(ctx) {
  const logger = ctx?.logger;
  if (logger && typeof logger.info === 'function') return logger;
  const tag = `[${PLUGIN_ID}]`;
  return {
    debug: (message) => console.debug(`${tag} ${message}`),
    info: (message) => console.info(`${tag} ${message}`),
    warn: (message) => console.warn(`${tag} ${message}`),
    error: (message) => console.error(`${tag} ${message}`),
  };
}

/**
 * Drop keys whose value is `undefined`.
 *
 * Tool results are validated against their declared output schema before they are
 * rendered, and a key that "exists but is undefined" is a needless way to fail. A
 * result is built from optional pieces, so this is the rule that keeps it
 * conforming.
 *
 * @param object - the candidate result
 * @returns a copy without undefined values
 */
export function compact(object) {
  const result = {};
  for (const [key, value] of Object.entries(object)) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}

/**
 * List the files that constitute a plugin's running code.
 *
 * Only `lib/**`, `package.json`, and `cordis.patch.yml` can change behaviour.
 * `tools/**` is deliberately excluded: the restarter is launched from disk every
 * time, so editing it needs no reload at all. `test/**` is not loaded at all.
 *
 * @param dir - package root
 * @returns relative paths with forward slashes
 */
export function collectRuntimeFiles(dir) {
  const files = [];
  for (const name of ['package.json', 'cordis.patch.yml']) {
    if (existsSync(join(dir, name))) files.push(name);
  }
  const walk = (relative) => {
    let entries;
    try {
      entries = readdirSync(join(dir, relative), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const next = `${relative}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
        walk(next);
      } else if (entry.isFile()) {
        files.push(next);
      }
    }
  };
  walk('lib');
  return files.sort();
}

/**
 * Whether a file was written after this process started.
 *
 * This is the only honest answer available without a baseline recorded on the
 * previous boot: a file whose modification time is newer than the running
 * generation cannot have been part of what that generation loaded.
 *
 * @param path - file
 * @param sinceMs - the process's start time
 * @returns true when the file is newer
 */
export function modifiedSince(path, sinceMs) {
  try {
    return statSync(path).mtimeMs > sinceMs;
  } catch {
    return false;
  }
}

/**
 * SHA-256 of each named file under one directory.
 *
 * @param dir - package root
 * @param files - relative paths
 * @returns `{ [relative]: sha256 }`, with an empty string for a file that vanished
 */
export function hashRuntimeFiles(dir, files) {
  const result = {};
  for (const relative of files) {
    try {
      result[relative] = createHash('sha256').update(readFileSync(join(dir, relative))).digest('hex');
    } catch {
      result[relative] = '';
    }
  }
  return result;
}

/**
 * Whether a process id names a process that is still running.
 *
 * `process.kill(pid, 0)` is the portable existence check - Node maps it to
 * `OpenProcess` on Windows - and it never touches the target. The three-way
 * answer is the point: "gone" is what lets a generation report that a restart it
 * armed never happened, while "cannot be told" must not be read as either.
 *
 * @param pid - candidate process id
 * @returns true, false, or undefined when it could not be determined
 */
export function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'ESRCH' ? false : undefined;
  }
}

/**
 * How long a healthy restarter can still be working after its ticket was written.
 *
 * Derived from the ticket's own timeouts rather than guessed: the script waits for
 * the readiness gate, then for a graceful close, then for the old instance to
 * disappear, then for the new generation's boot record. Once that budget is spent,
 * a restart that was going to finish has finished, and a generation that is still
 * running is one whose restart is never coming.
 *
 * @param ticket - a normalized ticket
 * @returns milliseconds
 */
export function restarterBudgetMs(ticket) {
  return (
    (ticket?.deadlineMs ?? 90_000) + (ticket?.gracefulMs ?? 15_000) + RESTARTER_GONE_WAIT_MS + (ticket?.bootMs ?? 120_000) + RESTARTER_BUDGET_SLACK_MS
  );
}

/**
 * The command line the restarter is launched with.
 *
 * Exported so the argument list can be asserted without starting anything.
 *
 * `-WindowStyle Hidden` is deliberate and is the second layer under the WMI
 * startup record in `lib/detect.js`: whatever primitive is chosen, the PowerShell
 * that becomes the restarter must not put a window on the desktop. A visible
 * window is a thing a person can close or Ctrl+C, and either of those kills the
 * restart between "DSH was asked to close" and "DSH was started again". Measured
 * on Windows 11: without the flag the created console reports
 * `IsWindowVisible() = true`, with it `false`.
 *
 * @param restarterScript - absolute path of `tools/restarter.ps1`
 * @param ticketDir - the ticket directory it is told to work on
 * @returns the argument vector
 */
export function restarterArgs(restarterScript, ticketDir) {
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', restarterScript, '-TicketDir', ticketDir];
}

/**
 * Mount the plugin.
 *
 * @param ctx - plugin context
 * @param config - the Loader row's `config`
 */
export function apply(ctx, config) {
  const log = resolveLogger(ctx);
  const startedAt = Date.now();
  const root = pluginRoot();
  const dataDir = pluginDataDir({ home: dshHome() });
  const restarterScript = join(root, 'tools', 'restarter.ps1');
  const probeScript = join(root, 'tools', 'job-probe.ps1');
  const runtimeFiles = collectRuntimeFiles(root);

  const configStore = new ConfigStore({
    rowConfig: config,
    filePath: join(dataDir, 'config.json'),
    log,
  });

  const tickets = new TicketStore({ root: restartsDir(dataDir), log });
  const identity = identityOf();

  /** The one ticket this process generation is trying to complete. */
  const active = { ticket: undefined };
  /**
   * The restarter this generation created for its own ticket, when it created one.
   *
   * Kept so the generation that armed a restart can tell "still in flight" from
   * "gave up" - which is what decides whether it is allowed to report the outcome
   * itself. See {@link restartInFlight}.
   */
  let armedRestarter = undefined;
  /** Pending browser request, or undefined. */
  let pendingRequest = undefined;
  /** The resolver waiting on that request's acknowledgement. */
  let pendingWaiter = undefined;
  /** Long-poll waiters belonging to the browser half. */
  let pollers = [];
  /** Whether the browser half has ever called this Host in this generation. */
  let browserReachable = false;
  /** Tail of the delivery queue; see {@link serializeDelivery}. */
  let deliveryQueue = Promise.resolve();

  /**
   * Run one delivery attempt at a time inside this process.
   *
   * Three things can want the same ticket at the same moment: the boot timer, the
   * watchdog, and a request from the browser half. The deterministic request id
   * makes a *sequential* retry safe, but not a concurrent one: two calls can both
   * find no matching message in the inbox before either has appended to it, and
   * then the session receives two copies of the resume message. One lock in the
   * only process that can deliver closes that window, and costs nothing because
   * delivery is rare and short.
   *
   * @param task - the attempt
   * @returns whatever the attempt returns
   */
  function serializeDelivery(task) {
    const run = deliveryQueue.then(task, task);
    deliveryQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * The PowerShell to use.
   *
   * `powershell.exe` is present on every supported Windows install and the
   * scripts are written for 5.1; `pwsh` is honoured when configured.
   *
   * @returns an executable name or path
   */
  function powershellPath() {
    const configured = configStore.config.restart.powershellPath;
    if (typeof configured === 'string' && configured.trim() !== '') return configured.trim();
    return process.platform === 'win32' ? 'powershell.exe' : 'pwsh';
  }

  /**
   * Run one PowerShell script and collect its result.
   *
   * `execFile` is used rather than a shell so the script travels as a single argv
   * element: no quoting layer can reinterpret it, and no metacharacter in a path
   * can escape into a command.
   *
   * @param script - the script text
   * @returns `{ code, stdout, stderr }`
   */
  function runPowerShell(script) {
    return new Promise((resolve) => {
      execFile(
        powershellPath(),
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
        { windowsHide: true, timeout: 60_000, maxBuffer: 4 * 1024 * 1024 },
        (error, stdout, stderr) => {
          resolve({
            code: typeof error?.code === 'number' ? error.code : error ? 1 : 0,
            stdout: String(stdout ?? ''),
            stderr: String(stderr ?? error?.message ?? ''),
          });
        },
      );
    });
  }

  const escape = new JobEscape({
    platform: process.platform,
    powershellPath: powershellPath(),
    probeScript,
    workDir: dataDir,
    runPowerShell,
    spawn,
    allowScheduledTask: false,
    allowDetached: false,
    // A child of this process reports this id as its parent, which is how the
    // probe tells "created outside this process" from "created by this process".
    selfPid: process.pid,
    log,
  });

  /**
   * Ask the approval service to allow a destructive operation, when one can be reached.
   *
   * `@deepseek-ai/dsh-sandbox` ships with DSH and is not resolvable from a
   * profile-installed plugin, so this tries and then reports that no escalation
   * was requested. It never pretends approval happened: the tool's own description
   * states what the operation destroys, and {@link othersActive} independently
   * protects other sessions.
   *
   * @param exec - the tool execution
   * @param justification - one sentence for a human
   * @returns `{ requested, approved?, reason }`
   */
  async function requestEscalation(exec, justification) {
    let approveEscalation;
    try {
      ({ approveEscalation } = await import(SANDBOX_PACKAGE));
    } catch {
      approveEscalation = undefined;
    }
    if (typeof approveEscalation !== 'function') {
      return {
        requested: false,
        reason: `${SANDBOX_PACKAGE} is not resolvable from this plugin, so no escalation was requested; the call remains subject to the session's own permission mode`,
      };
    }
    let effectiveMode;
    try {
      effectiveMode = ctx.get('sandboxPolicy')?.resolve?.(exec.agent === undefined ? {} : { session: exec.agent.session })?.mode;
    } catch {
      effectiveMode = undefined;
    }
    const approved = await approveEscalation(
      { requestedMode: 'danger-full-access', effectiveMode, subject: 'restarting the application', justification },
      { approver: ctx.get('approval'), agent: exec.agent, callId: exec.callId, toolName: exec.toolName ?? 'dsh_restart', signal: exec.signal },
    );
    return { requested: true, approved, reason: `the approval service returned ${JSON.stringify(approved ?? null)}` };
  }

  /**
   * Find sessions that are running and are not the caller's.
   *
   * A restart ends every session's process, and the graceful close deliberately
   * simulates a Windows session end, which makes DSH skip its own quit
   * confirmation. This check is therefore the only thing standing between one
   * session's restart and another session's half-finished turn.
   *
   * The controller's methods take a required `AbortSignal`, and a tool execution
   * may not carry one, so this always passes a real signal rather than letting an
   * `undefined` reach an implementation that will try to use it.
   *
   * @param mine - the calling session id
   * @param signal - the caller's cancellation, when there is one
   * @returns `{ active, unavailable? }`
   */
  async function othersActive(mine, signal) {
    const window = configStore.config.guard.activeWindowMs;
    const cancellation = signal ?? new AbortController().signal;
    try {
      const listed = await ctx.sessionController.list({}, cancellation);
      const items = Array.isArray(listed?.items) ? listed.items : [];
      const now = Date.now();
      const active = items
        .filter((item) => item?.sessionId !== mine)
        .filter((item) => item?.running === true || (window > 0 && Number.isFinite(item?.updatedAt) && now - item.updatedAt < window && item?.agentAvailable === true))
        .map((item) => `${item.sessionId}${item.running === true ? ' (running)' : ' (active recently)'}`);
      return { active };
    } catch (error) {
      return { active: [], unavailable: String(error?.message ?? error) };
    }
  }

  /**
   * Decide which process-creation primitive to use.
   *
   * A configured primitive is still measured: "the user asked for WMI" is not
   * evidence that WMI works on this machine, and the failure mode of assuming it
   * is a restart that silently never happens.
   *
   * @returns the decision from {@link JobEscape.ensure}
   */
  async function choosePrimitive() {
    const settings = configStore.config.restart;
    const wanted = settings.primitive;
    escape.allowScheduledTask = settings.allowScheduledTask;
    escape.allowDetached = wanted === 'detached';
    if (wanted === 'auto') return { ...(await escape.ensure()), verified: true };

    escape.decision = undefined;
    const probe = await escape.probeWith(wanted);
    if (probe.ok && probe.escaped) {
      escape.decision = {
        primitive: wanted,
        escaped: true,
        reason: `the configured primitive ${wanted} was measured and created a process outside this one (parent ${probe.parentPid})`,
        attempts: [probe],
      };
      return { ...escape.decision, verified: true };
    }
    if (wanted === 'detached' && probe.ok) {
      // Overruled deliberately, and recorded as such rather than as a success.
      escape.decision = {
        primitive: 'detached',
        escaped: false,
        reason: `restart.primitive is set to "detached", which makes the restarter an ordinary child of this process. Its probe reported parent ${probe.parentPid} (${probe.parentName ?? 'unknown image'}) and inJob=${probe.inJob}, so it is inside this process's job object: whether it survives DSH exiting depends on that job not being kill-on-close, which nothing inside this process can check. It is being used because it was asked for by name.`,
        attempts: [probe],
      };
      log.warn('dsh-self-restart: using the detached primitive as configured, unverified');
      return { ...escape.decision, verified: false };
    }

    const fallback = await escape.ensure({ force: true });
    return {
      ...fallback,
      verified: fallback.escaped === true,
      reason: `the configured primitive ${wanted} did not produce a process outside this one (${probe.error ?? `parent ${probe.parentPid} (${probe.parentName ?? '?'})`}), so the other primitives were measured instead. ${fallback.reason}`,
    };
  }

  /**
   * Wait for a predicate, honouring an abort signal.
   *
   * @param predicate - the condition
   * @param options - `{ timeoutMs, intervalMs, signal }`
   * @returns whether the predicate became true
   */
  async function waitFor(predicate, { timeoutMs, intervalMs, signal }) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() <= deadline) {
      if (signal?.aborted === true) return false;
      if (predicate()) return true;
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
    return predicate();
  }

  /**
   * The executable's own version file, when the install ships one.
   *
   * @returns the version string, or undefined
   */
  function appVersion() {
    try {
      return readFileSync(join(dirname(identity.appPath ?? ''), 'version'), 'utf8').trim();
    } catch {
      return undefined;
    }
  }

  /**
   * Write the boot record for one ticket: the proof of which generation delivered.
   *
   * Called unconditionally by {@link deliver}, and that is the point. A record that
   * "first writer wins" is a record written by whichever generation happened to get
   * there first - and the generation about to be replaced can get there first, on
   * its way out, which is how a successful restart reported itself as "unchanged".
   * So this always overwrites, so the file describes the process that is running
   * now. What it replaced is named rather than discarded: "a stale record from
   * pid N was here" is exactly the evidence a reader needs afterwards.
   *
   * @param ticketId - the ticket
   * @param previous - the record this write replaces, when there was one
   * @returns the written record
   */
  function writeBoot(ticketId, previous) {
    const previousHostPid = Number.isInteger(previous?.hostPid) ? previous.hostPid : undefined;
    const record = compact({
      v: 1,
      ticketId,
      bootedAt: Date.now(),
      hostPid: process.pid,
      shellPid: identity.shellPid,
      appPath: identity.appPath,
      port: identity.port,
      node: process.versions.node,
      electron: process.versions.electron,
      appVersion: appVersion(),
      profile: identity.profile,
      moduleHash: hashRuntimeFiles(root, runtimeFiles),
      startedAt,
      // Whether this write replaced an earlier generation's record, and whose.
      rewrote: previous === undefined ? undefined : true,
      previousHostPid,
    });
    tickets.write(ticketId, FILES.boot, record);
    tickets.appendLog(
      ticketId,
      compact({ phase: 'boot-record', actor: 'host', hostPid: record.hostPid, rewrote: previous !== undefined, previousHostPid }),
    );
    return record;
  }

  /**
   * The restarter created for one ticket, as far as it can be established.
   *
   * The pid is remembered in this process for a ticket this generation armed, and
   * read back from the ticket's own trail otherwise - the trail is the durable
   * record, and it is what a restart that outlives this process is diagnosed from.
   *
   * @param ticketId - the ticket
   * @returns a process id, or undefined when none was ever recorded
   */
  function restarterPidOf(ticketId) {
    if (armedRestarter !== undefined && armedRestarter.ticketId === ticketId) return armedRestarter.pid;
    const launched = tickets.readLog(ticketId).entries.filter((entry) => entry.phase === 'launched' && Number.isInteger(entry.restarterPid));
    return launched.length === 0 ? undefined : launched[launched.length - 1].restarterPid;
  }

  /**
   * Why this generation must not deliver one ticket's resume message yet.
   *
   * A resume message says what the restart did. Only a generation that is not the
   * one being replaced can say that - except when the replacement is provably over:
   * the restarter that would have performed it is gone and can no longer perform
   * it. That exception is what lets a restart which silently died still report
   * "this did not happen" to the session that asked for it.
   *
   * The distinction is a measurement, not a delay: a live restarter process is
   * still working, a dead one cannot be, and "cannot be told" is deferred only
   * inside the restart's own time budget - after that, a restart that was going to
   * finish has finished.
   *
   * @param ticket - a normalized ticket
   * @returns the reason to wait, or undefined when delivery may proceed
   */
  function restartInFlight(ticket) {
    // A later generation: the restart already happened, and this is its message.
    if (ticket.hostPid !== process.pid) return undefined;

    const pid = restarterPidOf(ticket.ticketId);
    const alive = processAlive(pid);
    if (alive === true) {
      return `the restarter this generation created (pid ${pid}) is still running, so whether the application is closed and reopened is not known yet`;
    }
    if (alive === undefined) {
      const remaining = restarterBudgetMs(ticket) - (Date.now() - ticket.createdAt);
      if (remaining > 0) {
        return `this generation armed the restart and its restarter cannot be shown to be gone (${
          pid === undefined ? 'no restarter process id was ever recorded' : `process ${pid} could not be inspected`
        }), and ${remaining} ms of the restart's own budget remain`;
      }
    }
    return undefined;
  }

  /**
   * Resolve the effective locale for the resume message.
   *
   * @param configured - `auto`, `en`, or `zh`
   * @returns `en` or `zh`
   */
  function resolveLocale(configured) {
    if (configured === 'en' || configured === 'zh') return configured;
    for (const candidate of [process.env.DSH_LOCALE, process.env.LANG, process.env.LC_ALL]) {
      if (typeof candidate === 'string' && candidate !== '') return normalizeLocale(candidate);
    }
    return 'en';
  }

  /**
   * Deliver the resume message for one ticket.
   *
   * The message says what the restart did, so this refuses to send it while the
   * answer is still unknown: a generation whose own restarter is still working
   * defers, and returns without writing anything, so the ticket stays pending and
   * the generation that really runs the new code delivers the message itself. See
   * {@link restartInFlight}.
   *
   * The request id is derived from the ticket id, which is what makes this safe to
   * retry: the session controller compares it against the pending inbox *and* the
   * durable log, so a second attempt - from a later boot, or asked for by the
   * browser half - is answered `{ accepted: true }` without adding a second
   * message.
   *
   * @param entry - a ticket summary from {@link TicketStore.pending}
   * @param options - control
   * @param options.attempt - which attempt this is, for the trail
   * @returns a result describing what happened
   */
  async function deliver(entry, { attempt = 1 } = {}) {
    const ticket = entry.ticket;
    const requestId = `self-restart:${ticket.ticketId}`;

    const inFlight = restartInFlight(ticket);
    if (inFlight !== undefined) {
      tickets.appendLog(ticket.ticketId, { phase: 'delivery-deferred', actor: 'host', attempt, hostPid: process.pid, detail: inFlight });
      return { ok: false, requestId, code: 'restart-in-flight', reason: inFlight, attempt };
    }

    // Written before the text is rendered, and unconditionally: this record is the
    // message's evidence of which generation is speaking, so it must be this one's
    // even when an earlier generation left its own behind.
    const boot = writeBoot(ticket.ticketId, readJson(join(entry.dir, FILES.boot)).value);
    const receipt = readJson(join(entry.dir, FILES.receipt)).value;
    const text = resumeText({
      ticket,
      receipt,
      boot,
      logPath: join(entry.dir, FILES.log),
      directory: entry.dir,
      locale: resolveLocale(configStore.config.resume.locale),
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    try {
      const resolved = await ctx.sessionController.resolveAgent(ticket.sessionId);
      if (resolved !== null && typeof resolved === 'object' && 'error' in resolved) {
        const error = resolved.error;
        const code = error?.code ?? 'session/unknown';
        tickets.appendLog(ticket.ticketId, { phase: 'delivery-failed', actor: 'host', attempt, code });
        return { ok: false, requestId, code, reason: `the session could not be resolved: ${code} ${error?.message ?? ''}`.trim(), attempt };
      }
      await ctx.sessionController.prompt(
        { requestId, sessionId: ticket.sessionId, mode: 'queue', content: [{ type: 'text', text }] },
        controller.signal,
      );
      let flushed = false;
      try {
        flushed = await ctx.sessions.flush(resolved.agent.session);
      } catch (error) {
        tickets.appendLog(ticket.ticketId, { phase: 'delivery-failed', actor: 'host', attempt, code: 'flush-failed' });
        return { ok: false, requestId, code: 'flush-failed', reason: String(error?.message ?? error), attempt };
      }
      tickets.write(ticket.ticketId, FILES.delivered, compact({ v: 1, requestId, acceptedAt: Date.now(), flushed, hostPid: process.pid, attempt }));
      tickets.appendLog(ticket.ticketId, { phase: 'delivered', actor: 'host', attempt, requestId, flushed });
      return { ok: true, requestId, attempt, deliveredTo: ticket.sessionId, durableFlush: flushed };
    } catch (error) {
      const code = error?.code ?? 'internal';
      tickets.appendLog(ticket.ticketId, { phase: 'delivery-failed', actor: 'host', attempt, code, detail: String(error?.message ?? error) });
      return { ok: false, requestId, code, reason: String(error?.message ?? error), attempt };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Deliver every ticket this boot is responsible for.
   *
   * A ticket qualifies when it parsed, is inside its lifetime, has no delivery
   * record, and either the restarter finished successfully or wrote nothing at all
   * - the second case is real, because the restarter can be killed by the very
   * shutdown it caused.
   *
   * @returns one result per ticket
   */
  async function deliverPending() {
    if (configStore.config.resume.enabled !== true) return [];
    return serializeDelivery(async () => {
      const pending = tickets.pending({ ttlMs: configStore.config.restart.ttlMs });
      const results = [];
      for (const entry of pending) {
        const result = await deliver(entry, { attempt: entry.attempt ?? 1 });
        results.push(result);
        (result.ok ? log.info : log.warn).call(log, `dsh-self-restart: resume delivery for ${entry.ticketId}: ${result.ok ? 'accepted' : result.reason}`);
      }
      return results;
    });
  }

  /**
   * Register the readiness gate.
   *
   * The gate exists so the process is not replaced in the middle of writing the
   * turn that asked for the restart. `turn/end` is the right signal: it is
   * appended after the tool result, so a ticket written before the tool returned is
   * already on disk when this fires. `agent/status === 'idle'` is deliberately not
   * used, because a turn also goes idle between steps.
   *
   * @returns the disposer
   */
  function registerReadyGate() {
    return ctx.on(
      'session/event',
      (session, event) => {
        const ticket = active.ticket;
        if (ticket === undefined) return;
        if (session?.id !== ticket.sessionId) return;
        if (event?.type !== 'turn/end') return;
        const kind = event.data?.reason?.kind;
        if (kind !== 'completed') {
          tickets.appendLog(ticket.ticketId, { phase: 'turn-ended', actor: 'host', reasonKind: typeof kind === 'string' ? kind : null, ready: false });
          return;
        }
        void (async () => {
          let flushed = false;
          try {
            flushed = await ctx.sessions.flush(session);
          } catch (error) {
            log.warn(`dsh-self-restart: could not flush ${session.id} before the restart: ${error?.message ?? error}`);
          }
          tickets.write(
            ticket.ticketId,
            FILES.ready,
            compact({ v: 1, readyAt: Date.now(), turnEndSeq: event.seq, turn: event.data?.turn, reasonKind: kind, flushed, forced: false }),
          );
          tickets.appendLog(ticket.ticketId, { phase: 'ready', actor: 'host', flushed, turnEndSeq: event.seq });
          active.ticket = undefined;
        })();
      },
      { global: true },
    );
  }

  /**
   * Start one restart: write the ticket, create the restarter, verify it lived.
   *
   * @param options - the request
   * @returns a structured result; never throws for an expected failure
   */
  async function startRestart({ sessionId, reason, resumeHint, force = false, exec }) {
    const settings = configStore.config;
    if (settings.enabled !== true) return { ok: false, code: 'disabled', reason: 'the plugin is disabled in its configuration' };
    if (process.platform !== 'win32') {
      return { ok: false, code: 'unsupported-platform', reason: `restarting is implemented for Windows only; this Host runs on ${process.platform}` };
    }
    if (active.ticket !== undefined) {
      return { ok: false, code: 'restart-already-pending', ticketId: active.ticket.ticketId, reason: 'a restart is already pending for this process generation' };
    }

    const appPath = settings.restart.appPath !== '' ? settings.restart.appPath : identity.appPath;
    const shellPid = identity.shellPid;
    const port = settings.restart.port !== 0 ? settings.restart.port : identity.port;
    const missing = [];
    if (typeof appPath !== 'string' || appPath === '') missing.push('the executable to relaunch (set restart.appPath)');
    if (!Number.isInteger(shellPid) || shellPid <= 0) missing.push('the window shell process id');
    if (missing.length > 0) {
      return {
        ok: false,
        code: 'identity-incomplete',
        reason: `the restart cannot be prepared because this Host could not identify: ${missing.join('; ')}`,
        identity: describeIdentity(identity),
      };
    }

    const approval = await requestEscalation(exec, `dsh_restart closes and relaunches the application, ending every session's process. Reason given: ${String(reason).slice(0, 200)}`);

    if (force !== true && settings.guard.refuseWhenOthersAreActive === true) {
      const others = await othersActive(sessionId, exec?.signal);
      if (others.active.length > 0) {
        return {
          ok: false,
          code: 'others-active',
          reason: 'other sessions are running or were active recently, and a restart would end their turns. Pass force: true to restart anyway.',
          activeSessions: others.active,
        };
      }
      if (others.unavailable !== undefined) {
        return {
          ok: false,
          code: 'guard-unavailable',
          reason: `the active-session guard could not run (${others.unavailable}), so the restart was refused rather than risking another session's turn. Pass force: true to restart anyway.`,
        };
      }
    }

    const decision = await choosePrimitive();
    if (decision.primitive === undefined) {
      return {
        ok: false,
        code: 'no-out-of-job-primitive',
        reason: `${decision.reason}. Nothing was restarted, because a restarter that dies with DSH cannot bring it back. Set restart.allowScheduledTask to true to allow the Task Scheduler primitive, or restart.primitive to "detached" if you have established that this DSH instance's job object is not kill-on-close.`,
        attempts: decision.attempts.map((attempt) => `${attempt.primitive}: ${attempt.error ?? `parent ${attempt.parentPid ?? '?'} (${attempt.parentName ?? '?'}), inJob=${attempt.inJob}`}`),
      };
    }

    const ticketId = newTicketId(Date.now());
    const draft = {
      v: 1,
      ticketId,
      createdAt: Date.now(),
      reason: typeof reason === 'string' ? reason : '',
      sessionId,
      resumeHint,
      resumeText: '',
      expect: { plugin: PLUGIN_ID, files: hashRuntimeFiles(root, runtimeFiles) },
      shellPid,
      hostPid: process.pid,
      appPath,
      appArgs: settings.restart.appArgs,
      appCwd: settings.restart.appCwd !== '' ? settings.restart.appCwd : (identity.appCwd ?? dirname(appPath)),
      port: port ?? 0,
      readyMode: settings.restart.readyMode,
      closeMode: settings.restart.closeMode,
      deadlineMs: settings.restart.deadlineMs,
      bootMs: settings.restart.bootMs,
      gracefulMs: settings.restart.gracefulMs,
      flushBeforeKill: true,
      createdBy: 'agent tool call',
      callId: exec?.callId,
      primitive: decision.primitive,
    };
    const normalized = normalizeTicket(draft);
    if (!normalized.ok) {
      return { ok: false, code: 'invalid-ticket', reason: `the ticket failed validation, which is a bug in this plugin: ${normalized.error}` };
    }
    const stored = normalized.ticket;
    tickets.create(stored);
    active.ticket = stored;
    tickets.appendLog(
      ticketId,
      compact({
        phase: 'ticket-written',
        actor: 'host',
        primitive: decision.primitive,
        // Whether the primitive was measured to create a process outside ours, or
        // taken on the operator's word. A reader diagnosing a restart that never
        // happened needs to know which it was.
        primitiveVerified: decision.verified === true,
        primitiveReason: decision.reason,
        approval: approval.reason,
        sessionId,
        shellPid,
        hostPid: process.pid,
        appPath,
        port: port ?? 0,
      }),
    );

    let launched;
    try {
      launched = await escape.launchWith(decision.primitive, {
        file: powershellPath(),
        args: restarterArgs(restarterScript, tickets.dirOf(ticketId)),
        tag: ticketId,
      });
    } catch (error) {
      tickets.appendLog(ticketId, { phase: 'launch-failed', actor: 'host', primitive: decision.primitive, detail: String(error?.message ?? error) });
      active.ticket = undefined;
      armedRestarter = undefined;
      return {
        ok: false,
        code: 'launch-failed',
        ticketId,
        primitive: decision.primitive,
        reason: `the restarter could not be created through ${decision.primitive}: ${String(error?.message ?? error)}`,
      };
    }
    tickets.appendLog(ticketId, compact({ phase: 'launched', actor: 'host', primitive: decision.primitive, evidence: launched.evidence, restarterPid: launched.pid }));
    // The one fact that decides, later, whether this generation may speak for the
    // restart: while this process is alive, it is still the restart's only author.
    armedRestarter = compact({ ticketId, pid: launched.pid, at: Date.now() });

    // A launch that returned is not a launch that lived. The restarter writes its
    // first trail line before doing anything else, so the line's appearance is the
    // cheapest proof of life available and its absence is reported at once, rather
    // than leaving the model waiting for a restart that is not coming.
    const alive = await waitFor(() => existsSync(join(tickets.dirOf(ticketId), FILES.log)), { timeoutMs: RESTARTER_PROOF_MS, intervalMs: 150, signal: exec?.signal });
    if (!alive) {
      active.ticket = undefined;
      tickets.appendLog(ticketId, { phase: 'unverified', actor: 'host', detail: `the restarter wrote nothing within ${RESTARTER_PROOF_MS} ms` });
      return {
        ok: false,
        code: 'restarter-unverified',
        ticketId,
        primitive: decision.primitive,
        restarterPid: launched.pid,
        directory: tickets.dirOf(ticketId),
        reason: `a restarter was created through ${decision.primitive} but wrote nothing within ${RESTARTER_PROOF_MS} ms, so nothing is going to restart. Its pid was ${launched.pid ?? 'unknown'}.`,
      };
    }

    return compact({
      ok: true,
      ticketId,
      primitive: decision.primitive,
      primitiveReason: decision.reason,
      restarterPid: launched.pid,
      directory: tickets.dirOf(ticketId),
      approvalRequested: approval.requested,
      next:
        stored.readyMode === 'turn-end'
          ? 'End this turn now with one short sentence. The process is replaced as soon as your turn/end is durable, and the next generation resumes this session.'
          : 'The process will be replaced immediately; end this turn now.',
    });
  }

  /**
   * Scan the profile's plugin rows for changes that need loading.
   *
   * The scan answers two different questions. "Has the installed copy drifted from
   * the directory you edit?" is answered by hashing both trees, which matters
   * because pnpm hard-links a workspace package rather than copying it: the two can
   * be identical bytes that silently stop tracking each other. "Has anything
   * changed since this process loaded?" is answered by comparing modification times
   * against the boot time.
   *
   * @param only - restrict to one package name
   * @returns one entry per plugin
   */
  function scanPlugins(only) {
    const profileDir = identity.profileDir;
    const candidates = [];
    if (typeof profileDir === 'string' && profileDir !== '') {
      const manifest = readJson(join(profileDir, 'package.json')).value;
      for (const [packageName, spec] of Object.entries(manifest?.dependencies ?? {})) {
        if (typeof spec !== 'string' || !spec.startsWith('file:')) continue;
        candidates.push({ packageName, sourceDir: spec.slice('file:'.length) });
      }
    }
    candidates.push({ packageName: PLUGIN_ID, sourceDir: root });

    const entries = [];
    for (const candidate of candidates) {
      if (only !== undefined && candidate.packageName !== only) continue;
      const installedDir = typeof profileDir === 'string' && profileDir !== '' ? join(profileDir, 'node_modules', candidate.packageName) : undefined;
      const installed = installedDir !== undefined && existsSync(installedDir) ? installedDir : undefined;
      const files = collectRuntimeFiles(candidate.sourceDir);
      const changed = files.filter((relative) => modifiedSince(join(candidate.sourceDir, relative), startedAt));
      const comparison = installed === undefined ? { diverged: false, deltas: [], linked: false } : compareTrees({ sourceDir: candidate.sourceDir, installedDir: installed, files });
      const verdict = classifyChanges({
        paths: changed,
        diverged: comparison.diverged,
        clientChanges: configStore.config.staleness.clientChanges,
      });
      entries.push(
        compact({
          plugin: candidate.packageName,
          action: verdict.action,
          changed,
          diverged: comparison.diverged,
          hardLinked: comparison.linked,
          installedDir: installed,
          sourceDir: candidate.sourceDir,
          reasons: verdict.reasons,
        }),
      );
    }
    return entries;
  }

  /**
   * Ask the browser half to do something and wait for its report.
   *
   * The Host cannot push to a page, so the page long-polls `/reload/pending`; this
   * enqueues a request and waits for the acknowledgement the page sends after it
   * acted. A missing page is reported as unconfirmed, never as success: "I asked"
   * and "it happened" are different facts, and only the second is worth reporting.
   *
   * @param request - `{ mode, reason? }`
   * @param waitMs - how long to wait
   * @returns `{ ok, confirmed, requestId, waitedMs, detail }`
   */
  function requestClient(request, waitMs) {
    const timeout = Number.isInteger(waitMs) && waitMs > 0 ? waitMs : RELOAD_ACK_WAIT_MS;
    const requestId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const entry = compact({ requestId, mode: request.mode, reason: request.reason, requestedAt: Date.now() });

    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        pendingWaiter = undefined;
        pendingRequest = undefined;
        pollers.splice(0).forEach((wake) => wake(null));
        resolve(value);
      };
      const timer = setTimeout(() => {
        finish({
          ok: false,
          confirmed: false,
          requestId,
          waitedMs: timeout,
          detail:
            request.mode === 'reload'
              ? 'no browser page answered, so the page was not reloaded: it may be closed, or its half of this plugin may not be loaded'
              : 'no browser page answered, so the retry request was not delivered',
        });
      }, timeout);

      pendingRequest = entry;
      pendingWaiter = (report) => {
        finish({
          ok: report?.ok === true,
          confirmed: report?.ok === true,
          requestId,
          waitedMs: Date.now() - entry.requestedAt,
          detail: report?.detail,
        });
      };
      pollers.splice(0).forEach((wake) => wake(entry));
    });
  }

  /**
   * The five tools.
   *
   * They are plain objects because `@deepseek-ai/dsh-tools` is not resolvable from
   * a profile-installed plugin: `defineTool` would be a second copy of a Host
   * runtime module. The registry accepts this shape directly, and `parameters`
   * below is ordinary JSON Schema rather than the authoring DSL.
   *
   * @returns ready-to-register definitions
   */
  function toolDefinitions() {
    return [
      {
        name: 'dsh_status',
        label: 'DSH restart status',
        definition: {
          name: 'dsh_status',
          description:
            'Report everything dsh-self-restart knows about this DSH process: which process is the Host and which is the window shell, the executable and port a restart would use, how a restarter would be created outside the DSH job object, recent restart tickets and how far each got, and any configuration problems. Read-only. Call it before considering a restart, or when a previous restart needs diagnosing.',
          parameters: { type: 'object', properties: {} },
          output: {
            schema: {
              type: 'object',
              properties: {
                hostPid: { type: 'integer' },
                shellPid: { type: 'integer' },
                platform: { type: 'string' },
                appPath: { type: 'string' },
                port: { type: 'integer' },
                dshHome: { type: 'string' },
                profile: { type: 'string' },
                pluginRoot: { type: 'string' },
                dataDir: { type: 'string' },
                outOfJobPrimitive: { type: 'string' },
                outOfJobMeasured: { type: 'boolean' },
                outOfJobReason: { type: 'string' },
                browserHalfReachable: { type: 'boolean' },
                restartPending: { type: 'boolean' },
                configurationIssues: { type: 'array', items: { type: 'string' } },
                tickets: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      ticketId: { type: 'string' },
                      phase: { type: 'string' },
                      expired: { type: 'boolean' },
                      createdAt: { type: 'integer' },
                      reason: { type: 'string' },
                      sessionId: { type: 'string' },
                      directory: { type: 'string' },
                    },
                    required: ['ticketId', 'phase', 'expired', 'directory'],
                  },
                },
              },
              required: ['hostPid', 'platform', 'dshHome', 'pluginRoot', 'dataDir', 'browserHalfReachable', 'restartPending', 'configurationIssues', 'tickets'],
            },
            render: (_args, value) => [
              {
                type: 'text',
                text: [
                  `Host pid ${value.hostPid}; window shell pid ${value.shellPid ?? '(not discovered)'}; platform ${value.platform}.`,
                  `A restart would relaunch ${value.appPath ?? '(unknown executable)'} on port ${value.port ?? '(unknown)'}.`,
                  // Only a measurement that has actually run can report "none
                  // available". Saying that about a plugin nobody has asked to
                  // restart yet reads as broken when it is merely untested.
                  value.outOfJobMeasured === true
                    ? `Out-of-job process creation: ${value.outOfJobPrimitive ?? 'none available'} - ${value.outOfJobReason}`
                    : `Out-of-job process creation: ${value.outOfJobReason}`,
                  `Browser half reachable: ${value.browserHalfReachable ? 'yes' : 'not yet'}. Restart pending: ${value.restartPending ? 'yes' : 'no'}.`,
                  value.configurationIssues.length === 0 ? 'Configuration: no problems.' : `Configuration issues:\n  - ${value.configurationIssues.join('\n  - ')}`,
                  value.tickets.length === 0
                    ? 'No restart has been recorded.'
                    : `Restarts, newest first:\n${value.tickets.map((entry) => `  ${entry.ticketId}  ${entry.phase}${entry.expired ? ' (expired)' : ''}  ${entry.reason ?? ''}`).join('\n')}`,
                ].join('\n'),
              },
            ],
          },
          async execute() {
            const decision = escape.decision;
            return compact({
              hostPid: process.pid,
              shellPid: identity.shellPid,
              platform: process.platform,
              appPath: identity.appPath,
              // The port a restart would actually use, not just the one this
              // process could derive: the configuration can name one, and the
              // restarter resolves it itself when neither is available. Reporting
              // "unknown" while a restart would use 19387 is the kind of thing a
              // reader reasonably treats as a contradiction.
              port: configStore.config.restart.port !== 0 ? configStore.config.restart.port : identity.port,
              // The identity captured when this generation loaded, not a fresh
              // read: the data directory was decided then, and reporting a
              // different one would point a reader at the wrong place.
              dshHome: identity.dshHome,
              profile: identity.profile,
              pluginRoot: root,
              dataDir,
              outOfJobPrimitive: decision?.primitive,
              outOfJobMeasured: decision !== undefined,
              // "Nothing has asked for a restart yet" and "every primitive was
              // measured and none of them escapes" are different states, and only
              // the second is a problem. Reporting both as "none available" makes a
              // healthy plugin look broken.
              outOfJobReason: decision?.reason ?? 'not measured yet in this process generation; it is measured the first time a restart is requested',
              browserHalfReachable: browserReachable,
              restartPending: active.ticket !== undefined,
              configurationIssues: configStore.issues,
              tickets: tickets.list({ ttlMs: configStore.config.restart.ttlMs }).slice(0, 10).map((entry) =>
                compact({
                  ticketId: entry.ticketId,
                  phase: entry.phase,
                  expired: entry.expired,
                  createdAt: entry.ticket?.createdAt,
                  reason: entry.ticket?.reason,
                  sessionId: entry.ticket?.sessionId,
                  directory: entry.dir,
                }),
              ),
            });
          },
        },
      },

      {
        name: 'dsh_stale_check',
        label: 'Check whether a change needs a restart',
        definition: {
          name: 'dsh_stale_check',
          description:
            "Decide whether a plugin change needs a restart, a page reload, or nothing at all, and say why. Compares each profile plugin's source directory against the copy DSH installed, and each runtime file's modification time against the moment this process started. Read-only. Use it before dsh_apply or dsh_restart.",
          parameters: {
            type: 'object',
            properties: { plugin: { type: 'string', description: 'Restrict the scan to one package name.' } },
          },
          output: {
            schema: {
              type: 'object',
              properties: {
                action: { type: 'string' },
                explanation: { type: 'string' },
                plugins: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      plugin: { type: 'string' },
                      action: { type: 'string' },
                      changed: { type: 'array', items: { type: 'string' } },
                      diverged: { type: 'boolean' },
                      hardLinked: { type: 'boolean' },
                      reasons: { type: 'array', items: { type: 'string' } },
                    },
                    required: ['plugin', 'action', 'changed', 'diverged', 'hardLinked', 'reasons'],
                  },
                },
              },
              required: ['action', 'explanation', 'plugins'],
            },
            render: (_args, value) => [
              {
                type: 'text',
                text: [
                  `Recommended action: ${value.action}. ${value.explanation}`,
                  ...value.plugins.map(
                    (entry) =>
                      `- ${entry.plugin}: ${entry.action}; changed since this process started: ${entry.changed.length === 0 ? 'nothing' : entry.changed.join(', ')}${entry.diverged ? '; the installed copy differs from the source directory' : ''}`,
                  ),
                ].join('\n'),
              },
            ],
          },
          async execute(args) {
            const scanned = scanPlugins(args?.plugin);
            const action = strongest(scanned.map((entry) => entry.action));
            return { action, explanation: describeAction(action), plugins: scanned };
          },
        },
      },

      {
        name: 'dsh_apply',
        label: 'Apply a plugin change with the cheapest action',
        definition: {
          name: 'dsh_apply',
          description:
            "Do the cheapest thing that makes a plugin change take effect, as decided by dsh_stale_check: nothing, ask the browser half to retry its failed module entries, reload the page, or restart DSH. Use dryRun to see the decision without acting. A reload keeps the session, its history and its drafts but closes embedded browser tabs; a restart additionally ends every other session's running turn.",
          parameters: {
            type: 'object',
            properties: {
              plugin: { type: 'string', description: 'Restrict the scan to one package name.' },
              dryRun: { type: 'boolean', description: 'Report the decision without taking any action.' },
              waitMs: { type: 'integer', description: 'How long to wait for the browser half to confirm, in milliseconds.' },
              reason: { type: 'string', description: 'Why the change is being applied; recorded in the ticket when the action is a restart.' },
              resumeHint: { type: 'string', description: 'Handover note for the turn that continues after a restart.' },
              force: { type: 'boolean', description: 'Restart even when other sessions are active.' },
            },
          },
          output: {
            schema: {
              type: 'object',
              properties: {
                action: { type: 'string' },
                explanation: { type: 'string' },
                dryRun: { type: 'boolean' },
                performed: { type: 'boolean' },
                detail: { type: 'string' },
                plugins: { type: 'array', items: { type: 'string' } },
              },
              required: ['action', 'explanation', 'dryRun', 'performed', 'plugins'],
            },
            render: (_args, value) => [
              {
                type: 'text',
                text: `${value.dryRun ? 'Would perform' : 'Performed'} ${value.action}. ${value.explanation}${value.detail === undefined ? '' : ` ${value.detail}`}`,
              },
            ],
          },
          async execute(args, exec) {
            const scanned = scanPlugins(args?.plugin);
            const action = strongest(scanned.map((entry) => entry.action));
            const base = { action, explanation: describeAction(action), dryRun: args?.dryRun === true, plugins: scanned.map((entry) => entry.plugin) };
            if (args?.dryRun === true) return { ...base, performed: false };

            if (action === 'none') return { ...base, performed: false, detail: 'Nothing to do: the change is already live, or the loader applies it on its own.' };

            if (action === 'entries-retry' || action === 'reload-ui') {
              const result = await requestClient({ mode: action === 'entries-retry' ? 'entries-retry' : 'reload', reason: args?.reason }, args?.waitMs);
              return { ...base, performed: result.confirmed, detail: result.detail ?? (result.confirmed ? 'The browser half confirmed it.' : 'The browser half did not confirm it.') };
            }

            const sessionId = exec?.agent?.session?.id ?? process.env.DSH_SESSION_ID;
            if (typeof sessionId !== 'string' || sessionId === '') {
              return { ...base, performed: false, detail: 'This call has no owning session, so there is no conversation to resume into.' };
            }
            const started = await startRestart({ sessionId, reason: args?.reason ?? 'applied by dsh_apply', resumeHint: args?.resumeHint, force: args?.force === true, exec });
            if (started.ok !== true) return { ...base, performed: false, detail: `${started.code}: ${started.reason}` };
            return { ...base, performed: true, detail: `Ticket ${started.ticketId} is armed. End this turn now; this session is resumed after the restart.` };
          },
        },
      },

      {
        name: 'dsh_restart',
        label: 'Restart DSH and continue in this session',
        definition: {
          name: 'dsh_restart',
          description:
            "Restart DSH and then continue in this same conversation. Writes a ticket, hands it to a process created outside DSH's job object, and returns immediately; once your next turn/end is durable the application is closed and started again, and the next generation injects a user message into THIS session so you carry on. WHAT IT DESTROYS: every child process DSH started - shells, MCP servers, background jobs, any service launched from inside DSH - the running turn of every other session, and unsaved browser state. WHAT IT PRESERVES: session history, drafts, and this conversation. Prefer dsh_stale_check first, and a page reload when that is enough. After calling it, end your turn with one short sentence.",
          parameters: {
            type: 'object',
            properties: {
              reason: { type: 'string', description: 'Why the restart is needed. Recorded in the ticket and shown in the resume message.' },
              resumeHint: { type: 'string', description: 'One or two sentences telling the next turn what was in progress and what to do next.' },
              force: { type: 'boolean', description: 'Restart even when other sessions are running or were active recently.' },
            },
            required: ['reason'],
          },
          output: {
            schema: {
              type: 'object',
              properties: {
                ok: { type: 'boolean' },
                code: { type: 'string' },
                reason: { type: 'string' },
                ticketId: { type: 'string' },
                primitive: { type: 'string' },
                primitiveReason: { type: 'string' },
                restarterPid: { type: 'integer' },
                directory: { type: 'string' },
                approvalRequested: { type: 'boolean' },
                next: { type: 'string' },
                identity: { type: 'string' },
                activeSessions: { type: 'array', items: { type: 'string' } },
                attempts: { type: 'array', items: { type: 'string' } },
              },
              required: ['ok'],
            },
            render: (_args, value) => [
              {
                type: 'text',
                text: value.ok
                  ? `Restart armed as ${value.ticketId}, created through ${value.primitive}. ${value.next}`
                  : `The restart was not armed: ${value.code}. ${value.reason}`,
              },
            ],
          },
          async execute(args, exec) {
            const sessionId = exec?.agent?.session?.id ?? process.env.DSH_SESSION_ID;
            if (typeof sessionId !== 'string' || sessionId === '') {
              return { ok: false, code: 'no-session', reason: 'This call has no owning session, so there is no conversation to resume into.' };
            }
            if (typeof args?.reason !== 'string' || args.reason.trim() === '') {
              return { ok: false, code: 'reason-required', reason: 'A reason is required: it is written into the ticket and shown in the resume message.' };
            }
            return startRestart({ sessionId, reason: args.reason, resumeHint: args.resumeHint, force: args.force === true, exec });
          },
        },
      },

      {
        name: 'dsh_ui_reload',
        label: 'Reload the browser page',
        definition: {
          name: 'dsh_ui_reload',
          description:
            'Reload the browser page and verify that it came back. Use it for a stuck or confused interface, or after a client-side change the automatic reloader did not pick up. The reload keeps session history, drafts and any running turn; it closes embedded browser tabs. It does NOT load Host-side changes - use dsh_restart for those. Reports "reloaded" only when the page reported itself back; otherwise it says the reload was not confirmed.',
          parameters: {
            type: 'object',
            properties: {
              waitMs: { type: 'integer', description: 'How long to wait for the page to come back, in milliseconds. Defaults to 20000.' },
              reason: { type: 'string', description: 'Why the page is being reloaded.' },
            },
          },
          output: {
            schema: {
              type: 'object',
              properties: {
                reloaded: { type: 'boolean' },
                requestId: { type: 'string' },
                waitedMs: { type: 'integer' },
                reason: { type: 'string' },
                detail: { type: 'string' },
              },
              required: ['reloaded', 'requestId', 'waitedMs'],
            },
            render: (_args, value) => [
              {
                type: 'text',
                text: value.reloaded
                  ? `The page reloaded and reported itself back after ${value.waitedMs} ms.${value.detail === undefined ? '' : ` ${value.detail}`}`
                  : `The reload was NOT confirmed after ${value.waitedMs} ms. ${value.detail ?? ''}`.trim(),
              },
            ],
          },
          async execute(args) {
            const result = await requestClient({ mode: 'reload', reason: args?.reason }, args?.waitMs);
            return compact({ reloaded: result.confirmed, requestId: result.requestId, waitedMs: result.waitedMs, detail: result.detail });
          },
        },
      },

      {
        name: 'dsh_selfcheck',
        label: 'Verify that a restart loaded new code',
        definition: {
          name: 'dsh_selfcheck',
          description:
            "Verify that a restart actually loaded new code, and report how far the restart got. Compares the fingerprint recorded in the ticket against the code running now, and reads the restarter's trail and receipt. Call this as the first thing after a restart, before continuing the task.",
          parameters: {
            type: 'object',
            properties: { ticketId: { type: 'string', description: 'The ticket to check. Defaults to the most recent one.' } },
          },
          output: {
            schema: {
              type: 'object',
              properties: {
                found: { type: 'boolean' },
                ticketId: { type: 'string' },
                effective: { type: 'string' },
                phase: { type: 'string' },
                receiptPhase: { type: 'string' },
                sameProcessGeneration: { type: 'boolean' },
                reasons: { type: 'array', items: { type: 'string' } },
                changedFiles: { type: 'array', items: { type: 'string' } },
                trail: { type: 'array', items: { type: 'string' } },
              },
              required: ['found', 'effective', 'reasons', 'changedFiles', 'trail'],
            },
            render: (_args, value) => [
              {
                type: 'text',
                text: value.found
                  ? [
                      `Ticket ${value.ticketId}: phase ${value.phase}, restarter phase ${value.receiptPhase ?? '(none)'}.`,
                      `The code running now ${value.effective === 'yes' ? 'matches' : value.effective === 'no' ? 'does NOT match' : 'cannot be compared with'} the fingerprint recorded before the restart.`,
                      value.sameProcessGeneration === true ? 'This is the SAME process generation that wrote the ticket, so nothing was restarted.' : 'This is a later process generation.',
                      ...value.reasons.map((reason) => `- ${reason}`),
                      ...value.trail.map((line) => `  ${line}`),
                    ].join('\n')
                  : `No restart ticket was found${value.ticketId === undefined ? '' : ` with id ${value.ticketId}`}.`,
              },
            ],
          },
          async execute(args) {
            const all = tickets.list({ ttlMs: configStore.config.restart.ttlMs });
            const entry = args?.ticketId === undefined ? all[0] : all.find((candidate) => candidate.ticketId === args.ticketId);
            if (entry === undefined) return { found: false, effective: 'unknown', reasons: [], changedFiles: [], trail: [] };

            const current = hashRuntimeFiles(root, runtimeFiles);
            const expected = entry.ticket?.expect?.files ?? {};
            const comparable = Object.keys(expected).length > 0;
            const changedFiles = Object.keys(expected).filter((file) => expected[file] !== '' && current[file] !== expected[file]);
            const sameGeneration = entry.ticket?.hostPid === process.pid;
            const reasons = [];
            if (!comparable) reasons.push('the ticket recorded no fingerprint, so effectiveness cannot be judged from it');
            if (changedFiles.length > 0) reasons.push(`these files differ from the recorded fingerprint: ${changedFiles.join(', ')}`);
            if (entry.boot === undefined) reasons.push('no boot record was found for this ticket, so no later generation has announced itself against it');
            if (sameGeneration) reasons.push('the ticket names the running Host process id, so this is the generation that asked for the restart');
            if (entry.receipt?.forced === true) reasons.push('the restarter recorded a forced restart, so the previous turn may be truncated');

            const trail = tickets.readLog(entry.ticketId).entries.map((record) => `${record.phase ?? '?'} @${record.ts ?? '?'}${record.detail === undefined ? '' : ` ${record.detail}`}`);
            return compact({
              found: true,
              ticketId: entry.ticketId,
              effective: !comparable ? 'unknown' : changedFiles.length === 0 ? 'yes' : 'no',
              phase: entry.phase,
              receiptPhase: entry.receipt?.phase,
              sameProcessGeneration: sameGeneration,
              reasons,
              changedFiles,
              trail: trail.slice(-12),
            });
          },
        },
      },
    ];
  }

  /**
   * Register the tools and the browser-facing route.
   *
   * @returns the disposer
   */
  function registerSurface() {
    const disposers = [];
    for (const { label, definition } of toolDefinitions()) {
      disposers.push(ctx.tools.register(definition));
      log.debug(`dsh-self-restart: registered ${label}`);
    }

    // The route is registered in a scope that can resolve `webServer`; the plugin's
    // own context cannot, which is why `connection.rpc.handle` is not used here.
    ctx.inject(['webServer', 'connection'], (scoped) => {
      const handler = {
        async hello() {
          browserReachable = true;
          return ok({ plugin: PLUGIN_ID, hostPid: process.pid, hasPendingRequest: pendingRequest !== undefined });
        },
        async status() {
          browserReachable = true;
          const ttlMs = configStore.config.restart.ttlMs;
          return ok({
            hostPid: process.pid,
            shellPid: identity.shellPid ?? null,
            platform: process.platform,
            // The restart this generation has armed but not yet performed.
            restartPending: active.ticket !== undefined,
            pendingRestartTicket: active.ticket?.ticketId ?? null,
            // Resume messages an earlier generation could not deliver. The browser
            // half reads this to decide whether to ask for the retry that is the
            // second of the delivery chain's three layers. An empty list when resume
            // delivery is switched off, so the page does not ask for what the Host
            // has been told not to do.
            undeliveredTickets: configStore.config.resume.enabled === true ? tickets.pending({ ttlMs }).map((entry) => entry.ticketId) : [],
            tickets: tickets.list({ ttlMs }).slice(0, 5).map((entry) => ({ ticketId: entry.ticketId, phase: entry.phase })),
          });
        },
        async reloadPending() {
          browserReachable = true;
          if (pendingRequest !== undefined) return ok({ request: pendingRequest });
          const held = await new Promise((resolve) => {
            const wake = (value) => resolve(value);
            pollers.push(wake);
            const timer = setTimeout(() => {
              pollers = pollers.filter((entry) => entry !== wake);
              resolve(null);
            }, RELOAD_POLL_HOLD_MS);
            timer.unref?.();
          });
          return ok({ request: held });
        },
        async reloadAck(payload) {
          browserReachable = true;
          if (pendingRequest === undefined || (payload?.requestId !== undefined && payload.requestId !== pendingRequest.requestId)) {
            return fail('no-such-request', 'The page acknowledged a request this Host is not waiting for.');
          }
          const waiter = pendingWaiter;
          if (typeof waiter !== 'function') return fail('nothing-waiting', 'No caller is waiting on that request.');
          const report = {
            ok: payload?.ok !== false,
            detail: typeof payload?.detail === 'string' ? payload.detail : undefined,
          };
          pendingWaiter = undefined;
          pendingRequest = undefined;
          waiter(report);
          return ok({ acknowledged: true });
        },
        async deliverRetry(payload) {
          browserReachable = true;
          if (configStore.config.resume.enabled !== true) {
            return fail('resume-disabled', 'Resume delivery is switched off in this plugin\'s configuration.');
          }
          // Serialized with the Host's own attempts, because the browser half can
          // ask for this at the same moment the watchdog does.
          return serializeDelivery(async () => {
            const pending = tickets.pending({ ttlMs: configStore.config.restart.ttlMs });
            const target = payload?.ticketId === undefined ? pending[0] : pending.find((entry) => entry.ticketId === payload.ticketId);
            if (target === undefined) return fail('nothing-pending', 'No undelivered restart ticket is waiting.');
            const result = await deliver(target, { attempt: 2 });
            return result.ok ? ok(result) : fail(result.code ?? 'delivery-failed', result.reason ?? 'the resume message could not be delivered');
          });
        },
      };

      const dispose = scoped.effect(
        () =>
          scoped.webServer.register({
            kind: 'prefix',
            path: CHANNEL,
            handler: createRpcRoute({ handler, connection: scoped.connection, log }),
          }),
        `${PLUGIN_ID}: rpc channel`,
      );
      disposers.push(dispose);
    });

    return () => {
      for (const dispose of disposers) {
        try {
          dispose?.();
        } catch (error) {
          log.debug(`dsh-self-restart: a registration refused to dispose: ${error?.message ?? error}`);
        }
      }
    };
  }

  /**
   * Write this generation's own nameplate into the plugin data directory.
   *
   * Per-ticket `boot.json` files are what the restarter and the resume message
   * read; this one describes the running generation when there is no ticket at all.
   *
   * @returns the record
   */
  function writeOwnBootRecord() {
    const record = compact({
      v: 1,
      bootedAt: Date.now(),
      hostPid: process.pid,
      shellPid: identity.shellPid,
      appPath: identity.appPath,
      port: identity.port,
      node: process.versions.node,
      electron: process.versions.electron,
      appVersion: appVersion(),
      profile: identity.profile,
      moduleHash: hashRuntimeFiles(root, runtimeFiles),
      startedAt,
      pendingTickets: tickets.pending({ ttlMs: configStore.config.restart.ttlMs }).map((entry) => entry.ticketId),
    });
    try {
      writeJsonAtomic(join(dataDir, FILES.boot), record);
    } catch (error) {
      log.debug(`dsh-self-restart: could not write its own boot record: ${error?.message ?? error}`);
    }
    return record;
  }

  ctx.effect(
    () => {
      const disposeSurface = registerSurface();
      const offReady = registerReadyGate();

      // The new generation announces itself and resumes the conversation. The
      // delay is small and deliberate: the agent loop has to be able to resume a
      // session before a prompt can be admitted to it.
      const bootTimer = setTimeout(() => {
        writeOwnBootRecord();
        deliverPending().catch((error) => log.error(`dsh-self-restart: resume delivery failed: ${error?.message ?? error}`));
      }, DELIVER_DELAY_MS);
      bootTimer.unref?.();

      // A ticket an earlier boot could not deliver is retried here, with the same
      // request id, so a retry can never duplicate the message. This is the third
      // layer of the delivery chain described in README.md.
      const watchdog = setInterval(() => {
        deliverPending().catch(() => {});
      }, WATCHDOG_MS);
      watchdog.unref?.();

      log.debug(`dsh-self-restart: ready (data directory: ${dataDir})`);

      return () => {
        offReady?.();
        disposeSurface?.();
        clearTimeout(bootTimer);
        clearInterval(watchdog);
      };
    },
    `${PLUGIN_ID} lifecycle`,
  );
}
