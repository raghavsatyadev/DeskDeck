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
  if (prefs.goal === 'pc_control' && hasAnyPowerAccess(permissions)) return 'pc_control';
  return 'all_apps';
}

export function renderModeBar(bar, { homeMode, permissions, reordering }) {
  if (!bar) return;
  const canPower = hasAnyPowerAccess(permissions);
  if (reordering || !canPower) {
    bar.hidden = true;
    return;
  }

  const tabs = [
    { id: 'all_apps', label: 'All Apps' },
    { id: 'pc_control', label: 'PC Control' },
  ];

  bar.hidden = false;
  bar.innerHTML = tabs
    .map((tab) => {
      const active = homeMode === tab.id;
      return `<button type="button" class="mode-pill${active ? ' is-active' : ''}" data-home-mode="${tab.id}" aria-pressed="${active}">${esc(tab.label)}</button>`;
    })
    .join('');
}

export function renderPowerHomePanel(panel, { homeMode, state, prefs, reordering }) {
  if (!panel) return;
  const perms = state.permissions || { unlock: false, powerActions: [] };
  const allowed = new Set(perms.powerActions || []);
  const canPower = hasAnyPowerAccess(perms);
  const show = !reordering && homeMode === 'pc_control' && canPower;
  panel.hidden = !show;
  if (!show) return;

  const locked = Boolean(state.system?.locked);
  const primaryAction = locked && perms.unlock
    ? { id: 'unlock', label: 'Unlock with PIN', title: 'Windows is locked', sub: 'Send your PIN directly to the lock screen' }
    : prefs.quickPowerAction === 'unlock' && perms.unlock
      ? { id: 'unlock', label: 'Unlock with PIN', title: 'Windows desktop ready', sub: 'Send your PIN directly whenever Windows locks' }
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

export function getHeroContextLabel(homeMode) {
  return homeMode === 'pc_control' ? 'PC Control' : 'All Apps';
}
