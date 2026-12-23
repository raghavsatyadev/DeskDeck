#Requires -RunAsAdministrator
. (Join-Path $PSScriptRoot "startup-tasks.ps1")
$projectDir = Split-Path -Parent $PSScriptRoot
$legacyInstallDir = if ($env:ProgramFiles) { Join-Path $env:ProgramFiles "DeskDeck" } else { "" }
$dataDir = Join-Path $env:ProgramData "DeskDeck"
$taskName = "DeskDeck"
$stopFile = Join-Path $dataDir ".stop-service"
$launcherCmd = Join-Path $dataDir "run-service.cmd"
$serverJs = Join-Path $projectDir "server.js"
$vbsScript = Join-Path $projectDir "scripts\start-hidden.vbs"
$vbsTmpDir = Join-Path $projectDir "tmp"
$vbsStopFile = Join-Path $vbsTmpDir "stop-deskdeck"
$vbsLogFile = Join-Path $vbsTmpDir "deskdeck.log"

# Collect exact server.js / run-service.cmd paths before unregistering the task
$targetServerPaths = [System.Collections.Generic.List[string]]::new()
$targetLauncherPaths = [System.Collections.Generic.List[string]]::new()
$targetServerPaths.Add($serverJs)
if ($legacyInstallDir) { $targetServerPaths.Add((Join-Path $legacyInstallDir "server.js")) }
$targetLauncherPaths.Add($launcherCmd)

$existingTask = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($existingTask) {
    foreach ($act in $existingTask.Actions) {
        if ($act.WorkingDirectory) {
            $taskServer = Join-Path $act.WorkingDirectory "server.js"
            if (-not ($targetServerPaths -contains $taskServer)) { $targetServerPaths.Add($taskServer) }
        }
        $argText = "$($act.Execute) $($act.Arguments)"
        foreach ($m in [regex]::Matches($argText, '"([^"]+(?:run-service\.cmd|server\.js))"|(\S+(?:run-service\.cmd|server\.js))', 'IgnoreCase')) {
            $p = if ($m.Groups[1].Success) { $m.Groups[1].Value } else { $m.Groups[2].Value }
            if ($p -match 'run-service\.cmd$' -and -not ($targetLauncherPaths -contains $p)) { $targetLauncherPaths.Add($p) }
            if ($p -match 'server\.js$' -and -not ($targetServerPaths -contains $p)) { $targetServerPaths.Add($p) }
        }
    }
}

function Test-CommandLineMatchesAny {
    param([string]$CommandLine, [string[]]$Paths)
    if ([string]::IsNullOrEmpty($CommandLine)) { return $false }
    foreach ($p in $Paths) {
        if ($p -and $CommandLine.IndexOf($p, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
            return $true
        }
    }
    return $false
}

if (Test-Path $dataDir) {
    Set-Content -Path $stopFile -Value "stopped" -Force -ErrorAction SilentlyContinue
}
if (Test-Path -LiteralPath $vbsTmpDir) {
    Set-Content -Path $vbsStopFile -Value "stopped" -Force -ErrorAction SilentlyContinue
}
if ($existingTask) {
    Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
    Write-Host "Removed Scheduled Task '$taskName'."
}
$vbsProcs = @(Get-CimInstance Win32_Process -Filter "Name = 'wscript.exe' OR Name = 'cscript.exe'" |
  Where-Object { Test-CommandLineMatchesAny $_.CommandLine @($vbsScript) })
$vbsPids = @($vbsProcs | ForEach-Object { $_.ProcessId })
$vbsProcs | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

$cmdMatchPaths = @($targetLauncherPaths) + @($vbsLogFile)
$cmdProcs = @(Get-CimInstance Win32_Process -Filter "Name = 'cmd.exe'" |
  Where-Object {
      (Test-CommandLineMatchesAny $_.CommandLine $cmdMatchPaths) -or
      ($vbsPids -contains $_.ParentProcessId)
  })
$cmdPids = @($cmdProcs | ForEach-Object { $_.ProcessId })
$cmdProcs | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

$parentPids = @($vbsPids + $cmdPids)
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
  Where-Object {
      (Test-CommandLineMatchesAny $_.CommandLine $targetServerPaths) -or
      ($parentPids -contains $_.ParentProcessId)
  } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

$deadline = (Get-Date).AddSeconds(5)
while ((Get-Date) -lt $deadline) {
    $stillRunning = Get-CimInstance Win32_Process -Filter "Name = 'node.exe' OR Name = 'cmd.exe' OR Name = 'wscript.exe' OR Name = 'cscript.exe'" |
      Where-Object {
          ($_.Name -ieq 'node.exe' -and ((Test-CommandLineMatchesAny $_.CommandLine $targetServerPaths) -or ($parentPids -contains $_.ParentProcessId))) -or
          ($_.Name -ieq 'cmd.exe' -and ((Test-CommandLineMatchesAny $_.CommandLine $cmdMatchPaths) -or ($vbsPids -contains $_.ParentProcessId))) -or
          (($_.Name -ieq 'wscript.exe' -or $_.Name -ieq 'cscript.exe') -and (Test-CommandLineMatchesAny $_.CommandLine @($vbsScript)))
      }
    if (-not $stillRunning) { break }
    Start-Sleep -Milliseconds 250
}

try { Uninstall-DeskDeckBroker }
catch { Write-Warning "Could not fully remove the DeskDeck Broker: $($_.Exception.Message)" }

if ($legacyInstallDir -and (Test-Path $legacyInstallDir)) {
    try {
        Add-Type -AssemblyName Microsoft.VisualBasic
        [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($legacyInstallDir, 'OnlyErrorDialogs', 'SendToRecycleBin')
        Write-Host "Moved legacy Program Files copy '$legacyInstallDir' to Recycle Bin."
    } catch {
        Write-Warning "Could not remove legacy Program Files copy '$legacyInstallDir': $($_.Exception.Message)"
    }
}
if (Test-Path -LiteralPath $dataDir) {
    $archivedName = "DeskDeck.uninstalled-" + (Get-Date -Format "yyyyMMdd-HHmmss")
    $archivedPath = Join-Path (Split-Path -Parent $dataDir) $archivedName
    try {
        Rename-Item -LiteralPath $dataDir -NewName $archivedName -ErrorAction Stop
        Write-Host "Renamed '$dataDir' to '$archivedPath' so your config, passkeys, and certs stay safe while CLI tools target the project folder."
    } catch {
        Write-Warning "Could not rename '$dataDir' to '$archivedPath': $($_.Exception.Message). Rename or move it manually (or set DESKDECK_DATA_DIR) so CLI tools do not target the uninstalled folder."
    }
}
