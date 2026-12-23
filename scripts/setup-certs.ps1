param(
    [string]$WifiIp = "",
    [switch]$ForceNewCA,
    [string]$DataDir = ""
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
if (!(Test-Path $certsDir)) { New-Item -ItemType Directory -Path $certsDir -Force | Out-Null }

if (-not $WifiIp) {
    $detected = Get-NetIPAddress -AddressFamily IPv4 |
        Where-Object { $_.InterfaceAlias -match 'wi-?fi|wlan|wireless' -and $_.IPAddress -notlike '169.254.*' } |
        Select-Object -First 1 -ExpandProperty IPAddress
    if (-not $detected) { throw "Could not auto-detect Wi-Fi IPv4. Pass -WifiIp <ip>." }
    $WifiIp = $detected
}

$openssl = Join-Path $env:ProgramFiles "Git\usr\bin\openssl.exe"
if (!(Test-Path $openssl)) {
    $found = Get-Command openssl -ErrorAction SilentlyContinue
    if ($found) { $openssl = $found.Source } else { throw "OpenSSL not found." }
}

$dashedIp = $WifiIp.Replace(".", "-")
$domain = "deskdeck.$dashedIp.nip.io"
$hostLocal = "$($env:COMPUTERNAME).local"

$caKey = Join-Path $certsDir "deskdeck-ca.key"
$caCrt = Join-Path $certsDir "deskdeck-ca.crt"
$srvKey = Join-Path $certsDir "server.key"
$srvCsr = Join-Path $certsDir "server.csr"
$srvCrt = Join-Path $certsDir "server.crt"
$extFile = Join-Path $certsDir "server.ext"

if ($ForceNewCA -or !(Test-Path $caKey) -or !(Test-Path $caCrt)) {
    & $openssl req -x509 -new -nodes -newkey rsa:2048 `
        -keyout $caKey -out $caCrt -days 3650 -sha256 `
        -subj "/CN=DeskDeck" `
        -addext "basicConstraints=critical,CA:TRUE" `
        -addext "keyUsage=critical,keyCertSign,cRLSign" `
        -addext "nameConstraints=critical,permitted;DNS:nip.io,permitted;DNS:local,permitted;DNS:localhost,permitted;IP:192.168.0.0/255.255.0.0,permitted;IP:10.0.0.0/255.0.0.0,permitted;IP:172.16.0.0/255.240.0.0,permitted;IP:127.0.0.0/255.0.0.0"
    if ($LASTEXITCODE -ne 0) { throw "Failed to generate Root CA" }
}

$extraDns = @()
$configFile = Join-Path $baseDataDir "config.json"
if (Test-Path $configFile) {
    try {
        $cfg = Get-Content $configFile -Raw | ConvertFrom-Json
        if ($cfg.httpsProxies) {
            foreach ($prop in $cfg.httpsProxies.PSObject.Properties) {
                if ($prop.Name -match '^[a-z0-9][a-z0-9-]{0,31}$') {
                    $extraDns += "$($prop.Name).$dashedIp.nip.io"
                }
            }
        }
    } catch { }
}

$dnsLines = @(
    "DNS.1 = $domain"
    "DNS.2 = $hostLocal"
    "DNS.3 = localhost"
)
$dnsIdx = 4
foreach ($d in $extraDns) {
    $dnsLines += "DNS.$dnsIdx = $d"
    $dnsIdx++
}

$extContent = @"
authorityKeyIdentifier=keyid,issuer
basicConstraints=CA:FALSE
keyUsage=digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=@alt_names

[alt_names]
$($dnsLines -join "`r`n")
IP.1 = $WifiIp
IP.2 = 127.0.0.1
"@
[System.IO.File]::WriteAllText($extFile, $extContent, (New-Object System.Text.UTF8Encoding($false)))

$tmpSrvKey = Join-Path $certsDir "server.key.tmp"
$tmpSrvCsr = Join-Path $certsDir "server.csr.tmp"
$tmpSrvCrt = Join-Path $certsDir "server.crt.tmp"

try {
    & $openssl req -new -nodes -newkey rsa:2048 `
        -keyout $tmpSrvKey -out $tmpSrvCsr `
        -subj "/CN=$domain"
    if ($LASTEXITCODE -ne 0) { throw "Failed to generate server CSR" }

    & $openssl x509 -req -in $tmpSrvCsr -CA $caCrt -CAkey $caKey -CAcreateserial `
        -out $tmpSrvCrt -days 397 -sha256 -extfile $extFile
    if ($LASTEXITCODE -ne 0) { throw "Failed to sign server cert" }

    Move-Item -LiteralPath $tmpSrvKey -Destination $srvKey -Force
    Move-Item -LiteralPath $tmpSrvCrt -Destination $srvCrt -Force
    Move-Item -LiteralPath $tmpSrvCsr -Destination $srvCsr -Force
} finally {
    foreach ($tmpFile in @($tmpSrvKey, $tmpSrvCsr, $tmpSrvCrt)) {
        if (Test-Path -LiteralPath $tmpFile) {
            Remove-Item -LiteralPath $tmpFile -Force -ErrorAction SilentlyContinue
        }
    }
}

Write-Host "Generated HTTPS certs for https://$domain`:8443 (and https://$hostLocal`:8443)"
Write-Host "CA cert for Android: $caCrt"