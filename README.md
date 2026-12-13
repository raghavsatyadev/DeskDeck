# DeskDeck

A small, zero-dependency web deck for opening and closing Windows desktop apps from your phone over your local Wi-Fi network, protected by ID and password login.

## Quick start

1. Set your login ID and password:

   ```powershell
   npm run set-auth -- yourid yourpassword
   ```

2. Start the server:

   ```powershell
   npm start
   ```

   DeskDeck auto-detects your Windows Wi-Fi adapter, binds exclusively to that Wi-Fi IPv4 address, and prints the exact phone URL (for example `http://192.168.1.50:8420`).

3. Open the printed URL in your phone browser (connected to the same Wi-Fi). You can also tap **Add to Home Screen** to use it like an app.

4. To start DeskDeck silently whenever Windows boots (no console window, waits automatically for Wi-Fi):

   ```powershell
   .\scripts\install-startup.ps1
   ```

   To remove it from Windows startup later, run `.\scripts\uninstall-startup.ps1`. Background logs are written to `tmp/deskdeck.log`.

5. If your phone cannot reach the PC because Windows Defender Firewall blocks incoming LAN traffic, run once from an elevated PowerShell prompt:

   ```powershell
   .\scripts\setup-firewall.ps1 -Port 8420
   ```

   The firewall rule is scoped to `Profile Private` and `InterfaceType Wireless`.

## Wi-Fi only protection

- The HTTP server binds directly to your Wi-Fi IPv4 address (never `0.0.0.0`, Ethernet, WSL, or VPN interfaces).
- Every incoming request is checked against the Wi-Fi subnet mask (plus `127.0.0.1` when `server.allowLocalhost` is `true`).
- Passwords are stored salted and hashed (`scrypt`) in `auth.json` (gitignored). Sessions use signed `HttpOnly; SameSite=Strict` cookies, and `/api/login` is rate-limited.

## Wiring or removing apps (human or AI agent)

`config.json` is **hot-reloaded automatically** — no server restart is needed after edits.

### Option A: Edit `config.json` directly

Each entry in `apps` follows [`config.schema.json`](config.schema.json):

```json
{
  "id": "spotify",
  "name": "Spotify",
  "category": "media",
  "icon": "music",
  "launch": "spotify:",
  "args": [],
  "processNames": ["Spotify.exe"]
}
```

- `launch` accepts an `.exe` path (with `%LOCALAPPDATA%` / `%APPDATA%` env vars), a command on `PATH`, a `.lnk` shortcut, or a Windows URI (`spotify:`, `ms-settings:`).
- `processNames` lists the Windows image name(s) used to show running status and close the app.
- Optional: `"forceClose": true` for apps that ignore graceful `WM_CLOSE`, or `"closeCommand"` for a custom PowerShell close command.

### Option B: Use the CLI helper

```powershell
# List configured apps
npm run apps -- list

# Discover running desktop apps and their exe paths
npm run apps -- discover

# Add or update an app
npm run apps -- add --id vscode --name "VS Code" --launch "%LOCALAPPDATA%\Programs\Microsoft VS Code\Code.exe" --process "Code.exe" --category dev --icon code

# Remove an app
npm run apps -- remove vscode
```

## Multiple users & permissions

Each user gets their own password (in `auth.json`), their own allowed app list and tile order, and their own PC control permissions (in `config.json`). Both files hot-reload automatically.

1. Add or update user passwords:

   ```powershell
   npm run set-auth -- raghav yourpassword
   npm run set-auth -- home homepassword
   npm run set-auth -- --list
   npm run set-auth -- --remove home
   ```

2. Configure per-user app access and PC controls under `"users"` in `config.json`:

   ```json
   "users": {
     "raghav": {
       "apps": "*",
       "appOrder": [],
       "permissions": {
         "power": true,
         "unlock": true
       }
     },
     "home": {
       "apps": ["plex", "jellyfin"],
       "appOrder": ["plex", "jellyfin"],
       "permissions": {
         "power": false,
         "unlock": false
       }
     }
   }
   ```

   - `apps`: `"*"` for all apps, or an array of app IDs.
   - `appOrder`: saved automatically per user when they reorder tiles.
   - `permissions.power`: `true` (all power controls), `false` (none), or an array subset of `["lock", "sleep", "restart", "shutdown"]`.
   - `permissions.unlock`: whether the user can unlock/sign in to Windows with a PIN.
