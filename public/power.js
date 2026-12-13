import { registerPasskey } from '/webauthn.js';

const POWER_COPY = {
  sleep: {
    doubleConfirm: false,
    danger: false,
    title: 'Put PC to sleep?',
    copy: 'Your PC will enter sleep mode and DeskDeck will disconnect until it wakes.',
    label: 'Sleep',
  },
  restart: {
    doubleConfirm: true,
    danger: true,
    title: 'Restart PC?',
    copy: 'Windows will reboot. DeskDeck will come back automatically on the lock screen.',
    label: 'Continue',
    title2: 'Confirm restart (2/2)',
    copy2: 'Any unsaved work on the PC may be lost. Tap again to restart right now.',
    label2: 'Yes, Restart Now',
  },
  shutdown: {
    doubleConfirm: true,
    danger: true,
    title: 'Shut down PC?',
    copy: 'Your PC will power off completely and cannot be woken from DeskDeck.',
    label: 'Continue',
    title2: 'Confirm shut down (2/2)',
    copy2: 'Are you sure you want to completely power off the PC now?',
    label2: 'Yes, Shut Down Now',
  },
};

export function createPowerController({ $, state, api, haptic, showToast, refreshApps }) {
  let pendingAction = null;
  let confirmStep = 1;
  let stepCooldownTimer = null;

  function closeAllSheets() {
    clearTimeout(stepCooldownTimer);
    $('power-sheet').hidden = true;
    $('confirm-sheet').hidden = true;
    $('pin-sheet').hidden = true;
    $('confirm-ok-btn').disabled = false;
    pendingAction = null;
    confirmStep = 1;
  }

  function syncBioButton() {
    const btn = $('enroll-bio-btn');
    const label = $('enroll-bio-label');
    if (state.webauthn.available && state.webauthn.hasPasskeys) {
      label.textContent = 'Face / Fingerprint enabled ✓';
      btn.classList.add('power-btn-enabled');
      btn.classList.remove('power-btn-primary');
      btn.disabled = true;
    } else if (!state.webauthn.available && state.wifiInfo?.httpsUrl) {
      label.textContent = 'Open HTTPS to enable Face / Fingerprint';
      btn.classList.remove('power-btn-enabled');
      btn.classList.add('power-btn-primary');
      btn.disabled = false;
    } else {
      label.textContent = 'Enable Face / Fingerprint';
      btn.classList.remove('power-btn-enabled');
      btn.classList.add('power-btn-primary');
      btn.disabled = false;
    }
  }

  function openPinSheet() {
    closeAllSheets();
    $('win-pin').value = '';
    $('pin-sheet').hidden = false;
    setTimeout(() => $('win-pin').focus(), 60);
  }

  async function executePowerAction(action) {
    closeAllSheets();
    haptic(20);
    try {
      await api('/api/system/power', { method: 'POST', body: JSON.stringify({ action }) });
      const labels = {
        lock: 'PC locked',
        sleep: 'Putting PC to sleep...',
        restart: 'Restarting PC...',
        shutdown: 'Shutting down PC...',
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
      syncBioButton();
      $('power-sheet').hidden = false;
    });

    $('power-close-btn').addEventListener('click', closeAllSheets);
    $('confirm-cancel-btn').addEventListener('click', closeAllSheets);
    $('pin-close-btn').addEventListener('click', closeAllSheets);
    $('banner-unlock-btn').addEventListener('click', openPinSheet);

    for (const id of ['power-sheet', 'confirm-sheet', 'pin-sheet']) {
      $(id).addEventListener('click', (e) => {
        if (e.target === $(id)) closeAllSheets();
      });
    }

    $('power-sheet').addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-power]');
      if (!btn || btn.disabled) return;
      const action = btn.dataset.power;
      if (action === 'unlock') { openPinSheet(); return; }
      if (action === 'lock') { executePowerAction('lock'); return; }
      if (action === 'enroll-bio') {
        if (!state.webauthn.available && state.wifiInfo?.httpsUrl) {
          closeAllSheets();
          showToast('Opening HTTPS for Face / Fingerprint...');
          window.location.href = state.wifiInfo.httpsUrl;
          return;
        }
        btn.disabled = true;
        try {
          await registerPasskey(api);
          state.webauthn.hasPasskeys = true;
          syncBioButton();
          closeAllSheets();
          showToast('Face / Fingerprint enabled');
        } catch (err) {
          if (err.name === 'InvalidStateError') {
            state.webauthn.hasPasskeys = true;
            syncBioButton();
            closeAllSheets();
            showToast('Face / Fingerprint is already enabled on this device');
          } else {
            btn.disabled = false;
            showToast(err.message, true);
          }
        }
        return;
      }

      const meta = POWER_COPY[action];
      if (!meta) return;
      pendingAction = action;
      confirmStep = 1;
      $('power-sheet').hidden = true;
      $('confirm-title').textContent = meta.title;
      $('confirm-copy').textContent = meta.copy;
      const okBtn = $('confirm-ok-btn');
      okBtn.textContent = meta.label;
      okBtn.className = meta.danger ? 'btn-danger' : 'btn-primary';
      okBtn.disabled = false;
      $('confirm-sheet').hidden = false;
    });

    $('confirm-ok-btn').addEventListener('click', () => {
      if (!pendingAction) return;
      const meta = POWER_COPY[pendingAction];
      if (meta.doubleConfirm && confirmStep === 1) {
        confirmStep = 2;
        haptic(15);
        $('confirm-title').textContent = meta.title2;
        $('confirm-copy').textContent = meta.copy2;
        const okBtn = $('confirm-ok-btn');
        okBtn.textContent = meta.label2;
        okBtn.disabled = true;
        stepCooldownTimer = setTimeout(() => { okBtn.disabled = false; }, 600);
        return;
      }
      executePowerAction(pendingAction);
    });

    $('pin-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const pin = $('win-pin').value;
      if (!pin) return;
      const btn = $('pin-submit-btn');
      btn.disabled = true;
      haptic(15);
      try {
        const res = await api('/api/system/unlock', {
          method: 'POST',
          body: JSON.stringify({ pin }),
        });
        $('win-pin').value = '';
        closeAllSheets();
        if (res.system) {
          state.system = res.system;
          $('lock-banner').hidden = !state.system.locked;
        }
        showToast(res.system?.locked ? 'PIN sent - still locked (check PIN)' : 'Windows unlocked');
      } catch (err) {
        showToast(err.message, true);
      } finally {
        btn.disabled = false;
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeAllSheets();
    });
  }

  return { bind, syncBioButton, closeAllSheets };
}