import { api, createThemeController } from '/app-core.js';
import { initBackClose } from '/back-close.js';
import { bindSearchBar, buildIconBoxHtml as renderIconBox, renderAppTiles, renderCategoryFilters, renderHeroSummary, syncSearchVisibility } from '/deck-render.js';
import { initDiagnosticsUi } from '/diagnostics.js';
import { getInitialHomeMode, renderModeBar, renderPowerHomePanel } from '/home-modes.js';
import { createLauncherController } from '/launcher.js';
import { clearAllTileTimers, clearTileOpening, clearTileSettling, holdTileOpening, installTouchSelectionGuard, markTileSettling, settleOpenedApps, showAnimatedToast, syncFilterPill, triggerOnceClass } from '/motion.js';
import { createOnboardingController } from '/onboarding.js';
import { createPowerController } from '/power.js';
import { bindReconnect, createLatestRequest } from '/reconnect.js';
import { createDeviceHelpers, loadPrefs, savePrefs } from '/prefs.js';
import { isWebAuthnSupported, loginWithPasskey } from '/webauthn.js';

const prefs = loadPrefs();
const device = createDeviceHelpers();

const state = {
  authenticated: false,
  username: null, diagnosticsAdmin: false,
  permissions: { unlock: false, powerActions: [] },
  apps: [],
  busyIds: new Set(), openingIds: new Set(), settlingIds: new Set(),
  failedIcons: new Set(),
  reordering: false,
  homeMode: 'all_apps',
  activeFilter: 'all',
  searchQuery: '',
  filterKeys: [],
  filterSlideDir: 0,
  pollIntervalMs: 4000,
  pollTimer: null,
  pollFailCount: 0,
  bootstrapTimer: null,
  bootstrapFailCount: 0,
  hasLoadedApps: false,
  pcReachable: true,
  pendingNextUrl: null,
  toastTimers: { show: null, hide: null },
  hasRenderedOnce: false,
  lastFilterSig: '',
  lastGridSig: '',
  system: { locked: null, isSystemService: false },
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

const { applySavedTheme, toggleTheme } = createThemeController($, haptic);

function buildIconBoxHtml(app, innerOnly = false, index = 0) {
  return renderIconBox(state, app, innerOnly, index);
}

function getFilteredApps() {
  if (state.reordering) return state.apps;
  if (state.homeMode === 'pc_control') return [];
  let list = state.activeFilter === 'all'
    ? state.apps
    : state.activeFilter === 'running'
      ? state.apps.filter((a) => a.running)
      : state.apps.filter((a) => a.category === state.activeFilter);
  if (state.searchQuery) list = list.filter((a) => a.name.toLowerCase().includes(state.searchQuery) || a.category.toLowerCase().includes(state.searchQuery));
  return list;
}

function renderGrid(scrollActiveFilter = false) {
  renderHeroSummary($, state);
  renderModeBar($('mode-bar'), {
    homeMode: state.homeMode,
    permissions: state.permissions,
    reordering: state.reordering,
  });
  renderPowerHomePanel($('power-home-panel'), {
    homeMode: state.homeMode,
    state,
    prefs,
    reordering: state.reordering,
  });
  syncSearchVisibility($, state);
  renderCategoryFilters($, state, scrollActiveFilter);

  const isPowerView = !state.reordering && state.homeMode === 'pc_control';
  $('app-grid').hidden = isPowerView;
  if (isPowerView) {
    $('empty-state').hidden = true;
    return;
  }

  const items = getFilteredApps();
  const sig = JSON.stringify({
    r: state.reordering, l: state.hasLoadedApps, p: state.pcReachable, m: state.homeMode, f: state.activeFilter, q: state.searchQuery,
    b: [...state.busyIds].sort(), o: [...state.openingIds].sort(), s: [...state.settlingIds].sort(),
    i: items.map((a) => [a.id, a.name, a.category, a.icon, a.running]),
  });
  if (sig === state.lastGridSig) return;
  state.lastGridSig = sig;
  renderAppTiles($, state, items);
}

const launcher = createLauncherController({
  $, state, api, haptic, showToast, renderGrid, triggerAppAction, buildIconBoxHtml,
});

const power = createPowerController({
  $, state, api, haptic, showToast, refreshApps, prefs, device,
  onPrefsChange: () => {
    savePrefs(prefs);
    renderGrid();
  },
  onToggleTheme: toggleTheme,
  onReorder: () => {
    state.homeMode = 'all_apps';
    launcher.enterReorderMode();
    $('reorder-cancel-btn').focus();
  },
  onRerunOnboarding: () => onboarding.open(true),
  onSignedOut: () => {
    state.autoBioAttempted = true;
    setAuthenticated(false);
    $('username').focus();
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
    setAuthenticated(true, status.wifi, status.webauthn, status.username, status.permissions, status.diagnosticsAdmin);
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

function setAuthenticated(isAuth, wifiInfo, webauthnInfo, username = null, permissions = null, diagnosticsAdmin = false) {
  state.authenticated = isAuth; state.username = isAuth ? username : null;
  state.diagnosticsAdmin = Boolean(isAuth && diagnosticsAdmin);
  state.permissions = isAuth && permissions ? permissions : { unlock: false, powerActions: [] };
  if (wifiInfo) state.wifiInfo = wifiInfo;
  if (webauthnInfo) state.webauthn = webauthnInfo;
  $('unreachable-view').hidden = true;
  $('login-view').hidden = isAuth;
  if (!isAuth) {
    if (state.reordering) launcher.exitReorderMode(false);
    power.closeAllSheets();
    launcher.closeAppSheet();
    if (onboarding.isActive()) onboarding.close();
    $('onboarding-view').hidden = true;
    $('deck-view').hidden = true;
    $('offline-banner').hidden = true;
  } else {
    if (state.pendingNextUrl) {
      const dest = state.pendingNextUrl;
      state.pendingNextUrl = null;
      window.location.replace(dest);
      return;
    }
    $('deck-view').hidden = onboarding.isActive();
  }

  if (!isAuth) {
    state.apps = []; clearAllTileTimers(state);
    state.hasLoadedApps = false;
    state.pcReachable = true;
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
    $('wifi-host-pill').textContent = state.wifiInfo.publicHttps && state.wifiInfo.isHttps
      ? state.wifiInfo.httpsDomain
      : `${state.wifiInfo.address}:${state.wifiInfo.port}`;
  }

  const canBioLogin = !isAuth && isWebAuthnSupported() && state.webauthn.available && state.webauthn.hasPasskeys;
  $('bio-login-btn').hidden = !canBioLogin;
  if (state.wifiInfo?.publicHttps) $('http-setup-btn').textContent = 'Open secure address';
  $('http-setup-btn').hidden = Boolean(isAuth || !state.wifiInfo || state.wifiInfo.isHttps || !state.wifiInfo.httpsUrl);
  power.syncSheetState();

  stopPolling();
  if (isAuth) {
    state.hasRenderedOnce = false;
    state.hasLoadedApps = false;
    state.pcReachable = true;
    state.lastGridSig = '';
    state.homeMode = getInitialHomeMode(prefs, state.permissions);
    device.setWakeLockEnabled(prefs.keepAwake);
    renderGrid();
    refreshApps().then(() => {
      if (!state.authenticated) return;
      if (state.forceOnboarding || !prefs.onboardingCompleted) {
        state.forceOnboarding = false;
        onboarding.open(true);
      } else {
        $('deck-view').hidden = false;
        triggerOnceClass($('deck-view'), 'deck-enter', 420);
      }
      schedulePoll();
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

const appsRequest = createLatestRequest(api);
const statusRequest = createLatestRequest(api);

// fresh: drop a request stuck on a dead connection and ask again now.
async function refreshApps({ fresh = false } = {}) {
  if (state.reordering || (appsRequest.busy && !fresh)) return;
  const { data, error: err, stale } = await appsRequest.run('/api/apps', fresh ? 5000 : 8000);
  if (stale) return;
  if (!err) {
    if (state.reordering || !state.authenticated) return;
    state.apps = data.apps || [];
    settleOpenedApps(state, state.apps, () => { if (state.authenticated) renderGrid(); });
    state.hasLoadedApps = true;
    state.pcReachable = true;
    state.pollFailCount = 0;
    state.system = data.system || state.system;
    if (data.permissions) state.permissions = data.permissions;
    if (typeof data.diagnosticsAdmin === 'boolean') state.diagnosticsAdmin = data.diagnosticsAdmin;
    state.pollIntervalMs = data.pollIntervalMs || 4000;
    $('offline-banner').hidden = true;
    const banner = $('lock-banner');
    const shouldShowLock = Boolean(state.system.locked === true && state.permissions.unlock);
    const wasHidden = banner.hidden;
    banner.hidden = !shouldShowLock;
    if (shouldShowLock && wasHidden) triggerOnceClass(banner, 'banner-enter', 300);
    power.syncSheetState();
    renderGrid();
  } else {
    if (err.status === 401) { setAuthenticated(false); return; }
    state.pcReachable = false;
    state.pollFailCount = Math.min(state.pollFailCount + 1, 4);
    $('offline-banner').hidden = false;
    power.syncSheetState();
    renderGrid();
  }
}

function schedulePoll() {
  stopPolling();
  if (!state.authenticated) return;
  const delay = state.pollFailCount > 0
    ? Math.min(state.pollIntervalMs * (2 ** state.pollFailCount), 24000)
    : state.pollIntervalMs;
  state.pollTimer = setTimeout(async () => {
    if (document.visibilityState === 'visible' && state.authenticated && !state.reordering && state.busyIds.size === 0) {
      await refreshApps();
    }
    schedulePoll();
  }, delay);
}

function stopPolling() {
  if (state.pollTimer) { clearTimeout(state.pollTimer); state.pollTimer = null; }
}

async function triggerAppAction(appId, action) {
  const app = state.apps.find((a) => a.id === appId);
  if (!app || state.busyIds.has(appId) || state.openingIds.has(appId)) return;

  haptic(action === 'open' ? 12 : 18);
  state.busyIds.add(appId);
  if (action === 'open') { clearTileSettling(state, appId); clearTileOpening(state, appId); state.openingIds.add(appId); }
  renderGrid();

  let keepOpening = false;
  try {
    const endpoint = action === 'open' ? 'open' : 'close';
    const body = action === 'force-close' ? { force: true } : {};
    const res = await api(`/api/apps/${encodeURIComponent(appId)}/${endpoint}`, { method: 'POST', body: JSON.stringify(body), timeoutMs: 30000 });
    if (res.app) state.apps = state.apps.map((item) => (item.id === appId ? res.app : item));
    if (action === 'open') {
      if (res.app?.running) { clearTileOpening(state, appId); markTileSettling(state, appId, () => { if (state.authenticated) renderGrid(); }); haptic(14); showToast(`Opened ${app.name}`); }
      else { keepOpening = true; holdTileOpening(state, appId, () => { if (state.authenticated) renderGrid(); }, 15000); showToast(`Starting ${app.name}…`); }
    } else if (res.app?.running) {
      const detail = res.app.closeErrors?.[0];
      const msg = detail && /access is denied/i.test(detail) ? `${app.name} is running elevated (Access is denied).`
        : action !== 'force-close' ? `${app.name} is still open.${detail ? ` (${detail})` : ' Use Force kill to end it.'}` : `${app.name} could not be closed${detail ? `: ${detail}` : ''}`;
      showToast(msg, true);
    }
    else { clearTileSettling(state, appId); showToast(`Closed ${app.name}`); }
  } catch (err) {
    if (err.status === 401) { setAuthenticated(false); return; }
    showToast(err.message, true);
  } finally {
    state.busyIds.delete(appId);
    if (!keepOpening) clearTileOpening(state, appId);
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
    const nextInput = $('login-next');
    if (nextInput) nextInput.value = state.pendingNextUrl || '';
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

  initBackClose();
  power.bind();
  launcher.bind();
  onboarding.bind();
  initDiagnosticsUi({
    showToast, canManageServerLogs: () => state.diagnosticsAdmin,
    openSheet: (el) => power.openSheet(el.id, 'diagnostics-close-btn'),
    closeSheet: () => power.closeAllSheets(),
  });

  $('theme-btn').addEventListener('click', toggleTheme);
  bindSearchBar($, state, () => renderGrid());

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

  const handleHomePower = (e) => {
    const btn = e.target.closest('[data-home-power]');
    if (!btn) return;
    haptic(12);
    power.triggerPowerAction(btn.dataset.homePower);
  };
  $('power-home-panel')?.addEventListener('click', handleHomePower);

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

  bindReconnect({ $, state, haptic, refreshApps, schedulePoll, bootstrapStatus });
}

function showQueryErrorIfAny() {
  const params = new URLSearchParams(window.location.search);
  const next = params.get('next');
  if (next && next.startsWith('/__deskdeck_proxy_auth?') && !next.startsWith('//') && !/[\\\r\n\0]/.test(next)) {
    state.pendingNextUrl = next;
    const nextInput = $('login-next');
    if (nextInput) nextInput.value = next;
  }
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

async function bootstrapStatus(manual = false) {
  clearTimeout(state.bootstrapTimer);
  const retryBtn = $('unreachable-retry-btn');
  if (retryBtn) { retryBtn.setAttribute('aria-busy', 'true'); retryBtn.textContent = 'Trying…'; }
  const { data: status, error: err, stale } = await statusRequest.run('/api/auth/status', manual ? 5000 : 8000);
  if (stale) return;
  if (retryBtn) { retryBtn.removeAttribute('aria-busy'); retryBtn.textContent = 'Retry now'; }
  if (!err) {
    state.bootstrapFailCount = 0;
    setAuthenticated(Boolean(status.authenticated), status.wifi, status.webauthn, status.username, status.permissions, status.diagnosticsAdmin);
  } else {
    state.bootstrapFailCount = Math.min(state.bootstrapFailCount + 1, 4);
    $('unreachable-view').hidden = false;
    const detail = $('unreachable-detail');
    if (detail) detail.textContent = manual
      ? `Still can't reach your PC (${err.message}). Retrying automatically…`
      : 'Check that your PC is awake and this phone is on the same Wi-Fi. Retrying automatically…';
    const delay = Math.min(3000 * (2 ** (state.bootstrapFailCount - 1)), 20000);
    state.bootstrapTimer = setTimeout(() => bootstrapStatus(false), delay);
  }
}

async function init() {
  installTouchSelectionGuard();
  applySavedTheme();
  bindEvents();
  showQueryErrorIfAny();
  if ('serviceWorker' in navigator && window.isSecureContext) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
  await bootstrapStatus(false);
}

init();