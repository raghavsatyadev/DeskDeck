#Requires -RunAsAdministrator
param(
    [int[]]$Ports = @(8420, 8443)
)

foreach ($p in $Ports) {
    $oldRule = Get-NetFirewallRule -DisplayName "DeskDeck Wi-Fi ($p)" -ErrorAction SilentlyContinue
    if ($oldRule) { Remove-NetFirewallRule -DisplayName "DeskDeck Wi-Fi ($p)" }
    $ruleName = "DeskDeck LAN ($p)"
    $existing = Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue
    if ($existing) { Remove-NetFirewallRule -DisplayName $ruleName }
    New-NetFirewallRule `
        -DisplayName $ruleName `
        -Direction Inbound `
        -Action Allow `
        -Protocol TCP `
        -LocalPort $p `
        -Profile Private `
        -RemoteAddress LocalSubnet `
        -Description "Allow mobile access to DeskDeck over the private local subnet (Wi-Fi or Ethernet)." | Out-Null
    Write-Host "Firewall rule '$ruleName' created for Private local subnet on TCP port $p."
}