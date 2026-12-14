import { CATEGORY_LABELS, CATEGORY_SHAPES, ICONS } from '/icons.js';
import { initDiagnosticsUi } from '/diagnostics.js';
import { createLauncherController } from '/launcher.js';
import { renderFilterChips, showAnimatedToast, syncFilterPill, triggerOnceClass, updateActivityBar } from '/motion.js';
import { createPowerController } from '/power.js';
import { runThemeReveal } from '/theme-reveal.js';
import { isWebAuthnSupported, loginWithPasskey } from '/webauthn.js';

const state = {
  authenticated: false,
  username: null,
  permissions: { unlock: false, powerActions: [] },
  apps: [],
  busyIds: new Set(),
  failedIcons: new Set(),
  reordering: false,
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
};

const $ = (id) => document.getElementById(id);

function showToast(message, isError = false) {
  showAnimatedToast($('toast'), message, isError, state.toastTimers);
}

function haptic(ms = 12) {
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

function getEffectiveTheme() {
  const saved = document.documentElement.dataset.theme;
  if (saved === 'light' || saved === 'dark') return saved;
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function syncThemeChrome() {
  const isDark = getEffectiveTheme() === 'dark';
  $('theme-icon-sun').hidden = !isDark;
  $('theme-icon-moon').hidden = isDark;
  $('theme-btn').setAttribute('aria-label', isDark ? 'Switch to light theme' : 'Switch to dark theme');
  const meta = $('meta-theme-color');
  if (meta) meta.setAttribute('content', isDark ? '#14131A' : '#FAF8F5');
}

function applySavedTheme() {
  const saved = localStorage.getItem('deskdeck_theme');
  if (saved === 'light' || saved === 'dark') document.documentElement.dataset.theme = saved;
  syncThemeChrome();
}

function toggleTheme() {
  const next = getEffectiveTheme() === 'dark' ? 'light' : 'dark';
  haptic(10);
  runThemeReveal(
    $('theme-btn'),
    (deferMeta) => {
      document.documentElement.dataset.theme = next;
      localStorage.setItem('deskdeck_theme', next);
      $('theme-icon-sun').hidden = next !== 'dark';
      $('theme-icon-moon').hidden = next === 'dark';
      $('theme-btn').setAttribute('aria-label', next === 'dark' ? 'Switch to light theme' : 'Switch to dark theme');
      if (!deferMeta) syncThemeChrome();
    },
    syncThemeChrome
  );
}

function escapeHtml(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function shapeBadgeHtml(category, iconKey) {
  const safeCat = escapeHtml(category);
  const shapePath = CATEGORY_SHAPES[category] || CATEGORY_SHAPES.utility;
  const glyphPaths = ICONS[iconKey] || ICONS.app;
  return `
    <div class="shape-badge" data-cat="${safeCat}">
      <svg class="shape-bg" viewBox="0 0 48 48" aria-hidden="true"><path d="${shapePath}"/></svg>
      <svg class="shape-glyph" aria-hidden="true" viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${glyphPaths}</svg>
    </div>
  `;
}

function buildIconBoxHtml(app, innerOnly = false) {
  const safeId = escapeHtml(app.id);
  const hasRealLogo = !state.failedIcons.has(app.id);
  const imgHtml = hasRealLogo
    ? `<img class="app-logo-img" src="/api/apps/${encodeURIComponent(app.id)}/icon" alt="" loading="lazy" data-icon-id="${safeId}" />`
    : '';
  const inner = `${imgHtml}${shapeBadgeHtml(app.category, app.icon)}<span class="live-dot" aria-hidden="true"></span>`;
  if (innerOnly) return inner;
  return `<div class="tile-icon-box${hasRealLogo ? ' has-logo' : ''}">${inner}</div>`;
}

function renderHero() {
  const total = state.apps.length;
  const running = state.apps.filter((a) => a.running).length;
  const headline = $('hero-headline');

  if (total === 0) headline.textContent = 'No apps wired';
  else if (running === 0) headline.textContent = 'Desk is quiet';
  else if (running === 1) headline.textContent = '1 app awake';
  else headline.textContent = `${running} apps awake`;

  updateActivityBar($('activity-bar'), running, total);
}

function renderFilters(scrollActive = false) {
  const bar = $('filter-bar');
  if (state.reordering) {
    bar.hidden = true;
    state.lastFilterSig = '';
    return;
  }
  const categories = [...new Set(state.apps.map((a) => a.category))];
  if (categories.length <= 1 && state.apps.length <= 4) {
    bar.hidden = true;
    state.lastFilterSig = '';
    state.filterKeys = [];
    return;
  }
  const filters = ['all', 'running', ...categories];
  state.filterKeys = filters;
  if (!filters.includes(state.activeFilter)) state.activeFilter = 'all';

  const keysSig = filters.join(',');
  const rebuilt = keysSig !== state.lastFilterSig;
  state.lastFilterSig = keysSig;
  bar.hidden = false;
  renderFilterChips(bar, filters, state.activeFilter, CATEGORY_LABELS, escapeHtml, { rebuilt, scrollActive });
}

function getFilteredApps() {
  if (state.reordering || state.activeFilter === 'all') return state.apps;
  if (state.activeFilter === 'running') return state.apps.filter((a) => a.running);
  return state.apps.filter((a) => a.category === state.activeFilter);
}

function attachLogoErrorHandlers(container) {
  for (const img of container.querySelectorAll('img.app-logo-img')) {
    img.addEventListener('error', () => {
      const id = img.dataset.iconId;
      if (id) state.failedIcons.add(id);
      const box = img.closest('.tile-icon-box');
      if (box) box.classList.remove('has-logo');
      img.remove();
    }, { once: true });
  }
}

function renderGrid(scrollActiveFilter = false) {
  renderHero();
  renderFilters(scrollActiveFilter);

  const items = getFilteredApps();
  const sig = JSON.stringify({
    r: state.reordering,
    f: state.activeFilter,
    b: [...state.busyIds].sort(),
    i: items.map((a) => [a.id, a.name, a.category, a.icon, a.running]),
  });
  if (sig === state.lastGridSig) return;
  state.lastGridSig = sig;

  const grid = $('app-grid');
  grid.classList.toggle('is-reordering', state.reordering);
  const empty = $('empty-state');
  const slideDir = state.filterSlideDir;
  state.filterSlideDir = 0;

  let animName = '';
  if (!state.hasRenderedOnce) animName = 'animate-in';
  else if (slideDir > 0) animName = 'slide-from-right';
  else if (slideDir < 0) animName = 'slide-from-left';

  if (items.length === 0) {
    grid.innerHTML = '';
    empty.hidden = false;
    state.hasRenderedOnce = true;
    if (animName) triggerOnceClass(empty, animName, 320);
    return;
  }
  empty.hidden = true;
  state.hasRenderedOnce = true;

  grid.innerHTML = items
    .map((app, index) => {
      const isBusy = state.busyIds.has(app.id);
      const runClass = app.running ? ' is-running' : '';
      const busyClass = isBusy ? ' is-busy' : '';
      const animClass = animName ? ` ${animName}` : '';
      const delayMs = Math.min(index * 24, 144);
      const animStyle = animName ? ` style="animation-delay:${delayMs}ms"` : '';
      const statusLabel = app.running ? 'Running' : 'Idle';
      const catLabel = CATEGORY_LABELS[app.category] || app.category;
      const safeId = escapeHtml(app.id);

      const actionBtn = app.running
        ? `<button type="button" class="tile-btn tile-btn-close" data-action="close" data-id="${safeId}">Close</button>`
        : `<button type="button" class="tile-btn tile-btn-open" data-action="open" data-id="${safeId}">Open</button>`;

      return `
        <article class="app-tile${runClass}${busyClass}${animClass}"${animStyle} data-app-id="${safeId}">
          <div class="tile-head">
            ${buildIconBoxHtml(app, false)}
            <span class="status-pill"><span class="status-dot"></span>${statusLabel}</span>
          </div>
          <div class="tile-meta">
            <h2 class="tile-name">${escapeHtml(app.name)}</h2>
            <p class="tile-sub">${escapeHtml(catLabel)}</p>
          </div>
          <div class="tile-actions">${actionBtn}</div>
        </article>
      `;
    })
    .join('');

  attachLogoErrorHandlers(grid);
}

const power = createPowerController({
  $, state, api, haptic, showToast, refreshApps,
  onSignedOut: () => {
    state.autoBioAttempted = true;
    setAuthenticated(false);
  },
});

const launcher = createLauncherController({
  $, state, api, haptic, showToast, renderGrid, triggerAppAction, buildIconBoxHtml,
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
  $('deck-view').hidden = !isAuth;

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
    triggerOnceClass($('deck-view'), 'deck-enter', 420);
    refreshApps().then(() => startPolling());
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
  initDiagnosticsUi({
    showToast,
    openSheet: (el) => { el.hidden = false; },
    closeSheet: (el) => { el.hidden = true; },
  });

  $('refresh-btn').addEventListener('click', () => {
    haptic(10);
    triggerOnceClass($('refresh-btn'), 'is-spinning', 540);
    refreshApps();
  });
  $('theme-btn').addEventListener('click', toggleTheme);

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