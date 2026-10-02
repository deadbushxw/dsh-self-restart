<#
.SYNOPSIS
  Closes DSH, waits for it to be gone, starts it again, and records what happened.

.DESCRIPTION
  This script is the half of the restart that cannot live inside DSH. It is
  launched by the plugin through a primitive that puts it outside DSH's job
  object (see lib/detect.js), it reads its instructions from a ticket file, and it
  writes everything it does to an append-only trail so a reader - including the
  next generation of DSH - can tell how far it got.

  It performs no discovery of its own. Every path, process id, port, and timeout
  comes from the ticket, because this script runs after the process that wrote the
  ticket is dead: anything it had to work out for itself would be a guess made at
  the worst possible moment.

  The order matters and is deliberate:

    1. wait for the readiness gate, so the session is not killed mid-write;
    2. close gracefully first - posting WM_ENDSESSION then WM_CLOSE to the shell's
       main window makes DSH run its own shutdown, which flushes state and stops
       its backend;
    3. only if that does not finish in time, kill the shell and the Host outright;
    4. wait until both processes are gone AND the port is free, because starting a
       second instance while the first still holds either one produces a recovery
       dialog that needs a human;
    5. start the executable again;
    6. wait for the new generation to write its own boot record, and write a
       receipt that says whether it did.

  Every stage appends one JSON line to restarter.log. The script never throws its
  way out: a failure becomes a receipt with phase "failed" and a reason, which is
  the only form of failure a headless restart can report.

.PARAMETER TicketDir
  The ticket directory written by the Host half.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File restarter.ps1 -TicketDir <the ticket directory written by the Host half>
#>
param(
    [Parameter(Mandatory = $true)]
    [string]$TicketDir
)

$ErrorActionPreference = 'Stop'
$script:StartedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
$script:TicketDir = (Resolve-Path -LiteralPath $TicketDir).Path
$script:LogPath = Join-Path $script:TicketDir 'restarter.log'
$script:ClosedGracefully = $false
$script:Forced = $false
# When the new instance was asked for. The boot record that proves the restart has
# to have been written after this, or by a different Host process: see step 6.
$script:RelaunchAt = 0

# Every file this script reads or writes is UTF-8 without a byte-order mark, which
# is what the Host writes and what the Host expects to read back. Windows
# PowerShell 5.1 is the engine on a stock Windows install, and it decodes a file
# without a BOM using the ANSI code page: a ticket containing a non-ASCII reason
# then arrives as mojibake and ConvertFrom-Json refuses it, and with
# $ErrorActionPreference = 'Stop' the script dies without closing anything. That is
# not a hypothetical - it is why the first real restart attempt did nothing at all.
# So nothing here relies on the engine's default encoding.
$script:Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

# An unhandled error must leave a reason on the trail. Without this the script dies
# with no receipt and no explanation, which is the least useful of all outcomes:
# nobody can tell a restarter that refused to start from one that was killed by the
# shutdown it caused.
trap {
    $where = ''
    if ($null -ne $_.InvocationInfo -and $null -ne $_.InvocationInfo.PositionMessage) {
        $where = ($_.InvocationInfo.PositionMessage -replace "`r?`n", ' ').Trim()
    }
    try {
        Write-Trail -Phase 'unhandled-error' -Detail 'the restarter stopped on an error it did not expect' -Extra @{
            error = [string]$_.Exception.Message
            at    = $where
            kind  = [string]$_.Exception.GetType().Name
        }
    }
    catch {
        # Nothing left to do if even the trail cannot be written.
    }
    # Deliberately no receipt: a receipt saying "failed" would tell the Host that
    # this restarter finished and DSH is probably still alive, and the Host would
    # then never resume the conversation. A missing receipt is the honest signal
    # here - it is exactly what a restarter killed mid-flight leaves behind, and
    # that is what the Host already knows how to react to.
    exit 1
}

# ---------------------------------------------------------------------------
# Trail
# ---------------------------------------------------------------------------

function Write-Trail {
    param(
        [Parameter(Mandatory = $true)][string]$Phase,
        [string]$Detail,
        [hashtable]$Extra
    )
    $record = [ordered]@{
        phase   = $Phase
        actor   = 'restarter'
        ts      = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        pid     = [int]$PID
        elapsed = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - $script:StartedAt
    }
    if ($Detail) { $record.detail = $Detail }
    if ($Extra) {
        foreach ($key in $Extra.Keys) { $record[$key] = $Extra[$key] }
    }
    $line = ($record | ConvertTo-Json -Compress -Depth 6)
    # Written through .NET rather than Add-Content: Windows PowerShell 5.1 writes a
    # byte-order mark when Add-Content -Encoding UTF8 creates a file, and the Host
    # reads this as JSON lines. A BOM would not break it, but it would introduce a
    # first line whose bytes depend on the engine version, and the whole point of
    # this script is that its behaviour does not.
    [System.IO.File]::AppendAllText($script:LogPath, $line + "`r`n", $script:Utf8NoBom)
    Write-Output $line
}

function Write-Receipt {
    param(
        [Parameter(Mandatory = $true)][string]$Phase,
        [string]$Reason,
        [hashtable]$Extra
    )
    $receipt = [ordered]@{
        v             = 1
        phase         = $Phase
        ticketId      = $script:Ticket.ticketId
        forced        = [bool]$script:Forced
        graceful      = [bool]$script:ClosedGracefully
        startedAt     = $script:StartedAt
        finishedAt    = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        restarterPid  = [int]$PID
    }
    if ($Reason) { $receipt.reason = $Reason }
    if ($Extra) {
        foreach ($key in $Extra.Keys) { $receipt[$key] = $Extra[$key] }
    }
    $path = Join-Path $script:TicketDir 'receipt.json'
    $json = ($receipt | ConvertTo-Json -Depth 6)
    [System.IO.File]::WriteAllText($path, $json, (New-Object System.Text.UTF8Encoding($false)))
    Write-Trail -Phase "receipt-$Phase" -Detail $Reason
    return $receipt
}

# ---------------------------------------------------------------------------
# Native helpers: window messages can only be sent through Win32
# ---------------------------------------------------------------------------

function Initialize-Native {
    if ('DshRestart.Native' -as [type]) { return }
    $code = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

namespace DshRestart
{
    public static class Native
    {
        public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

        [DllImport("user32.dll")]
        public static extern bool IsWindowVisible(IntPtr hWnd);

        [DllImport("kernel32.dll")]
        public static extern IntPtr GetConsoleWindow();

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetClassName(IntPtr hWnd, StringBuilder className, int maxCount);

        [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam, uint flags, uint timeout, out IntPtr result);

        public const uint WM_CLOSE = 0x0010;
        public const uint WM_ENDSESSION = 0x0016;
        public const uint SMTO_ABORTIFHUNG = 0x0002;

        public static List<IntPtr> WindowsOfProcess(uint pid)
        {
            List<IntPtr> found = new List<IntPtr>();
            EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
            {
                uint owner;
                GetWindowThreadProcessId(hWnd, out owner);
                if (owner == pid) { found.Add(hWnd); }
                return true;
            }, IntPtr.Zero);
            return found;
        }

        public static string ClassOf(IntPtr hWnd)
        {
            StringBuilder buffer = new StringBuilder(256);
            GetClassName(hWnd, buffer, buffer.Capacity);
            return buffer.ToString();
        }

        public static bool Post(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam)
        {
            IntPtr result;
            IntPtr outcome = SendMessageTimeout(hWnd, msg, wParam, lParam, SMTO_ABORTIFHUNG, 5000, out result);
            return outcome != IntPtr.Zero;
        }
    }
}
'@
    Add-Type -TypeDefinition $code -Language CSharp | Out-Null
}

function Find-ShellWindow {
    param([Parameter(Mandatory = $true)][int]$ShellPid)
    Initialize-Native
    $windows = [DshRestart.Native]::WindowsOfProcess([uint32]$ShellPid)
    $visible = @()
    foreach ($handle in $windows) {
        if ([DshRestart.Native]::IsWindowVisible($handle)) {
            $visible += [pscustomobject]@{
                Handle = $handle
                Class  = [DshRestart.Native]::ClassOf($handle)
            }
        }
    }
    # The shell's real window is the visible Chromium widget; other visible
    # windows of the same process are notification and IME helpers.
    $main = $visible | Where-Object { $_.Class -eq 'Chrome_WidgetWin_1' } | Select-Object -First 1
    if ($null -eq $main) { $main = $visible | Select-Object -First 1 }
    return [pscustomobject]@{ Main = $main; All = $visible }
}

function Test-ProcessAlive {
    param([Parameter(Mandatory = $true)][int]$ProcessId)
    $process = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
    return ($null -ne $process)
}

function Test-PortListening {
    param([Parameter(Mandatory = $true)][int]$Port)
    try {
        $connections = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction Stop
        return (@($connections).Count -gt 0)
    }
    catch {
        # Fall back to a connect attempt when the network cmdlets are unavailable.
        $client = New-Object System.Net.Sockets.TcpClient
        try {
            $async = $client.BeginConnect('127.0.0.1', $Port, $null, $null)
            $done = $async.AsyncWaitHandle.WaitOne(400)
            if (-not $done) { return $false }
            $client.EndConnect($async)
            return $true
        }
        catch {
            return $false
        }
        finally {
            $client.Close()
        }
    }
}

function Wait-Until {
    param(
        [Parameter(Mandatory = $true)][scriptblock]$Condition,
        [Parameter(Mandatory = $true)][int]$TimeoutMs,
        [int]$IntervalMs = 250
    )
    $deadline = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + $TimeoutMs
    while ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -le $deadline) {
        if (& $Condition) { return $true }
        Start-Sleep -Milliseconds $IntervalMs
    }
    return (& $Condition)
}

# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

Write-Trail -Phase 'start' -Detail 'restarter began' -Extra @{
    ticketDir = $script:TicketDir
    commandLine = [string]$MyInvocation.Line
}

$ticketPath = Join-Path $script:TicketDir 'ticket.json'
if (-not (Test-Path -LiteralPath $ticketPath)) {
    Write-Trail -Phase 'failed' -Detail "no ticket.json in $($script:TicketDir)"
    exit 2
}
# Read as UTF-8 explicitly. The ticket is written by the Host as UTF-8 without a
# byte-order mark, and `Get-Content -Raw` would let Windows PowerShell 5.1 decode it
# with the ANSI code page instead - which turns a non-ASCII reason into mojibake and
# makes ConvertFrom-Json reject the whole ticket. ReadAllText with an explicit
# encoding still honours a BOM if one is ever present, so it is correct either way.
$script:Ticket = [System.IO.File]::ReadAllText($ticketPath, $script:Utf8NoBom) | ConvertFrom-Json

$shellPid = [int]$script:Ticket.shellPid
$hostPid = [int]$script:Ticket.hostPid
$port = 0
if ($null -ne $script:Ticket.port) { $port = [int]$script:Ticket.port }
if ($port -le 0) {
    # The Host could not work out which port it is serving, so ask Windows who is
    # listening on its behalf. Skipping the release check would be easier and
    # worse: starting a second instance while the first still holds its port
    # produces a recovery dialog that needs a person, which is the exact outcome
    # the wait exists to prevent.
    try {
        $listener = Get-NetTCPConnection -State Listen -OwningProcess $hostPid -ErrorAction Stop |
            Select-Object -First 1
        if ($null -ne $listener) { $port = [int]$listener.LocalPort }
    }
    catch {
        # The cmdlet may be unavailable, or the process may already be gone.
    }
    Write-Trail -Phase 'port-resolved' -Detail "the Host recorded no port; resolved $port from the process table"
}
$gracefulMs = 15000
if ($null -ne $script:Ticket.gracefulMs) { $gracefulMs = [int]$script:Ticket.gracefulMs }
$deadlineMs = 90000
if ($null -ne $script:Ticket.deadlineMs) { $deadlineMs = [int]$script:Ticket.deadlineMs }
$bootMs = 120000
if ($null -ne $script:Ticket.bootMs) { $bootMs = [int]$script:Ticket.bootMs }

# Whether this script is itself outside DSH's job is the single fact the whole
# design rests on, so it is recorded rather than assumed. A process that is still
# in the job will be killed the moment step 4 succeeds, and this line is how
# anybody finds that out afterwards.
$inJob = $null
try {
    if (-not ('DshJobQuery.Job' -as [type])) {
        Add-Type -Namespace DshJobQuery -Name Job -MemberDefinition '[DllImport("kernel32.dll", SetLastError = true)] public static extern bool IsProcessInJob(IntPtr hProcess, IntPtr hJob, out bool result);'
    }
    $probeResult = $false
    [void][DshJobQuery.Job]::IsProcessInJob([System.Diagnostics.Process]::GetCurrentProcess().Handle, [IntPtr]::Zero, [ref]$probeResult)
    $inJob = [bool]$probeResult
}
catch {
    $inJob = $null
}
# Whether this process put a window on somebody's desktop, recorded rather than
# assumed. A restarter is a console program, so a visible window is a thing a
# person can close or Ctrl+C - and either kills the restart between "DSH was asked
# to close" and "DSH was started again". The task is asked for a hidden window by
# both the creating primitive and the launch arguments; this line is the evidence
# that it worked on this machine.
$script:ConsoleWindow = [IntPtr]::Zero
$script:ConsoleWindowVisible = $null
try {
    Initialize-Native
    $script:ConsoleWindow = [DshRestart.Native]::GetConsoleWindow()
    $script:ConsoleWindowVisible = [bool][DshRestart.Native]::IsWindowVisible($script:ConsoleWindow)
}
catch {
    # A missing measurement must never stop a restart that is otherwise ready.
}
Write-Trail -Phase 'identity' -Detail 'recorded the restarter process facts' -Extra @{
    inJob                = $inJob
    shellPid             = $shellPid
    hostPid              = $hostPid
    port                 = $port
    appPath              = [string]$script:Ticket.appPath
    primitive            = [string]$script:Ticket.primitive
    consoleWindowVisible = $script:ConsoleWindowVisible
    hasConsoleWindow     = ($script:ConsoleWindow -ne [IntPtr]::Zero)
}

# --- 1. readiness gate ------------------------------------------------------
$readyMode = [string]$script:Ticket.readyMode
if ($readyMode -eq 'immediate') {
    Write-Trail -Phase 'ready-skipped' -Detail 'readyMode is immediate'
}
else {
    $readyPath = Join-Path $script:TicketDir 'ready.json'
    Write-Trail -Phase 'waiting-ready' -Detail "waiting up to $deadlineMs ms for $readyPath"
    $ready = Wait-Until -TimeoutMs $deadlineMs -Condition { Test-Path -LiteralPath $readyPath }
    if ($ready) {
        Write-Trail -Phase 'ready-ok' -Detail 'the Host flushed the session and wrote ready.json'
    }
    else {
        # Autonomy beats tidiness: a turn that never ends must not strand the
        # restart. The receipt says so, and the resume message repeats it.
        $script:Forced = $true
        Write-Trail -Phase 'ready-timeout' -Detail "no ready.json within $deadlineMs ms; continuing, the previous turn may be truncated"
    }
}

# --- 2. graceful close ------------------------------------------------------
$closeMode = [string]$script:Ticket.closeMode
if ($closeMode -eq 'force') {
    Write-Trail -Phase 'graceful-skipped' -Detail 'closeMode is force'
}
else {
    $window = $null
    try {
        $found = Find-ShellWindow -ShellPid $shellPid
        $window = $found.Main
        Write-Trail -Phase 'graceful-attempt' -Detail 'posting WM_ENDSESSION then WM_CLOSE' -Extra @{
            windowHandle = $(if ($null -ne $window) { [int64]$window.Handle } else { $null })
            windowClass  = $(if ($null -ne $window) { $window.Class } else { $null })
            visibleCount = @($found.All).Count
        }
    }
    catch {
        Write-Trail -Phase 'graceful-error' -Detail "could not enumerate windows for pid $shellPid" -Extra @{ error = $_.Exception.Message }
    }

    if ($null -ne $window) {
        # WM_ENDSESSION makes DSH treat this as a Windows session ending, which is
        # what opens its own shutdown path: the close is no longer intercepted, the
        # quit confirmation is skipped, and its own backend shutdown runs.
        $posted = $false
        try { $posted = [DshRestart.Native]::Post($window.Handle, [DshRestart.Native]::WM_ENDSESSION, [IntPtr]1, [IntPtr]::Zero) }
        catch { $posted = $false }
        Write-Trail -Phase 'graceful-endsession' -Detail "WM_ENDSESSION posted=$posted"
        Start-Sleep -Milliseconds 250
        try { [void][DshRestart.Native]::Post($window.Handle, [DshRestart.Native]::WM_CLOSE, [IntPtr]::Zero, [IntPtr]::Zero) }
        catch { Write-Trail -Phase 'graceful-error' -Detail 'WM_CLOSE could not be posted' -Extra @{ error = $_.Exception.Message } }
    }

    $closed = Wait-Until -TimeoutMs $gracefulMs -Condition {
        (-not (Test-ProcessAlive -ProcessId $shellPid)) -and (-not (Test-ProcessAlive -ProcessId $hostPid))
    }
    if ($closed) {
        $script:ClosedGracefully = $true
        Write-Trail -Phase 'graceful-ok' -Detail 'DSH closed through its own shutdown path'
    }
    else {
        Write-Trail -Phase 'graceful-timeout' -Detail "shell pid $shellPid or Host pid $hostPid was still alive after $gracefulMs ms"
    }
}

# --- 3. forced kill ---------------------------------------------------------
if (-not $script:ClosedGracefully) {
    $script:Forced = $true
    # The Host is killed explicitly as well: Windows does not kill a child when its
    # parent dies, and a Host left holding the port makes the new instance fail.
    try {
        $kill = & taskkill.exe /F /T /PID $shellPid 2>&1
        Write-Trail -Phase 'forced-kill' -Detail 'taskkill /F /T on the shell' -Extra @{ output = ([string]$kill).Trim(); exitCode = $LASTEXITCODE }
    }
    catch {
        Write-Trail -Phase 'forced-kill-error' -Detail 'taskkill failed' -Extra @{ error = $_.Exception.Message }
    }
    if (Test-ProcessAlive -ProcessId $hostPid) {
        try {
            Stop-Process -Id $hostPid -Force -ErrorAction Stop
            Write-Trail -Phase 'forced-kill-host' -Detail "Host pid $hostPid stopped explicitly"
        }
        catch {
            Write-Trail -Phase 'forced-kill-error' -Detail "could not stop Host pid $hostPid" -Extra @{ error = $_.Exception.Message }
        }
    }
}

# --- 4. wait until the old world is really gone -----------------------------
$gone = Wait-Until -TimeoutMs 30000 -Condition {
    $alive = (Test-ProcessAlive -ProcessId $shellPid) -or (Test-ProcessAlive -ProcessId $hostPid)
    if ($alive) { return $false }
    if ($port -gt 0 -and (Test-PortListening -Port $port)) { return $false }
    return $true
}
Write-Trail -Phase 'closed' -Detail "shell and Host gone and port released=$gone" -Extra @{
    shellAlive = (Test-ProcessAlive -ProcessId $shellPid)
    hostAlive  = (Test-ProcessAlive -ProcessId $hostPid)
    portBusy   = $(if ($port -gt 0) { Test-PortListening -Port $port } else { $false })
}

if (-not $gone) {
    Write-Receipt -Phase 'failed' -Reason 'the previous instance did not release its processes and port, so starting a second one would only produce a single-instance lock or a port conflict' | Out-Null
    exit 7
}

# --- 5. start the new instance ---------------------------------------------
$appPath = [string]$script:Ticket.appPath
if (-not (Test-Path -LiteralPath $appPath)) {
    Write-Receipt -Phase 'failed' -Reason "the executable recorded in the ticket does not exist: $appPath" | Out-Null
    exit 8
}
$appCwd = [string]$script:Ticket.appCwd
if (-not $appCwd -or -not (Test-Path -LiteralPath $appCwd)) { $appCwd = Split-Path -Parent $appPath }

$arguments = ''
if ($null -ne $script:Ticket.appArgs) { $arguments = (@($script:Ticket.appArgs) -join ' ') }

try {
    $script:RelaunchAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    if ($arguments) {
        $process = Start-Process -FilePath $appPath -ArgumentList $arguments -WorkingDirectory $appCwd -PassThru
    }
    else {
        $process = Start-Process -FilePath $appPath -WorkingDirectory $appCwd -PassThru
    }
    Write-Trail -Phase 'relaunch' -Detail 'started the executable again' -Extra @{ launchedPid = [int]$process.Id; appCwd = $appCwd }
}
catch {
    Write-Receipt -Phase 'failed' -Reason "Start-Process refused: $($_.Exception.Message)" | Out-Null
    exit 9
}

# --- 6. wait for the new generation to prove itself -------------------------
# The file existing is not the proof. The generation this script replaced writes
# the same file whenever it delivers a resume message while it is still alive, so
# "boot.json is there" can be true before anything has been restarted - accepting
# it produces a receipt claiming a restart the old instance never performed. What
# proves a new generation is the record's own identity: a different Host process,
# or one that started after this script asked for the relaunch. A record written by
# the replaced generation is named on the trail and waited past.
$bootPath = Join-Path $script:TicketDir 'boot.json'
$script:Boot = $null
$script:RejectedBootHostPid = $null

function Read-BootRecord {
    # Same reason as the ticket: read it as UTF-8 rather than letting the engine
    # pick. Failing here costs the receipt its fingerprint, which is the evidence a
    # reader most wants, so it must not depend on the machine's code page.
    if (-not (Test-Path -LiteralPath $bootPath)) { return $null }
    try { return [System.IO.File]::ReadAllText($bootPath, $script:Utf8NoBom) | ConvertFrom-Json } catch { return $null }
}

$booted = Wait-Until -TimeoutMs $bootMs -IntervalMs 500 -Condition {
    $candidate = Read-BootRecord
    if ($null -eq $candidate) { return $false }
    $candidateHostPid = 0
    if ($null -ne $candidate.hostPid) { $candidateHostPid = [int]$candidate.hostPid }
    $candidateStartedAt = 0
    if ($null -ne $candidate.startedAt) { $candidateStartedAt = [long]$candidate.startedAt }
    if ($candidateHostPid -ne $hostPid -or $candidateStartedAt -gt $script:RelaunchAt) {
        $script:Boot = $candidate
        return $true
    }
    if ($script:RejectedBootHostPid -ne $candidateHostPid) {
        $script:RejectedBootHostPid = $candidateHostPid
        # Out-Null because Write-Trail writes to the pipeline as well as the trail,
        # and this runs inside the condition: an emitted line would make the
        # condition's value a non-empty array, which PowerShell reads as "true".
        Write-Trail -Phase 'boot-stale-ignored' -Detail "the boot record present was written by pid $candidateHostPid, the generation this script replaced, so it is not proof that a new one started" -Extra @{
            staleHostPid   = $candidateHostPid
            staleStartedAt = $candidateStartedAt
            relaunchAt     = $script:RelaunchAt
        } | Out-Null
    }
    return $false
}

$boot = $script:Boot

if ($booted) {
    Write-Receipt -Phase 'done' -Reason 'the new generation wrote its boot record' -Extra @{
        bootedAt            = $(if ($boot) { [long]$boot.bootedAt } else { $null })
        bootHostPid         = $(if ($boot) { [int]$boot.hostPid } else { $null })
        previousHostPid     = $hostPid
        relaunchAt          = $script:RelaunchAt
        fingerprint         = $(if ($boot) { $boot.moduleHash } else { $null })
    } | Out-Null
    exit 0
}

$staleDetail = ''
if ($null -ne $script:RejectedBootHostPid) {
    $staleDetail = " The boot record that was present had been written by pid $($script:RejectedBootHostPid), the generation this script replaced, so it was not accepted as proof."
}
Write-Receipt -Phase 'failed' -Reason "the executable was started, but no boot record from a new generation appeared within $bootMs ms; the new instance may have failed to start, or the plugin may not have loaded in it.$staleDetail" -Extra @{
    relaunchAt       = $script:RelaunchAt
    staleBootHostPid = $script:RejectedBootHostPid
} | Out-Null
exit 10
