/**
 * Escaping out of DSH's job object: the pure quoting and script building, plus the
 * measurement loop driven entirely through injected fakes. No process is started,
 * no file outside a temporary directory is written, and nothing on the machine is
 * touched.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  JobEscape,
  PRIMITIVES,
  describePrimitive,
  parseProbe,
  powerShellSingleQuoted,
  scheduledTaskScript,
  windowsCommandLine,
  windowsQuoteArgument,
  wmiCreateScript,
} from '../lib/detect.js';
import { fakeClock, makeTempDir } from './helpers.mjs';

test('command-line quoting follows the rules the target will apply', () => {
  assert.equal(windowsQuoteArgument('plain'), 'plain');
  assert.equal(windowsQuoteArgument('with space'), '"with space"');
  assert.equal(windowsQuoteArgument(''), '""');
  assert.equal(windowsQuoteArgument('a"b'), '"a\\"b"');
  // A run of backslashes only doubles when it precedes a quote.
  assert.equal(windowsQuoteArgument('C:\\dir\\'), 'C:\\dir\\');
  assert.equal(windowsQuoteArgument('C:\\dir with space\\'), '"C:\\dir with space\\\\"');
  assert.equal(windowsQuoteArgument('say "hi"'), '"say \\"hi\\""');
});

test('a full command line quotes the executable and every argument', () => {
  assert.equal(windowsCommandLine('app.exe', ['-a', 'b c']), 'app.exe -a "b c"');
  assert.equal(windowsCommandLine('C:\\Program Files\\App.exe', []), '"C:\\Program Files\\App.exe"');
});

test("a single-quoted PowerShell literal escapes its own quotes", () => {
  assert.equal(powerShellSingleQuoted("it's"), "it''s");
  assert.equal(powerShellSingleQuoted('plain'), 'plain');
});

test('the WMI script checks the return code instead of assuming success', () => {
  const script = wmiCreateScript({ commandLine: '"C:\\App.exe"', cwd: 'C:\\work' });
  assert.match(script, /Invoke-CimMethod -ClassName Win32_Process -MethodName Create/);
  assert.match(script, /ReturnValue -ne 0/);
  assert.match(script, /exit 4/);
  assert.match(script, /ProcessId/);
  assert.match(script, /CurrentDirectory/);
  const withoutCwd = wmiCreateScript({ commandLine: 'app.exe' });
  assert.equal(/CurrentDirectory/.test(withoutCwd), false);
});

test('the WMI script asks for a hidden window, and still creates the process if it cannot', () => {
  const script = wmiCreateScript({ commandLine: 'app.exe', cwd: 'C:\\work' });
  // Hidden through the startup information. This is what keeps a restarter's
  // console window off somebody's desktop, where a stray Ctrl+C or a closed window
  // kills the restart between "DSH was asked to close" and "DSH was started again".
  assert.match(script, /New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly/);
  assert.match(script, /ShowWindow = \[uint16\]0/);
  assert.match(script, /ProcessStartupInformation/);
  // The request is best-effort, and the fallback is deliberate: a deployment that
  // cannot build the startup record still gets its process, and the restarter
  // records in its own trail what its console looked like.
  assert.match(script, /\$startupInfo = \$null/);
  assert.match(script, /if \(\$null -ne \$startupInfo\)/);
  assert.match(script, /Invoke-CimMethod -ClassName Win32_Process -MethodName Create/);
  // `$args` is an automatic variable, so the creation arguments must not use it.
  assert.equal(/\$args = /.test(script), false);
});

test('the scheduled-task script registers, runs and removes the task', () => {
  const script = scheduledTaskScript({ taskName: 'probe-1', commandLine: 'app.exe -x', cwd: 'C:\\work' });
  assert.match(script, /schtasks \/Create/);
  assert.match(script, /schtasks \/Run/);
  assert.match(script, /schtasks \/Delete/);
  assert.match(script, /probe-1/);
  // The working directory is applied inside the task, because a scheduled action
  // has no notion of one of its own.
  assert.match(script, /\$action = 'cmd \/c cd \/d/);
  assert.match(script, /C:\\work/);
});

test('a probe answer is parsed, and a broken one is refused rather than assumed', () => {
  const good = parseProbe('{"inJob":false,"queryOk":true,"pid":10,"parentPid":4,"parentName":"WmiPrvSE.exe"}');
  assert.equal(good.ok, true);
  assert.equal(good.inJob, false);
  assert.equal(good.parentName, 'WmiPrvSE.exe');

  assert.equal(parseProbe('not json').ok, false);
  assert.equal(parseProbe('"a string"').ok, false);
  assert.equal(parseProbe('{"inJob":"yes"}').ok, false);
  const withError = parseProbe('{"inJob":true,"queryOk":false,"queryError":"refused"}');
  assert.equal(withError.ok, true);
  assert.equal(withError.inJob, true);
  assert.equal(withError.error, 'refused');
});

test('every primitive has a sentence that says what it does', () => {
  for (const primitive of PRIMITIVES) {
    const sentence = describePrimitive(primitive);
    assert.ok(sentence.length > 20, primitive);
    // These sentences are the first thing in the reason a ticket records, so they
    // have to begin like a sentence rather than as a fragment spliced into one.
    assert.match(sentence, /^[A-Z]/, `${primitive}: ${sentence}`);
  }
  assert.match(describePrimitive('nonsense'), /[Uu]nknown primitive/);
});

/**
 * Find the `-Out` value in a script or an argument list.
 *
 * The probe's answer path is the only channel these fakes need: whichever way the
 * probe was created, it was told where to write, so the simulation writes there.
 *
 * @param source - a script string or an argument array
 * @returns the path, or undefined
 */
function outPathOf(source) {
  const text = Array.isArray(source) ? source.join(' ') : String(source);
  const match = /-Out (?:'|")?([^\s'"]+)/.exec(text);
  return match === null ? undefined : match[1];
}

/**
 * Build a JobEscape whose process creation and file reads are entirely fake.
 *
 * The probe's answer carries a parent, and the parent is what decides whether the
 * primitive escaped: the harness reports the launcher of whichever primitive was
 * used, exactly as Windows does.
 *
 * @param options - control
 * @param options.inJob - what the probe reports for the job-membership bit
 * @param options.allowScheduledTask - whether the scheduled-task primitive is available
 * @param options.allowDetached - whether the detached primitive is available
 * @param options.failDetached - whether a detached child refuses to start
 * @param options.failWmi - whether Win32_Process.Create fails
 * @param options.selfPid - this process's id
 * @returns the escape plus a record of everything it tried
 */
function harness({ inJob = true, allowScheduledTask = false, allowDetached = false, failDetached = false, failWmi = false, selfPid = 111 } = {}) {
  const clock = fakeClock();
  const attempts = [];
  const files = {};

  /** The parent Windows would report for a process created by this primitive. */
  const launcherOf = (primitive) =>
    primitive === 'wmi'
      ? { parentPid: 6836, parentName: 'WmiPrvSE.exe' }
      : primitive === 'scheduled-task'
        ? { parentPid: 1200, parentName: 'svchost.exe' }
        : { parentPid: selfPid, parentName: 'DeepSeek Harness.exe' };

  const writeAnswer = (primitive, path) => {
    if (path === undefined) return;
    files[path] = JSON.stringify({ inJob, pid: 777, ...launcherOf(primitive) });
  };

  const escape = new JobEscape({
    platform: 'win32',
    powershellPath: 'powershell.exe',
    probeScript: 'C:/plugin/tools/job-probe.ps1',
    workDir: makeTempDir(),
    allowScheduledTask,
    allowDetached,
    selfPid,
    now: clock.now,
    sleep: async (ms) => clock.advance(ms),
    readFile: (path) => {
      if (files[path] === undefined) {
        const error = new Error('ENOENT');
        error.code = 'ENOENT';
        throw error;
      }
      return files[path];
    },
    spawn: (file, args, options) => {
      if (failDetached) throw new Error('spawn refused');
      attempts.push({ primitive: 'detached', file, options });
      writeAnswer('detached', outPathOf(args));
      return { pid: 4242, unref: () => {} };
    },
    runPowerShell: async (script) => {
      const primitive = /Invoke-CimMethod/.test(script) ? 'wmi' : 'scheduled-task';
      attempts.push({ primitive, script });
      if (primitive === 'wmi' && failWmi) return { code: 4, stdout: '', stderr: 'access denied' };
      // Whichever primitive ran, the process it created answers by writing the
      // probe's answer file. Its command line, which carries the -Out path, is
      // embedded in the script either way.
      writeAnswer(primitive, outPathOf(script));
      return { code: 0, stdout: primitive === 'wmi' ? '5150' : 'scheduled-task', stderr: '' };
    },
    log: { warn: () => {}, debug: () => {} },
  });
  return { escape, attempts };
}

test('the primitive that hands creation to a service is the one that is trusted', async () => {
  const { escape, attempts } = harness({ allowScheduledTask: true });
  const decision = await escape.ensure();
  assert.equal(decision.primitive, 'wmi');
  assert.equal(decision.escaped, true);
  assert.match(decision.reason, /WmiPrvSE\.exe/);
  assert.deepEqual(
    attempts.map((attempt) => attempt.primitive),
    ['wmi'],
    'the first primitive that escapes ends the search',
  );
});

test('job membership alone is not treated as evidence, because it is true everywhere', async () => {
  // Measured on Windows 11: `IsProcessInJob(handle, NULL, …)` answers true for
  // explorer.exe and for every other process, so it cannot distinguish "in DSH's
  // job" from "in a job". A probe that reports inJob=true but was created by the
  // WMI provider host has still left this process, and must be accepted.
  const { escape } = harness({ inJob: true });
  const probe = await escape.probeWith('wmi');
  assert.equal(probe.inJob, true);
  assert.equal(probe.escaped, true, 'a service-created process cannot be inside our job');
  assert.equal((await escape.ensure()).primitive, 'wmi');
});

test('a child of this process is not accepted as having escaped', async () => {
  const { escape } = harness({ allowDetached: true });
  const probe = await escape.probeWith('detached');
  assert.equal(probe.ok, true);
  assert.equal(probe.parentPid, 111);
  assert.equal(probe.escaped, false, 'a child of ours inherits our job object');
});

test('the detached primitive is never tried unless it is asked for by name', () => {
  assert.deepEqual(harness().escape.candidates(), ['wmi']);
  assert.deepEqual(harness({ allowScheduledTask: true }).escape.candidates(), ['wmi', 'scheduled-task']);
  assert.deepEqual(harness({ allowDetached: true }).escape.candidates(), ['wmi', 'detached']);
  assert.deepEqual(new JobEscape({ platform: 'linux' }).candidates(), [], 'the whole mechanism is Windows-only');
});

test('when WMI is refused, the scheduled task is measured next', async () => {
  const { escape, attempts } = harness({ allowScheduledTask: true, failWmi: true });
  const decision = await escape.ensure();
  assert.deepEqual(
    attempts.map((attempt) => attempt.primitive),
    ['wmi', 'scheduled-task'],
  );
  assert.equal(decision.primitive, 'scheduled-task');
  assert.match(decision.reason, /svchost\.exe/);
});

test('when nothing escapes, the plugin says so instead of pretending', async () => {
  // WMI refused, and the only other option is an ordinary child of ours, which
  // inherits our job object and therefore proves nothing.
  const { escape } = harness({ allowDetached: true, failWmi: true });
  const decision = await escape.ensure();
  assert.equal(decision.primitive, undefined);
  assert.equal(decision.escaped, false);
  assert.match(decision.reason, /no primitive produced a process created outside this one/);
  assert.equal(decision.attempts.length, 2);
  assert.match(decision.reason, /inJob=true/);
  assert.match(decision.reason, /Win32_Process\.Create failed/);
});

test('the decision is measured once and then remembered', async () => {
  const { escape, attempts } = harness();
  await escape.ensure();
  const count = attempts.length;
  await escape.ensure();
  assert.equal(attempts.length, count, 'a second call must not re-measure');
  await escape.ensure({ force: true });
  assert.ok(attempts.length > count);
});

test('a primitive that fails to start reports its own failure, not a verdict', async () => {
  const { escape } = harness({ failDetached: true, allowDetached: true });
  const probe = await escape.probeWith('detached');
  assert.equal(probe.ok, false);
  assert.equal(probe.escaped, false);
  assert.match(String(probe.error), /spawn refused/);
  // And the search continues rather than giving up on the whole idea.
  assert.equal((await escape.ensure()).primitive, 'wmi');
});

test('a launch that returns a failure code throws instead of reporting a pid', async () => {
  const escape = new JobEscape({
    platform: 'win32',
    powershellPath: 'powershell.exe',
    workDir: makeTempDir(),
    runPowerShell: async () => ({ code: 4, stdout: '', stderr: 'access denied' }),
    spawn: () => ({ pid: 1, unref: () => {} }),
  });
  await assert.rejects(() => escape.launchWith('wmi', { file: 'app.exe', tag: 't' }), /Win32_Process\.Create failed/);
  await assert.rejects(() => escape.launchWith('nonsense', { file: 'app.exe' }), /unknown primitive/);
});

test('a WMI launch reports the process id the provider returned', async () => {
  const escape = new JobEscape({
    platform: 'win32',
    powershellPath: 'powershell.exe',
    workDir: makeTempDir(),
    runPowerShell: async () => ({ code: 0, stdout: '5150\n', stderr: '' }),
    spawn: () => ({ pid: 1, unref: () => {} }),
  });
  const launched = await escape.launchWith('wmi', { file: 'app.exe', cwd: 'C:/work', tag: 't' });
  assert.equal(launched.pid, 5150);
  assert.match(launched.evidence, /Win32_Process\.Create/);
});
