#Requires -RunAsAdministrator
<#
Installs Caddy as a Windows service that serves https://<app>.<Domain> with a Let's Encrypt
wildcard certificate (DuckDNS DNS check), so phones need no certificate of their own.
The token comes from -TokenFile or a hidden prompt and is stored in ProgramData\Caddy, readable
only by SYSTEM, administrators and the service. Re-run to update; the token is kept when omitted.
#>
param(
    [Parameter(Mandatory = $true)][ValidatePattern('^[a-z0-9-]+\.duckdns\.org$')][string]$Domain,
    [string]$CaddyExe = "",
    [string]$TokenFile = "",
    [int]$ProxyPort = 8421,
    [switch]$Staging
)

$ErrorActionPreference = "Stop"
$serviceName = "Caddy"
$account = "NT SERVICE\$serviceName"
$installDir = Join-Path $env:ProgramFiles "Caddy"
$homeDir = Join-Path $env:ProgramData "Caddy"
$exe = Join-Path $installDir "caddy.exe"
$envFile = Join-Path $homeDir "caddy.env"
$ruleName = "Caddy LAN HTTPS (443)"

function Invoke-Native([string]$File, [string[]]$Arguments) {
    $out = & $File @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$File $($Arguments[0]) failed ($LASTEXITCODE): $out" }
}

if (-not $CaddyExe -and -not (Test-Path -LiteralPath $exe)) {
    throw "Pass -CaddyExe <path>. Build one with: xcaddy build v2.11.9 --with github.com/caddy-dns/duckdns@v0.5.0"
}
$service = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
if ($service) {
    $path = (Get-CimInstance Win32_Service -Filter "Name='$serviceName'").PathName
    if ($path -notlike "*$exe*") { throw "Another service named '$serviceName' exists: $path" }
    if ($service.Status -ne 'Stopped') { Stop-Service -Name $serviceName -Force }
}

# Read the token before touching anything else
$token = ""
if ($TokenFile) {
    $token = (Get-Content -LiteralPath $TokenFile -Raw).Trim()
} elseif (Test-Path -LiteralPath $envFile) {
    $line = Get-Content -LiteralPath $envFile | Where-Object { $_ -like 'DUCKDNS_API_TOKEN=*' } | Select-Object -First 1
    if ($line) { $token = $line.Substring('DUCKDNS_API_TOKEN='.Length) }
}
if (-not $token) {
    $secure = Read-Host "DuckDNS token" -AsSecureString
    $token = [Net.NetworkCredential]::new('', $secure).Password.Trim()
}
if ($token -notmatch '^[0-9a-fA-F-]{36}$') { throw "That does not look like a DuckDNS token." }

New-Item -ItemType Directory -Force -Path $installDir, $homeDir | Out-Null
if ($CaddyExe) { Copy-Item -LiteralPath $CaddyExe -Destination $exe -Force }
if (-not ((& $exe list-modules) -match '^dns\.providers\.duckdns')) { throw "caddy.exe was built without the DuckDNS plugin." }

if (-not $service) {
    $bin = "`"$exe`" run --envfile `"$envFile`" --config `"$homeDir\Caddyfile`" --adapter caddyfile"
    New-Service -Name $serviceName -BinaryPathName $bin -DisplayName "Caddy (LAN HTTPS)" `
        -Description "Publicly trusted HTTPS for apps on this PC, for the local network only." -StartupType Automatic | Out-Null
}
Invoke-Native sc.exe @('config', $serviceName, 'obj=', $account, 'start=', 'auto')
Invoke-Native sc.exe @('sidtype', $serviceName, 'unrestricted')
Invoke-Native sc.exe @('failure', $serviceName, 'reset=', '86400', 'actions=', 'restart/5000/restart/30000/restart/60000')

# Only the service may write certificates and logs; nobody else may read the token or keys.
Invoke-Native icacls.exe @($homeDir, '/inheritance:r', '/grant:r', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F', "${account}:(OI)(CI)RX")
foreach ($sub in 'data', 'logs', 'apps') { New-Item -ItemType Directory -Force -Path (Join-Path $homeDir $sub) | Out-Null }
foreach ($sub in 'data', 'logs') { Invoke-Native icacls.exe @((Join-Path $homeDir $sub), '/grant:r', "${account}:(OI)(CI)M") }

$acmeCa = if ($Staging) { "https://acme-staging-v02.api.letsencrypt.org/directory" } else { "https://acme-v02.api.letsencrypt.org/directory" }
$lines = @(
    "DUCKDNS_API_TOKEN=$token"
    "LAN_DOMAIN=$Domain"
    "ACME_CA=$acmeCa"
    "DESKDECK_PROXY_PORT=$ProxyPort"
    "CADDY_HOME=$($homeDir.Replace('\', '/'))"
)
[IO.File]::WriteAllLines($envFile, $lines)
Copy-Item -LiteralPath (Join-Path (Split-Path -Parent $PSScriptRoot) "caddy\Caddyfile") -Destination (Join-Path $homeDir "Caddyfile") -Force

Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue | Remove-NetFirewallRule
New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Action Allow -Protocol TCP -LocalPort 443 `
    -Program $exe -Profile Private -RemoteAddress LocalSubnet `
    -Description "HTTPS to apps on this PC from the private local network only." | Out-Null

Start-Service -Name $serviceName
Write-Host "Caddy is running. The first certificate can take a few minutes; log: $homeDir\logs\caddy.log"
Write-Host "Then set server.publicDomain to `"$Domain`" in DeskDeck's config.json and restart DeskDeck."
