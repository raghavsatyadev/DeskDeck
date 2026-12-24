param(
    [string]$Device = "",
    [int]$HttpPort = 8420,
    [int]$HttpsPort = 8443,
    [string]$DataDir = "",
    [switch]$OpenCertSettings,
    [switch]$OpenBrowser,
    [switch]$StageOnly
)

$ErrorActionPreference = "Stop"
$projectDir = Split-Path -Parent $PSScriptRoot
$installedDataDir = if ($env:ProgramData) { Join-Path $env:ProgramData "DeskDeck" } else { "" }
$legacyServer = if ($env:ProgramFiles) { Join-Path $env:ProgramFiles "DeskDeck\server.js" } else { "" }
$hasInstall = $false
if (-not $DataDir -and -not $env:DESKDECK_DATA_DIR -and $installedDataDir -and (Test-Path -LiteralPath $installedDataDir)) {
    try {
        $null = Get-ChildItem -LiteralPath $installedDataDir -Force -ErrorAction Stop
    } catch [System.UnauthorizedAccessException] {
        throw "Installed DeskDeck data folder '$installedDataDir' is not readable from a non-elevated shell. Re-run in an Administrator PowerShell, or pass -DataDir / DESKDECK_DATA_DIR to target another folder."
    } catch {
        if ($_.Exception.Message -match 'Access.*denied|UnauthorizedAccess') {
            throw "Installed DeskDeck data folder '$installedDataDir' is not readable from a non-elevated shell. Re-run in an Administrator PowerShell, or pass -DataDir / DESKDECK_DATA_DIR to target another folder."
        }
        throw
    }
    $hasInstall = (
        (Test-Path (Join-Path $installedDataDir "run-service.cmd")) -or
        (Test-Path (Join-Path $installedDataDir "config.json")) -or
        (Test-Path (Join-Path $installedDataDir "auth.json")) -or
        ($legacyServer -and (Test-Path $legacyServer))
    )
}
$baseDataDir = if ($DataDir) { $DataDir } elseif ($env:DESKDECK_DATA_DIR) { $env:DESKDECK_DATA_DIR } elseif ($hasInstall) { $installedDataDir } else { $projectDir }
Write-Host "Data folder: $baseDataDir"
$certsDir = Join-Path $baseDataDir "certs"
$caCrt = Join-Path $certsDir "deskdeck-ca.crt"
$srvCrt = Join-Path $certsDir "server.crt"

# 1. Detect Wi-Fi IP and running DeskDeck status
$wifiIp = $null
$publicUrl = $null
try {
    $status = Invoke-RestMethod -Uri "http://127.0.0.1:$HttpPort/api/auth/status" -TimeoutSec 3
    if ($status.wifi -and $status.wifi.address) {
        $wifiIp = $status.wifi.address
    }
    # Public-domain mode: Caddy has a publicly trusted certificate, so the phone needs no CA
    if ($status.wifi -and $status.wifi.publicHttps) { $publicUrl = $status.wifi.httpsUrl }
} catch {
    Write-Warning "DeskDeck does not appear to be responding on http://127.0.0.1:$HttpPort yet."
}

if (-not $wifiIp) {
    $wifiIp = Get-NetIPAddress -AddressFamily IPv4 |
        Where-Object { $_.InterfaceAlias -match 'wi-?fi|wlan|wireless' -and $_.IPAddress -notlike '169.254.*' } |
        Select-Object -First 1 -ExpandProperty IPAddress
    if (-not $wifiIp) {
        throw "Could not detect active Wi-Fi IPv4 address. Connect the PC to Wi-Fi first."
    }
}

$dashedIp = $wifiIp.Replace(".", "-")
$httpsUrl = "https://deskdeck.$dashedIp.nip.io:$HttpsPort"
$httpUrl = "http://$wifiIp`:$HttpPort"
if ($publicUrl) {
    $httpsUrl = $publicUrl
    $HttpsPort = 443
}

# 2. Resolve active Root CA certificate (prefer live server CA so worktrees match the running server)
$tmpDir = Join-Path $projectDir "tmp"
if (!(Test-Path $tmpDir)) { New-Item -ItemType Directory -Path $tmpDir | Out-Null }
$liveCaPath = Join-Path $tmpDir "deskdeck-ca.crt"
$certToPush = $null

if (-not $publicUrl) { try {
    Invoke-WebRequest -Uri "http://127.0.0.1:$HttpPort/deskdeck-ca.crt" -OutFile $liveCaPath -UseBasicParsing -TimeoutSec 3
    if ((Test-Path $liveCaPath) -and ((Get-Item $liveCaPath).Length -gt 0)) {
        $certToPush = $liveCaPath
    }
} catch {
    # Live server not running or CA not generated yet; fall back to local certs/
} }

if (-not $publicUrl -and -not $certToPush) {
    if (!(Test-Path $caCrt) -or !(Test-Path $srvCrt)) {
        Write-Host "Generating HTTPS certificates for $httpsUrl ..."
        & (Join-Path $PSScriptRoot "setup-certs.ps1") -WifiIp $wifiIp -DataDir $baseDataDir
    }
    $certToPush = $caCrt
}

# 3. Resolve ADB target device
$adbCmd = Get-Command adb -ErrorAction SilentlyContinue
if (-not $adbCmd) {
    throw "adb not found on PATH. Install Android Platform-Tools or follow manual phone steps: download $httpUrl/deskdeck-ca.crt on your phone, trust it in Settings -> Encryption & credentials -> Install a certificate -> CA certificate, then open $httpsUrl in Chrome."
}

if ($Device -match '^\d{1,3}(\.\d{1,3}){3}(:\d+)?$' -and $Device -match ':') {
    & adb connect $Device | Out-Null
}

$rawLines = & adb devices -l
$devices = @()
foreach ($line in $rawLines) {
    if ($line -match '^(\S+)\s+device\s+(.*)$') {
        $serial = $Matches[1]
        $meta = $Matches[2]
        if ($serial -notlike 'emulator-*') {
            $devices += [PSCustomObject]@{ Serial = $serial; Meta = $meta }
        }
    }
}

if ($devices.Count -eq 0) {
    throw "No physical Android device connected via adb. Pair over USB or Wireless Debugging first (`adb connect <phone-ip>:<port>`)."
}

$target = $null
if ($Device) {
    $target = $devices | Where-Object {
        $_.Serial -eq $Device -or
        $_.Serial -like "*$Device*" -or
        $_.Serial -like "*.$Device`:*" -or
        $_.Meta -like "*$Device*"
    } | Select-Object -First 1
    if (-not $target) {
        $available = ($devices | ForEach-Object { "$($_.Serial) ($($_.Meta))" }) -join "; "
        throw "No connected Android device matched '$Device'. Connected: $available"
    }
} elseif ($devices.Count -eq 1) {
    $target = $devices[0]
} else {
    $preferIp = $devices | Where-Object { $_.Serial -match '^\d+\.\d+\.\d+\.\d+:\d+$' } | Select-Object -First 1
    if ($preferIp -and ($devices | Where-Object { $_.Serial -match '^\d+\.\d+\.\d+\.\d+:\d+$' }).Count -eq 1) {
        $target = $preferIp
    } else {
        $available = ($devices | ForEach-Object { "  - $($_.Serial)  $($_.Meta)" }) -join "`n"
        throw "Multiple Android devices connected. Re-run with -Device <serial-or-ip>:`n$available"
    }
}

$serial = $target.Serial
Write-Host "Target Android device : $serial ($($target.Meta))"
if (-not $publicUrl) { Write-Host "DeskDeck HTTP URL     : $httpUrl" }
Write-Host "DeskDeck HTTPS URL    : $httpsUrl"

if ($publicUrl) {
    $check = & adb -s $serial shell "toybox nc -z -w 3 $(([Uri]$publicUrl).Host) 443 && echo OPEN || echo CLOSED"
    if ("$check" -notmatch 'OPEN') {
        Write-Warning "Phone could not reach $publicUrl. Check that the Caddy service is running, the phone is on the same Wi-Fi, and the router does not block DNS names that point to local addresses."
    }
    if (-not $StageOnly) {
        & adb -s $serial shell "am start -n com.android.chrome/com.google.android.apps.chrome.Main -a android.intent.action.VIEW -d '$publicUrl'" | Out-Null
        Write-Host "Opened $publicUrl in Chrome on phone -> tap Menu (three dots) -> Add to Home screen -> Install. No certificate is needed."
    }
    exit 0
}

# 4. Verify phone -> PC Wi-Fi reachability on HTTP & HTTPS ports
$httpCheck = & adb -s $serial shell "toybox nc -z -w 3 $wifiIp $HttpPort && echo OPEN || echo CLOSED"
$httpsCheck = & adb -s $serial shell "toybox nc -z -w 3 $wifiIp $HttpsPort && echo OPEN || echo CLOSED"

if (($httpCheck -notmatch 'OPEN') -or ($httpsCheck -notmatch 'OPEN')) {
    Write-Warning "Phone could not reach $wifiIp on port $HttpPort ($($httpCheck.Trim())) or $HttpsPort ($($httpsCheck.Trim()))."
    Write-Warning "Ensure DeskDeck is running (`npm start` or `.\scripts\install-startup.ps1`) and run `.\scripts\setup-firewall.ps1` in an elevated Administrator PowerShell."
} else {
    Write-Host "Wi-Fi reachability    : OK (ports $HttpPort and $HttpsPort reachable from phone)"
}

# 5. Push Root CA to Downloads and index in MediaStore
$remoteCert = "/sdcard/Download/deskdeck-ca.crt"
& adb -s $serial push $certToPush $remoteCert | Out-Null
& adb -s $serial shell "am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d file://$remoteCert" | Out-Null
Write-Host "Pushed Root CA        : $remoteCert"

if ($StageOnly) {
    Write-Host "Done (-StageOnly). Next: install $remoteCert as a CA certificate in Android Settings, then open $httpsUrl in Chrome."
    exit 0
}

if ($OpenCertSettings) {
    & adb -s $serial shell "am start -a android.settings.SECURITY_SETTINGS" | Out-Null
    Write-Host "Opened Security & privacy on phone -> More security & privacy -> Encryption & credentials -> Install a certificate -> CA certificate -> Install anyway -> Downloads -> deskdeck-ca.crt"
}

if ($OpenBrowser -or (-not $OpenCertSettings)) {
    & adb -s $serial shell "am start -n com.android.chrome/com.google.android.apps.chrome.Main -a android.intent.action.VIEW -d '$httpsUrl'" | Out-Null
    Write-Host "Opened $httpsUrl in Chrome on phone -> tap Menu (three dots) -> Add to Home screen -> Install."
}
