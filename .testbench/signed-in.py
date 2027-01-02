"""Signed-in DeskDeck Playwright check against an isolated throwaway fixture server.

Never touches port 8420, auth.json, or real PC power/unlock actions (see SIGNED-IN.md).
"""

from __future__ import annotations

import json
import os
import secrets
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parent.parent
FIXTURE_DIR = ROOT / "tmp" / "fixture"
HTTP_PORT = 8499
HTTPS_PORT = 8498
BASE_URL = f"https://127.0.0.1:{HTTPS_PORT}"
HTTP_URL = f"http://127.0.0.1:{HTTP_PORT}"


def _prepare_fixture_config() -> Path:
    FIXTURE_DIR.mkdir(parents=True, exist_ok=True)
    cfg = json.loads((ROOT / "config.example.json").read_text(encoding="utf-8-sig"))
    cfg.setdefault("users", {})["fixture"] = {
        "apps": ["notepad", "calculator"],
        "appOrder": ["notepad", "calculator"],
        "permissions": {"power": False, "unlock": False},
    }
    cfg_path = FIXTURE_DIR / "config.json"
    cfg_path.write_text(json.dumps(cfg, indent=2), encoding="utf-8")
    return cfg_path


def _wait_ready(url: str, timeout_s: float = 15.0) -> None:
    deadline = time.monotonic() + timeout_s
    last_err: Exception | None = None
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(f"{url}/api/auth/status", timeout=2) as resp:
                if resp.status == 200:
                    return
        except Exception as exc:  # noqa: BLE001
            last_err = exc
        time.sleep(0.25)
    raise RuntimeError(f"Fixture server did not become ready at {url}: {last_err}")


def _launch_browser(pw):
    for kwargs in (
        {"headless": True},
        {"headless": True, "channel": "chrome"},
        {"headless": True, "channel": "msedge"},
    ):
        try:
            return pw.chromium.launch(**kwargs)
        except Exception:  # noqa: BLE001
            continue
    raise RuntimeError("No Playwright Chromium, Chrome, or Edge browser available.")


def main() -> int:
    cfg_path = _prepare_fixture_config()
    password = f"fixture-{secrets.token_urlsafe(18)}"
    env = os.environ.copy()
    env.update(
        {
            "DESKDECK_USER": "fixture",
            "DESKDECK_PASS": password,
            "DESKDECK_CONFIG_PATH": str(cfg_path),
            "DESKDECK_PASSKEYS_PATH": str(FIXTURE_DIR / "passkeys.json"),
            "DESKDECK_PORT": str(HTTP_PORT),
            "DESKDECK_HTTPS_PORT": str(HTTPS_PORT),
        }
    )

    proc = subprocess.Popen(
        ["node", "server.js"],
        cwd=str(ROOT),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        _wait_ready(HTTP_URL)
        console_errors: list[str] = []
        with sync_playwright() as pw:
            browser = _launch_browser(pw)
            context = browser.new_context(viewport={"width": 412, "height": 915}, ignore_https_errors=True)
            page = context.new_page()
            page.on(
                "console",
                lambda msg: console_errors.append(msg.text)
                if msg.type == "error" and "SSL certificate error" not in msg.text
                else None,
            )

            page.goto(BASE_URL, wait_until="domcontentloaded")
            expect(page.locator("#login-view")).to_be_visible()
            expect(page.locator("#deck-view")).to_be_hidden()

            page.fill("#username", "fixture")
            page.fill("#password", password)
            page.click("#login-submit")

            expect(page.locator("#login-view")).to_be_hidden(timeout=10_000)
            onb = page.locator("#onboarding-view")
            try:
                expect(onb).to_be_visible(timeout=3_000)
                page.click('[data-onb-action="skip"]')
                expect(onb).to_be_hidden(timeout=5_000)
            except AssertionError:
                pass

            expect(page.locator("#deck-view")).to_be_visible(timeout=10_000)
            expect(page.locator("#app-grid")).to_contain_text("Notepad")
            expect(page.locator("#app-grid")).to_contain_text("Calculator")
            print("ok   signed-in deck shows fixture apps (Notepad, Calculator)")

            expect(page.locator("#deck-search")).to_be_visible()
            page.fill("#deck-search", "Note")
            expect(page.locator("#app-grid")).to_contain_text("Notepad")
            expect(page.locator("#app-grid")).not_to_contain_text("Calculator")
            page.click("#deck-search-clear")
            expect(page.locator("#app-grid")).to_contain_text("Calculator")
            print("ok   4-colour filament search pill filters and clears deck apps")

            overflow = page.evaluate("document.documentElement.scrollWidth > window.innerWidth")
            assert not overflow, "Horizontal overflow detected on signed-in deck"
            print("ok   no horizontal overflow on signed-in deck")

            expect(page.locator("html")).to_have_attribute("data-theme", "dark")
            page.click("#theme-btn")
            expect(page.locator("html")).to_have_attribute("data-theme", "light")
            page.click("#theme-btn")
            expect(page.locator("html")).to_have_attribute("data-theme", "dark")
            print("ok   theme toggle switches dark -> light -> dark")

            page.click("#power-btn")
            expect(page.locator("#power-sheet")).to_be_visible()
            page.click("#open-diagnostics-btn")
            expect(page.locator("#diagnostics-sheet")).to_be_visible()
            page.wait_for_load_state("networkidle")
            page.wait_for_timeout(200)
            expect(page.locator("#diag-optin-row")).to_be_hidden()
            expect(page.locator("#diag-preview")).to_contain_text("## Summary")
            expect(page.locator("#diag-preview")).to_contain_text("## Environment")
            print("ok   settings/controls sheet and diagnostics sheet open")

            assert not console_errors, f"Console errors: {console_errors}"
            print("ok   zero console errors")
            browser.close()
        return 0
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
        shutil.rmtree(FIXTURE_DIR, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
