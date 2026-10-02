# dsh-self-restart

**Restart DSH from a tool call, then continue in the same conversation.**

[English](README.en.md) · [中文](README.md)

---

A DSH plugin that changes the answer to "did that take effect?" from a manual
routine into a tool call. It ships both halves of a DSH plugin:

- a **Host half** with six tools: `dsh_status`, `dsh_stale_check`, `dsh_apply`,
  `dsh_restart`, `dsh_ui_reload` and `dsh_selfcheck`, plus the machinery behind
  `dsh_restart`;
- a **browser half** that provides the page-reload entry point the packaged
  desktop build does not have, and that acts as the Host's hands in the page.

The problem it solves is narrow and real. DSH loads a plugin's Host code once, at
process start. There is no way to hot-replace it, the Plugin Manager says so
(`restart-required`), and the user interface already tells you "changes take
effect on the next start". What it does not do is *perform* that next start and
*pick the conversation back up*. That is this plugin.

> **This plugin closes and relaunches the application.** Read
> [What a restart destroys](#what-a-restart-destroys) before you install it. It
> never acts on its own: nothing here restarts anything unless an agent calls
> `dsh_restart`, `dsh_apply` or clicks the reload button.

---

## Table of contents

- [What it does](#what-it-does)
- [Requirements](#requirements)
- [Install](#install)
- [What a restart destroys](#what-a-restart-destroys)
- [How a restart actually works](#how-a-restart-actually-works)
- [Tools](#tools)
- [Configuration](#configuration)
- [The reload control](#the-reload-control)
- [Troubleshooting](#troubleshooting)
- [Repository boundary](#repository-boundary)
- [Development](#development)
- [Known limitations](#known-limitations)
- [Credits](#credits)
- [License](#license)

---

## What it does

Four things, in the order you are likely to want them.

**1. It tells you what a change needs.** `dsh_stale_check` compares every plugin
your profile installed from a directory against the copy DSH is actually loading,
and compares each runtime file's modification time against the moment this
process started. It answers with the cheapest action that would work:

| Answer | Meaning |
|---|---|
| `none` | The loader applies this by itself, or nothing relevant changed. |
| `entries-retry` | A client plugin failed to load; the module loader can retry it in place. |
| `reload-ui` | The page needs to reload. History, drafts and a running turn survive. |
| `restart` | Host code changed. The process has to be replaced. |

**2. It does the cheapest thing.** `dsh_apply` runs that decision rather than
always escalating. A client-only edit does not cost you a restart.

**3. It restarts, and comes back.** `dsh_restart` writes a ticket, hands it to a
process created **outside DSH's job object**, and returns. When your next turn has
ended durably, that process closes DSH gracefully, waits until the shell, the Host
and the HTTP port are all really gone, starts the executable again, and waits for
the new generation to announce itself. The new generation then injects a real user
message into **the same session**, so the agent carries on where it left off -
as a visible user turn, in the same conversation, not a hidden system nudge.

**4. It can reload the page.** The packaged desktop build installs an application
menu with no reload item outside a development build, so neither a user nor an
agent has any way to refresh the interface. `dsh_ui_reload` and a sidebar button
provide one, and report success only when the page actually came back.

---

## Requirements

- **Windows.** Restarting is implemented against Windows process and window
  semantics. On another platform the tools stay registered, `dsh_ui_reload` still
  works, and `dsh_restart` refuses with `unsupported-platform` rather than doing
  something half-correct.
- **A DSH build whose Host runs as a separate process** from the window shell -
  which is how the desktop application is built. The plugin discovers both process
  ids at run time; it does not assume they exist.
- **PowerShell**, present on every supported Windows install. `pwsh` is used
  instead when you configure it.
- No runtime dependencies and no build step. The plugin imports nothing from
  `@deepseek-ai/*`; see [Known limitations](#known-limitations) for why that is a
  deliberate design choice rather than an accident.

---

## Install

Installation is a bundle install: DSH writes the package into the active profile,
registers the loader row, and applies it. Do not hand-edit the profile.

### 1. Get the code onto the machine

```sh
git clone <this-repository-url> "%USERPROFILE%\.dsh\dsh-plugins\dsh-self-restart"
```

Any directory works; the path above is only the same convention the sibling
plugins use. There is no build step and no `npm install`.

### 2. Install it into a profile

Ask the agent in the profile you want it in:

> Install the bundle at `%USERPROFILE%\.dsh\dsh-plugins\dsh-self-restart` with
> `plugin_manager install_bundle`.

Or, in the interface: **Settings → Plugins**, add that directory as a local bundle
and enable it.

`plugin_manager` reports `application: "applied"` when the change is live. If it
reports `restart-required`, restart DSH the ordinary way once - after which this
plugin can do it for you.

### 3. Confirm it works

Ask the agent:

> Call `dsh_status`.

You should see the Host pid, the window shell pid, an executable path, a port, an
out-of-job primitive, and "No restart has been recorded". If the primitive says
"not measured or none available", nothing has been restarted yet, which is normal:
the primitive is measured the first time a restart is actually requested.

The first real test is a restart with nothing depending on it:

> Call `dsh_restart` with the reason "install check", let it run, and then call
> `dsh_selfcheck`.

### Uninstall

```
plugin_manager remove_bundle dsh-self-restart
```

Nothing is left inside the profile. The plugin's own data directory
(`%DSH_HOME%\plugin-data\dsh-self-restart\`) is outside any clone and is not part
of the install; delete it if you want the tickets gone too. If you added a
`config.json` there, that is yours and is not removed either.

---

## What a restart destroys

This is not a soft operation, and pretending otherwise would be the dishonest part
of the plugin.

| Lost | Preserved |
|---|---|
| Every child process DSH started: shells, MCP servers, background jobs, and any service launched from inside DSH. | The session log. Every conversation, including this one, is on disk and survives. |
| The running turn of **every other session**. | Drafts and unsubmitted input, which the browser keeps. |
| Unsaved in-page state, and any embedded browser tab in the sidebar. | The running turn of the session that asked for the restart - it is what gets resumed. |
| The current process generation, its in-memory caches, and any plugin state held only in memory. | Anything you deliberately started outside DSH. |

The last row of the "Lost" column is the reason the design is shaped the way it
is: a service that has to survive a restart cannot be a child of DSH, because DSH
gives its children a job object with kill-on-close semantics. My own first
experiment with this ended with a system-wide text-to-speech service being killed
without a graceful shutdown record, and the plugin still cannot save it - only
DSH's own shutdown being graceful instead of forced is an improvement, not a
rescue.

Because of the second row, `dsh_restart` **refuses** when another session is
running or was active in the last two minutes. `force: true` overrides that, and
records that it did.

Graceful shutdown deliberately simulates a Windows session end, and DSH skips its
own quit confirmation in that state. So this plugin's refusal is the *only* thing
standing between one session's restart and another session's half-finished turn.
That is why the guard exists rather than a dialog.

---

## How a restart actually works

A restart cannot be a function call, because the caller does not survive it. So
the request becomes files, and three parties that never run at the same time read
what the previous one left behind.

```
┌──────────────── DSH: the world that is about to be replaced ────────────────┐
│  window shell (Electron main)                                              │
│   └─ app host (the cordis profile)                                         │
│        └─ dsh-self-restart, Host half                                      │
│             • the six tools                                                 │
│             • the readiness gate: flushes the session on turn/end          │
│             • creates the restarter through a primitive that leaves        │
│               DSH's job object                                             │
│        └─ dsh-self-restart, browser half                                   │
│             • the sidebar reload control                                   │
│             • long-polls the Host and reports the page back                │
└────────────────────────────────────────────────────────────────────────────┘
                              │  a ticket directory
                              ▼
┌──────────────── outside DSH's job object, one short-lived process ──────────┐
│  tools/restarter.ps1                                                       │
│   wait for the readiness gate → close gracefully (WM_ENDSESSION, WM_CLOSE)  │
│   → if that times out, kill the shell and the Host explicitly               │
│   → wait until both are gone AND the port is free                           │
│   → start the executable again                                              │
│   → wait for the new generation's boot record, write a receipt              │
└────────────────────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌──────────────── DSH: the new generation ────────────────────────────────────┐
│  reads the ticket, writes boot.json, admits a user message into the same     │
│  session with a deterministic request id (so a retry can never duplicate it) │
└────────────────────────────────────────────────────────────────────────────┘
```

### The file contract

One directory per restart, under `%DSH_HOME%\plugin-data\dsh-self-restart\restarts\<ticketId>\`:

| File | Written by | What it is |
|---|---|---|
| `ticket.json` | the Host half, before the tool returns | the request: session, pids, executable, port, timeouts, expected fingerprint |
| `ready.json` | the Host half, once the session is flushed | the readiness gate: "it is safe to kill me now" |
| `restarter.log` | the restarter, append-only | the execution trail, one JSON line per step |
| `receipt.json` | the restarter, at the end | the outcome: `done` or `failed`, and why |
| `boot.json` | whichever Host half delivers the resume message - always the one running now | the proof of which process generation spoke: its pid, its start time, its module hashes, and the pid of any earlier record it replaced |
| `delivered.json` | the Host half that admitted the message | the proof that the resume message was admitted |

Every write is "temporary file, flush, rename", so a reader never sees half a
ticket. The restarter only ever appends. A ticket is self-describing: `read` and
`bash` are enough to inspect a failed restart, with the plugin offline.

`boot.json` is rewritten by every delivery attempt, unconditionally, and the pid it
replaced is kept as `previousHostPid`. That is deliberate: a record that "first
writer wins" is written by whichever generation gets there first, and the one about
to be replaced can get there first on its way out. A record whose `hostPid` equals
the ticket's own `hostPid` is the honest answer "no new generation is speaking" -
and the restarter treats such a record as no proof at all, and keeps waiting.

### Why the restarter has to be created outside DSH

DSH puts its children in a Windows job object. Anything it spawns dies with it,
including a restarter - which is useless, because the restarter's whole job is to
outlive DSH.

There is no API for "create this outside my job", only primitives that hand the
creation to somebody else. So the plugin **measures** instead of assuming:

| Primitive | Why it can work | Cost |
|---|---|---|
| `wmi` | `Win32_Process.Create` hands creation to the WMI provider host, so the restarter is not a child of ours and cannot be inside our job object. | A DCOM round trip; some enterprise policies refuse it. **Tried first.** |
| `scheduled-task` | The Task Scheduler service runs the restarter, with the same structural guarantee. | Leaves a trace in the system, so it is **off** unless you enable it. |
| `detached` | An ordinary detached child. It *is* a child of ours, so it inherits our job object - which is fine only if that job is not kill-on-close. | Free, but the assumption cannot be checked from inside. Tried **only** when named. |

### What the measurement actually measures

The obvious signal turns out to be useless, and this was measured rather than
assumed. `IsProcessInJob(handle, NULL, …)` answers "is this process in any job
object", and on Windows 11 that is **`true` for everything** - including
`explorer.exe`:

```
explorer             pid=6520    inJob=True
DeepSeek Harness     pid=4384    inJob=True
pwsh                 pid=51136   inJob=True
```

So "is in a job" cannot distinguish "in DSH's job" from "in a job", and a check
built on it would either pass everything or - as the first version of this plugin
did - fail everything and refuse every restart on every machine.

What *does* mean something is **who created the process**:

```
launched as our own child   -> parent DeepSeek Harness.exe   (our job, whatever it is)
created through WMI         -> parent WmiPrvSE.exe           (a service: not our job)
```

A Windows service process cannot be inside this process's job object, so a process
it creates cannot inherit it. That is the criterion: the probe reports its own
parent, and a primitive wins when the parent is not us. The job bit is still
recorded in `restarter.log` and `receipt.json`, because it is part of the evidence
a reader wants when a restart goes wrong - it just is not the verdict.

If nothing escapes, `dsh_restart` fails with each primitive's own result instead of
pretending a process it started will survive, and names the two ways forward: allow
the scheduled task, or configure `detached` and accept it as unverified. The trail
records which of the two happened.

### Why it waits instead of sleeping

The restarter does not sleep and hope. It polls for three conditions:

1. the shell process is gone,
2. the Host process is gone,
3. the listening port is released.

Starting the executable before all three hold produces a `second-instance` handoff
(the new copy focuses the old one and exits, which looks exactly like "nothing
happened") or a port conflict that needs a human to dismiss. Both are avoided by
waiting rather than guessing.

---

## Tools

| Tool | What it is for |
|---|---|
| `dsh_status` | Read-only. Everything the plugin knows: pids, executable, port, out-of-job primitive, recent tickets, configuration problems. |
| `dsh_stale_check` | Read-only. What needs an action, per plugin, and why. |
| `dsh_apply` | Do the cheapest action. `dryRun: true` reports without acting. |
| `dsh_restart` | Arm a restart. Returns immediately; the restart happens after your turn ends. |
| `dsh_ui_reload` | Reload the page and wait for it to report itself back. |
| `dsh_selfcheck` | After a restart: did the new code load, and how far did the restart get? |

### `dsh_restart` in use

```
dsh_restart({
  reason: "lib/index.js changed: the Host caches module instances",
  resumeHint: "The module split is half done; about to move the ticket helpers out.",
  force: false
})
```

It returns a ticket id and a primitive, and the instruction to **end the turn**.
The plugin deliberately does not end the turn for you: the readiness gate waits for
your `turn/end`, precisely so the tool result and the turn that produced it are on
disk before the process is replaced.

After the restart, the session receives a user turn that looks like this:

```
Restarted and back. Continue where you left off.

Ticket: `20261001T221500-7f3a`
Reason: lib/index.js changed: the Host caches module instances
Process generation: was 16932 -> now 20488

Handover from the previous turn:
- The module split is half done; about to move the ticket helpers out.

Expected fingerprint of the reloaded code:
- `lib/index.js` = `3f0a...`

Do these two things before the actual work:
1. Call `dsh_selfcheck` and compare the fingerprint it reports with the expected
   one above. If they differ, say so plainly - the new code did not load.
2. Read the execution trail and receipt under `.../restarter.log` and if the
   recorded phase is not `done`, say exactly which step it stopped at.

Then continue the task from the handover note.
```

It is a real user message with a durable request id, which has three consequences
worth stating:

- it is **visible**, and the user can disagree with it;
- it is **idempotent** - the session controller deduplicates on that request id
  against both the pending inbox and the durable log, so a retry from a later boot
  or from the browser half cannot produce a second copy;
- it is **templated**. The text is a fixed template plus values the plugin itself
  produced. Nothing outside the current session's own tool call can put arbitrary
  instructions into it.

### Getting the message in: three layers

Delivery is the part that has to work when something else did not, so it has three
independent chances, all sharing one request id:

1. **The Host, at boot.** Two seconds after a new generation starts, it delivers
   every undelivered ticket itself. This is the main path.
2. **The page, twenty seconds later.** The browser half asks the Host to retry if
   anything is still undelivered. A timer is not an event, and this one fires when
   the page comes up - which is when somebody would notice the turn they were
   promised never arrived. It asks the Host rather than writing anything itself,
   and it deliberately waits long enough for layer 1 to win.
3. **The Host, on a watchdog.** A minute after boot and every minute after, the same
   attempt runs again. This is what repairs a transient `session/writer-held`.

All three go through one lock in the Host process. The request id makes a
*sequential* retry safe, but not a concurrent one: two attempts can both find an
empty inbox before either has appended to it, and then the session gets two copies
of the message. `test/host.test.mjs` drives that race directly.

A ticket that was already delivered is simply no longer undelivered, so layers 2 and
3 become no-ops rather than risks.

---

## Configuration

There is no settings *page*. The plugin declares no schema, because a schema would
mean importing a second copy of a Host runtime package - see
[Known limitations](#known-limitations). Configuration is two layers, the later
one winning per field:

1. the plugin row's `config` block in `cordis.patch.yml`, and
2. an optional JSON file you own, **outside this repository**:

   ```
   %DSH_HOME%\plugin-data\dsh-self-restart\config.json
   ```

`%DSH_HOME%` is `%USERPROFILE%\.dsh` by default. The JSON file is re-read while
DSH runs, so you can correct a value without restarting. A file that is not valid
JSON, or holds a value of the wrong type, is reported in the log and then
**ignored**: the last good configuration stays in force and `dsh_status` lists the
problem. A key that is not a setting is reported too, because a mistyped key is the
failure mode that costs an hour.

| Field | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Master switch. When false, the tools stay registered but every action refuses. |
| `restart.appPath` | *(derived)* | The executable to relaunch. Derived from the running Host's own executable; set it only if that is wrong. |
| `restart.appArgs` | `[]` | Arguments for the relaunched process. |
| `restart.appCwd` | *(derived)* | Working directory for the relaunched process. |
| `restart.port` | `0` | The port that must be released before starting again. `0` derives it from the origin DSH publishes to its children, and when that is unavailable the restarter resolves it from the process table before it closes anything. Set it only when neither can be right. |
| `restart.readyMode` | `"turn-end"` | `turn-end` waits for a clean end of the turn that asked for the restart; `immediate` does not wait at all. |
| `restart.closeMode` | `"graceful-then-force"` | `force` skips the graceful path entirely. |
| `restart.primitive` | `"auto"` | `auto` tries `wmi` and then, if allowed, `scheduled-task`. Naming a primitive still measures it, because "the user asked for WMI" is not evidence that WMI works - with one exception: `"detached"` is taken on your word, because it is the one primitive whose success rests on an assumption nothing inside DSH can check. The trail records which it was. |
| `restart.powershellPath` | *(derived)* | `powershell.exe` on Windows; set it to use `pwsh`. |
| `restart.allowScheduledTask` | `false` | Permit the Task Scheduler primitive. It is as sound as WMI and leaves a trace in the system, so it is the fallback rather than the default. |
| `restart.gracefulMs` | `15000` | How long to wait for DSH's own shutdown before forcing. |
| `restart.deadlineMs` | `90000` | How long the restarter waits for the readiness gate. On timeout it continues and records `forced: true`. |
| `restart.bootMs` | `120000` | How long to wait for the new generation's boot record. |
| `restart.ttlMs` | `86400000` | How long a ticket stays meaningful. An expired ticket is never delivered, so yesterday's request cannot turn up as a message today. |
| `resume.enabled` | `true` | Whether the new generation resumes the conversation. |
| `resume.locale` | `"auto"` | `auto` follows `DSH_LOCALE`/`LANG`; or force `"en"`/`"zh"`. |
| `guard.refuseWhenOthersAreActive` | `true` | Refuse a restart while another session is running or recent. |
| `guard.activeWindowMs` | `120000` | How recently another session must have been active to count as "in the way". |
| `watchdog.retryCooldownMs` | `5000` | Minimum interval the undelivered-ticket watchdog honours. |
| `staleness.clientChanges` | `"auto"` | `auto` treats a client-only change as covered by the hot reloader; `reload-ui` offers a reload; `none` reports nothing to do. |

---

## The reload control

`dsh_ui_reload` works without any user interaction, but the interesting part is
that the desktop build has **no reload entry point at all**: the packaged
application installs its own menu, and the reload item only exists in a development
build. So this plugin adds one, and a button beside Settings at the sidebar foot
that asks for confirmation first.

A reload is much cheaper than a restart, and the plugin says so in the tool
description so an agent does not escalate needlessly:

- **kept:** session history, drafts, and any running turn - those live in the Host,
  and the shell restores the last session from the browser's own storage;
- **lost:** embedded browser tabs in the sidebar, and unsaved in-page state.

The Host cannot push anything into a page, so the browser half long-polls a private
route. When the tool asks for a reload, the request id is stashed in
`sessionStorage` *before* the reload; the next page reads it and reports back. That
is why the tool can say "reloaded" with evidence, and why it says "not confirmed"
rather than "done" when the page never answers. "I asked" and "it happened" are
different facts.

---

## Troubleshooting

**`dsh_restart` refuses with `no-out-of-job-primitive`.**
No primitive produced a process created outside this one. Run `dsh_status` to see
each primitive's own result. Setting `restart.allowScheduledTask` to `true` adds the
Task Scheduler primitive, which has the same structural guarantee as WMI, at the
cost of a scheduled task appearing and disappearing in the system. If you have
established some other way that this DSH instance's job object is not
kill-on-close - by keeping a child of DSH alive across a manual quit, say - set
`restart.primitive` to `"detached"`; it will be used, and the ticket will record
that it was used unverified.

**The restart never happens, and the trail stops after `ticket-written`.**
The restarter was created but did not survive, or did not start. `restarter.log`
in the ticket directory will have a `launched` line and nothing after it. Check
whether the primitive reported matches what `dsh_status` measured.

**The trail stops right after `start`, and the generation never changes.**
The restarter died on an error it did not expect. Its first line is written before
anything else, so a trail with nothing after `start` means it failed while reading
the ticket - and the cause is almost always encoding:

> Windows PowerShell decodes a file that has no byte-order mark using the ANSI code
> page. The Host writes the ticket as UTF-8 without one, so a reason containing
> non-ASCII text - which is to say, any reason written in Chinese - arrives as
> mojibake, `ConvertFrom-Json` refuses the whole ticket, and
> `$ErrorActionPreference = 'Stop'` ends the script before it closes anything.

This is not hypothetical: it is why the very first real restart attempt did
nothing at all, with no receipt and no message. Every file the restarter touches is
now read and written as explicit UTF-8, and an unhandled error writes an
`unhandled-error` line with its message and position before it exits. If you see
that line, the message is the answer; if you see the trail stop after `start` with
nothing else, the running script predates that fix.

**The trail stops after `waiting-ready`.**
The readiness gate never opened: the turn that asked for the restart never reached
a clean `turn/end`. The restarter continues anyway after `restart.deadlineMs` and
marks the receipt `forced: true`, which the resume message repeats so the next turn
knows its predecessor's tail may be missing.

**The trail reaches `closed` but the executable does not start.**
`receipt.json` says `failed` with the reason. The usual causes are a wrong
`restart.appPath`, or a single-instance handoff because something still held the
port.

**The restart is running, but you can see no window for it.**
Correct and deliberate. The restarter is a PowerShell, and a console window is a
thing a person can close or Ctrl+C - either of which kills the restart between "DSH
was asked to close" and "DSH was started again", leaving the application down with
no relaunch. So the window is asked to be hidden twice over: the creating primitive
passes a `Win32_ProcessStartup` with `ShowWindow = 0`, and the launch arguments
carry `-WindowStyle Hidden`. Both were measured on Windows 11: on the same WMI
primitive, the created process reports `IsWindowVisible() = true` without the
startup record and `false` with it, and the restarter's own `identity` trail line
records `consoleWindowVisible` for the restart that actually ran. If you ever do see
that window, leave it alone - the restart is mid-flight, and the trail will say which
of the two hiding layers did not apply on this machine.

**The resume message arrives late, or the Host answers `restart-in-flight`.**
Correct and deliberate. The generation that armed the restart is not allowed to
report its outcome while the restarter it created is still running: it would say
"this did not happen" about a restart that is happening right now, and it would
consume the ticket, so the generation that actually loads the new code would never
get to speak. The attempt writes `delivery-deferred` to the trail, writes nothing
else, and leaves the ticket pending; the watchdog and the page retry. Once the
restarter is gone the same generation may report "it did not happen" - that is the
failure this exception exists for.

**The restart happened but no message appeared in the conversation.**
Call `dsh_selfcheck`: it reports the restarter's phase and whether a boot record
exists. `delivered.json` is the proof of delivery; if it is missing and `boot.json`
is present, the process restarted but the resume message was refused - the trail
records the session controller's error code (`session/not-found`,
`session/writer-held`, `session/agent-busy`). A later boot retries with the same
request id, so a transient `writer-held` fixes itself.

**`dsh_ui_reload` reports "not confirmed".**
The page is not polling: it may be closed, or the browser half may not have loaded.
Check Settings → Plugins for a failed client entry, then run `dsh_apply` with
`dryRun: true` to see whether the plugin thinks an `entries-retry` is due.

**The plugin will not load at all.**
`dsh_status` is unavailable if the plugin is not active. Check the Host log for
`dsh-self-restart`, and confirm the plugin row is enabled in Settings → Plugins.
The plugin declares three required services (`tools`, `sessions`,
`sessionController`); a profile without all three leaves it deliberately inactive
rather than half-working.

**`install_bundle` reports `application: failed` even though the code is now correct.**
This is the module cache, and it is the exact problem this plugin exists to
describe. The Loader imports a plugin by URL, and Node caches an ES module by URL
for the life of the process - including a plugin whose `apply` threw, because the
*import* succeeded and only the activation failed. So fixing a file and reinstalling
re-applies the **old** evaluated module, and the error you see names the old line
numbers. Two ways to tell:

```sh
# Is the installed copy actually the code you edited?
node -e "const fs=require('fs');console.log(fs.readFileSync(process.argv[1],'utf8').includes('required: true'))" \
  "$DSH_PROFILE_DIR/node_modules/dsh-self-restart/lib/index.js"
```

If that prints `false` and the reported error still complains about something the
file no longer contains, the running process is holding the previous generation.
`set_bundle` and `remove_bundle` plus `install_bundle` both re-register the row
without clearing Node's module cache, so neither clears it. Restart DSH once, the
ordinary way; after that, `dsh_restart` handles it.

**The tool schemas are refused with `JsonSchemaError` when you change them.**
DSH enforces a JSON Schema *subset*: `type`, `oneOf`, `properties`, `required`,
`additionalProperties`, `items`, `enum`, `const`, plus the `description`, `title`,
`default` and `examples` annotations. `required` must be an array of strings on an
**object** node - not the per-property boolean the authoring DSL uses - and every
name in it must exist in `properties`. `test/host.test.mjs` mirrors that rule set, so
a mistake fails `npm test` rather than an install.

---

## Repository boundary

**This repository is safe to publish as-is, and this section is the contract that
makes that checkable rather than a claim.**

This matters more here than in most plugins, because this plugin exists to *close
and relaunch the running application*. Everything it observes while doing that is
local evidence: process ids, session ids, absolute install paths, the working
directory of a session, the content of a receipt.

### What is committed

Source, tests, tooling, documentation, and metadata:

```
.gitattributes  .gitignore  LICENSE
README.md  README.en.md
package.json  cordis.patch.yml
icon.svg  locale/{en,zh}.json
lib/**                       the plugin itself
  lib/index.js               Host half: the tools, the ticket, the readiness gate, delivery
  lib/client.js              browser half: the reload control, the long poll
  lib/channel.js             the private route and its wire contract
  lib/ticket.js              the file contract, and the lifecycle rules over it
  lib/staleness.js           which change needs which action, and why
  lib/detect.js              measuring which primitive escapes the job object
  lib/config.js              defaults, validation, the optional file layer
  lib/identity.js            everything discovered at run time instead of hardcoded
  lib/template.js            the resume message
tools/restarter.ps1          the process that outlives DSH
tools/job-probe.ps1          the measurement that decides how to create it
tools/verify-repo-boundary.mjs   the checker described below
tools/verify-fresh-clone.mjs     clones the committed tree under a foreign name and runs both
test/**                      the test suite
```

### What is deliberately not committed

| Kept out | Why |
|---|---|
| `DESIGN.md`, `docs/**`, `research/**` | Internal planning notes. They quote the absolute directories of the machine they were written on, so publishing them would leak that machine's layout. |
| `restarts/`, `plugin-data/`, `ticket.json`, `ready.json`, `receipt.json`, `restarter.log`, `boot.json`, `delivered.json` | Restart evidence. A ticket names process ids, a session id and an absolute install path; a receipt names the outcome; the trail names what happened. `.gitignore` keeps them out of commits, and the boundary checker fails if one is ever tracked. |
| `*.log`, `*.jsonl` | Traces a debugging session leaves behind. |
| your `config.json` | Lives under `%DSH_HOME%\plugin-data\dsh-self-restart\`, outside any clone, and is ignored here as a second line of defence. |
| `.test-tmp/` | Where the test suite puts fixtures when the platform refuses to create a directory under the system temporary directory. Removed after each run; ignored so an interrupted run leaves nothing behind. |
| `node_modules/`, `coverage/`, `dist/`, `build/` | There is nothing to build and nothing to install; anything here would be noise in a diff. |
| `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock` | Installation is owned by DSH's `install_bundle` (pnpm). A second lockfile would describe a different resolver and drift. |
| `.env*`, `*.pem`, `*.key`, `.credentials.yaml`, … | Credentials and local environment. |

There are no secrets of any kind in this project: it stores no account, no token
and no API key, and it makes no network requests.

**No machine path is hardcoded, by design.** The executable to relaunch comes from
the running Host's own executable, the shell's process id from the Host's parent,
the port from the origin DSH publishes to its children, and the data directory from
`%DSH_HOME%`. Each can be overridden in the configuration, and each is discovered
rather than assumed - which is also why a clone contains no path belonging to the
machine that wrote it.

### How to verify the boundary yourself

```sh
npm test                  # the test suite, including the seams between the files
npm run verify-boundary   # fails on machine paths, credentials, restart evidence, big files
npm run verify-clone      # clones the committed state under a foreign name and runs both
```

`verify-boundary` reads the set of files **git would publish** (`git ls-files`),
not the working tree - untracked local files such as your own `config.json`, a
captured receipt, or the internal design notes are precisely what the boundary is
meant to keep out. It reports machine-specific absolute paths, credential-shaped
text, restart artefacts, runtime state, PowerShell scripts that are not plain
ASCII, and unexpectedly large files, and it exits non-zero on anything it finds.
Run it before every push.

`verify-clone` answers the question `npm test` cannot: does the state you are
about to push stand on its own? It clones the **committed** tree into a temporary
directory named `a-checkout-named-something-else` and runs the suite and the
boundary checker there. That name is the point - a test that asserts the package
folder is called `dsh-self-restart` passes for the author and fails for anyone who
cloned into `restart-plugin` or unpacked a release tarball, and this check is what
catches it. It caught exactly that, twice.

The same properties are asserted by `test/boundary.test.mjs`, so a mistake fails
`npm test` first: the two halves agreeing on the route name, the manifest agreeing
with its own patch, the Host half importing no Host runtime package, the browser
half staying a module-loader factory, and no published file hardcoding a
drive-letter path.

---

## Development

```sh
npm test                  # no network, no side effects, no process started
npm run verify-boundary   # the publishing boundary
npm run verify-clone      # re-clone under a foreign directory name and run both
```

The suite writes only to a temporary directory. It never restarts anything, never
sends a window message, and never touches a real DSH process: every effectful
dependency - `spawn`, PowerShell, the clock, file reads, the OS - is injected, so
the tests drive the failure paths as easily as the happy one.

Layout, and why it is split this way:

| File | Responsibility |
|---|---|
| `lib/index.js` | The Host plugin: the tools, the ticket lifecycle, the readiness gate, resume delivery. |
| `lib/client.js` | The browser half: the reload control and the long poll. |
| `lib/channel.js` | The private route and its wire contract, in one place so both halves can be checked against it. |
| `lib/ticket.js` | The file contract. No DSH import, no clock of its own: every rule is directly testable. |
| `lib/staleness.js` | Which change needs which action. Pure functions over a list of paths. |
| `lib/detect.js` | Escaping the job object: pure quoting and script building, plus the measurement loop with its process work injected. |
| `lib/config.js` | Defaults, validation, and the one optional file. |
| `lib/identity.js` | Everything discovered at run time. The pure parsers are separated from the `process` reads. |
| `lib/template.js` | The resume message. |
| `tools/restarter.ps1` | The only code that runs while DSH is going away. Deliberately does no discovery of its own. |
| `tools/job-probe.ps1` | One question, one answer, in a file. |

The suite covers both halves rather than only the pure parts. `test/host.test.mjs`
mounts the Host plugin against a fake cordis context and drives every tool's refusal
paths, the staleness scan, the self-check and the private route; `test/client.test.mjs`
evaluates the browser half against a fake module loader and a fake page, including
the reload handshake across the reload itself. Both stop short of anything that would
create a process, and both say so where they do.

`test/host.test.mjs` also carries a mirror of the JSON Schema subset DSH enforces.
That is not decoration: the first version of these tools used the per-property
`required` form, passed every other test in this suite, and was refused by the real
registry at install time with
`schema.properties.hostPid.required is not supported on type "integer"`. A fake
context cannot catch that, because `ctx.tools.register` is what enforces it - so the
rule set is copied here and the copy is itself tested against a known-bad schema.

---

## Known limitations

- **Windows only.** The graceful close is a Windows message sequence and the forced
  path is `taskkill`; there is no macOS or Linux equivalent here.
- **The graceful close depends on documented Electron behaviour that could change.**
  Posting `WM_ENDSESSION` to the shell's main window makes Electron emit its
  `session-end` event, which is what opens DSH's own shutdown path. If a future
  Electron version stops doing that, the graceful step will simply time out and the
  forced path takes over. That is why it is written as "graceful, then force"
  rather than "graceful".
- **No settings page, and no Schemastery `Config` schema.** A schema would mean
  importing `@deepseek-ai/schemastery`, and a plugin resolves its own imports: the
  `@deepseek-ai/*` runtime packages resolve from the DSH installation, not from a
  profile-installed plugin, so importing one binds a *second* module instance whose
  constants and `instanceof` checks disagree with the running Host's. This plugin
  therefore registers its tools as the plain object shape
  `ctx.tools.register` accepts and validates its own settings. The cost is real:
  configuration is a file rather than a form.
- **The Host half cannot ask for approval on its own.** DSH's escalation helper
  lives in a shipped package that is not resolvable from a profile plugin, so the
  plugin tries, and falls back to saying that no escalation was requested rather
  than assuming approval happened. The call remains subject to the session's own
  permission mode, and the guard against ending another session's turn is enforced
  independently.
- **A restarted session's turn is resumed through a user message, not a system
  one.** That is deliberate - it is visible, refutable, and auditable - but it does
  mean the conversation contains a line the user did not type.
- **Delivery is at-most-once per boot.** "Accepted" means the session controller
  admitted the message; it does not mean the model has started answering, because
  waking the agent loop is asynchronous.
- **There are two reload entry points, not four.** The page can be reloaded from a
  tool call and from a button beside Settings at the sidebar foot. There is no
  keyboard shortcut and no status strip: the shortcut would have to register
  through a client service whose contract this package does not depend on, and a
  keybinding that silently fails to register is worse than one that was never
  promised. The design left the set of entry points open, and this is the subset
  that could be built and verified without guessing at a private API.
- **A forced restart can truncate the previous turn.** The restarter says so, the
  receipt says so, and the resume message says so. DSH closes an interrupted turn
  itself when it resumes the session, so the log stays well-formed - but the tail
  that was never written is gone.
- **Child processes still die.** This plugin makes DSH's shutdown graceful instead
  of abrupt, which is not the same as keeping services alive. Anything that must
  outlive a restart has to be started outside DSH.
- **Nothing here is a crash supervisor.** If DSH dies on its own, no restart is
  triggered; the plugin only acts when an agent asks it to.

---

## Credits

- The private-route approach - registering the route directly on the web server
  instead of using `connection.rpc.handle`, and speaking DSH's own request and
  response envelopes - follows the pattern established by the sibling
  `dsh-chat-enhance` plugin in the same workspace.
- The bundle shape (`dsh.bundle.patch`, `dsh.client`, the locale files, the icon,
  and the repository-boundary checker) follows `dsh-task-ask-notify`, also a
  sibling plugin.
- The graceful-close sequence builds on Electron's own `session-end` handling of
  `WM_ENDSESSION`, and on the issue that first documented it:
  [electron/electron#15880](https://github.com/electron/electron/issues/15880) and
  [WindowSessionEndEvent](https://www.electronjs.org/docs/latest/api/structures/window-session-end-event).

## License

[MIT](LICENSE) © 2026 deadbushxw.
