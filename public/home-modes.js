import { GOAL_META } from '/prefs.js';

function esc(str) {
  return String(str || '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

export function hasAnyPowerAccess(permissions) {
  const p = permissions || { unlock: false, powerActions: [] };
  return Boolean(p.unlock || (p.powerActions && p.powerActions.length > 0));
}

export function getInitialHomeMode(prefs, permissions) {
  if (prefs.goal === 'power' && hasAnyPowerAccess(permissions)) return 'power';
  return 'focus';
}

export function getFocusedApps(apps, prefs) {
  if (!Array.isArray(apps) || apps.length === 0) return [];
  const pinSet = new Set(prefs.pinnedAppIds || []);
  if (pinSet.size > 0) {
    const pinned = apps.filter((a) => pinSet.has(a.id));
    if (pinned.length > 0) return pinned;
  }
  if (prefs.goal === 'media') {
    const mediaApps = apps.filter((a) => ['media', 'browser', 'games'].includes(a.category));
    if (mediaApps.length > 0) return mediaApps.slice(0, 6);
  }
  return apps.slice(0, 4);
}

export function renderModeBar(bar, { homeMode, prefs, permissions, reordering }) {
  if (!bar) return;
  if (reordering) {
    bar.hidden = true;
    return;
  }
  const canPower = hasAnyPowerAccess(permissions);
  const focusLabel = prefs.goal === 'media' ? 'Couch' : 'Quick Deck';

  const tabs = prefs.goal === 'power' && canPower
    ? [
        { id: 'power', label: 'PC Control' },
        { id: 'focus', label: 'Quick Deck' },
        { id: 'all', label: 'All Apps' },
      ]
    : [
        { id: 'focus', label: focusLabel },
        { id: 'all', label: 'All Apps' },
        ...(canPower ? [{ id: 'power', label: 'PC Control' }] : []),
      ];

  bar.hidden = false;
  bar.innerHTML = tabs
    .map((tab) => {
      const active = homeMode === tab.id;
      return `<button type="button" class="mode-pill${active ? ' is-active' : ''}" data-home-mode="${tab.id}" aria-pressed="${active}">${esc(tab.label)}</button>`;
    })
    .join('');
}

export function renderCouchBar(el, { homeMode, prefs, permissions, reordering }) {
  if (!el) return;
  const allowed = new Set(permissions?.powerActions || []);
  const action = prefs.quickPowerAction === 'lock' ? 'lock' : 'sleep';
  const show = !reordering && homeMode === 'focus' && prefs.goal === 'media' && allowed.has(action);
  el.hidden = !show;
  if (!show) return;

  const label = action === 'lock' ? 'Lock PC' : 'Sleep PC';
  el.innerHTML = `
    <span class="hero-sub-status">Couch bedtime action</span>
    <button type="button" class="btn-pill-sm" data-home-power="${action}">${esc(label)}</button>
  `;
}

export function renderPowerHomePanel(panel, { homeMode, state, prefs, reordering }) {
  if (!panel) return;
  const perms = state.permissions || { unlock: false, powerActions: [] };
  const allowed = new Set(perms.powerActions || []);
  const canPower = hasAnyPowerAccess(perms);
  const show = !reordering && homeMode === 'power' && canPower;
  panel.hidden = !show;
  if (!show) return;

  const locked = Boolean(state.system?.locked);
  const primaryAction = locked && perms.unlock
    ? { id: 'unlock', label: 'Unlock with PIN', title: 'Windows is locked', sub: 'Send your PIN directly to the lock screen' }
    : allowed.has(prefs.quickPowerAction)
      ? {
          id: prefs.quickPowerAction,
          label: prefs.quickPowerAction === 'lock' ? 'Lock PC' : 'Sleep PC',
          title: 'Windows desktop ready',
          sub: 'One-tap power control over your local Wi-Fi',
        }
      : allowed.has('lock')
        ? { id: 'lock', label: 'Lock PC', title: 'Windows desktop ready', sub: 'Secure your desktop in one tap' }
        : { id: 'unlock', label: 'Unlock with PIN', title: 'Remote unlock ready', sub: 'Send your PIN when Windows locks' };

  const secondaryButtons = [
    perms.unlock && primaryAction.id !== 'unlock' ? { id: 'unlock', label: 'Unlock PIN', danger: false } : null,
    allowed.has('lock') && primaryAction.id !== 'lock' ? { id: 'lock', label: 'Lock PC', danger: false } : null,
    allowed.has('sleep') && primaryAction.id !== 'sleep' ? { id: 'sleep', label: 'Sleep', danger: false } : null,
    allowed.has('restart') ? { id: 'restart', label: 'Restart', danger: false } : null,
    allowed.has('shutdown') ? { id: 'shutdown', label: 'Shut down', danger: true } : null,
  ].filter(Boolean);

  panel.innerHTML = `
    <div class="power-hero-card">
      <div class="power-hero-meta">
        <h2 class="power-hero-title">${esc(primaryAction.title)}</h2>
        <p class="power-hero-sub">${esc(primaryAction.sub)}</p>
      </div>
      <button type="button" class="btn-pill-sm" data-home-power="${primaryAction.id}">${esc(primaryAction.label)}</button>
    </div>
    ${secondaryButtons.length ? `
      <div class="power-grid">
        ${secondaryButtons.map((b) => `
          <button type="button" class="power-btn${b.danger ? ' power-btn-danger' : ''}" data-home-power="${b.id}">
            <span>${esc(b.label)}</span>
          </button>
        `).join('')}
      </div>
    ` : ''}
  `;
}

export function renderFocusExpandRow(row, { homeMode, totalApps, shownApps, reordering }) {
  if (!row) return;
  const hiddenCount = Math.max(0, totalApps - shownApps);
  const show = !reordering && (homeMode === 'focus' || homeMode === 'power') && hiddenCount > 0;
  row.hidden = !show;
  if (!show) return;
  row.innerHTML = `
    <span class="hero-sub-status">Showing ${shownApps} of ${totalApps} apps</span>
    <button type="button" class="onb-pill-btn" data-home-mode="all">Show all apps</button>
  `;
}

export function getHeroContextLabel(homeMode, prefs) {
  if (homeMode === 'all') return 'All apps';
  if (homeMode === 'power') return 'PC remote';
  return (GOAL_META[prefs.goal] || GOAL_META.apps).heroTitle;
}
