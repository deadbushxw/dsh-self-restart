<#
.SYNOPSIS
  Reports whether the process running this script belongs to a Windows job object.

.DESCRIPTION
  DSH gives its child processes a job object whose lifetime is the DSH instance,
  so a process that inherits that job is killed the moment DSH exits. Anything
  that has to outlive DSH - and a restarter must, because it closes DSH - has to
  be created outside that job.

  This script is that measurement. It is deliberately tiny and side-effect free
  apart from the JSON file it writes: it starts, asks Windows one question, writes
  the answer, and exits. `IsProcessInJob` is called with a null job handle, which
  asks "is this process in ANY job" without needing a handle to a specific one.

  The answer is written to $Out as a single JSON object, so the caller reads the
  verdict from a file rather than from a console this process may not own.

.PARAMETER Out
  Path of the JSON file to write.

.EXAMPLE
  powershell -NoProfile -File job-probe.ps1 -Out "$env:TEMP\probe.json"
#>
param(
    [Parameter(Mandatory = $true)]
    [string]$Out
)

$ErrorActionPreference = 'Stop'

$memberDefinition = @'
[DllImport("kernel32.dll", SetLastError = true)]
public static extern bool IsProcessInJob(IntPtr hProcess, IntPtr hJob, out bool result);
'@

$inJob = $false
$queryOk = $false
$queryError = $null
try {
    if (-not ('DshJobProbe.Job' -as [type])) {
        Add-Type -Namespace DshJobProbe -Name Job -MemberDefinition $memberDefinition
    }
    $handle = [System.Diagnostics.Process]::GetCurrentProcess().Handle
    $queryOk = [DshJobProbe.Job]::IsProcessInJob($handle, [IntPtr]::Zero, [ref]$inJob)
}
catch {
    $queryError = $_.Exception.Message
}

# Best effort: the parent is reported because a process created through WMI has
# WmiPrvSE.exe as its parent, which is itself the evidence that it left the job.
$parentPid = $null
$parentName = $null
try {
    $self = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $PID" -ErrorAction Stop
    if ($null -ne $self) {
        $parentPid = [int]$self.ParentProcessId
        $parent = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $parentPid" -ErrorAction SilentlyContinue
        if ($null -ne $parent) { $parentName = [string]$parent.Name }
    }
}
catch {
    # Querying the process table can be refused by policy; the job answer is the
    # part that matters and it is already known.
}

$report = [ordered]@{
    inJob      = [bool]$inJob
    queryOk    = [bool]$queryOk
    queryError = $queryError
    pid        = [int]$PID
    parentPid  = $parentPid
    parentName = $parentName
    user       = [string]$env:USERNAME
    writtenAt  = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
}

$directory = Split-Path -Parent $Out
if ($directory -and -not (Test-Path -LiteralPath $directory)) {
    New-Item -ItemType Directory -Path $directory -Force | Out-Null
}

$json = $report | ConvertTo-Json -Compress
[System.IO.File]::WriteAllText($Out, $json, (New-Object System.Text.UTF8Encoding($false)))

Write-Output $json
