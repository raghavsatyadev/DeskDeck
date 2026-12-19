import { closeAnimatedSheet, openAnimatedSheet, triggerOnceClass } from '/motion.js';
import { registerPasskey } from '/webauthn.js';

const LOCAL_PASSKEY_KEY = 'deskdeck_passkey_id';

const CONFIRM_COPY = {
  sleep: {
    doubleConfirm: false, danger: false,
    title: 'Put PC to sleep?',
    copy: 'Your PC will enter sleep mode and DeskDeck will disconnect until it wakes.',
    label: 'Sleep',
  },
  restart: {
    doubleConfirm: true, danger: true,
    title: 'Restart PC?',
    copy: 'Windows will reboot. DeskDeck will come back automatically on the lock screen.',
    label: 'Continue',
    title2: 'Confirm restart (2/2)',
    copy2: 'Any unsaved work on the PC may be lost. Tap again to restart right now.',
    label2: 'Yes, Restart Now',
  },
  shutdown: {
    doubleConfirm: true, danger: true,
    title: 'Shut down PC?',
    copy: 'Your PC will power off completely and cannot be woken from DeskDeck.',
    label: 'Continue',
    title2: 'Confirm shut down (2/2)',
    copy2: 'Are you sure you want to completely power off the PC now?',
    label2: 'Yes, Shut Down Now',
  },
  'reset-bio': {
    doubleConfirm: false, danger: true,
    title: 'Reset saved passkeys?',
    copy: 'Removes all enrolled Face / Fingerprint passkeys for this host so you can re-enroll.',
    label: 'Reset',
  },
  signout: {
    doubleConfirm: false, danger: false,
    title: 'Sign out of DeskDeck?',
    copy: 'You will need Face / Fingerprint or your ID and password to unlock DeskDeck again.',
    label: 'Sign out',
  },
};

export function createPowerController({
  $, state, api, haptic, showToast, refreshApps, onSignedOut, prefs, device, onPrefsChange, onReorder, onRerunOnboarding, onToggleTheme,
}) {
  let pendingAction = null;
  let confirmStep = 1;
  let stepCooldownTimer = null;
  let lastOpener = null;
  let lastPingMs = null;

  const SHEET_IDS = ['power-sheet', 'confirm-sheet', 'pin-sheet', 'https-sheet', 'app-action-sheet', 'diagnostics-sheet'];

  function setDeckInert(isInert) {
    const deck = $('deck-view');
    if (deck) deck.inert = isInert;
    const login = $('login-view');
    if (login) login.inert = isInert;
    const guide = $('onboarding-view');
    if (guide) guide.inert = isInert;
  }

  function closeAllSheets() {
    clearTimeout(stepCooldownTimer);
    $('confirm-ok-btn').disabled = false;
    pendingAction = null;
    confirmStep = 1;
    const opener = lastOpener;
    lastOpener = null;
    const openEls = SHEET_IDS.map((id) => $(id)).filter((el) => el && !el.hidden);
    const finish = () => {
      setDeckInert(false);
      if (opener && typeof opener.focus === 'function') opener.focus();
    };
    if (openEls.length === 0) { finish(); return; }
    let remaining = openEls.length;
    for (const el of openEls) {
      closeAnimatedSheet(el, () => {
        remaining -= 1;
        if (remaining === 0) finish();
      });
    }
  }

  function openSheet(sheetId, focusElId) {
    if (!lastOpener) lastOpener = document.activeElement;
    for (const id of SHEET_IDS) {
      if (id !== sheetId) {
        const other = $(id);
        if (other) {
          other.classList.remove('is-open', 'is-closing');
          other.hidden = true;
        }
      }
    }
    setDeckInert(true);
    openAnimatedSheet($(sheetId), () => $(focusElId)?.focus());
  }

  function copyPlainText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      return navigator.clipboard.writeText(text);
    }
    return new Promise((resolve, reject) => {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      if (ok) resolve();
      else reject(new Error('Copy not supported'));
    });
  }

  function detectCaHintHtml() {
    const ua = navigator.userAgent || '';
    if (/iPhone|iPad|iPod/i.test(ua)) {
      return 'Allow the profile download, install it under <strong>Settings → Profile Downloaded</strong>, then enable trust under <strong>Settings → General → About → Certificate Trust Settings</strong>.';
    }
    if (/Pixel/i.test(ua)) {
      return 'Tap <strong>Keep</strong> if Chrome prompts, then open <strong>Settings → Security &amp; privacy → More security &amp; privacy → Encryption &amp; credentials → Install a certificate → CA certificate → Install anyway</strong> and pick <code>deskdeck-ca.crt</code>.';
    }
    if (/SM-|Samsung/i.test(ua)) {
      return 'Tap <strong>Keep</strong> if Chrome prompts, then open <strong>Settings → Security and privacy → Other security settings → Install from device storage → CA certificate → Install anyway</strong> and pick <code>deskdeck-ca.crt</code>.';
    }
    if (/Xiaomi|Redmi|POCO|M20\d\d|22\d{4}|23\d{4}|24\d{4}/i.test(ua)) {
      return 'Tap <strong>Keep</strong> if Chrome prompts, then open <strong>Settings → Passwords &amp; security → Privacy → Encryption &amp; credentials → Install a certificate → CA certificate</strong> (or search <strong>CA certificate</strong> in Settings) and pick <code>deskdeck-ca.crt</code>.';
    }
    return 'Android 11+ blocks one-tap browser CA installs for security. Tap <strong>Keep</strong> if Chrome prompts, open <strong>Settings</strong>, search <strong>CA certificate</strong>, tap <strong>Install anyway</strong>, and pick <code>deskdeck-ca.crt</code>. Using Vivo, OPPO, or another brand? <a href="https://github.com/raghavsatyadev/DeskDeck/issues/new?title=Add+CA+cert+install+steps+for+%3CDevice%2FOS%3E" target="_blank" rel="noopener noreferrer">Share your exact steps</a> so we can add your device.';
  }

  function openHttpsSetupSheet() {
    const httpsUrl = state.wifiInfo?.httpsUrl;
    if (!httpsUrl) return;
    const domainLabel = state.wifiInfo?.httpsDomain || httpsUrl.replace(/^https?:\/\//, '');
    $('https-domain-pill').textContent = domainLabel;
    $('https-open-domain-btn').href = httpsUrl;
    const dlBtn = $('https-download-ca-btn');
    if (state.wifiInfo?.caCertUrl) dlBtn.href = state.wifiInfo.caCertUrl;
    if (/iPhone|iPad|iPod/i.test(navigator.userAgent || '')) {
      dlBtn.removeAttribute('download');
      $('copy-ca-query-btn').hidden = true;
    } else {
      dlBtn.setAttribute('download', 'deskdeck-ca.crt');
      $('copy-ca-query-btn').hidden = false;
    }
    $('https-device-hint').innerHTML = detectCaHintHtml();
    openSheet('https-sheet', 'https-download-ca-btn');
  }

  function isThisDeviceEnrolled() {
    const localId = localStorage.getItem(LOCAL_PASSKEY_KEY);
    const serverIds = state.webauthn.credentialIds || [];
    return Boolean(localId && serverIds.includes(localId));
  }

  function syncSheetState() {
    const perms = state.permissions || { unlock: false, powerActions: [] };
    const allowedPower = new Set(perms.powerActions || []);
    const canUnlock = Boolean(perms.unlock);
    const hasAnyPcControls = canUnlock || allowedPower.size > 0;

    const unlockBtn = $('sheet-unlock-btn');
    unlockBtn.hidden = !canUnlock;
    unlockBtn.classList.toggle('power-btn-primary', canUnlock && Boolean(state.system.locked));

    const pcGrid = $('pc-controls-grid');
    if (pcGrid) {
      for (const action of ['lock', 'sleep', 'restart', 'shutdown']) {
        const actionBtn = pcGrid.querySelector(`button[data-power="${action}"]`);
        if (actionBtn) actionBtn.hidden = !allowedPower.has(action);
      }
      pcGrid.hidden = !hasAnyPcControls;
    }

    const titleEl = $('power-sheet-title');
    if (titleEl) titleEl.textContent = hasAnyPcControls ? 'Controls & Settings' : 'Settings';

    const wakeToggle = $('drawer-wakelock-toggle');
    if (wakeToggle && prefs) {
      wakeToggle.checked = Boolean(prefs.keepAwake);
      wakeToggle.disabled = !device?.isWakeLockSupported?.();
    }
    const hapticsToggle = $('drawer-haptics-toggle');
    if (hapticsToggle && prefs) {
      hapticsToggle.checked = prefs.hapticsEnabled !== false;
    }
    const startRow = $('drawer-start-row');
    if (startRow && prefs) {
      startRow.hidden = !hasAnyPcControls;
      $('drawer-start-toggle').checked = prefs.goal === 'pc_control';
    }
    const mainRow = $('drawer-main-action-row');
    if (mainRow && prefs) {
      const select = $('drawer-main-action');
      const usable = { unlock: canUnlock, lock: allowedPower.has('lock'), sleep: allowedPower.has('sleep') };
      for (const option of select.options) {
        option.hidden = !usable[option.value];
        option.disabled = !usable[option.value];
      }
      mainRow.hidden = Object.values(usable).filter(Boolean).length < 2;
      // Same fallback as the PC Control page when the saved action is not allowed.
      select.value = usable[prefs.quickPowerAction]
        ? prefs.quickPowerAction
        : usable.lock ? 'lock' : 'unlock';
    }
    const isDark = document.documentElement.dataset.theme !== 'light';
    const themeToggle = $('drawer-theme-toggle');
    if (themeToggle) themeToggle.checked = isDark;
    const themeSub = $('drawer-theme-sub');
    if (themeSub) themeSub.textContent = isDark ? 'Dark' : 'Light';

    const pingStatus = $('settings-ping-status');
    if (pingStatus) {
      const proto = state.wifiInfo?.isHttps ? 'HTTPS trusted' : 'Wi-Fi LAN';
      const lockState = state.system?.locked ? 'PC locked' : 'Connected';
      pingStatus.textContent = typeof lastPingMs === 'number'
        ? `${proto} · ${lockState} · ${lastPingMs} ms`
        : `${proto} · ${lockState}`;
    }

    const sessionLabel = $('session-section-label');
    if (sessionLabel) {
      sessionLabel.textContent = state.username
        ? `Signed in as ${state.username}`
        : 'DeskDeck session';
    }

    const btn = $('enroll-bio-btn');
    const label = $('enroll-bio-label');
    const resetBtn = $('reset-bio-btn');
    const enrolledHere = isThisDeviceEnrolled();

    if (state.webauthn.available && enrolledHere) {
      label.textContent = 'Face / Fingerprint enabled ✓';
      btn.classList.add('power-btn-enabled');
      btn.classList.remove('power-btn-primary');
      btn.disabled = true;
    } else if (!state.webauthn.available && state.wifiInfo?.httpsUrl) {
      label.textContent = 'Install HTTPS for Face / Fingerprint';
      btn.classList.remove('power-btn-enabled', 'power-btn-primary');
      btn.disabled = false;
    } else {
      label.textContent = state.webauthn.hasPasskeys
        ? 'Enable Face / Fingerprint on this device'
        : 'Enable Face / Fingerprint';
      btn.classList.remove('power-btn-enabled');
      btn.classList.toggle('power-btn-primary', !(canUnlock && state.system.locked));
      btn.disabled = false;
    }

    resetBtn.hidden = !(state.webauthn.available && state.webauthn.hasPasskeys);
  }

  function openPinSheet() {
    $('win-pin').value = '';
    openSheet('pin-sheet', 'win-pin');
  }

  async function executeAction(action) {
    closeAllSheets();
    haptic(20);
    try {
      if (action === 'reset-bio') {
        await api('/api/webauthn/clear', { method: 'POST', body: '{}' });
        localStorage.removeItem(LOCAL_PASSKEY_KEY);
        state.webauthn.hasPasskeys = false;
        state.webauthn.credentialIds = [];
        syncSheetState();
        showToast('Saved passkeys cleared');
        return;
      }
      if (action === 'signout') {
        await api('/api/logout', { method: 'POST', body: '{}' }).catch(() => {});
        onSignedOut();
        return;
      }
      await api('/api/system/power', { method: 'POST', body: JSON.stringify({ action }) });
      const labels = {
        lock: 'PC locked',
        sleep: 'Putting PC to sleep…',
        restart: 'Restarting PC…',
        shutdown: 'Shutting down PC…',
      };
      showToast(labels[action] || 'Done');
      if (action === 'lock') setTimeout(refreshApps, 900);
    } catch (err) {
      showToast(err.message, true);
    }
  }

  function triggerPowerAction(action) {
    if (action === 'unlock') { openPinSheet(); return; }
    if (action === 'lock') { executeAction('lock'); return; }
    const meta = CONFIRM_COPY[action];
    if (!meta) return;
    pendingAction = action;
    confirmStep = 1;
    $('confirm-title').textContent = meta.title;
    $('confirm-copy').textContent = meta.copy;
    const okBtn = $('confirm-ok-btn');
    okBtn.textContent = meta.label;
    okBtn.className = meta.danger ? 'btn-danger' : 'btn-primary';
    okBtn.disabled = false;
    openSheet('confirm-sheet', 'confirm-cancel-btn');
  }

  function bind() {
    $('power-btn').addEventListener('click', () => {
      haptic(10);
      syncSheetState();
      openSheet('power-sheet', 'power-close-btn');
    });

    $('power-close-btn').addEventListener('click', closeAllSheets);
    $('confirm-cancel-btn').addEventListener('click', closeAllSheets);
    $('pin-close-btn').addEventListener('click', closeAllSheets);
    $('https-close-btn').addEventListener('click', closeAllSheets);
    $('banner-unlock-btn').addEventListener('click', openPinSheet);
    $('http-setup-btn')?.addEventListener('click', () => {
      haptic(10);
      openHttpsSetupSheet();
    });
    $('copy-ca-query-btn')?.addEventListener('click', async () => {
      haptic(10);
      try {
        await copyPlainText('CA certificate');
        showToast('Copied “CA certificate” — paste in Settings search');
      } catch {
        showToast('Search “CA certificate” in Settings');
      }
    });

    for (const id of SHEET_IDS) {
      $(id)?.addEventListener('click', (e) => { if (e.target === $(id)) closeAllSheets(); });
    }

    $('drawer-theme-toggle')?.addEventListener('change', (e) => {
      onToggleTheme?.(e.currentTarget);
    });

    $('settings-ping-btn')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      const statusEl = $('settings-ping-status');
      btn.disabled = true;
      btn.textContent = 'Pinging…';
      haptic(10);
      const start = performance.now();
      try {
        const data = await api('/api/apps');
        lastPingMs = Math.max(1, Math.round(performance.now() - start));
        if (Array.isArray(data.apps)) state.apps = data.apps;
        if (data.system) state.system = data.system;
        syncSheetState();
        showToast(`PC reachable (${lastPingMs} ms)`);
      } catch (err) {
        lastPingMs = null;
        if (statusEl) statusEl.textContent = 'PC unreachable';
        showToast(err.message || 'Could not reach PC', true);
      } finally {
        btn.disabled = false;
        btn.textContent = 'Ping PC';
      }
    });

    $('drawer-wakelock-toggle')?.addEventListener('change', (e) => {
      if (!prefs) return;
      prefs.keepAwake = e.target.checked;
      device?.setWakeLockEnabled?.(prefs.keepAwake);
      onPrefsChange?.();
    });

    $('drawer-haptics-toggle')?.addEventListener('change', (e) => {
      if (!prefs) return;
      prefs.hapticsEnabled = e.target.checked;
      if (prefs.hapticsEnabled) haptic(10);
      onPrefsChange?.();
    });

    $('drawer-start-toggle')?.addEventListener('change', (e) => {
      if (!prefs) return;
      prefs.goal = e.target.checked ? 'pc_control' : 'all_apps';
      onPrefsChange?.();
    });

    $('drawer-main-action')?.addEventListener('change', (e) => {
      if (!prefs) return;
      prefs.quickPowerAction = e.target.value;
      onPrefsChange?.();
    });

    $('power-sheet').addEventListener('click', async (e) => {
      const drawerBtn = e.target.closest('button[data-drawer]');
      if (drawerBtn) {
        const act = drawerBtn.dataset.drawer;
        haptic(10);
        closeAllSheets();
        if (act === 'reorder') onReorder?.();
        else if (act === 'refresh') { refreshApps(); showToast('Status refreshed'); }
        else if (act === 'onboarding') onRerunOnboarding?.();
        return;
      }

      const btn = e.target.closest('button[data-power]');
      if (!btn || btn.disabled) return;
      const action = btn.dataset.power;
      if (action === 'unlock' || action === 'lock') { triggerPowerAction(action); return; }
      if (action === 'enroll-bio') {
        if (!state.webauthn.available && state.wifiInfo?.httpsUrl) {
          haptic(10);
          openHttpsSetupSheet();
          return;
        }
        btn.disabled = true;
        try {
          const res = await registerPasskey(api);
          if (res.credentialId) localStorage.setItem(LOCAL_PASSKEY_KEY, res.credentialId);
          state.webauthn.hasPasskeys = true;
          state.webauthn.credentialIds = [...(state.webauthn.credentialIds || []), res.credentialId].filter(Boolean);
          syncSheetState();
          closeAllSheets();
          showToast('Face / Fingerprint enabled');
        } catch (err) {
          if (err.name === 'InvalidStateError') {
            state.webauthn.hasPasskeys = true;
            syncSheetState();
            closeAllSheets();
            showToast('Face / Fingerprint is already enabled on this device');
          } else {
            btn.disabled = false;
            showToast(err.message, !err.cancelled);
          }
        }
        return;
      }

      triggerPowerAction(action);
    });

    $('confirm-ok-btn').addEventListener('click', () => {
      if (!pendingAction) return;
      const meta = CONFIRM_COPY[pendingAction];
      if (meta.doubleConfirm && confirmStep === 1) {
        confirmStep = 2;
        haptic(15);
        $('confirm-title').textContent = meta.title2;
        $('confirm-copy').textContent = meta.copy2;
        const okBtn = $('confirm-ok-btn');
        okBtn.textContent = meta.label2;
        okBtn.disabled = true;
        triggerOnceClass($('confirm-sheet').querySelector('.sheet-card'), 'is-step-bump', 260);
        stepCooldownTimer = setTimeout(() => { okBtn.disabled = false; }, 600);
        return;
      }
      executeAction(pendingAction);
    });

    $('pin-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const pin = $('win-pin').value;
      if (!pin) return;
      const btn = $('pin-submit-btn');
      btn.disabled = true;
      haptic(15);
      try {
        const res = await api('/api/system/unlock', { method: 'POST', body: JSON.stringify({ pin }) });
        $('win-pin').value = '';
        closeAllSheets();
        if (res.system) {
          state.system = res.system;
          $('lock-banner').hidden = !(state.system.locked && state.permissions.unlock);
        }
        showToast(res.system?.locked ? 'PIN sent — still locked (check PIN)' : 'Windows unlocked');
      } catch (err) {
        showToast(err.message, true);
      } finally {
        btn.disabled = false;
      }
    });

    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeAllSheets(); });
  }

  return { bind, syncSheetState, openSheet, closeAllSheets, openHttpsSetupSheet, triggerPowerAction };
}