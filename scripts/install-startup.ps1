#Requires -RunAsAdministrator
$ErrorActionPreference = "Stop"

$projectDir = Split-Path -Parent $PSScriptRoot
$taskName = "DeskDeck"
$nodeExe = (Get-Command node.exe -ErrorAction Stop).Source
$tmpDir = Join-Path $projectDir "tmp"
if (!(Test-Path $tmpDir)) { New-Item -ItemType Directory -Path $tmpDir | Out-Null }
$logFile = Join-Path $tmpDir "deskdeck.log"

# Stop any previous DeskDeck node process
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
  Where-Object { $_.CommandLine -like "*$projectDir*server.js*" } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

# Remove older Startup-folder shortcut if present
$startupShortcut = Join-Path ([Environment]::GetFolderPath("Startup")) "DeskDeck.lnk"
if (Test-Path $startupShortcut) {
    Add-Type -AssemblyName Microsoft.VisualBasic
    [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($startupShortcut, 'OnlyErrorDialogs', 'SendToRecycleBin')
}

$cmdArgs = "/c `"`"$nodeExe`" `"$projectDir\server.js`" >> `"$logFile`" 2>&1`""
$action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\cmd.exe" -Argument $cmdArgs -WorkingDirectory $projectDir
$trigger = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId "NT AUTHORITY\SYSTEM" -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 5 `
    -RestartInterval (New-TimeSpan -Minutes 1)

Register-ScheduledTask `
    -TaskName $taskName `
    -Action $action `
    -Trigger $trigger `
    -Principal $principal `
    -Settings $settings `
    -Description "DeskDeck Wi-Fi desktop app launcher & lock-screen unlock service (AtStartup as SYSTEM)" `
    -Force | Out-Null

Start-ScheduledTask -TaskName $taskName
Write-Host "Registered and started SYSTEM AtStartup Scheduled Task '$taskName'."