import {
  buildIconBoxHtml as renderIconBox,
  renderAppTiles,
  renderCategoryFilters,
  renderHeroSummary,
} from '/deck-render.js';
import { initDiagnosticsUi } from '/diagnostics.js';
import {
  getFocusedApps,
  getInitialHomeMode,
  renderCouchBar,
  renderFocusExpandRow,
  renderModeBar,
  renderPowerHomePanel,
} from '/home-modes.js';
import { createLauncherController } from '/launcher.js';
import { showAnimatedToast, syncFilterPill, triggerOnceClass } from '/motion.js';
import { createOnboardingController } from '/onboarding.js';
import { createPowerController } from '/power.js';
import { createDeviceHelpers, loadPrefs, savePrefs } from '/prefs.js';
import { runThemeReveal } from '/theme-reveal.js';
import { isWebAuthnSupported, loginWithPasskey } from '/webauthn.js';

const prefs = loadPrefs();
const device = createDeviceHelpers();

const state = {
  authenticated: false,
  username: null,
  permissions: { unlock: false, powerActions: [] },
  apps: [],
  busyIds: new Set(),
  failedIcons: new Set(),
  reordering: false,
  homeMode: 'focus',
  activeFilter: 'all',
  filterKeys: [],
  filterSlideDir: 0,
  pollIntervalMs: 4000,
  pollTimer: null,
  toastTimers: { show: null, hide: null },
  hasRenderedOnce: false,
  lastFilterSig: '',
  lastGridSig: '',
  system: { locked: false, isSystemService: false },
  wifiInfo: null,
  webauthn: { available: false, hasPasskeys: false, credentialIds: [] },
  hadQueryError: false,
  autoBioAttempted: false,
  forceOnboarding: false,
};

const $ = (id) => document.getElementById(id);

function showToast(message, isError = false) {
  showAnimatedToast($('toast'), message, isError, state.toastTimers);
}

function haptic(ms = 12) {
  if (prefs.hapticsEnabled === false) return;
  if (typeof navigator !== 'undefined' && navigator.vibrate) navigator.vibrate(ms);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

// Strictly Dark / Light: no system fallback. Unset storage means dark.
function getEffectiveTheme() {
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
}

function themeLabel(theme) {
  return theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme';
}

function syncThemeChrome() {
  const theme = getEffectiveTheme();
  const btn = $('theme-btn');
  btn.setAttribute('aria-label', themeLabel(theme));
  btn.title = themeLabel(theme);
  const drawerToggle = $('drawer-theme-toggle');
  if (drawerToggle) drawerToggle.checked = theme === 'dark';
  const drawerSub = $('drawer-theme-sub');
  if (drawerSub) drawerSub.textContent = theme === 'dark' ? 'Dark' : 'Light';
  const meta = $('meta-theme-color');
  if (meta) meta.setAttribute('content', theme === 'dark' ? '#14131A' : '#FAF8F5');
}

function applySavedTheme() {
  let saved = null;
  try { saved = localStorage.getItem('deskdeck_theme'); } catch {}
  document.documentElement.dataset.theme = saved === 'light' ? 'light' : 'dark';
  syncThemeChrome();
}

function toggleTheme(originEl) {
  const next = getEffectiveTheme() === 'dark' ? 'light' : 'dark';
  haptic(10);
  runThemeReveal(
    originEl instanceof Element ? originEl : $('theme-btn'),
    (deferMeta) => {
      document.documentElement.dataset.theme = next;
      try { localStorage.setItem('deskdeck_theme', next); } catch {}
      const btn = $('theme-btn');
      btn.setAttribute('aria-label', themeLabel(next));
      btn.title = themeLabel(next);
      if (!deferMeta) syncThemeChrome();
    },
    syncThemeChrome
  );
}

function buildIconBoxHtml(app, innerOnly = false) {
  return renderIconBox(state, app, innerOnly);
}

function getFilteredApps() {
  if (state.reordering) return state.apps;
  if (state.homeMode === 'focus') return getFocusedApps(state.apps, prefs);
  if (state.homeMode === 'power') return getFocusedApps(state.apps, prefs).slice(0, 4);
  if (state.activeFilter === 'all') return state.apps;
  if (state.activeFilter === 'running') return state.apps.filter((a) => a.running);
  return state.apps.filter((a) => a.category === state.activeFilter);
}

function renderGrid(scrollActiveFilter = false) {
  renderHeroSummary($, state, prefs);
  renderModeBar($('mode-bar'), {
    homeMode: state.homeMode,
    prefs,
    permissions: state.permissions,
    reordering: state.reordering,
  });
  renderCouchBar($('couch-quick-bar'), {
    homeMode: state.homeMode,
    prefs,
    permissions: state.permissions,
    reordering: state.reordering,
  });
  renderPowerHomePanel($('power-home-panel'), {
    homeMode: state.homeMode,
    state,
    prefs,
    reordering: state.reordering,
  });
  renderCategoryFilters($, state, scrollActiveFilter);

  const items = getFilteredApps();
  renderFocusExpandRow($('focus-expand-row'), {
    homeMode: state.homeMode,
    totalApps: state.apps.length,
    shownApps: items.length,
    reordering: state.reordering,
  });

  const sig = JSON.stringify({
    r: state.reordering,
    m: state.homeMode,
    f: state.activeFilter,
    b: [...state.busyIds].sort(),
    i: items.map((a) => [a.id, a.name, a.category, a.icon, a.running]),
  });
  if (sig === state.lastGridSig) return;
  state.lastGridSig = sig;
  renderAppTiles($, state, items);
}

const launcher = createLauncherController({
  $, state, api, haptic, showToast, renderGrid, triggerAppAction, buildIconBoxHtml, prefs,
});

const power = createPowerController({
  $, state, api, haptic, showToast, refreshApps, prefs, device,
  onPrefsChange: () => savePrefs(prefs),
  onToggleTheme: toggleTheme,
  onReorder: () => {
    state.homeMode = 'all';
    launcher.enterReorderMode();
  },
  onRerunOnboarding: () => onboarding.open(true),
  onSignedOut: () => {
    state.autoBioAttempted = true;
    setAuthenticated(false);
  },
});

const onboarding = createOnboardingController({
  $, state, api, haptic, showToast, prefs, device,
  onComplete: () => {
    state.homeMode = getInitialHomeMode(prefs, state.permissions);
    state.lastGridSig = '';
    power.syncSheetState();
    triggerOnceClass($('deck-view'), 'deck-enter', 420);
    renderGrid();
  },
  onOpenHttps: () => power.openHttpsSetupSheet(),
  onToggleTheme: toggleTheme,
});

function showPasswordForm() {
  $('bio-pending-card').hidden = true;
  $('login-form').hidden = false;
  $('login-submit').disabled = false;
}

async function runBiometricLogin(isAuto = false) {
  const btn = $('bio-login-btn');
  const errorEl = $('login-error');
  errorEl.hidden = true;
  btn.disabled = true;
  if (isAuto) {
    $('login-form').hidden = true;
    $('bio-pending-card').hidden = false;
  }
  try {
    await loginWithPasskey(api);
    const status = await api('/api/auth/status');
    setAuthenticated(true, status.wifi, status.webauthn, status.username, status.permissions);
  } catch (err) {
    showPasswordForm();
    if (!err.cancelled || !isAuto) {
      errorEl.textContent = err.message;
      errorEl.hidden = false;
    }
    if (!isAuto) haptic(20);
  } finally {
    btn.disabled = false;
  }
}

function setAuthenticated(isAuth, wifiInfo, webauthnInfo, username = null, permissions = null) {
  state.authenticated = isAuth;
  state.username = isAuth ? username : null;
  state.permissions = isAuth && permissions
    ? permissions
    : { unlock: false, powerActions: [] };
  if (wifiInfo) state.wifiInfo = wifiInfo;
  if (webauthnInfo) state.webauthn = webauthnInfo;
  $('login-view').hidden = isAuth;
  if (!isAuth) {
    $('onboarding-view').hidden = true;
    $('deck-view').hidden = true;
  } else {
    $('deck-view').hidden = onboarding.isActive();
  }

  if (!isAuth) {
    state.apps = [];
    state.activeFilter = 'all';
    state.lastFilterSig = '';
    state.lastGridSig = '';
    $('lock-banner').hidden = true;
  }

  if (state.wifiInfo?.address) {
    const label = state.wifiInfo.isHttps
      ? `HTTPS · ${state.wifiInfo.address}`
      : `Wi-Fi · ${state.wifiInfo.address}:${state.wifiInfo.port}`;
    $('login-wifi-badge').textContent = label;
    $('wifi-host-pill').textContent = `${state.wifiInfo.address}:${state.wifiInfo.port}`;
  }

  const canBioLogin = !isAuth && isWebAuthnSupported() && state.webauthn.available && state.webauthn.hasPasskeys;
  $('bio-login-btn').hidden = !canBioLogin;
  $('http-setup-btn').hidden = Boolean(isAuth || !state.wifiInfo || state.wifiInfo.isHttps || !state.wifiInfo.httpsUrl);
  power.syncSheetState();

  stopPolling();
  if (isAuth) {
    state.hasRenderedOnce = false;
    state.lastGridSig = '';
    state.homeMode = getInitialHomeMode(prefs, state.permissions);
    device.setWakeLockEnabled(prefs.keepAwake);
    refreshApps().then(() => {
      if (state.forceOnboarding || !prefs.onboardingCompleted) {
        state.forceOnboarding = false;
        onboarding.open(true);
      } else {
        $('deck-view').hidden = false;
        triggerOnceClass($('deck-view'), 'deck-enter', 420);
      }
      startPolling();
    });
  } else if (
    canBioLogin &&
    Boolean(localStorage.getItem('deskdeck_passkey_id')) &&
    !state.hadQueryError &&
    !state.autoBioAttempted
  ) {
    state.autoBioAttempted = true;
    runBiometricLogin(true);
  } else {
    showPasswordForm();
  }
}

async function refreshApps() {
  if (state.reordering) return;
  try {
    const data = await api('/api/apps');
    state.apps = data.apps || [];
    state.system = data.system || state.system;
    if (data.permissions) state.permissions = data.permissions;
    state.pollIntervalMs = data.pollIntervalMs || 4000;
    const banner = $('lock-banner');
    const shouldShowLock = Boolean(state.system.locked && state.permissions.unlock);
    const wasHidden = banner.hidden;
    banner.hidden = !shouldShowLock;
    if (shouldShowLock && wasHidden) triggerOnceClass(banner, 'banner-enter', 300);
    power.syncSheetState();
    renderGrid();
  } catch (err) {
    if (err.status === 401) { setAuthenticated(false); return; }
    showToast(err.message, true);
  }
}

function startPolling() {
  stopPolling();
  state.pollTimer = setInterval(() => {
    if (document.visibilityState === 'visible' && state.authenticated && !state.reordering && state.busyIds.size === 0) {
      refreshApps();
    }
  }, state.pollIntervalMs);
}

function stopPolling() {
  if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
}

async function triggerAppAction(appId, action) {
  const app = state.apps.find((a) => a.id === appId);
  if (!app || state.busyIds.has(appId)) return;

  haptic(action === 'open' ? 12 : 18);
  state.busyIds.add(appId);
  renderGrid();

  try {
    const endpoint = action === 'open' ? 'open' : 'close';
    const body = action === 'force-close' ? { force: true } : {};
    const res = await api(`/api/apps/${encodeURIComponent(appId)}/${endpoint}`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
    if (res.app) state.apps = state.apps.map((item) => (item.id === appId ? res.app : item));
    if (action === 'open') showToast(`Opened ${app.name}`);
    else if (res.app?.running) showToast(`${app.name} could not be closed`, true);
    else showToast(`Closed ${app.name}`);
  } catch (err) {
    if (err.status === 401) { setAuthenticated(false); return; }
    showToast(err.message, true);
  } finally {
    state.busyIds.delete(appId);
    renderGrid();
  }
}

function bindEvents() {
  $('toggle-pass-btn').addEventListener('click', (e) => {
    e.preventDefault();
    const input = $('password');
    const showing = input.type === 'text';
    input.type = showing ? 'password' : 'text';
    $('eye-icon-show').hidden = !showing;
    $('eye-icon-hide').hidden = showing;
    $('toggle-pass-btn').setAttribute('aria-pressed', String(!showing));
    $('toggle-pass-btn').setAttribute('aria-label', showing ? 'Show password' : 'Hide password');
    haptic(8);
  });

  $('login-form').addEventListener('submit', () => {
    $('login-error').hidden = true;
    $('login-submit').disabled = true;
    haptic(15);
  });

  $('bio-use-password-btn').addEventListener('click', () => {
    showPasswordForm();
    $('username').focus();
  });

  $('bio-login-btn').addEventListener('click', () => {
    haptic(14);
    runBiometricLogin(false);
  });

  power.bind();
  launcher.bind();
  onboarding.bind();
  initDiagnosticsUi({
    showToast,
    openSheet: (el) => { el.hidden = false; },
    closeSheet: (el) => { el.hidden = true; },
  });

  $('theme-btn').addEventListener('click', toggleTheme);

  const handleModeClick = (e) => {
    const btn = e.target.closest('[data-home-mode]');
    if (!btn) return;
    const next = btn.dataset.homeMode;
    if (next === state.homeMode) return;
    state.homeMode = next;
    state.lastGridSig = '';
    haptic(8);
    renderGrid(true);
  };
  $('mode-bar')?.addEventListener('click', handleModeClick);
  $('focus-expand-row')?.addEventListener('click', handleModeClick);

  const handleHomePower = (e) => {
    const btn = e.target.closest('[data-home-power]');
    if (!btn) return;
    haptic(12);
    power.triggerPowerAction(btn.dataset.homePower);
  };
  $('power-home-panel')?.addEventListener('click', handleHomePower);
  $('couch-quick-bar')?.addEventListener('click', handleHomePower);

  $('filter-bar').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-filter]');
    if (!btn) return;
    const nextFilter = btn.dataset.filter;
    if (nextFilter === state.activeFilter) return;
    const prevIdx = state.filterKeys.indexOf(state.activeFilter);
    const nextIdx = state.filterKeys.indexOf(nextFilter);
    state.filterSlideDir = nextIdx >= prevIdx ? 1 : -1;
    state.activeFilter = nextFilter;
    haptic(8);
    renderGrid(true);
  });

  window.addEventListener('resize', () => syncFilterPill($('filter-bar'), { immediate: true }));
  document.fonts?.ready?.then(() => syncFilterPill($('filter-bar'), { immediate: true }));

  window.addEventListener('pageshow', () => { $('login-submit').disabled = false; });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.authenticated && !state.reordering) refreshApps();
  });
}

function showQueryErrorIfAny() {
  const params = new URLSearchParams(window.location.search);
  if (params.get('onboarding') === '1') {
    state.forceOnboarding = true;
    window.history.replaceState({}, '', '/');
  }
  const errMsg = params.get('error');
  if (errMsg) {
    state.hadQueryError = true;
    const errorEl = $('login-error');
    errorEl.textContent = errMsg;
    errorEl.hidden = false;
    window.history.replaceState({}, '', '/');
  }
}

async function init() {
  applySavedTheme();
  bindEvents();
  showQueryErrorIfAny();
  try {
    const status = await api('/api/auth/status');
    setAuthenticated(Boolean(status.authenticated), status.wifi, status.webauthn, status.username, status.permissions);
  } catch (err) {
    showToast(err.message, true);
  }
}

init();