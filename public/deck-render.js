import { CATEGORY_LABELS, CATEGORY_SHAPES, ICONS } from '/icons.js';
import { renderFilterChips, triggerOnceClass, updateActivityBar } from '/motion.js';
import { getHeroContextLabel } from '/home-modes.js';

export function escapeHtml(str) {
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

export function buildIconBoxHtml(state, app, innerOnly = false) {
  const safeId = escapeHtml(app.id);
  const hasRealLogo = !state.failedIcons.has(app.id);
  const imgHtml = hasRealLogo
    ? `<img class="app-logo-img" src="/api/apps/${encodeURIComponent(app.id)}/icon" alt="" loading="lazy" data-icon-id="${safeId}" />`
    : '';
  const inner = `${imgHtml}${shapeBadgeHtml(app.category, app.icon)}<span class="live-dot" aria-hidden="true"></span>`;
  if (innerOnly) return inner;
  return `<div class="tile-icon-box${hasRealLogo ? ' has-logo' : ''}">${inner}</div>`;
}

export function renderHeroSummary($, state) {
  const headline = $('hero-headline');
  if (!state.hasLoadedApps) {
    headline.textContent = 'Connecting…';
    const ctxLabel = $('hero-context-label');
    if (ctxLabel) ctxLabel.textContent = getHeroContextLabel(state.homeMode);
    return;
  }
  const total = state.apps.length;
  const running = state.apps.filter((a) => a.running).length;

  if (total === 0) headline.textContent = 'No apps wired';
  else if (running === 0) headline.textContent = 'Desk is quiet';
  else if (running === 1) headline.textContent = '1 app awake';
  else headline.textContent = `${running} apps awake`;

  const ctxLabel = $('hero-context-label');
  if (ctxLabel) ctxLabel.textContent = getHeroContextLabel(state.homeMode);
  updateActivityBar($('activity-bar'), running, total);
}

export function renderCategoryFilters($, state, scrollActive = false) {
  const bar = $('filter-bar');
  if (state.reordering || state.homeMode !== 'all_apps') {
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

function attachLogoErrorHandlers(state, container) {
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

export function renderAppTiles($, state, items) {
  const grid = $('app-grid');
  grid.classList.toggle('is-reordering', state.reordering);
  grid.classList.toggle('is-stale', state.pcReachable === false);
  const empty = $('empty-state');
  const slideDir = state.filterSlideDir;
  state.filterSlideDir = 0;

  if (!state.hasLoadedApps) {
    empty.hidden = true;
    grid.innerHTML = Array.from({ length: 6 }, () => `
      <div class="app-tile is-skeleton" aria-hidden="true">
        <div class="tile-head"><div class="skeleton-icon"></div></div>
        <div class="tile-meta"><div class="skeleton-bar"></div></div>
      </div>
    `).join('');
    return;
  }

  let animName = '';
  if (!state.hasRenderedOnce) animName = 'animate-in';
  else if (slideDir > 0) animName = 'slide-from-right';
  else if (slideDir < 0) animName = 'slide-from-left';

  if (items.length === 0) {
    grid.innerHTML = '';
    const titleEl = empty.querySelector('.empty-title');
    const copyEl = empty.querySelector('.empty-copy');
    if (state.apps.length === 0) {
      if (titleEl) titleEl.textContent = 'No apps configured';
      if (copyEl) copyEl.innerHTML = 'Wire apps in <code>config.json</code> or run <code>npm run apps</code> on your PC.';
    } else {
      if (titleEl) titleEl.textContent = 'Nothing running here';
      if (copyEl) copyEl.innerHTML = 'Switch filters or wire new apps in <code>config.json</code>.';
    }
    empty.hidden = false;
    state.hasRenderedOnce = true;
    if (animName) triggerOnceClass(empty, animName, 320);
    return;
  }
  empty.hidden = true;
  state.hasRenderedOnce = true;

  const totalCount = items.length;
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
      const safeName = escapeHtml(app.name);

      const actionBtn = app.running
        ? `<button type="button" class="tile-btn tile-btn-close" data-action="close" data-id="${safeId}">Close</button>`
        : `<button type="button" class="tile-btn tile-btn-open" data-action="open" data-id="${safeId}">Open</button>`;

      const moveBtns = state.reordering
        ? `<div class="reorder-move-row">
             <button type="button" class="reorder-move-btn" data-move="up" data-id="${safeId}" aria-label="Move ${safeName} earlier"${index === 0 ? ' disabled' : ''}>&uarr;</button>
             <button type="button" class="reorder-move-btn" data-move="down" data-id="${safeId}" aria-label="Move ${safeName} later"${index === totalCount - 1 ? ' disabled' : ''}>&darr;</button>
           </div>`
        : '';

      return `
        <article class="app-tile${runClass}${busyClass}${animClass}"${animStyle} data-app-id="${safeId}">
          <button type="button" class="tile-main-btn" data-tile-open="${safeId}" aria-label="${safeName}, ${statusLabel}"${state.reordering ? ' tabindex="-1"' : ''}>
            <div class="tile-head">
              ${buildIconBoxHtml(state, app, false)}
              <span class="status-pill"><span class="status-dot"></span>${statusLabel}</span>
            </div>
            <div class="tile-meta">
              <h2 class="tile-name">${safeName}</h2>
              <p class="tile-sub">${escapeHtml(catLabel)}</p>
            </div>
          </button>
          ${state.reordering ? moveBtns : `<button type="button" class="tile-more-btn" data-tile-menu="${safeId}" aria-label="More actions for ${safeName}">Actions</button>`}
          <div class="tile-actions">${actionBtn}</div>
        </article>
      `;
    })
    .join('');

  attachLogoErrorHandlers(state, grid);
}
