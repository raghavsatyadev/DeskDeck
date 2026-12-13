$ErrorActionPreference = "Stop"
$projectDir = Split-Path -Parent $PSScriptRoot
$winDir = Join-Path $projectDir "win"
$csc = Join-Path $env:SystemRoot "Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if (!(Test-Path $csc)) { throw "csc.exe not found at $csc" }
& $csc /nologo /optimize+ /platform:x64 /out:"$winDir\DeskHelper.exe" "$winDir\Win32.cs" "$winDir\DeskHelper.cs"
if ($LASTEXITCODE -ne 0) { throw "DeskHelper.exe build failed" }
Write-Host "Built $winDir\DeskHelper.exe"