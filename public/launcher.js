import { closeAnimatedSheet, flipReorderGrid, openAnimatedSheet, triggerOnceClass } from '/motion.js';
import { savePrefs } from '/prefs.js';

export function createLauncherController({
  $, state, api, haptic, showToast, renderGrid, triggerAppAction, buildIconBoxHtml, prefs,
}) {
  let activeSheetAppId = null;
  let originalOrder = [];
  let longPressTimer = null;
  let longPressFired = false;
  let pointerStart = null;
  let drag = null;

  function isCompactViewport() {
    return window.matchMedia('(max-width: 639px)').matches;
  }

  function closeAppSheet() {
    activeSheetAppId = null;
    closeAnimatedSheet($('app-action-sheet'), () => {
      const deck = $('deck-view');
      if (deck) deck.inert = false;
    });
  }

  function openAppSheet(appId) {
    const app = state.apps.find((a) => a.id === appId);
    if (!app) return;
    activeSheetAppId = appId;
    haptic(18);
    const iconEl = $('app-sheet-icon');
    iconEl.classList.toggle('has-logo', !state.failedIcons.has(app.id));
    iconEl.innerHTML = buildIconBoxHtml(app, true);
    $('app-sheet-title').textContent = app.name;
    $('app-sheet-status').textContent = app.running ? 'Running on PC' : 'Idle';
    const isPinned = Boolean(prefs?.pinnedAppIds?.includes(app.id));
    const pinBtn = $('app-sheet-pin-btn');
    const pinLabel = $('app-sheet-pin-label');
    if (pinLabel) pinLabel.textContent = isPinned ? 'Unpin from Quick Deck' : 'Pin to Quick Deck';
    if (pinBtn) pinBtn.setAttribute('aria-pressed', String(isPinned));
    $('app-sheet-kill-btn').hidden = !app.running;
    $('app-sheet-force-btn').hidden = !app.running;
    const deck = $('deck-view');
    if (deck) deck.inert = true;
    openAnimatedSheet($('app-action-sheet'), () => $('app-sheet-close-btn')?.focus());
  }

  function enterReorderMode() {
    if (state.apps.length < 2) {
      showToast('Add at least 2 apps to rearrange');
      return;
    }
    state.reordering = true;
    state.activeFilter = 'all';
    originalOrder = state.apps.map((a) => a.id);
    const bar = $('reorder-bar');
    bar.hidden = false;
    triggerOnceClass(bar, 'banner-enter', 300);
    $('reorder-btn')?.classList.add('is-active');
    state.lastGridSig = '';
    renderGrid();
    haptic(12);
  }

  function exitReorderMode(restore = false) {
    cleanupDrag();
    if (restore && originalOrder.length > 0) {
      const byId = new Map(state.apps.map((a) => [a.id, a]));
      state.apps = originalOrder.map((id) => byId.get(id)).filter(Boolean);
    }
    state.reordering = false;
    originalOrder = [];
    $('reorder-bar').hidden = true;
    $('reorder-btn')?.classList.remove('is-active');
    state.lastGridSig = '';
    renderGrid();
  }

  async function saveReorder() {
    const saveBtn = $('reorder-save-btn');
    saveBtn.disabled = true;
    try {
      const ids = state.apps.map((a) => a.id);
      const res = await api('/api/apps/reorder', {
        method: 'POST',
        body: JSON.stringify({ ids }),
      });
      if (res.apps) state.apps = res.apps;
      exitReorderMode(false);
      showToast('App order saved');
    } catch (err) {
      showToast(err.message, true);
    } finally {
      saveBtn.disabled = false;
    }
  }

  function startDrag(tile, e) {
    const rect = tile.getBoundingClientRect();
    const ghost = tile.cloneNode(true);
    ghost.classList.add('drag-ghost');
    ghost.style.width = `${rect.width}px`;
    ghost.style.height = `${rect.height}px`;
    ghost.style.left = `${rect.left}px`;
    ghost.style.top = `${rect.top}px`;
    document.body.appendChild(ghost);

    tile.classList.add('is-drag-source');
    try { tile.setPointerCapture(e.pointerId); } catch {}
    haptic(12);

    drag = {
      appId: tile.dataset.appId,
      pointerId: e.pointerId,
      ghost,
      offsetX: e.clientX - rect.left,
      offsetY: e.clientY - rect.top,
    };
  }

  function updateDrag(e) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    drag.ghost.style.left = `${e.clientX - drag.offsetX}px`;
    drag.ghost.style.top = `${e.clientY - drag.offsetY}px`;

    const hit = document.elementFromPoint(e.clientX, e.clientY);
    const targetTile = hit?.closest?.('.app-tile');
    if (!targetTile) return;
    const targetId = targetTile.dataset.appId;
    if (!targetId || targetId === drag.appId) return;

    const fromIdx = state.apps.findIndex((a) => a.id === drag.appId);
    const toIdx = state.apps.findIndex((a) => a.id === targetId);
    if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return;

    // Update state array and live DOM node order without re-rendering innerHTML
    const copy = [...state.apps];
    const [moved] = copy.splice(fromIdx, 1);
    copy.splice(toIdx, 0, moved);
    state.apps = copy;

    const grid = $('app-grid');
    const sourceEl = grid.querySelector(`.app-tile[data-app-id="${CSS.escape(drag.appId)}"]`);
    if (sourceEl && targetTile.parentNode === grid) {
      flipReorderGrid(grid, drag.appId, () => {
        if (fromIdx < toIdx) grid.insertBefore(sourceEl, targetTile.nextSibling);
        else grid.insertBefore(sourceEl, targetTile);
      });
    }
    haptic(6);
  }

  function cleanupDrag() {
    if (!drag) return;
    drag.ghost.remove();
    const grid = $('app-grid');
    const sourceEl = grid?.querySelector('.app-tile.is-drag-source');
    if (sourceEl) sourceEl.classList.remove('is-drag-source');
    drag = null;
  }

  function clearLongPress() {
    if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = null; }
  }

  function bind() {
    $('reorder-btn')?.addEventListener('click', () => {
      if (state.reordering) exitReorderMode(true);
      else enterReorderMode();
    });
    $('reorder-cancel-btn').addEventListener('click', () => exitReorderMode(true));
    $('reorder-save-btn').addEventListener('click', saveReorder);

    $('app-sheet-close-btn').addEventListener('click', closeAppSheet);
    $('app-action-sheet').addEventListener('click', (e) => {
      if (e.target === $('app-action-sheet')) { closeAppSheet(); return; }
      const btn = e.target.closest('button[data-app-sheet]');
      if (!btn || !activeSheetAppId) return;
      const appId = activeSheetAppId;
      const action = btn.dataset.appSheet;
      closeAppSheet();
      if (action === 'toggle-pin') {
        const app = state.apps.find((a) => a.id === appId);
        if (!app || !prefs) return;
        const set = new Set(prefs.pinnedAppIds || []);
        const wasPinned = set.has(appId);
        if (wasPinned) set.delete(appId);
        else if (set.size >= 8) { showToast('Quick Deck supports up to 8 pinned apps', true); return; }
        else set.add(appId);
        prefs.pinnedAppIds = [...set];
        savePrefs(prefs);
        state.lastGridSig = '';
        haptic(10);
        renderGrid();
        showToast(wasPinned ? `Unpinned ${app.name} from Quick Deck` : `Pinned ${app.name} to Quick Deck`);
        return;
      }
      triggerAppAction(appId, action);
    });

    const grid = $('app-grid');

    grid.addEventListener('pointerdown', (e) => {
      const tile = e.target.closest('.app-tile');
      if (!tile) return;

      if (state.reordering) {
        if (e.button && e.button !== 0) return;
        e.preventDefault();
        startDrag(tile, e);
        return;
      }

      if (e.target.closest('button')) return;
      longPressFired = false;
      pointerStart = { x: e.clientX, y: e.clientY };
      const appId = tile.dataset.appId;
      clearLongPress();
      longPressTimer = setTimeout(() => {
        longPressFired = true;
        openAppSheet(appId);
      }, 420);
    });

    grid.addEventListener('pointermove', (e) => {
      if (drag) {
        e.preventDefault();
        updateDrag(e);
        return;
      }
      if (!longPressTimer || !pointerStart) return;
      if (Math.hypot(e.clientX - pointerStart.x, e.clientY - pointerStart.y) > 10) {
        clearLongPress();
      }
    });

    for (const ev of ['pointerup', 'pointercancel']) {
      grid.addEventListener(ev, () => {
        clearLongPress();
        cleanupDrag();
      });
    }
    grid.addEventListener('pointerleave', clearLongPress);

    grid.addEventListener('contextmenu', (e) => {
      const tile = e.target.closest('.app-tile');
      if (!tile || state.reordering) return;
      e.preventDefault();
      clearLongPress();
      openAppSheet(tile.dataset.appId);
    });

    grid.addEventListener('click', (e) => {
      if (state.reordering) return;

      const btn = e.target.closest('button[data-action]');
      if (btn) {
        triggerAppAction(btn.dataset.id, btn.dataset.action);
        return;
      }

      if (longPressFired) {
        longPressFired = false;
        return;
      }

      const tile = e.target.closest('.app-tile');
      if (tile && isCompactViewport()) {
        triggerAppAction(tile.dataset.appId, 'open');
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (!$('app-action-sheet').hidden) closeAppSheet();
        else if (state.reordering) exitReorderMode(true);
      }
    });
  }

  return { bind, closeAppSheet, enterReorderMode, exitReorderMode };
}