import { GOAL_META, savePrefs } from '/prefs.js';
import {
  getLanConnectUrl,
  renderBranchStep,
  renderEssentialsStep,
  renderGoalStep,
  renderReadyStep,
} from '/onboarding-steps.js';
import { registerPasskey } from '/webauthn.js';

const LOCAL_PASSKEY_KEY = 'deskdeck_passkey_id';
const STEPS = ['goal', 'branch', 'essentials', 'ready'];

function getDefaultPinsForGoal(goal, apps) {
  if (!Array.isArray(apps) || apps.length === 0) return [];
  if (goal === 'media') {
    const preferred = apps.filter((a) => ['media', 'browser', 'games'].includes(a.category));
    const list = preferred.length ? preferred : apps;
    return list.slice(0, 4).map((a) => a.id);
  }
  return apps.slice(0, 4).map((a) => a.id);
}

export function createOnboardingController({
  $, state, api, haptic, showToast, prefs, device, onComplete, onOpenHttps, onToggleTheme,
}) {
  let active = false;
  let stepIndex = 0;
  let motionPaused = false;
  let latencyMs = null;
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

  async function runConnectionPing() {
    if (pingBusy) return;
    pingBusy = true;
    render();
    const start = performance.now();
    try {
      const data = await api('/api/apps');
      latencyMs = Math.max(1, Math.round(performance.now() - start));
      if (Array.isArray(data.apps)) state.apps = data.apps;
      if (data.system) state.system = data.system;
    } catch (err) {
      latencyMs = null;
      showToast(err.message || 'Could not reach PC', true);
    } finally {
      pingBusy = false;
      render();
    }
  }

  function render() {
    const host = $('onboarding-view');
    if (!host || !active) return;

    const step = STEPS[stepIndex];
    const enrolled = isPasskeyEnrolled();
    let bodyHtml = '';
    if (step === 'goal') {
      bodyHtml = renderGoalStep({ state, draft, latencyMs, motionPaused, canPower: hasPowerPermissions() });
    } else if (step === 'branch') {
      bodyHtml = renderBranchStep({ state, draft, latencyMs, pingBusy, motionPaused, enrolled });
    } else if (step === 'essentials') {
      bodyHtml = renderEssentialsStep({ state, draft, device, enrolled });
    } else {
      bodyHtml = renderReadyStep({ state, draft });
    }

    const isFirst = stepIndex === 0;
    const isLast = stepIndex === STEPS.length - 1;

    host.innerHTML = `
      <div class="onb-shell">
        <header class="onb-top">
          <div class="onb-dots" aria-label="Onboarding progress">
            ${STEPS.map((s, idx) => `<span class="onb-dot${idx === stepIndex ? ' is-current' : idx < stepIndex ? ' is-done' : ''}"></span>`).join('')}
          </div>
          <button type="button" class="onb-skip-btn" data-onb-action="skip">Skip</button>
        </header>
        <div class="onb-body">${bodyHtml}</div>
        <footer class="onb-footer">
          ${isFirst
            ? '<span></span>'
            : '<button type="button" class="btn-tonal" data-onb-action="back">Back</button>'}
          <button type="button" class="btn-primary onb-next-btn" data-onb-action="${isLast ? 'finish' : 'next'}">
            ${isLast ? 'Launch My Deck' : 'Continue'}
          </button>
        </footer>
      </div>
    `;
  }

  function open(resetToStart = true) {
    draft = {
      ...prefs,
      pinnedAppIds: prefs.pinnedAppIds.length
        ? [...prefs.pinnedAppIds]
        : getDefaultPinsForGoal(prefs.goal, state.apps),
    };
    if (resetToStart) stepIndex = 0;
    active = true;
    $('onboarding-view').hidden = false;
    $('deck-view').hidden = true;
    render();
    runConnectionPing();
  }

  function finish(commitDraft = true) {
    if (commitDraft) {
      Object.assign(prefs, draft, { onboardingCompleted: true });
    } else {
      prefs.onboardingCompleted = true;
    }
    if (prefs.pinnedAppIds.length === 0) {
      prefs.pinnedAppIds = getDefaultPinsForGoal(prefs.goal, state.apps);
    }
    savePrefs(prefs);
    device.setWakeLockEnabled(prefs.keepAwake);
    active = false;
    $('onboarding-view').hidden = true;
    $('deck-view').hidden = false;
    onComplete();
  }

  async function handleAction(action) {
    if (action === 'toggle-motion') {
      motionPaused = !motionPaused;
      render();
      return;
    }
    if (action === 'ping') {
      haptic(10);
      await runConnectionPing();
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
        showToast('Copied LAN URL');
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
    if (action === 'toggle-theme') {
      onToggleTheme();
      setTimeout(render, 60);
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
        showToast('Face / Fingerprint enabled');
        render();
      } catch (err) {
        showToast(err.message, !err.cancelled);
      }
      return;
    }
    if (action === 'back' && stepIndex > 0) {
      haptic(8);
      stepIndex -= 1;
      render();
      return;
    }
    if (action === 'next' && stepIndex < STEPS.length - 1) {
      haptic(10);
      stepIndex += 1;
      render();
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
      const goalBtn = e.target.closest('[data-onb-goal]');
      if (goalBtn) {
        const nextGoal = goalBtn.dataset.onbGoal;
        if (GOAL_META[nextGoal]) {
          haptic(10);
          draft.goal = nextGoal;
          draft.pinnedAppIds = getDefaultPinsForGoal(nextGoal, state.apps);
          if (nextGoal === 'media') draft.quickPowerAction = 'sleep';
          if (nextGoal === 'power') draft.quickPowerAction = state.system?.locked ? 'unlock' : 'lock';
          render();
        }
        return;
      }

      const pinBtn = e.target.closest('[data-onb-pin]');
      if (pinBtn) {
        const id = pinBtn.dataset.onbPin;
        haptic(8);
        const set = new Set(draft.pinnedAppIds);
        if (set.has(id)) set.delete(id);
        else if (set.size < 8) set.add(id);
        else showToast('Up to 8 pinned apps');
        draft.pinnedAppIds = [...set];
        render();
        return;
      }

      const powerBtn = e.target.closest('[data-onb-power]');
      if (powerBtn) {
        haptic(8);
        draft.quickPowerAction = powerBtn.dataset.onbPower;
        render();
        return;
      }

      const actBtn = e.target.closest('[data-onb-action]');
      if (actBtn) handleAction(actBtn.dataset.onbAction);
    });

    host.addEventListener('change', (e) => {
      const toggle = e.target.closest('[data-onb-toggle]');
      if (!toggle) return;
      const key = toggle.dataset.onbToggle;
      draft[key] = toggle.checked;
      if (key === 'hapticsEnabled' && toggle.checked) haptic(10);
      if (key === 'keepAwake') device.setWakeLockEnabled(toggle.checked);
    });

    device.onInstallStateChange(() => { if (active) render(); });
  }

  return { bind, open, isActive: () => active, render };
}
