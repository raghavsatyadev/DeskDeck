# Shared by install-startup.ps1 and uninstall-startup.ps1.
# Both start an admin-owned copy of DeskHelper.exe:
# "DeskDeck"        drops admin rights, then runs server.js from the editable project folder.
# "DeskDeck Broker" stays SYSTEM and only does unlock, app launch and close, and power actions.
$brokerTaskName = "DeskDeck Broker"
$brokerDir = Join-Path $env:ProgramFiles "DeskDeckBroker"
$brokerExe = Join-Path $brokerDir "DeskHelper.exe"

function Resolve-DeskDeckOwner {
    param([string]$UserName)
    # The person at the PC, who may differ from the admin account that approved the elevation prompt
    if (-not $UserName) { $UserName = (Get-CimInstance Win32_ComputerSystem).UserName }
    if (-not $UserName) { $UserName = [Security.Principal.WindowsIdentity]::GetCurrent().Name }
    $sid = ([Security.Principal.NTAccount]$UserName).Translate([Security.Principal.SecurityIdentifier])
    if ($sid.Value -notmatch '^S-1-(5-21|12-1)-') { throw "'$UserName' is not a normal user account. Pass -OwnerUser <PC\name>." }
    return [PSCustomObject]@{ Name = $sid.Translate([Security.Principal.NTAccount]).Value; Sid = $sid.Value }
}

function New-DeskDeckTaskSettings {
    return New-ScheduledTaskSettingsSet `
        -AllowStartIfOnBatteries `
        -DontStopIfGoingOnBatteries `
        -ExecutionTimeLimit ([TimeSpan]::Zero) `
        -RestartCount 5 `
        -RestartInterval (New-TimeSpan -Minutes 1)
}

function Stop-DeskDeckBroker {
    if (Get-ScheduledTask -TaskName $brokerTaskName -ErrorAction SilentlyContinue) {
        Stop-ScheduledTask -TaskName $brokerTaskName -ErrorAction SilentlyContinue
    }
    $deadline = (Get-Date).AddSeconds(10)
    do {
        $running = @(Get-CimInstance Win32_Process -Filter "Name = 'DeskHelper.exe'" | Where-Object { $_.ExecutablePath -ieq $brokerExe })
        if ($running.Count -eq 0) { return }
        $running | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
        Start-Sleep -Milliseconds 250
    } while ((Get-Date) -lt $deadline)
    throw "Could not stop the running DeskDeck Broker ('$brokerExe')."
}

function Install-DeskDeckBroker {
    param([Parameter(Mandatory = $true)][string]$HelperSource, [Parameter(Mandatory = $true)][string]$OwnerSid)
    Stop-DeskDeckBroker
    New-Item -ItemType Directory -Path $brokerDir -Force | Out-Null
    Copy-Item -LiteralPath $HelperSource -Destination $brokerExe -Force
    # Only SYSTEM and Administrators may change this folder; users can run it, because the lock and
    # close helpers start from here inside the signed-in session.
    & icacls $brokerDir /setowner "*S-1-5-32-544" /T /C | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Failed to set owner on '$brokerDir'." }
    & icacls $brokerDir /reset /T /C | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Failed to reset permissions on '$brokerDir'." }
    & icacls $brokerDir /inheritance:r /grant:r "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F" "*S-1-5-32-545:(OI)(CI)RX" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Failed to set permissions on '$brokerDir'." }

    Register-ScheduledTask `
        -TaskName $brokerTaskName `
        -Action (New-ScheduledTaskAction -Execute "`"$brokerExe`"" -Argument "broker --owner $OwnerSid" -WorkingDirectory $brokerDir) `
        -Trigger (New-ScheduledTaskTrigger -AtStartup) `
        -Principal (New-ScheduledTaskPrincipal -UserId "NT AUTHORITY\SYSTEM" -LogonType ServiceAccount -RunLevel Highest) `
        -Settings (New-DeskDeckTaskSettings) `
        -Description "Unlocks Windows, opens apps on the desktop and runs power actions for DeskDeck (SYSTEM)" `
        -Force | Out-Null
    Start-ScheduledTask -TaskName $brokerTaskName
}

function Uninstall-DeskDeckBroker {
    Stop-DeskDeckBroker
    if (Get-ScheduledTask -TaskName $brokerTaskName -ErrorAction SilentlyContinue) {
        Unregister-ScheduledTask -TaskName $brokerTaskName -Confirm:$false
        Write-Host "Removed Scheduled Task '$brokerTaskName'."
    }
    if (Test-Path -LiteralPath $brokerDir) {
        Add-Type -AssemblyName Microsoft.VisualBasic
        [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($brokerDir, 'OnlyErrorDialogs', 'SendToRecycleBin')
        Write-Host "Moved '$brokerDir' to Recycle Bin."
    }
}

function Stop-DeskDeckServer {
    param([Parameter(Mandatory = $true)][string]$TaskName, [Parameter(Mandatory = $true)][string]$ServerJs, [Parameter(Mandatory = $true)][string]$LauncherCmd)
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    # The launcher first, so its loop cannot start a new server
    foreach ($target in @(@('cmd.exe', $LauncherCmd), @('node.exe', $ServerJs))) {
        Get-CimInstance Win32_Process -Filter "Name = '$($target[0])'" |
            Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($target[1], [StringComparison]::OrdinalIgnoreCase) -ge 0 } |
            ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    }
}

function Wait-DeskDeckServer {
    param([Parameter(Mandatory = $true)][string]$TaskName, [Parameter(Mandatory = $true)][string]$ServerJs, [Parameter(Mandatory = $true)][string]$OwnerSid, [int]$Port = 8420)
    # The node process must answer, belong to the normal user and have no admin rights
    $deadline = (Get-Date).AddSeconds(25)
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Seconds 1
        $node = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
            Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($ServerJs, [StringComparison]::OrdinalIgnoreCase) -ge 0 } |
            Select-Object -First 1
        if (-not $node) { continue }
        $sid = (Invoke-CimMethod -InputObject $node -MethodName GetOwnerSid -ErrorAction SilentlyContinue).Sid
        if ($sid -ne $OwnerSid) { continue }
        # A real connection, because netstat and Get-NetTCPConnection miss listeners on some Windows builds
        $client = New-Object System.Net.Sockets.TcpClient
        try { $client.Connect('127.0.0.1', $Port) } catch { continue } finally { $client.Dispose() }
        if (-not (Get-Process -Id $node.ProcessId -ErrorAction SilentlyContinue)) { continue }
        & $brokerExe check-limited $node.ProcessId
        if ($LASTEXITCODE -ne 0) { throw "The DeskDeck server started with administrator rights." }
        return
    }
    $result = (Get-ScheduledTaskInfo -TaskName $TaskName).LastTaskResult
    throw "The DeskDeck server did not start as the signed-in user (task result $result)."
}
