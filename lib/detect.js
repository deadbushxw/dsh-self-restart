/**
 * Getting a process out of DSH's job object.
 *
 * This is the one part of the plugin that cannot be done from inside DSH. DSH
 * spawns its children into a Windows job object with kill-on-close semantics, so
 * everything it starts - tools, MCP servers, background services, a restarter -
 * dies with it. A restarter that has to close DSH and then start it again must
 * therefore be created by something that is *not* in that job.
 *
 * There is no API that says "create this outside my job". There are only
 * primitives that happen to create processes elsewhere, and no way to know from
 * the code which of them a given machine allows. So this module measures instead of
 * assuming:
 *
 *   1. `detached`      - an ordinary child process. Free, and correct whenever the
 *                        Host is not itself inside a job.
 *   2. `wmi`           - `Win32_Process.Create`. The new process is parented to
 *                        `WmiPrvSE.exe`, so it inherits nothing from us. Needs
 *                        DCOM, which some enterprise policies refuse.
 *   3. `scheduled-task` - a one-shot task run by the Task Scheduler service, which
 *                        is outside every job by construction. It is the most
 *                        reliable and the only one that changes system state, so it
 *                        is off unless the user turns it on.
 *
 * The decision is made by *evidence*: `tools/job-probe.ps1` is launched through a
 * primitive and asked whether it ended up inside a job. The first primitive that
 * answers "no" wins, and if none does, the plugin says so rather than pretending a
 * process it started will survive.
 *
 * The quoting and script-building helpers are pure and separately tested; the
 * process work takes its `spawn`, clock, and file reads injected, so the tests can
 * drive every path without starting anything or touching the real system.
 *
 * @module dsh-self-restart/detect
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The primitives, most sound first.
 *
 * `wmi` and `scheduled-task` hand the creation to a Windows service, so the new
 * process is provably not our child: it cannot be inside this process's job
 * object, whatever that job is. `detached` is an ordinary child of ours, so it
 * inherits our job - which is only acceptable if DSH's job is not kill-on-close,
 * and that cannot be measured from inside. It is therefore last, and it is not
 * tried at all unless the operator asks for it by name.
 */
export const PRIMITIVES = ['wmi', 'scheduled-task', 'detached'];

/** How long to wait for a probe to write its answer. */
export const PROBE_TIMEOUT_MS = 20_000;

/** How often to look for a probe's answer file. */
export const PROBE_INTERVAL_MS = 120;

/**
 * Quote one argument for a Windows command line.
 *
 * This follows the rules the C runtime's own argument parser uses, because that
 * is what the target process will apply when it splits its command line: wrap in
 * double quotes when the value is empty or contains a space or tab, double every
 * run of backslashes that precedes a quote, and escape embedded quotes.
 *
 * @param value - the argument
 * @returns the quoted form
 */
export function windowsQuoteArgument(value) {
  const text = String(value);
  if (text !== '' && !/[\s"]/u.test(text)) return text;
  let result = '"';
  let backslashes = 0;
  for (const character of text) {
    if (character === '\\') {
      backslashes += 1;
      continue;
    }
    if (character === '"') {
      result += '\\'.repeat(backslashes * 2 + 1);
      result += '"';
      backslashes = 0;
      continue;
    }
    result += '\\'.repeat(backslashes);
    backslashes = 0;
    result += character;
  }
  result += '\\'.repeat(backslashes * 2);
  return `${result}"`;
}

/**
 * Build a full command line from an executable and its arguments.
 *
 * @param file - executable path
 * @param args - arguments
 * @returns the command line
 */
export function windowsCommandLine(file, args = []) {
  return [file, ...args].map(windowsQuoteArgument).join(' ');
}

/**
 * Quote a value for embedding inside a single-quoted PowerShell string.
 *
 * @param value - the value
 * @returns the literal, without surrounding quotes
 */
export function powerShellSingleQuoted(value) {
  return String(value).replace(/'/gu, "''");
}

/**
 * Build the PowerShell that creates a process through WMI.
 *
 * `Win32_Process.Create` is executed by the WMI provider host, so the process it
 * starts is the provider host's child and inherits none of our job membership.
 * `ReturnValue` is checked explicitly: it is `0` on success and a meaningful
 * failure code otherwise, and ignoring it is how a restart silently never happens.
 *
 * The creation also asks for a **hidden window**, through a client-side
 * `Win32_ProcessStartup` with `ShowWindow = 0`. A restarter is a console program,
 * so without that request it appears as a PowerShell window on somebody's desktop
 * for the whole restart - and a window is a thing a person can close or Ctrl+C,
 * which kills the restart after DSH has been asked to close and before it has been
 * started again. The request is made defensively: if this deployment cannot build
 * the startup instance, the process is still created, because a restart that runs
 * (visibly) is worth more than one that refused over a window. The restarter
 * records what its own console looked like in its own trail, so which of the two
 * happened is evidence rather than assumption.
 *
 * @param options - the launch
 * @param options.commandLine - the fully quoted command line
 * @param options.cwd - working directory for the new process
 * @returns a PowerShell script whose stdout is the new process id
 */
export function wmiCreateScript({ commandLine, cwd }) {
  const lines = [
    "$ErrorActionPreference = 'Stop'",
    `$commandLine = '${powerShellSingleQuoted(commandLine)}'`,
  ];
  if (typeof cwd === 'string' && cwd !== '') {
    lines.push(`$workingDirectory = '${powerShellSingleQuoted(cwd)}'`);
    lines.push('$createArgs = @{ CommandLine = $commandLine; CurrentDirectory = $workingDirectory }');
  } else {
    lines.push('$createArgs = @{ CommandLine = $commandLine }');
  }
  // `$createArgs` rather than `$args`: `$args` is an automatic variable, and
  // shadowing it at script scope is a hazard that costs nothing to avoid.
  lines.push('try { $startupInfo = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 } }');
  lines.push('catch { $startupInfo = $null }');
  lines.push('if ($null -ne $startupInfo) { $createArgs.ProcessStartupInformation = $startupInfo }');
  lines.push('$created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments $createArgs');
  lines.push('if ($null -eq $created) { Write-Error "Win32_Process.Create returned nothing"; exit 3 }');
  lines.push('if ($created.ReturnValue -ne 0) { Write-Error "Win32_Process.Create failed with code $($created.ReturnValue)"; exit 4 }');
  lines.push('Write-Output ([int]$created.ProcessId)');
  return lines.join('\n');
}

/**
 * Build the PowerShell that registers and immediately runs a one-shot task.
 *
 * The task is deleted right after being started, so nothing is left behind: the
 * already-running copy is unaffected by its registration disappearing.
 *
 * @param options - the launch
 * @param options.taskName - a unique task name
 * @param options.commandLine - the fully quoted command line
 * @param options.cwd - working directory, applied by prefixing a `cd`
 * @returns a PowerShell script
 */
export function scheduledTaskScript({ taskName, commandLine, cwd }) {
  const inner = typeof cwd === 'string' && cwd !== '' ? `cmd /c cd /d "${cwd}" && ${commandLine}` : commandLine;
  return [
    "$ErrorActionPreference = 'Stop'",
    `$name = '${powerShellSingleQuoted(taskName)}'`,
    `$action = '${powerShellSingleQuoted(inner.replace(/"/gu, '\\"'))}'`,
    '$create = schtasks /Create /TN $name /SC ONCE /ST 00:00 /TR $action /F 2>&1',
    'if ($LASTEXITCODE -ne 0) { Write-Error "schtasks /Create failed: $create"; exit 5 }',
    '$run = schtasks /Run /TN $name 2>&1',
    'if ($LASTEXITCODE -ne 0) { Write-Error "schtasks /Run failed: $run"; exit 6 }',
    'schtasks /Delete /TN $name /F | Out-Null',
    'Write-Output "scheduled-task"',
  ].join('\n');
}

/**
 * Read a probe's answer file.
 *
 * @param text - the file's contents
 * @returns `{ ok: true, inJob, pid, parentName }` or `{ ok: false, error }`
 */
export function parseProbe(text) {
  let value;
  try {
    value = JSON.parse(String(text).trim());
  } catch (error) {
    return { ok: false, error: `probe output is not JSON: ${String(error?.message ?? error)}` };
  }
  if (value === null || typeof value !== 'object') return { ok: false, error: 'probe output is not an object' };
  if (typeof value.inJob !== 'boolean') return { ok: false, error: 'probe output has no boolean inJob field' };
  return {
    ok: true,
    inJob: value.inJob,
    queryOk: value.queryOk === true,
    pid: Number.isInteger(value.pid) ? value.pid : undefined,
    parentPid: Number.isInteger(value.parentPid) ? value.parentPid : undefined,
    parentName: typeof value.parentName === 'string' ? value.parentName : undefined,
    error: typeof value.queryError === 'string' ? value.queryError : undefined,
  };
}

/**
 * One sentence about a primitive, for a tool result or a log line.
 *
 * @param primitive - primitive name
 * @returns the sentence
 */
export function describePrimitive(primitive) {
  switch (primitive) {
    case 'detached':
      return 'An ordinary detached child of this process, which inherits its job object and survives only if that job is not kill-on-close';
    case 'wmi':
      return 'Win32_Process.Create, which hands creation to the WMI provider host';
    case 'scheduled-task':
      return 'A one-shot scheduled task, created and started by the Task Scheduler service and deleted immediately afterwards';
    default:
      return `Unknown primitive ${JSON.stringify(primitive)}`;
  }
}

/**
 * Create processes outside DSH's job, measuring which primitive works.
 *
 * The measurement is cached per plugin instance: it costs one short PowerShell
 * process per primitive, it cannot be done any cheaper, and the answer cannot
 * change while this process lives.
 */
export class JobEscape {
  /**
   * @param options - wiring
   * @param options.platform - `process.platform`; only `win32` is supported
   * @param options.powershellPath - the PowerShell to run probes and WMI calls with
   * @param options.probeScript - absolute path of `tools/job-probe.ps1`
   * @param options.workDir - directory for probe answer files
   * @param options.runPowerShell - `(script) => Promise<{ code, stdout, stderr }>`
   * @param options.spawn - `child_process.spawn`, injectable for tests
   * @param options.readFile - injectable file read
   * @param options.sleep - injectable delay
   * @param options.now - injectable clock
   * @param options.allowScheduledTask - whether the scheduled-task primitive may be used
   * @param options.allowDetached - whether an ordinary detached child may be used
   * @param options.selfPid - this process's id, so a child of ours is recognisable
   * @param options.log - logger
   */
  constructor({
    platform,
    powershellPath,
    probeScript,
    workDir,
    runPowerShell,
    spawn,
    readFile = (path) => readFileSync(path, 'utf8'),
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now = () => Date.now(),
    allowScheduledTask = false,
    allowDetached = false,
    selfPid = process.pid,
    log,
  } = {}) {
    this.platform = platform;
    this.powershellPath = powershellPath;
    this.probeScript = probeScript;
    this.workDir = workDir;
    this.runPowerShell = runPowerShell;
    this.spawn = spawn;
    this.readFile = readFile;
    this.sleep = sleep;
    this.now = now;
    this.allowScheduledTask = allowScheduledTask;
    this.allowDetached = allowDetached;
    this.selfPid = selfPid;
    this.log = log;
    this.decision = undefined;
    this.probed = [];
  }

  /**
   * The primitives worth trying on this machine, most sound first.
   *
   * The whole mechanism is Windows-only, and a non-Windows Host is refused long
   * before it gets here. An ordinary detached child is never chosen automatically
   * because its success rests on an assumption this process cannot check; it
   * appears only when the operator names it.
   *
   * @returns primitive names
   */
  candidates() {
    if (this.platform !== 'win32') return [];
    const names = ['wmi'];
    if (this.allowScheduledTask) names.push('scheduled-task');
    if (this.allowDetached) names.push('detached');
    return names;
  }

  /**
   * Launch a process with one primitive.
   *
   * @param primitive - one of {@link PRIMITIVES}
   * @param options - what to start
   * @param options.file - executable
   * @param options.args - arguments
   * @param options.cwd - working directory
   * @param options.tag - short label used to name a scheduled task
   * @returns `{ pid, evidence }`; throws when the primitive fails
   */
  async launchWith(primitive, { file, args = [], cwd, tag = 'launch' }) {
    const commandLine = windowsCommandLine(file, args);
    if (primitive === 'detached') {
      if (typeof this.spawn !== 'function') throw new Error('no spawn implementation is available');
      const child = this.spawn(file, args, { detached: true, stdio: 'ignore', windowsHide: true, cwd });
      if (typeof child?.unref === 'function') child.unref();
      return { pid: Number.isInteger(child?.pid) ? child.pid : undefined, evidence: 'spawn(detached, stdio=ignore)' };
    }
    if (primitive === 'wmi') {
      const script = wmiCreateScript({ commandLine, cwd });
      const result = await this.runPowerShell(script);
      if (result?.code !== 0) {
        throw new Error(`Win32_Process.Create failed (exit ${result?.code}): ${trimOutput(result)}`);
      }
      const pid = Number.parseInt(String(result.stdout ?? '').trim(), 10);
      return { pid: Number.isInteger(pid) && pid > 0 ? pid : undefined, evidence: 'Invoke-CimMethod Win32_Process.Create' };
    }
    if (primitive === 'scheduled-task') {
      const taskName = `dsh-self-restart-${tag}-${this.now()}`.replace(/[^A-Za-z0-9._-]/gu, '-').slice(0, 200);
      const script = scheduledTaskScript({ taskName, commandLine, cwd });
      const result = await this.runPowerShell(script);
      if (result?.code !== 0) {
        throw new Error(`scheduled task failed (exit ${result?.code}): ${trimOutput(result)}`);
      }
      return { pid: undefined, evidence: `schtasks /Create + /Run, task ${taskName} deleted immediately` };
    }
    throw new Error(`unknown primitive ${JSON.stringify(primitive)}`);
  }

  /**
   * Run the probe through one primitive and read its verdict.
   *
   * The verdict is **parentage**, not the job-membership bit the probe also
   * reports. That bit is not a discriminator: measured on Windows 11,
   * `IsProcessInJob(handle, NULL, …)` answers `true` for `explorer.exe` and for
   * every other process on the machine, so "is in a job" says nothing about
   * whether it is in *this* job. What does mean something is who created the
   * process: a child of ours inherits our job, while one created by the WMI
   * provider host or the Task Scheduler service cannot be inside it.
   *
   * The job bit is still recorded, because it is part of the evidence a reader
   * wants in the trail when a restart goes wrong.
   *
   * @param primitive - primitive to measure
   * @returns the parsed probe result plus `escaped`
   */
  async probeWith(primitive) {
    const out = join(this.workDir, `job-probe-${primitive}-${this.now()}.json`);
    const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', this.probeScript, '-Out', out];
    let pid;
    try {
      ({ pid } = await this.launchWith(primitive, { file: this.powershellPath, args, tag: `probe-${primitive}` }));
    } catch (error) {
      return { ok: false, primitive, escaped: false, error: String(error?.message ?? error) };
    }
    const deadline = this.now() + PROBE_TIMEOUT_MS;
    while (this.now() <= deadline) {
      let text;
      try {
        text = this.readFile(out);
      } catch {
        text = undefined;
      }
      if (typeof text === 'string' && text.trim() !== '') {
        const parsed = parseProbe(text);
        const escaped = parsed.ok && Number.isInteger(parsed.parentPid) && parsed.parentPid !== this.selfPid;
        return { ...parsed, primitive, escaped, pid: parsed.pid ?? pid, out };
      }
      await this.sleep(PROBE_INTERVAL_MS);
    }
    return {
      ok: false,
      primitive,
      escaped: false,
      pid,
      error: `the probe did not write ${out} within ${PROBE_TIMEOUT_MS} ms, which itself means it did not survive being created`,
    };
  }

  /**
   * Decide which primitive to use, measuring once and remembering it.
   *
   * @param options - control
   * @param options.force - re-measure even if a decision is cached
   * @returns `{ primitive?, escaped, reason, attempts }`
   */
  async ensure({ force = false } = {}) {
    if (this.decision !== undefined && !force) return this.decision;
    const attempts = [];
    for (const primitive of this.candidates()) {
      const probe = await this.probeWith(primitive);
      attempts.push(probe);
      this.probed = attempts;
      if (probe.ok && probe.escaped) {
        this.decision = {
          primitive,
          escaped: true,
          reason: `${describePrimitive(primitive)}. A probe it created reported pid ${probe.parentPid} (${probe.parentName ?? 'unknown image'}) as its parent, so it is not a child of this process and cannot share its job object.`,
          attempts,
        };
        this.log?.debug?.(`dsh-self-restart: out-of-job primitive = ${primitive}`);
        return this.decision;
      }
    }
    const detail = attempts
      .map((attempt) => `${attempt.primitive}: ${attempt.ok ? `parent ${attempt.parentPid ?? '?'} (${attempt.parentName ?? '?'}), inJob=${attempt.inJob}` : (attempt.error ?? 'failed')}`)
      .join('; ');
    this.decision = {
      primitive: undefined,
      escaped: false,
      reason: `no primitive produced a process created outside this one (${detail || 'no primitive is available on this platform'})`,
      attempts,
    };
    this.log?.warn?.(`dsh-self-restart: ${this.decision.reason}`);
    return this.decision;
  }
}

/**
 * Collapse a command result into one line for an error message.
 *
 * @param result - `{ stdout, stderr }`
 * @returns the message
 */
function trimOutput(result) {
  const text = `${result?.stderr ?? ''} ${result?.stdout ?? ''}`.replace(/\s+/gu, ' ').trim();
  return text === '' ? '(no output)' : text.slice(0, 300);
}
