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

export function buildIconBoxHtml(state, app, innerOnly = false, index = 0) {
  const safeId = escapeHtml(app.id);
  const hasRealLogo = !state.failedIcons.has(app.id);
  const lazyAttr = index >= 8 ? ' loading="lazy"' : '';
  const imgHtml = hasRealLogo
    ? `<img class="app-logo-img" src="/api/apps/${encodeURIComponent(app.id)}/icon" alt="" width="42" height="42"${lazyAttr} data-icon-id="${safeId}" />`
    : '';
  const inner = `${imgHtml}${shapeBadgeHtml(app.category, app.icon)}<span class="live-dot" aria-hidden="true"></span>`;
  if (innerOnly) return inner;
  return `<div class="tile-icon-box">${inner}</div>`;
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
  headline.classList.toggle('has-awake', running > 0);
  document.body.dataset.awake = running > 0 ? 'true' : 'false';

  const ctxLabel = $('hero-context-label');
  if (ctxLabel) ctxLabel.textContent = getHeroContextLabel(state.homeMode);
  updateActivityBar($('activity-bar'), running, total);
}

export function bindSearchBar($, state, onQueryChange) {
  const input = $('deck-search');
  const clearBtn = $('deck-search-clear');
  if (!input) return;
  const sync = () => {
    state.searchQuery = input.value.trim().toLowerCase();
    if (clearBtn) clearBtn.hidden = input.value.length === 0;
    onQueryChange();
  };
  input.addEventListener('input', sync);
  clearBtn?.addEventListener('click', () => {
    input.value = '';
    sync();
    input.focus();
  });
}

export function syncSearchVisibility($, state) {
  const wrap = $('deck-search-wrap');
  if (!wrap) return;
  const show = !state.reordering && state.homeMode === 'all_apps' && state.apps.length > 0;
  wrap.hidden = !show;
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

export function attachLogoHandlers(state, container) {
  for (const img of container.querySelectorAll('img.app-logo-img')) {
    const markLoaded = () => {
      if (img.naturalWidth > 0) {
        img.closest('.tile-icon-box')?.classList.add('has-logo');
      }
    };
    const markFailed = () => {
      const id = img.dataset.iconId;
      if (id) state.failedIcons.add(id);
      img.closest('.tile-icon-box')?.classList.remove('has-logo');
      img.remove();
    };
    if (img.complete && img.naturalWidth > 0) {
      markLoaded();
      continue;
    }
    img.addEventListener('load', markLoaded, { once: true });
    img.addEventListener('error', markFailed, { once: true });
  }
}

function getTileView(state, app) {
  const isBusy = state.busyIds.has(app.id);
  const isOpening = state.openingIds?.has(app.id) || false;
  const isSettling = !isOpening && Boolean(app.running && state.settlingIds?.has(app.id));
  const statusLabel = isOpening ? 'Opening…' : app.running ? 'Running' : 'Idle';
  const actionKey = isOpening ? 'opening' : app.running ? 'close' : 'open';
  const actionClass = actionKey === 'opening'
    ? 'tile-btn tile-btn-opening'
    : actionKey === 'close'
      ? 'tile-btn tile-btn-close'
      : 'tile-btn tile-btn-open';
  const actionAttr = actionKey === 'close' ? 'close' : 'open';
  const actionText = actionKey === 'opening' ? 'Opening…' : actionKey === 'close' ? 'Close' : 'Open';
  const safeId = escapeHtml(app.id);
  const safeName = escapeHtml(app.name);
  const disabledAttr = actionKey === 'opening' ? ' aria-disabled="true"' : '';
  const actionBtn = `<button type="button" class="${actionClass}" data-action="${actionAttr}" data-id="${safeId}"${disabledAttr}>${actionText}</button>`;
  return { isBusy, isOpening, isSettling, statusLabel, actionKey, actionClass, actionAttr, actionText, safeId, safeName, actionBtn };
}

function patchAppTile(tile, state, app, index, totalCount) {
  const { isBusy, isOpening, isSettling, statusLabel, actionKey, actionClass, actionAttr, actionText, actionBtn } = getTileView(state, app);
  if (isOpening || isSettling) {
    tile.classList.remove('animate-in', 'slide-from-right', 'slide-from-left');
    tile.style.animationDelay = '';
  }
  tile.classList.toggle('is-running', Boolean(app.running));
  tile.classList.toggle('is-busy', isBusy && !isOpening);
  tile.classList.toggle('is-opening', isOpening);
  tile.classList.toggle('is-awake-settle', isSettling);
  if (isBusy || isOpening) tile.setAttribute('aria-busy', 'true');
  else tile.removeAttribute('aria-busy');

  const nextIcon = app.icon || '';
  const nextCat = app.category || '';
  if (tile.dataset.icon !== nextIcon || tile.dataset.category !== nextCat) {
    tile.dataset.icon = nextIcon;
    tile.dataset.category = nextCat;
    const iconBox = tile.querySelector('.tile-icon-box');
    if (iconBox) {
      iconBox.classList.remove('has-logo');
      iconBox.innerHTML = buildIconBoxHtml(state, app, true, index);
      attachLogoHandlers(state, iconBox);
    }
  }

  const mainBtn = tile.querySelector('.tile-main-btn');
  if (mainBtn) {
    const nextLabel = `${app.name}, ${statusLabel}`;
    if (mainBtn.getAttribute('aria-label') !== nextLabel) mainBtn.setAttribute('aria-label', nextLabel);
    if (state.reordering) mainBtn.setAttribute('tabindex', '-1');
    else mainBtn.removeAttribute('tabindex');
  }

  const moreBtn = tile.querySelector('.tile-more-btn');
  if (moreBtn) {
    const nextMoreLabel = `More actions for ${app.name}`;
    if (moreBtn.getAttribute('aria-label') !== nextMoreLabel) moreBtn.setAttribute('aria-label', nextMoreLabel);
  }

  const pill = tile.querySelector('.status-pill');
  if (pill && pill.dataset.status !== statusLabel) {
    pill.dataset.status = statusLabel;
    const textNode = [...pill.childNodes].find((n) => n.nodeType === 3);
    if (textNode) textNode.nodeValue = statusLabel;
    else pill.append(document.createTextNode(statusLabel));
  }

  const nameEl = tile.querySelector('.tile-name');
  if (nameEl && nameEl.textContent !== app.name) nameEl.textContent = app.name;
  const catLabel = CATEGORY_LABELS[app.category] || app.category;
  const subEl = tile.querySelector('.tile-sub');
  if (subEl && subEl.textContent !== catLabel) subEl.textContent = catLabel;

  const actionsEl = tile.querySelector('.tile-actions');
  if (actionsEl && actionsEl.dataset.actionKey !== actionKey) {
    actionsEl.dataset.actionKey = actionKey;
    const btn = actionsEl.querySelector('button.tile-btn');
    if (btn) {
      btn.className = actionClass;
      btn.dataset.action = actionAttr;
      btn.textContent = actionText;
      if (actionKey === 'opening') btn.setAttribute('aria-disabled', 'true');
      else btn.removeAttribute('aria-disabled');
    } else {
      actionsEl.innerHTML = actionBtn;
    }
  }

  const upBtn = tile.querySelector('.reorder-move-btn[data-move="up"]');
  const downBtn = tile.querySelector('.reorder-move-btn[data-move="down"]');
  if (upBtn) upBtn.disabled = index === 0;
  if (downBtn) downBtn.disabled = index === totalCount - 1;
}

export function renderAppTiles($, state, items) {
  const grid = $('app-grid');
  const wasReordering = grid.classList.contains('is-reordering');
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
    } else if (state.searchQuery) {
      if (titleEl) titleEl.textContent = 'No matching apps';
      if (copyEl) copyEl.textContent = 'Try another name or clear your search.';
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
  // Patch existing tiles in place so CSS transitions run smoothly from idle -> opening -> awake.
  if (!animName && wasReordering === state.reordering) {
    const existingTiles = [...grid.querySelectorAll(':scope > article.app-tile')];
    const sameOrder = existingTiles.length === totalCount
      && existingTiles.every((el, idx) => el.dataset.appId === items[idx].id);
    if (sameOrder) {
      for (let i = 0; i < totalCount; i++) patchAppTile(existingTiles[i], state, items[i], i, totalCount);
      return;
    }
  }

  grid.innerHTML = items
    .map((app, index) => {
      const { isBusy, isOpening, isSettling, statusLabel, actionKey, safeId, safeName, actionBtn } = getTileView(state, app);
      const runClass = app.running ? ' is-running' : '';
      const busyClass = isBusy && !isOpening ? ' is-busy' : '';
      const openingClass = isOpening ? ' is-opening' : '';
      const settleClass = isSettling ? ' is-awake-settle' : '';
      const animClass = animName ? ` ${animName}` : '';
      const delayMs = Math.min(index * 24, 144);
      const animStyle = animName ? ` style="animation-delay:${delayMs}ms"` : '';
      const ariaBusy = isBusy || isOpening ? ' aria-busy="true"' : '';
      const catLabel = CATEGORY_LABELS[app.category] || app.category;

      const moveBtns = state.reordering
        ? `<div class="reorder-move-row">
             <button type="button" class="reorder-move-btn" data-move="up" data-id="${safeId}" aria-label="Move ${safeName} earlier"${index === 0 ? ' disabled' : ''}>&uarr;</button>
             <button type="button" class="reorder-move-btn" data-move="down" data-id="${safeId}" aria-label="Move ${safeName} later"${index === totalCount - 1 ? ' disabled' : ''}>&darr;</button>
           </div>`
        : '';

      return `
        <article class="app-tile${runClass}${busyClass}${openingClass}${settleClass}${animClass}"${animStyle}${ariaBusy} data-app-id="${safeId}" data-icon="${escapeHtml(app.icon || '')}" data-category="${escapeHtml(app.category || '')}">
          <button type="button" class="tile-main-btn" data-tile-open="${safeId}" aria-label="${safeName}, ${statusLabel}"${state.reordering ? ' tabindex="-1"' : ''}>
            <div class="tile-head">
              ${buildIconBoxHtml(state, app, false, index)}
              <span class="status-pill" data-status="${statusLabel}"><span class="status-dot"></span>${statusLabel}</span>
            </div>
            <div class="tile-meta">
              <h2 class="tile-name">${safeName}</h2>
              <p class="tile-sub">${escapeHtml(catLabel)}</p>
            </div>
          </button>
          ${state.reordering ? moveBtns : `<button type="button" class="tile-more-btn" data-tile-menu="${safeId}" aria-label="More actions for ${safeName}">Actions</button>`}
          <div class="tile-actions" data-action-key="${actionKey}">${actionBtn}</div>
        </article>
      `;
    })
    .join('');

  attachLogoHandlers(state, grid);
  if (animName) {
    for (const tile of grid.querySelectorAll(':scope > article.app-tile')) {
      const onEnd = (e) => {
        if (e.target !== tile) return;
        tile.classList.remove('animate-in', 'slide-from-right', 'slide-from-left');
        tile.style.animationDelay = '';
        tile.removeEventListener('animationend', onEnd);
      };
      tile.addEventListener('animationend', onEnd);
    }
  }
}
