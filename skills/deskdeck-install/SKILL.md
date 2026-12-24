---
name: deskdeck-install
description: >-
  Install, configure, and verify DeskDeck end-to-end on a Windows PC and an Android phone
  (HTTPS Root CA generation and trust, Windows private Wi-Fi firewall, silent startup,
  app/user wiring, and Chrome standalone PWA + WebAuthn passkey installation over ADB or manual Wi-Fi).
  Use whenever the user asks to install, set up, pair, or deploy DeskDeck on Windows and/or Android.
---

# DeskDeck Windows + Android Installer Skill

Use this runbook to set up DeskDeck on a **Windows PC** (server, HTTPS certs, firewall, startup task, apps/users) and install it as a **trusted standalone PWA with biometric passkeys on an Android phone**.

## Safety & Fresh-Clone Gate

- If the user just cloned DeskDeck for the first time and has not yet approved running commands, review `package.json`, `server.js`, `lib/`, `scripts/`, `win/`, and `public/` first, summarize what DeskDeck binds and modifies (LAN-only ports `8420`/`8443`, `certs/`, Windows Private LocalSubnet firewall rules, two optional `AtStartup` scheduled tasks: the server with normal user rights from the project folder, and a small `SYSTEM` broker from `%ProgramFiles%\DeskDeckBroker`, with data in `%ProgramData%\DeskDeck`), and get explicit user approval before running scripts.
- If DeskDeck is already installed/running on Windows and the user only asks to install on an Android phone, skip directly to **Phase 2: Android Phone Install**.

---

## Phase 1: Windows PC Setup

### 1. Check prerequisites and current state

1. Verify **Node.js 22+** (`node -v`) and an active **Wi-Fi or Ethernet IPv4** adapter:
   ```powershell
   node -v
   Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.InterfaceAlias -match 'wi-?fi|wlan|wireless' }
   ```
2. Check whether DeskDeck is already running:
   ```powershell
   Invoke-RestMethod -Uri "http://127.0.0.1:8420/api/auth/status" -TimeoutSec 3
   ```

### 2. Configure login users and desktop apps

1. Create or update at least one login user (stored salted + `scrypt`-hashed in gitignored `auth.json`):
   ```powershell
   npm run set-auth -- <username> <password>
   npm run set-auth -- --list
   ```
2. If `config.json` does not exist yet, copy `config.example.json` to `config.json`, then discover and wire the user's installed desktop apps:
   ```powershell
   if (!(Test-Path config.json)) { Copy-Item config.example.json config.json }
   npm run apps -- discover
   npm run apps -- list
   ```
   Configure multi-user app lists and power/unlock permissions under `"users"` in `config.json` if multiple people use the PC. Both `config.json` and `auth.json` hot-reload without restarting the server. Once installed as a Windows service (`install-startup.ps1`), `set-auth`, `apps`, `setup:certs`, and `install:android` default to `%ProgramData%\DeskDeck` and print which data folder they edit (override with `DESKDECK_DATA_DIR`).

### 3. Build native Windows helper & HTTPS certificates

> **Public-domain mode:** if the user has a DuckDNS name, or some app on their phone rejects custom CA certificates, follow **No certificate on the phone** in `README.md` instead. Still build the helper, but skip `setup:certs`, the `8420`/`8443` firewall rules and every CA step below. `npm run install:android` detects this mode and only opens the new address.

1. Compile `win/DeskHelper.exe` (used for graceful window close, lock-screen detection, and PIN unlock):
   ```powershell
   npm run build:helper
   ```
2. Generate a **machine-local** Root CA (`certs/deskdeck-ca.crt` + `certs/deskdeck-ca.key`) and IP-matched `.nip.io` server certificate (`certs/server.crt`) for **this PC's own Wi-Fi IP**:
   ```powershell
   npm run setup:certs
   ```
   - **Never commit static certificates to git:** `certs/` is gitignored by design. Every user's PC has a different local Wi-Fi IP, and sharing a Root CA private key in a repository would let anyone forge trusted certificates for other users' phones. Always generate certificates locally on the target PC.
   - **If the PC's Wi-Fi IP changes later (DHCP):** re-run `npm run setup:certs` (or pass `-WifiIp <new-ip>`) and restart DeskDeck (`Restart-ScheduledTask -TaskName DeskDeck`). `setup-certs.ps1` automatically reuses the existing local `deskdeck-ca.key`/`deskdeck-ca.crt` (unless `-ForceNewCA` is passed) and re-signs `server.crt` for the new IP, so phones that already trusted `deskdeck-ca.crt` do **not** need to reinstall the CA.
   - Optionally trust `deskdeck-ca.crt` on Windows too (Administrator PowerShell) so desktop browsers trust `https://deskdeck.<dashed-ip>.nip.io:8443` without warnings:
   ```powershell
   Import-Certificate -FilePath ".\certs\deskdeck-ca.crt" -CertStoreLocation "Cert:\LocalMachine\Root"
   ```
   **Why `.nip.io` HTTPS matters:** Chrome on Android requires a **trusted HTTPS domain** (`https://deskdeck.<dashed-wifi-ip>.nip.io:8443`, not a raw IP address) both to install DeskDeck as a full standalone app (`Install app`) and to enable **WebAuthn Face / Fingerprint passkeys**.

### 4. Allow Private Wi-Fi firewall & optional Windows startup

Both scripts require **Administrator** privileges (`#Requires -RunAsAdministrator`):

- **Private LAN firewall rules (TCP `8420` & `8443`, `Profile Private`, `RemoteAddress LocalSubnet` — covers both Wi-Fi and Ethernet):**
  ```powershell
  Start-Process powershell -Verb RunAs -Wait -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$PWD\scripts\setup-firewall.ps1`""
  ```
- **Start silently with Windows (even on the lock screen before sign-in):**
  ```powershell
  Start-Process powershell -Verb RunAs -Wait -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$PWD\scripts\install-startup.ps1`""
  ```
  This runs `server.js` directly from the project folder (so you or AI agents can edit the code in place) and stores live data (`config.json`, `auth.json`, `passkeys.json`, `revoked-sessions.json`, `certs/`) in `%ProgramData%\DeskDeck`, readable only by the user, administrators and `SYSTEM`. The server has normal user rights; only the locked broker in `%ProgramFiles%\DeskDeckBroker` is `SYSTEM`. A program running as the user can still edit the server code, which could then read a PIN sent from the phone. *(If the user prefers manual runs instead of background startup, start with `npm start`.)*

### 5. Verify Windows server

```powershell
Invoke-RestMethod -Uri "http://127.0.0.1:8420/api/auth/status"
```
Confirm `wifi.address` matches the PC's Wi-Fi IP and `wifi.httpsUrl` reports `https://deskdeck.<dashed-ip>.nip.io:8443`.

---

## Phase 2: Android Phone Install

DeskDeck can be installed on Android either **automatically over ADB** (USB or Wireless Debugging) or **manually over Wi-Fi**.

### Option A: ADB-Assisted Install (Recommended when phone is connected)

1. **Stage CA certificate, verify Wi-Fi reachability, and open Security Settings:**
   Pass `-Device` with the ADB serial, IP (`192.168.1.105`), or last IP octet (`105`):
   ```powershell
   npm run install:android -- -Device <serial-or-ip> -OpenCertSettings
   ```
   This script:
   - Resolves DeskDeck's active Wi-Fi IP and `https://deskdeck.<dashed-ip>.nip.io:8443` custom domain.
   - Generates `certs/deskdeck-ca.crt` if missing.
   - Tests TCP `8420` and `8443` reachability **from the phone itself** (catching firewall/AP-isolation issues immediately).
   - Pushes `deskdeck-ca.crt` to `/sdcard/Download/deskdeck-ca.crt` and indexes it in Android MediaStore.
   - Opens **Security & privacy** on the phone.

2. **Trust `deskdeck-ca.crt` in Android User Credentials:**
   If driving the Android UI via MCP (`androidworld`) or guiding the user, navigate:
   1. **Security & privacy** → **More security & privacy** (or **More security and privacy**)
   2. **Encryption & credentials** (or **Encryption and credentials**)
   3. **Install a certificate** → **CA certificate** → **Install anyway**
   4. **Phone Lock-Screen Verification (`ConfirmDeviceCredentialActivity`):** Android enforces a hardware-backed Fingerprint / Face / PIN prompt here that cannot be bypassed over ADB. Have the user touch the fingerprint sensor / glance for Face Unlock / enter PIN once.
   5. In the system file picker: tap **Show roots (☰)** → **Downloads** → tap **`deskdeck-ca.crt`**. Android flashes `"CA certificate installed"`.

3. **Open the custom HTTPS domain in Chrome & install the standalone PWA:**
   ```powershell
   npm run install:android -- -Device <serial-or-ip> -OpenBrowser
   ```
   In Chrome on the phone:
   1. Confirm `https://deskdeck.<dashed-ip>.nip.io:8443` loads without any certificate warning (`HTTPS · <wifi-ip>` pill on the login screen).
   2. Tap Chrome's **More menu (⋮)** (`#menu_button` / `"Customize and control Google Chrome"`).
   3. Tap **Install and create shortcut** → **Install** (or **Add to Home screen** → **Install**), then confirm **Add to home screen** if the launcher prompts.

4. **Verify & enable biometrics (optional):**
   Open **DeskDeck** from the Android Home Screen, sign in once with ID & password, tap the **PC Controls / Account** button (top right), and tap **Enable Face / Fingerprint** to register a WebAuthn passkey.

### Option B: Built-in HTTP `/setup` Page (No ADB needed)

DeskDeck serves its own CA certificate and guided setup page directly on plain HTTP (`/setup`):

1. Open `http://<wifi-ip>:8420` (or `http://<wifi-ip>:8420/setup`) in Chrome on the Android phone (same Wi-Fi). When HTTPS is active with a valid certificate, HTTP `/` automatically forwards phones that already trust the CA to HTTPS and shows the setup page on new phones.
2. Tap **1. Download `deskdeck-ca.crt`** (tap **Keep** if Chrome prompts on the `.crt` download).
3. Trust the certificate in Android Settings:
   - **Pixel / Stock Android:** **Settings → Security & privacy → More security & privacy → Encryption & credentials → Install a certificate → CA certificate → Install anyway** → confirm phone PIN/biometrics → pick `deskdeck-ca.crt` (shown under **Recent files** or **Downloads**).
   - **Xiaomi / HyperOS / Samsung One UI:** **Settings** → search **CA certificate** (or **Other security settings → Install from device storage → CA certificate**) → confirm PIN/biometrics → pick `deskdeck-ca.crt`.
4. Return to Chrome and tap **2. Open secure DeskDeck** (`https://deskdeck.<dashed-ip>.nip.io:8443`) on the `/setup` page.
5. Tap Chrome's **Menu (⋮) → Install and create shortcut** (or **Add to Home screen**) **→ Install**, then sign in and enable **Face / Fingerprint** under **PC Controls**.

### Unlisted Android Devices (Vivo, OPPO, OnePlus, Realme, Motorola, etc.)

Known tested CA-install paths are **Stock Android / Pixel**, **Samsung One UI**, **Xiaomi HyperOS / MIUI**, and **iOS / iPadOS**. If the user's phone is an unlisted OEM (such as Vivo FuntouchOS/OriginOS, OPPO ColorOS, OnePlus OxygenOS, Realme UI, Nothing OS, etc.):

1. Complete the CA certificate installation using Android Settings search (`CA certificate`) — or ADB (`adb shell am start -a android.settings.SECURITY_SETTINGS`) — and note every exact Settings screen/menu label that worked on that device.
2. Once DeskDeck loads securely over `https://deskdeck.<dashed-ip>.nip.io:8443` and installs in Chrome, ask the user if they want you to report the exact working steps as a GitHub issue on **`https://github.com/raghavsatyadev/DeskDeck/issues/new`** so we can add their device to DeskDeck's built-in guide (`public/power.js` and `skills/deskdeck-install/SKILL.md`):
   ```powershell
   gh issue create --repo raghavsatyadev/DeskDeck `
     --title "Add CA cert install steps for <Brand Model / OS Skin Version>" `
     --body "Device: <Brand Model>`nOS / Skin: <Android version + OEM skin version>`nExact CA install path: Settings -> ..."
   ```
   *(If `gh` is not installed or the user prefers to submit manually, give them the exact pre-filled steps to paste into `https://github.com/raghavsatyadev/DeskDeck/issues/new`. Never include personal LAN IPs, usernames, passwords, or `.crt`/`.key` files in the issue.)*

---

## Troubleshooting Quick Reference

| Symptom | Cause & Fix |
| --- | --- |
| Phone times out reaching `8420` or `8443` | Windows Firewall blocking inbound traffic or Wi-Fi profile set to `Public`. Set Wi-Fi network profile to **Private** and run `.\scripts\setup-firewall.ps1` as Administrator. Also check router **AP / Client Isolation** (guest Wi-Fi). |
| Chrome says `"Your connection is not private"` or `"This page is dangerous"` | Either `deskdeck-ca.crt` is not installed under **Trusted credentials → User**, or the URL used a raw IP (`https://192.168.1.x:8443`) after Wi-Fi IP changed. Re-run `npm run setup:certs`, restart DeskDeck (`Restart-ScheduledTask -TaskName DeskDeck`), and open `https://deskdeck.<dashed-ip>.nip.io:8443`. |
| `"Biometric login requires HTTPS with a domain name"` | Opened via `http://` or raw IP `https://192.168.x.x:8443`. Always install the PWA from `https://deskdeck.<dashed-ip>.nip.io:8443`. |
