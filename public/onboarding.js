import { savePrefs } from '/prefs.js';
import {
  getLanConnectUrl,
  isComputerView,
  renderConnectStep,
  renderFeaturesStep,
  renderPreferencesStep,
  renderQrStep,
  renderReadyStep,
} from '/onboarding-steps.js';
import { registerPasskey } from '/webauthn.js';

const LOCAL_PASSKEY_KEY = 'deskdeck_passkey_id';
const PHONE_STEPS = ['features', 'connect', 'preferences', 'ready'];
const COMPUTER_STEPS = ['features', 'qr'];

export function createOnboardingController({
  $, state, api, haptic, showToast, prefs, device, onComplete, onOpenHttps, onToggleTheme,
}) {
  let active = false;
  let stepIndex = 0;
  let pushedSteps = 0;
  let unwinding = false;
  let steps = PHONE_STEPS;
  // 'checking' | 'ok' | 'failed'
  let connection = 'checking';
  let pingBusy = false;
  let draft = { ...prefs };

  function isPasskeyEnrolled() {
    const localId = localStorage.getItem(LOCAL_PASSKEY_KEY);
    return Boolean(localId && (state.webauthn.credentialIds || []).includes(localId));
  }

  function hasPowerPermissions() {
    const p = state.permissions || { unlock: false, powerActions: [] };
    return Boolean(p.unlock || (p.powerActions && p.powerActions.length > 0));
  }

  async function checkConnection() {
    if (pingBusy) return;
    pingBusy = true;
    connection = 'checking';
    render();
    try {
      const endpoint = (state.apps || []).length > 0 ? '/api/system/status' : '/api/apps';
      const data = await api(endpoint);
      if (Array.isArray(data.apps)) state.apps = data.apps;
      if (data.system) state.system = data.system;
      else if (endpoint === '/api/system/status' && data && typeof data === 'object') state.system = data;
      connection = 'ok';
    } catch {
      connection = 'failed';
    } finally {
      pingBusy = false;
      render();
    }
  }

  function renderBody(step) {
    const ctx = {
      state,
      draft,
      device,
      connection,
      enrolled: isPasskeyEnrolled(),
      computer: steps === COMPUTER_STEPS,
      canPower: hasPowerPermissions(),
      canVibrate: typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function',
    };
    switch (step) {
      case 'features': return renderFeaturesStep(ctx);
      case 'qr': return renderQrStep(ctx);
      case 'connect': return renderConnectStep(ctx);
      case 'preferences': return renderPreferencesStep(ctx);
      default: return renderReadyStep(ctx);
    }
  }

  function render({ entering = false } = {}) {
    const host = $('onboarding-view');
    if (!host || !active) return;

    const isFirst = stepIndex === 0;
    const isLast = stepIndex === steps.length - 1;
    // Redrawing in place must not drop keyboard focus.
    const focusedEl = host.contains(document.activeElement) ? document.activeElement : null;
    const focused = focusedEl?.dataset || {};
    const focusKey = focused.onbAction
      ? `[data-onb-action="${focused.onbAction}"]`
      : focused.onbToggle ? `[data-onb-toggle="${focused.onbToggle}"]` : focusedEl ? '.onb-title' : null;

    host.innerHTML = `
      <div class="onb-shell${entering ? ' is-entering' : ''}">
        <header class="onb-top">
          <div class="onb-dots" role="img" aria-label="Step ${stepIndex + 1} of ${steps.length}">
            ${steps.map((s, idx) => `<span class="onb-dot${idx === stepIndex ? ' is-current' : idx < stepIndex ? ' is-done' : ''}"></span>`).join('')}
          </div>
          ${isLast ? '' : '<button type="button" class="onb-skip-btn" data-onb-action="skip">Skip</button>'}
        </header>
        <div class="onb-body">${renderBody(steps[stepIndex])}</div>
        <footer class="onb-footer">
          ${isFirst
            ? '<span></span>'
            : '<button type="button" class="btn-tonal" data-onb-action="back">Back</button>'}
          <button type="button" class="btn-primary onb-next-btn" data-onb-action="${isLast ? 'finish' : 'next'}">
            ${isLast ? 'Open DeskDeck' : 'Continue'}
          </button>
        </footer>
      </div>
    `;

    if (entering) {
      window.scrollTo(0, 0);
      host.querySelector('.onb-title')?.focus({ preventScroll: true });
    } else if (focusKey) {
      (host.querySelector(focusKey) || host.querySelector('.onb-title'))?.focus({ preventScroll: true });
    }
  }

  function goTo(index, { fromPop = false } = {}) {
    if (!fromPop && index > stepIndex) {
      window.history.pushState({ deskdeckOnbStep: index }, '');
      pushedSteps += 1;
    } else if (!fromPop && index < stepIndex && pushedSteps > 0) {
      window.history.back();
      return;
    }
    stepIndex = index;
    render({ entering: true });
  }

  function unwindHistory() {
    if (pushedSteps > 0) {
      const delta = -pushedSteps;
      pushedSteps = 0;
      unwinding = true;
      window.history.go(delta);
    }
  }

  function open(resetToStart = true) {
    draft = { ...prefs };
    steps = isComputerView() ? COMPUTER_STEPS : PHONE_STEPS;
    if (resetToStart) { stepIndex = 0; pushedSteps = 0; }
    active = true;
    $('onboarding-view').hidden = false;
    $('deck-view').hidden = true;
    render({ entering: true });
    checkConnection();
  }

  function close() {
    active = false;
    $('onboarding-view').hidden = true;
    unwindHistory();
  }

  function finish(commitDraft = true) {
    if (commitDraft) {
      Object.assign(prefs, draft, { onboardingCompleted: true });
    } else {
      prefs.onboardingCompleted = true;
    }
    savePrefs(prefs);
    device.setWakeLockEnabled(prefs.keepAwake);
    active = false;
    $('onboarding-view').hidden = true;
    $('deck-view').hidden = false;
    unwindHistory();
    onComplete();
  }

  async function handleAction(action) {
    if (action === 'ping') {
      haptic(10);
      await checkConnection();
      return;
    }
    if (action === 'copy-lan-url') {
      const url = getLanConnectUrl(state.wifiInfo);
      if (!url) return;
      haptic(10);
      try {
        if (navigator.clipboard && window.isSecureContext) {
          await navigator.clipboard.writeText(url);
        } else {
          const ta = document.createElement('textarea');
          ta.value = url;
          ta.setAttribute('readonly', '');
          ta.style.cssText = 'position:fixed;opacity:0';
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          ta.remove();
        }
        showToast('Address copied');
      } catch {
        showToast(`Open ${url} on your phone`);
      }
      return;
    }
    if (action === 'open-https') {
      haptic(10);
      onOpenHttps();
      return;
    }
    if (action === 'install-pwa') {
      haptic(12);
      const res = await device.promptInstallPwa();
      if (res.outcome === 'accepted') showToast('DeskDeck installed');
      render();
      return;
    }
    if (action === 'enroll-bio') {
      haptic(12);
      try {
        const res = await registerPasskey(api);
        if (res.credentialId) localStorage.setItem(LOCAL_PASSKEY_KEY, res.credentialId);
        state.webauthn.hasPasskeys = true;
        state.webauthn.credentialIds = [...(state.webauthn.credentialIds || []), res.credentialId].filter(Boolean);
        showToast('Face or fingerprint sign-in is on');
        render();
      } catch (err) {
        showToast(err.message, !err.cancelled);
      }
      return;
    }
    if (action === 'back' && stepIndex > 0) {
      haptic(8);
      goTo(stepIndex - 1);
      return;
    }
    if (action === 'next' && stepIndex < steps.length - 1) {
      haptic(10);
      goTo(stepIndex + 1);
      return;
    }
    if (action === 'finish') {
      haptic(16);
      finish(true);
      return;
    }
    if (action === 'skip') {
      haptic(8);
      finish(false);
    }
  }

  function bind() {
    const host = $('onboarding-view');
    if (!host) return;

    host.addEventListener('click', (e) => {
      const actBtn = e.target.closest('[data-onb-action]');
      if (actBtn) handleAction(actBtn.dataset.onbAction);
    });

    host.addEventListener('change', (e) => {
      const toggle = e.target.closest('[data-onb-toggle]');
      if (!toggle) return;
      const key = toggle.dataset.onbToggle;
      if (key === 'darkTheme') {
        onToggleTheme(toggle);
        return;
      }
      if (key === 'startOnPower') {
        draft.goal = toggle.checked ? 'pc_control' : 'all_apps';
        return;
      }
      draft[key] = toggle.checked;
      if (key === 'hapticsEnabled' && toggle.checked) haptic(10);
      if (key === 'keepAwake') device.setWakeLockEnabled(toggle.checked);
    });

    device.onInstallStateChange(() => { if (active) render(); });

    window.addEventListener('popstate', () => {
      if (unwinding) { unwinding = false; return; }
      if (!active) return;
      if (document.querySelector('.sheet-backdrop:not([hidden])')) return;
      if (stepIndex > 0) {
        if (pushedSteps > 0) pushedSteps -= 1;
        goTo(stepIndex - 1, { fromPop: true });
      }
    });
  }

  return { bind, open, close, isActive: () => active, render };
}
