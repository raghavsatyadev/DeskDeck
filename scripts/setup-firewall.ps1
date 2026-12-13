param(
    [int]$Port = 8420
)

$ruleName = "DeskDeck Wi-Fi ($Port)"
$existing = Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue
if ($existing) {
    Remove-NetFirewallRule -DisplayName $ruleName
}

New-NetFirewallRule `
    -DisplayName $ruleName `
    -Direction Inbound `
    -Action Allow `
    -Protocol TCP `
    -LocalPort $Port `
    -Profile Private `
    -InterfaceType Wireless `
    -Description "Allow mobile access to DeskDeck over private Wi-Fi only."

Write-Host "Firewall rule '$ruleName' created for Private Wi-Fi on TCP port $Port."
