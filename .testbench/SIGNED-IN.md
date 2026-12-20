# Signed-in captures (deck, Settings, diagnostics)

The flows here stop at the login gate on purpose: the real server locks 127.0.0.1 out for 60 s after 5 failed
logins, and `auth.json` holds the user's real password hashes. Capture the signed-in screens against a
**throwaway fixture server**, never the real one. No server code change is needed; the hooks already exist.

## Start the fixture server

1. Copy `config.example.json` to `tmp/fixture/config.json` (`tmp/` is gitignored). Keep a `users` profile named
   `fixture` with `"permissions": {"power": false, "unlock": false}` and `"apps": ["notepad", "calculator"]`,
   so a capture can never shut down, restart or unlock the PC.
2. Run it on its own port, with env-only credentials (nothing is written to `auth.json`):

   ```powershell
   $env:DESKDECK_USER = 'fixture'; $env:DESKDECK_PASS = 'fixture-pass-' + (Get-Random)
   $env:DESKDECK_CONFIG_PATH = "$PWD\tmp\fixture\config.json"
   $env:DESKDECK_PASSKEYS_PATH = "$PWD\tmp\fixture\passkeys.json"
   $env:DESKDECK_PORT = '8499'; $env:DESKDECK_HTTPS_PORT = '8498'
   node server.js
   ```

   `DESKDECK_USER` + `DESKDECK_PASS` make `lib/auth.js` build an in-memory user (random session secret per start).
   Add `$env:DESKDECK_AUTH_PATH = "$PWD\tmp\fixture\auth.json"` if you would rather use a file made with
   `node scripts/set-auth.js`. Tell it to use the fixture path first, or it edits the real `auth.json`.
3. Point the browser/TestBench base URL at `http://127.0.0.1:8499` (or the HTTPS port), sign in once with the
   fixture ID and password, then capture:
   - deck: `#deck-view`
   - Settings and theme: `#theme-btn`
   - diagnostics: `#diagnostics-sheet`
   - `#power-sheet` stays empty/hidden for this user

## Rules

- Never type the fixture (or any) password into a flow that targets port 8420 or the real server.
- Do not add a login bypass to `server.js` or `lib/auth.js`; the fixture account goes through the normal gate.
- Stop the fixture server and delete `tmp/fixture/` when done.
- A signed-in `.yaml` flow needs a TestBench step that can read the password from the environment. Add it only once
  the driver supports that; until then the captures above are manual or MCP-driven.
