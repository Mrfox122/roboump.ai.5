<#
.SYNOPSIS
    Registers and starts RoboUmp AI's always-on Feedback & Savepoint Daemon as a Windows Service using NSSM.
    Run this script from an Administrator PowerShell prompt.

.DESCRIPTION
    - Configures `RoboUmpFeedbackDaemon` to run `training_lab\feedback_daemon.py` automatically at Windows startup.
    - Gives Python 5 seconds on Windows shutdown (`AppStopMethodConsole`) to flush its exact savepoint cursor to Neon Postgres.
    - Runs at BELOW_NORMAL_PRIORITY_CLASS so background PyTorch training never slows down foreground desktop work.
    - Rotates logs automatically under `training_lab\logs\`.
#>

param(
    [string]$ServiceName = "RoboUmpFeedbackDaemon",
    [string]$PythonExe = "",
    [string]$NssmExe = "nssm"
)

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = Split-Path -Parent $ScriptDir
$LogDir = Join-Path $ScriptDir "logs"

if (-not (Test-Path $LogDir)) {
    New-Item -ItemType Directory -Path $LogDir | Out-Null
}

# Auto-detect or create training_lab\venv if not provided
if ([string]::IsNullOrWhiteSpace($PythonExe)) {
    $VenvPy = Join-Path $ScriptDir "venv\Scripts\python.exe"
    if (-not (Test-Path $VenvPy)) {
        Write-Host "Creating Python virtual environment at $(Join-Path $ScriptDir 'venv')..."
        python -m venv (Join-Path $ScriptDir "venv")
        & $VenvPy -m pip install --upgrade pip
        & $VenvPy -m pip install -r (Join-Path $ScriptDir "requirements.txt")
    }
    $PythonExe = $VenvPy
}

$DaemonScript = Join-Path $ScriptDir "feedback_daemon.py"

Write-Host "Configuring NSSM service '$ServiceName'..."
Write-Host "  Python: $PythonExe"
Write-Host "  Script: $DaemonScript"

& $NssmExe install $ServiceName $PythonExe "-u `"$DaemonScript`""
& $NssmExe set $ServiceName AppDirectory $ScriptDir
& $NssmExe set $ServiceName DisplayName "RoboUmp AI Feedback & Self-Improvement Daemon"
& $NssmExe set $ServiceName Description "Polls Neon Postgres for umpire feedback, maintains durable DB savepoints, and incrementally retrains the RoboUmp supervisor model."
& $NssmExe set $ServiceName Start SERVICE_AUTO_START

# Graceful shutdown & crash-recovery settings
& $NssmExe set $ServiceName AppStopMethodConsole 5000
& $NssmExe set $ServiceName AppExit Default Restart
& $NssmExe set $ServiceName AppRestartDelay 10000
& $NssmExe set $ServiceName AppPriority BELOW_NORMAL_PRIORITY_CLASS

# Log rotation (5 MB per log file)
& $NssmExe set $ServiceName AppStdout (Join-Path $LogDir "daemon-stdout.log")
& $NssmExe set $ServiceName AppStderr (Join-Path $LogDir "daemon-stderr.log")
& $NssmExe set $ServiceName AppRotateFiles 1
& $NssmExe set $ServiceName AppRotateOnline 1
& $NssmExe set $ServiceName AppRotateBytes 5242880

& $NssmExe start $ServiceName
Write-Host "`nService '$ServiceName' installed and started! Check status anytime with: nssm status $ServiceName"
