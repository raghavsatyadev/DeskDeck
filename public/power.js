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

export function createPowerController({ $, state, api, haptic, showToast, refreshApps, onSignedOut }) {
  let pendingAction = null;
  let confirmStep = 1;
  let stepCooldownTimer = null;
  let lastOpener = null;

  function setDeckInert(isInert) {
    const deck = $('deck-view');
    if (deck) deck.inert = isInert;
  }

  function closeAllSheets() {
    clearTimeout(stepCooldownTimer);
    $('confirm-ok-btn').disabled = false;
    pendingAction = null;
    confirmStep = 1;
    const opener = lastOpener;
    lastOpener = null;
    const sheetIds = ['power-sheet', 'confirm-sheet', 'pin-sheet'];
    const openEls = sheetIds.map((id) => $(id)).filter((el) => el && !el.hidden);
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
    for (const id of ['power-sheet', 'confirm-sheet', 'pin-sheet']) {
      if (id !== sheetId) {
        const other = $(id);
        other.classList.remove('is-open', 'is-closing');
        other.hidden = true;
      }
    }
    setDeckInert(true);
    openAnimatedSheet($(sheetId), () => $(focusElId)?.focus());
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
    if (titleEl) titleEl.textContent = hasAnyPcControls ? 'PC Controls' : 'Account';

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
      label.textContent = 'Open HTTPS to enable Face / Fingerprint';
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

  function bind() {
    $('power-btn').addEventListener('click', () => {
      haptic(10);
      syncSheetState();
      openSheet('power-sheet', 'power-close-btn');
    });

    $('power-close-btn').addEventListener('click', closeAllSheets);
    $('confirm-cancel-btn').addEventListener('click', closeAllSheets);
    $('pin-close-btn').addEventListener('click', closeAllSheets);
    $('banner-unlock-btn').addEventListener('click', openPinSheet);

    for (const id of ['power-sheet', 'confirm-sheet', 'pin-sheet']) {
      $(id).addEventListener('click', (e) => { if (e.target === $(id)) closeAllSheets(); });
    }

    $('power-sheet').addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-power]');
      if (!btn || btn.disabled) return;
      const action = btn.dataset.power;
      if (action === 'unlock') { openPinSheet(); return; }
      if (action === 'lock') { executeAction('lock'); return; }
      if (action === 'enroll-bio') {
        if (!state.webauthn.available && state.wifiInfo?.httpsUrl) {
          closeAllSheets();
          showToast('Opening HTTPS for Face / Fingerprint…');
          window.location.href = state.wifiInfo.httpsUrl;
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

  return { bind, syncSheetState, closeAllSheets };
}