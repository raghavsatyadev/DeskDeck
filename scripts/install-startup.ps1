#Requires -RunAsAdministrator
param(
    [switch]$SyncConfig,
    [switch]$CleanProjectSecrets,
    [string]$OwnerUser = ""
)
$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "protect-data-dir.ps1")
. (Join-Path $PSScriptRoot "startup-tasks.ps1")

$projectDir = Split-Path -Parent $PSScriptRoot
$taskName = "DeskDeck"
$legacyInstallDir = if ($env:ProgramFiles) { Join-Path $env:ProgramFiles "DeskDeck" } else { "" }
$dataDir = Join-Path $env:ProgramData "DeskDeck"
$nodeExe = (Get-Command node.exe -ErrorAction Stop).Source
$serverJs = Join-Path $projectDir "server.js"
$helperSrc = Join-Path $projectDir "win\DeskHelper.exe"
$owner = Resolve-DeskDeckOwner -UserName $OwnerUser
$vbsScript = Join-Path $projectDir "scripts\start-hidden.vbs"
$vbsTmpDir = Join-Path $projectDir "tmp"
$vbsStopFile = Join-Path $vbsTmpDir "stop-deskdeck"
$vbsLogFile = Join-Path $vbsTmpDir "deskdeck.log"
if (!(Test-Path $serverJs)) { throw "Missing $serverJs." }
if (!(Test-Path $helperSrc)) { throw "Missing $helperSrc. Run 'npm run build:helper' first." }

$launcherCmd = Join-Path $dataDir "run-service.cmd"
$stopFile = Join-Path $dataDir ".stop-service"

# Collect exact server.js / run-service.cmd paths owned by this install or any existing DeskDeck task
$targetServerPaths = [System.Collections.Generic.List[string]]::new()
$targetLauncherPaths = [System.Collections.Generic.List[string]]::new()
$targetServerPaths.Add($serverJs)
if ($legacyInstallDir) { $targetServerPaths.Add((Join-Path $legacyInstallDir "server.js")) }
$targetLauncherPaths.Add($launcherCmd)

$existingTask = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
$previousTaskXml = if ($existingTask) { Export-ScheduledTask -TaskName $taskName } else { "" }
$previousLauncher = if (Test-Path -LiteralPath $launcherCmd) { [System.IO.File]::ReadAllText($launcherCmd) } else { "" }
$hadBroker = [bool](Get-ScheduledTask -TaskName $brokerTaskName -ErrorAction SilentlyContinue)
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

$taskStarted = $false
try {
    # Stop scheduled task, legacy VBS loop, and any running DeskDeck service/node processes matching exact known paths
    if (Test-Path $dataDir) {
        Set-Content -Path $stopFile -Value "updating" -Force -ErrorAction SilentlyContinue
    }
    if (Test-Path -LiteralPath $vbsTmpDir) {
        Set-Content -Path $vbsStopFile -Value "updating" -Force -ErrorAction SilentlyContinue
    }
    if ($existingTask) {
        Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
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

    $deadline = (Get-Date).AddSeconds(10)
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

    # Remove older Startup-folder shortcut if present
    $startupShortcut = Join-Path ([Environment]::GetFolderPath("Startup")) "DeskDeck.lnk"
    if (Test-Path $startupShortcut) {
        Add-Type -AssemblyName Microsoft.VisualBasic
        [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($startupShortcut, 'OnlyErrorDialogs', 'SendToRecycleBin')
    }

    # Create the data directory for config, passkeys, certs, and logs: only this user, admins and SYSTEM can open it
    New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
    Protect-DeskDeckDataDir -Path $dataDir -ExtraAllowedSids @($owner.Sid)

    # Back up existing config.json before -SyncConfig overwrites it
    if ($SyncConfig) {
        $existingConfig = Join-Path $dataDir "config.json"
        if (Test-Path -LiteralPath $existingConfig) {
            $backupDir = Join-Path $dataDir ("backups\sync-" + (Get-Date -Format "yyyyMMdd-HHmmss"))
            New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
            Copy-Item -LiteralPath $existingConfig -Destination (Join-Path $backupDir "config.json") -Force
            Write-Host "Backed up existing config.json to '$backupDir'."
        }
    }

    # Migrate config/auth/certs into ProgramData (-SyncConfig overwrites only config.json; logins and certs are copied only when absent)
    $cfgSrc = Join-Path $projectDir "config.json"
    $cfgDst = Join-Path $dataDir "config.json"
    if ((Test-Path -LiteralPath $cfgSrc) -and ($SyncConfig -or !(Test-Path -LiteralPath $cfgDst))) {
        Copy-Item -LiteralPath $cfgSrc -Destination $cfgDst -Force
    }
    foreach ($file in @('auth.json', 'passkeys.json', 'revoked-sessions.json')) {
        $src = Join-Path $projectDir $file
        $dst = Join-Path $dataDir $file
        if ((Test-Path -LiteralPath $src) -and !(Test-Path -LiteralPath $dst)) {
            Copy-Item -LiteralPath $src -Destination $dst -Force
        }
    }
    $certsSrc = Join-Path $projectDir "certs"
    $certsDst = Join-Path $dataDir "certs"
    $hasExistingCerts = (Test-Path -LiteralPath $certsDst) -and (@(Get-ChildItem -LiteralPath $certsDst -Force -ErrorAction SilentlyContinue).Count -gt 0)
    if ((Test-Path -LiteralPath $certsSrc) -and -not $hasExistingCerts) {
        New-Item -ItemType Directory -Path $certsDst -Force | Out-Null
        Copy-Item -Path (Join-Path $certsSrc "*") -Destination $certsDst -Recurse -Force
    }

    # Copy relative proxy PWA icons into ProgramData (or warn if outside repo / missing)
    $installedConfigPath = Join-Path $dataDir "config.json"
    if (Test-Path $installedConfigPath) {
        try {
            $parsedCfg = Get-Content $installedConfigPath -Raw | ConvertFrom-Json
            if ($parsedCfg.httpsProxies) {
                $repoPrefix = (Resolve-Path $projectDir).Path.TrimEnd('\') + '\'
                foreach ($prop in $parsedCfg.httpsProxies.PSObject.Properties) {
                    $pwa = $prop.Value.pwa
                    if (-not $pwa) { continue }
                    foreach ($iconKey in @('icon192', 'icon512')) {
                        $iconRel = $pwa.$iconKey
                        if ([string]::IsNullOrWhiteSpace($iconRel) -or [System.IO.Path]::IsPathRooted($iconRel)) { continue }
                        $srcIcon = [System.IO.Path]::GetFullPath((Join-Path $projectDir $iconRel))
                        if ((Test-Path $srcIcon) -and $srcIcon.StartsWith($repoPrefix, [StringComparison]::OrdinalIgnoreCase)) {
                            $relInside = $srcIcon.Substring($repoPrefix.Length)
                            $dstIcon = Join-Path $dataDir $relInside
                            New-Item -ItemType Directory -Path (Split-Path -Parent $dstIcon) -Force | Out-Null
                            Copy-Item -Path $srcIcon -Destination $dstIcon -Force
                        } else {
                            Write-Warning "Proxy '$($prop.Name)' uses relative $iconKey '$iconRel' that is missing or outside '$projectDir'. Use an absolute path or copy it into '$dataDir'."
                        }
                    }
                }
            }
        } catch {
            Write-Warning "Could not inspect httpsProxies icons in '$installedConfigPath': $($_.Exception.Message)"
        }
    }

    # Write launcher script in ProgramData with 5 MB log rotation and backoff restart loop, running directly from the project folder
    $logFile = Join-Path $dataDir "deskdeck.log"
    $logPrev = Join-Path $dataDir "deskdeck.log.1"

    $cmdBody = @"
@echo off
setlocal EnableDelayedExpansion
set "DESKDECK_DATA_DIR=$dataDir"
set "DESKDECK_BROKER=1"
set "STOP_FILE=$stopFile"
set /a DELAY=2

:loop
if exist "%STOP_FILE%" exit /b 0
if exist "$logFile" (
  for %%A in ("$logFile") do if %%~zA GTR 5242880 (
    move /Y "$logFile" "$logPrev" >nul 2>&1
  )
)
for /f %%T in ('powershell -NoProfile -Command "[int][DateTimeOffset]::UtcNow.ToUnixTimeSeconds()" 2^>nul') do set "START_TS=%%T"
"$nodeExe" "$serverJs" >> "$logFile" 2>&1
if exist "%STOP_FILE%" exit /b 0
for /f %%T in ('powershell -NoProfile -Command "[int][DateTimeOffset]::UtcNow.ToUnixTimeSeconds()" 2^>nul') do set "END_TS=%%T"
set /a ELAPSED=0
if defined START_TS if defined END_TS set /a ELAPSED=END_TS-START_TS
if !ELAPSED! GEQ 60 (
  set /a DELAY=2
)
set /a PINGS=DELAY+1
ping -n !PINGS! 127.0.0.1 >nul 2>&1
if !DELAY! LSS 60 (
  set /a DELAY=DELAY*2
  if !DELAY! GTR 60 set /a DELAY=60
)
goto loop
"@
    [System.IO.File]::WriteAllText($launcherCmd, $cmdBody, (New-Object System.Text.UTF8Encoding($false)))

    # Lock down ownership and ACLs recursively on ProgramData secrets/config/certs only (project code remains editable)
    Protect-DeskDeckDataDir -Path $dataDir -ExtraAllowedSids @($owner.Sid)

    # The admin-owned helper drops admin rights, then starts run-service.cmd. The .NET variables are cleared
    # first because a program running as the user could set them to load its own code into the helper.
    $clearEnv = (@('COR_ENABLE_PROFILING', 'COR_PROFILER', 'COR_PROFILER_PATH', 'COR_PROFILER_PATH_64', 'COMPLUS_Version', 'COMPLUS_InstallRoot') | ForEach-Object { "set `"$_=`"&" }) -join ''
    $action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\cmd.exe" -Argument "/d /c $clearEnv`"$brokerExe`" serve `"$launcherCmd`" `"$projectDir`"" -WorkingDirectory $env:SystemRoot
    $trigger = New-ScheduledTaskTrigger -AtStartup
    # S4U starts before sign-in without a stored password
    $principal = New-ScheduledTaskPrincipal -UserId $owner.Name -LogonType S4U -RunLevel Limited

    Register-ScheduledTask `
        -TaskName $taskName `
        -Action $action `
        -Trigger $trigger `
        -Principal $principal `
        -Settings (New-DeskDeckTaskSettings) `
        -Description "DeskDeck Wi-Fi desktop app launcher & lock-screen unlock server (AtStartup as $($owner.Name), normal rights)" `
        -Force | Out-Null

    Install-DeskDeckBroker -HelperSource $helperSrc -OwnerSid $owner.Sid

    Remove-Item -Path $stopFile -Force -ErrorAction SilentlyContinue
    Start-ScheduledTask -TaskName $taskName
    $port = 8420
    try { $configured = [int](Get-Content -LiteralPath $cfgDst -Raw | ConvertFrom-Json).server.port; if ($configured) { $port = $configured } } catch { }
    Wait-DeskDeckServer -TaskName $taskName -ServerJs $serverJs -OwnerSid $owner.Sid -Port $port
    $taskStarted = $true
} catch {
    if (Test-Path $stopFile) {
        Remove-Item -Path $stopFile -Force -ErrorAction SilentlyContinue
    }
    if ($existingTask -and -not $taskStarted) {
        try {
            Stop-DeskDeckServer -TaskName $taskName -ServerJs $serverJs -LauncherCmd $launcherCmd
            if ($hadBroker) { Start-ScheduledTask -TaskName $brokerTaskName -ErrorAction SilentlyContinue } else { Uninstall-DeskDeckBroker }
            if ($previousLauncher) { [System.IO.File]::WriteAllText($launcherCmd, $previousLauncher, (New-Object System.Text.UTF8Encoding($false))) }
            Register-ScheduledTask -TaskName $taskName -Xml $previousTaskXml -Force -ErrorAction Stop | Out-Null
            Start-ScheduledTask -TaskName $taskName -ErrorAction Stop
            Write-Warning "Install failed; put back and restarted the previous Scheduled Task '$taskName'."
        } catch {
            Write-Warning "Install failed and could not restart previous Scheduled Task '$taskName': $($_.Exception.Message)"
        }
    }
    throw
}

# Clean up legacy Program Files copy only after the new task is registered and started
if ($legacyInstallDir -and (Test-Path $legacyInstallDir)) {
    try {
        Add-Type -AssemblyName Microsoft.VisualBasic
        [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($legacyInstallDir, 'OnlyErrorDialogs', 'SendToRecycleBin')
        Write-Host "Moved legacy Program Files copy '$legacyInstallDir' to Recycle Bin."
    } catch {
        Write-Warning "Could not remove legacy Program Files copy '$legacyInstallDir': $($_.Exception.Message)"
    }
}

# Check for user-readable secret copies left in the project folder
$projectSecretFiles = @()
foreach ($rel in @('auth.json', 'passkeys.json', 'revoked-sessions.json')) {
    $candidate = Join-Path $projectDir $rel
    if (Test-Path -LiteralPath $candidate) {
        $projectSecretFiles += [PSCustomObject]@{ Src = $candidate; Dst = (Join-Path $dataDir $rel); Rel = $rel }
    }
}
$projectCertsDir = Join-Path $projectDir "certs"
if (Test-Path -LiteralPath $projectCertsDir) {
    foreach ($keyFile in (Get-ChildItem -LiteralPath $projectCertsDir -Filter "*.key" -File -ErrorAction SilentlyContinue)) {
        $rel = Join-Path "certs" $keyFile.Name
        $projectSecretFiles += [PSCustomObject]@{ Src = $keyFile.FullName; Dst = (Join-Path $dataDir $rel); Rel = $rel }
    }
}

if ($projectSecretFiles.Count -gt 0) {
    if ($CleanProjectSecrets) {
        Add-Type -AssemblyName Microsoft.VisualBasic
        $movedCount = 0
        foreach ($item in $projectSecretFiles) {
            if (!(Test-Path -LiteralPath $item.Dst)) {
                Write-Warning "Kept '$($item.Src)' because no migrated copy was found at '$($item.Dst)'."
                continue
            }
            $srcHash = (Get-FileHash -LiteralPath $item.Src -Algorithm SHA256).Hash
            $dstHash = (Get-FileHash -LiteralPath $item.Dst -Algorithm SHA256).Hash
            if ($srcHash -ne $dstHash) {
                Write-Warning "Kept '$($item.Src)' because its contents differ from '$($item.Dst)'. Compare and remove it manually if no longer needed."
                continue
            }
            [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($item.Src, 'OnlyErrorDialogs', 'SendToRecycleBin')
            $movedCount++
            Write-Host "Moved project secret copy '$($item.Rel)' to Recycle Bin (matching active copy is in '$dataDir')."
        }
        if ($movedCount -gt 0) {
            Write-Warning "Empty the Recycle Bin so moved secret copies are no longer readable by standard user accounts."
        }
    } else {
        $listed = ($projectSecretFiles | ForEach-Object { $_.Rel }) -join ", "
        Write-Warning "User-readable secret copies remain in '$projectDir': $listed. Re-run with -CleanProjectSecrets and then empty the Recycle Bin so secrets live only in '$dataDir'."
    }
}

Write-Host "Started Scheduled Task '$taskName' as '$($owner.Name)' with normal rights, running from '$projectDir'."
Write-Host "Started Scheduled Task '$brokerTaskName' as SYSTEM, running from '$brokerDir'."
Write-Host "Config, passkeys, certs, and logs are in '$dataDir' (only '$($owner.Name)', administrators and SYSTEM can open it)."
