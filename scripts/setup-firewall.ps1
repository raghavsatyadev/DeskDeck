#Requires -RunAsAdministrator
param(
    [int[]]$Ports = @(8420, 8443)
)

foreach ($p in $Ports) {
    $ruleName = "DeskDeck Wi-Fi ($p)"
    $existing = Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue
    if ($existing) { Remove-NetFirewallRule -DisplayName $ruleName }
    New-NetFirewallRule `
        -DisplayName $ruleName `
        -Direction Inbound `
        -Action Allow `
        -Protocol TCP `
        -LocalPort $p `
        -Profile Private `
        -InterfaceType Wireless `
        -Description "Allow mobile access to DeskDeck over private Wi-Fi only." | Out-Null
    Write-Host "Firewall rule '$ruleName' created for Private Wi-Fi on TCP port $p."
}