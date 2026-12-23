import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expandEnvVars } from './config.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ICONS_DIR = process.env.DESKDECK_DATA_DIR
  ? path.resolve(process.env.DESKDECK_DATA_DIR, 'icons')
  : path.resolve(__dirname, '..', 'tmp', 'icons');
const FAILED_TTL_MS = 5 * 60 * 1000;
const pendingExtractions = new Map();
const failedExtractions = new Map(); // cacheKey -> retryAfterMs

function ensureIconsDir() {
  if (!fs.existsSync(ICONS_DIR)) fs.mkdirSync(ICONS_DIR, { recursive: true });
}

function escapePs(str) {
  return String(str || '').replace(/'/g, "''");
}

function resolveUserEnvPath(rawLaunch) {
  // When running as SYSTEM, %LOCALAPPDATA% points to systemprofile; resolve via real user profile if possible
  if (!rawLaunch.includes('%')) return rawLaunch;
  const expanded = expandEnvVars(rawLaunch);
  if (fs.existsSync(expanded)) return expanded;

  const usersDir = path.join(process.env.SystemDrive || 'C:', 'Users');
  if (fs.existsSync(usersDir)) {
    for (const entry of fs.readdirSync(usersDir)) {
      if (['Public', 'Default', 'Default User', 'All Users'].includes(entry)) continue;
      const profile = path.join(usersDir, entry);
      const candidate = rawLaunch
        .replace(/%LOCALAPPDATA%/gi, path.join(profile, 'AppData', 'Local'))
        .replace(/%APPDATA%/gi, path.join(profile, 'AppData', 'Roaming'))
        .replace(/%USERPROFILE%/gi, profile)
        .replace(/%ProgramFiles%/gi, process.env.ProgramFiles || path.join(process.env.SystemDrive || 'C:', 'Program Files'))
        .replace(/%ProgramFiles\(x86\)%/gi, process.env['ProgramFiles(x86)'] || path.join(process.env.SystemDrive || 'C:', 'Program Files (x86)'));
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return expanded;
}

async function extractIconPng(app, outPath) {
  ensureIconsDir();
  const target = resolveUserEnvPath(app.launch);
  const psScript = `
$ErrorActionPreference = 'Stop'
$target = '${escapePs(target)}'
$out = '${escapePs(outPath)}'
Add-Type -AssemblyName System.Drawing

# Handle UWP / Store apps (shell:AppsFolder\\<PFN>!<AppId>)
if ($target -like 'shell:AppsFolder\\*') {
  $aumid = $target.Substring('shell:AppsFolder\\'.Length)
  $pfn = $aumid.Split('!')[0]
  $pkg = Get-AppxPackage -ErrorAction SilentlyContinue | Where-Object { $_.PackageFamilyName -eq $pfn } | Select-Object -First 1; if (-not $pkg) { $pkg = Get-AppxPackage -AllUsers -ErrorAction SilentlyContinue | Where-Object { $_.PackageFamilyName -eq $pfn } | Select-Object -First 1 }
  if ($pkg -and $pkg.InstallLocation) {
    $logo = Get-ChildItem -Path $pkg.InstallLocation -Recurse -Include *unplated*.png,*Square44x44Logo.targetsize*.png,*Square150x150Logo*.png,*StoreLogo*.png,*Logo*.png -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -notlike '*contrast*' } |
      Sort-Object { if ($_.Name -like '*unplated*') { 0 } elseif ($_.Name -like '*targetsize*') { 1 } else { 2 } }, @{Expression='Length';Descending=$true} |
      Select-Object -First 1
    if ($logo) {
      $src = [System.Drawing.Bitmap]::new($logo.FullName)
      $minX = $src.Width; $minY = $src.Height; $maxX = -1; $maxY = -1
      for ($y = 0; $y -lt $src.Height; $y++) {
        for ($x = 0; $x -lt $src.Width; $x++) {
          if ($src.GetPixel($x, $y).A -gt 12) {
            if ($x -lt $minX) { $minX = $x }
            if ($y -lt $minY) { $minY = $y }
            if ($x -gt $maxX) { $maxX = $x }
            if ($y -gt $maxY) { $maxY = $y }
          }
        }
      }
      if ($maxX -gt $minX -and $maxY -gt $minY) {
        $cw = $maxX - $minX + 1; $ch = $maxY - $minY + 1
        $side = [Math]::Max($cw, $ch)
        $pad = [int][Math]::Round($side * 0.06)
        $canvas = $side + ($pad * 2)
        $dst = New-Object System.Drawing.Bitmap($canvas, $canvas, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
        $g = [System.Drawing.Graphics]::FromImage($dst)
        $g.Clear([System.Drawing.Color]::Transparent)
        $ox = $pad + [int](($side - $cw) / 2)
        $oy = $pad + [int](($side - $ch) / 2)
        $g.DrawImage($src, (New-Object System.Drawing.Rectangle($ox, $oy, $cw, $ch)), (New-Object System.Drawing.Rectangle($minX, $minY, $cw, $ch)), [System.Drawing.GraphicsUnit]::Pixel)
        $dst.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
        $g.Dispose(); $dst.Dispose()
      } else {
        Copy-Item $logo.FullName $out -Force
      }
      $src.Dispose()
      exit 0
    }
  }
  exit 2
}

# Resolve commands on PATH (e.g. notepad.exe, wt.exe)
if (!(Test-Path $target)) {
  $cmd = Get-Command $target -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source) { $target = $cmd.Source }
}
if (!(Test-Path $target)) { exit 2 }

# Resolve .lnk shortcuts to their icon source (or target executable) for crisp high-res extraction
$iconIndex = 0
if ([System.IO.Path]::GetExtension($target).Equals('.lnk', [System.StringComparison]::OrdinalIgnoreCase)) {
  try {
    $ws = New-Object -ComObject WScript.Shell
    $sc = $ws.CreateShortcut($target)
    $resolved = $false
    if ($sc.IconLocation) {
      $comma = $sc.IconLocation.LastIndexOf(',')
      $icPath = if ($comma -ge 0) { $sc.IconLocation.Substring(0, $comma).Trim() } else { $sc.IconLocation.Trim() }
      $icIdx = 0
      if ($comma -ge 0) { [int]::TryParse($sc.IconLocation.Substring($comma + 1).Trim(), [ref]$icIdx) | Out-Null }
      $icPath = [Environment]::ExpandEnvironmentVariables($icPath)
      if ($icPath -and (Test-Path $icPath)) {
        $target = $icPath
        $iconIndex = $icIdx
        $resolved = $true
      }
    }
    if (-not $resolved -and $sc.TargetPath -and (Test-Path $sc.TargetPath)) {
      $target = $sc.TargetPath
    }
  } catch {}
}

# Extract high-res icon via PrivateExtractIcons (128px -> 64px -> 48px fallback to ExtractAssociatedIcon)
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class IconUtil {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern uint PrivateExtractIcons(string lpszFile, int nIconIndex, int cxIcon, int cyIcon, IntPtr[] phicon, uint[] piconid, uint nIcons, uint flags);
  [DllImport("user32.dll")]
  public static extern bool DestroyIcon(IntPtr hIcon);
}
"@
$hIcons = New-Object IntPtr[] 1
$ids = New-Object uint32[] 1
$saved = $false
foreach ($sz in @(128, 64, 48)) {
  $count = [IconUtil]::PrivateExtractIcons($target, $iconIndex, $sz, $sz, $hIcons, $ids, 1, 0)
  if ($count -gt 0 -and $hIcons[0] -ne [IntPtr]::Zero) {
    try {
      $ico = [System.Drawing.Icon]::FromHandle($hIcons[0])
      $bmp = $ico.ToBitmap()
      $bmp.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
      $bmp.Dispose()
      $ico.Dispose()
      $saved = $true
      break
    } finally {
      [IconUtil]::DestroyIcon($hIcons[0]) | Out-Null
    }
  }
}
if (-not $saved) {
  $ico = [System.Drawing.Icon]::ExtractAssociatedIcon($target)
  if ($ico) {
    $bmp = $ico.ToBitmap()
    $bmp.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
    $ico.Dispose()
    $saved = $true
  }
}
if (-not $saved) { exit 2 }
`;

  try {
    await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript],
      { windowsHide: true, timeout: 8000 }
    );
    return fs.existsSync(outPath);
  } catch {
    return false;
  }
}

export async function getAppIconPath(app) {
  ensureIconsDir();
  const safeId = app.id.replace(/[^a-z0-9-_]/gi, '');
  const resolvedTarget = resolveUserEnvPath(app.launch);
  let mtime = 0;
  try {
    mtime = Math.floor(fs.statSync(resolvedTarget).mtimeMs);
  } catch {}
  const hash = crypto
    .createHash('sha1')
    .update(`${app.launch}|${resolvedTarget}|${mtime}`)
    .digest('hex')
    .slice(0, 10);
  const cacheKey = `${safeId}-${hash}`;
  const outPath = path.join(ICONS_DIR, `${cacheKey}.png`);
  if (fs.existsSync(outPath)) return outPath;

  const failedUntil = failedExtractions.get(cacheKey);
  if (failedUntil && Date.now() < failedUntil) return null;

  if (!pendingExtractions.has(cacheKey)) {
    const p = extractIconPng(app, outPath)
      .then((ok) => {
        if (!ok) failedExtractions.set(cacheKey, Date.now() + FAILED_TTL_MS);
        else failedExtractions.delete(cacheKey);
        return ok;
      })
      .finally(() => pendingExtractions.delete(cacheKey));
    pendingExtractions.set(cacheKey, p);
  }
  const ok = await pendingExtractions.get(cacheKey);
  return ok ? outPath : null;
}