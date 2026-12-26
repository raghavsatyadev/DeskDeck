const lastMarkup = new WeakMap();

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

  const tabsMarkup = tabs
    .map((tab) => `<button type="button" class="mode-pill" data-home-mode="${tab.id}" aria-pressed="false">${esc(tab.label)}</button>`)
    .join('');

  bar.hidden = false;
  if (lastMarkup.get(bar) !== tabsMarkup) {
    bar.innerHTML = tabsMarkup;
    lastMarkup.set(bar, tabsMarkup);
  }
  for (const btn of bar.querySelectorAll('.mode-pill')) {
    const active = btn.dataset.homeMode === homeMode;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', String(active));
  }
}

export function renderPowerHomePanel(panel, { homeMode, state, prefs, reordering }) {
  if (!panel) return;
  const perms = state.permissions || { unlock: false, powerActions: [] };
  const allowed = new Set(perms.powerActions || []);
  const canPower = hasAnyPowerAccess(perms);
  const show = !reordering && homeMode === 'pc_control' && canPower;
  panel.hidden = !show;
  if (!show) return;

  const locked = state.system?.locked;
  const statusTitle = locked === true
    ? 'Windows is locked'
    : locked === null
      ? 'PC lock status unknown'
      : 'Windows desktop ready';

  const descriptors = {
    unlock: { id: 'unlock', label: 'Unlock with PIN', title: statusTitle, sub: 'Send your PIN directly to the lock screen' },
    lock: { id: 'lock', label: 'Lock PC', title: statusTitle, sub: 'Secure your desktop in one tap' },
    sleep: { id: 'sleep', label: 'Sleep PC', title: statusTitle, sub: 'Put your PC to sleep over local Wi-Fi' },
    restart: { id: 'restart', label: 'Restart PC', title: statusTitle, sub: 'Reboot Windows remotely' },
    shutdown: { id: 'shutdown', label: 'Shut down PC', title: statusTitle, sub: 'Power off Windows remotely' },
  };
  const isAllowed = (id) => (id === 'unlock' ? Boolean(perms.unlock) : allowed.has(id));
  const fallbackOrder = ['lock', 'sleep', 'unlock', 'restart', 'shutdown'];

  let primaryId = null;
  if (locked === true && perms.unlock) primaryId = 'unlock';
  else if (prefs.quickPowerAction && isAllowed(prefs.quickPowerAction)) primaryId = prefs.quickPowerAction;
  else primaryId = fallbackOrder.find(isAllowed) || null;

  const primaryAction = primaryId ? descriptors[primaryId] : null;

  const secondaryButtons = [
    perms.unlock && primaryAction?.id !== 'unlock' ? { id: 'unlock', label: 'Unlock PIN', danger: false } : null,
    allowed.has('lock') && primaryAction?.id !== 'lock' ? { id: 'lock', label: 'Lock PC', danger: false } : null,
    allowed.has('sleep') && primaryAction?.id !== 'sleep' ? { id: 'sleep', label: 'Sleep', danger: false } : null,
    allowed.has('restart') && primaryAction?.id !== 'restart' ? { id: 'restart', label: 'Restart', danger: false } : null,
    allowed.has('shutdown') && primaryAction?.id !== 'shutdown' ? { id: 'shutdown', label: 'Shut down', danger: true } : null,
  ].filter(Boolean);

  const html = `
    ${primaryAction ? `
      <div class="power-hero-card">
        <div class="power-hero-meta">
          <h2 class="power-hero-title">${esc(primaryAction.title)}</h2>
          <p class="power-hero-sub">${esc(primaryAction.sub)}</p>
        </div>
        <button type="button" class="btn-pill-sm" data-home-power="${primaryAction.id}">${esc(primaryAction.label)}</button>
      </div>
    ` : ''}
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
  if (lastMarkup.get(panel) !== html) {
    panel.innerHTML = html;
    lastMarkup.set(panel, html);
  }
}

export function getHeroContextLabel(homeMode) {
  return homeMode === 'pc_control' ? 'PC Control' : 'All Apps';
}
