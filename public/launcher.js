import { closeAnimatedSheet, flipReorderGrid, openAnimatedSheet, triggerOnceClass } from '/motion.js';
import { setBackgroundInert } from '/power-helpers.js';

export function createLauncherController({
  $, state, api, haptic, showToast, renderGrid, triggerAppAction, buildIconBoxHtml,
}) {
  let activeSheetAppId = null;
  let lastFocusedTile = null;
  let originalOrder = [];
  let longPressTimer = null;
  let longPressFired = false;
  let pointerStart = null;
  let drag = null;
  let scrollRaf = null;

  function isCompactViewport() {
    return window.matchMedia('(max-width: 639px), (pointer: coarse) and (max-height: 500px)').matches;
  }

  function closeAppSheet() {
    // A second tap during the exit would replace the pending close and lose its focus restore.
    if ($('app-action-sheet').classList.contains('is-closing')) return;
    activeSheetAppId = null;
    const restoreEl = lastFocusedTile;
    lastFocusedTile = null;
    closeAnimatedSheet($('app-action-sheet'), () => {
      setBackgroundInert(false);
      if (restoreEl && typeof restoreEl.focus === 'function' && document.contains(restoreEl)) {
        restoreEl.focus();
      }
    });
  }

  function openAppSheet(appId) {
    const sheet = $('app-action-sheet');
    if (activeSheetAppId === appId && sheet && !sheet.hidden && !sheet.classList.contains('is-closing')) return;
    const app = state.apps.find((a) => a.id === appId);
    if (!app) return;
    if (!lastFocusedTile) lastFocusedTile = document.activeElement;
    activeSheetAppId = appId;
    haptic(18);
    const iconEl = $('app-sheet-icon');
    iconEl.classList.toggle('has-logo', !state.failedIcons.has(app.id));
    iconEl.innerHTML = buildIconBoxHtml(app, true);
    $('app-sheet-title').textContent = app.name;
    $('app-sheet-status').textContent = app.running ? 'Running on PC' : 'Idle';
    $('app-sheet-kill-btn').hidden = !app.running;
    $('app-sheet-force-btn').hidden = !app.running;
    setBackgroundInert(true);
    openAnimatedSheet(sheet, () => $('app-sheet-close-btn')?.focus());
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

  function moveAppByStep(appId, delta) {
    const fromIdx = state.apps.findIndex((a) => a.id === appId);
    const toIdx = fromIdx + delta;
    if (fromIdx < 0 || toIdx < 0 || toIdx >= state.apps.length) return;
    const copy = [...state.apps];
    const [moved] = copy.splice(fromIdx, 1);
    copy.splice(toIdx, 0, moved);
    state.apps = copy;
    state.lastGridSig = '';
    renderGrid();
    const dir = delta < 0 ? 'up' : 'down';
    const nextFocus = $('app-grid')?.querySelector(`.reorder-move-btn[data-id="${CSS.escape(appId)}"][data-move="${dir}"]`)
      || $('app-grid')?.querySelector(`.reorder-move-btn[data-id="${CSS.escape(appId)}"]`);
    nextFocus?.focus();
    haptic(8);
  }

  function stopAutoScroll() {
    if (scrollRaf) { cancelAnimationFrame(scrollRaf); scrollRaf = null; }
  }

  function tickAutoScroll() {
    if (!drag) { scrollRaf = null; return; }
    const edge = 72;
    const vh = window.innerHeight;
    let dy = 0;
    if (drag.lastClientY < edge) dy = -Math.ceil((edge - drag.lastClientY) / 6);
    else if (drag.lastClientY > vh - edge) dy = Math.ceil((drag.lastClientY - (vh - edge)) / 6);
    if (dy !== 0) {
      window.scrollBy(0, dy);
      scrollRaf = requestAnimationFrame(tickAutoScroll);
    } else {
      scrollRaf = null;
    }
  }

  function startDrag(tile, e) {
    if (drag) return;
    const rect = tile.getBoundingClientRect();
    const ghost = tile.cloneNode(true);
    ghost.classList.add('drag-ghost');
    ghost.style.width = `${rect.width}px`;
    ghost.style.height = `${rect.height}px`;
    ghost.style.left = `${rect.left}px`;
    ghost.style.top = `${rect.top}px`;
    const ghostWrap = document.createElement('div');
    ghostWrap.className = 'app-grid is-reordering';
    ghostWrap.style.display = 'contents';
    ghostWrap.appendChild(ghost);
    document.body.appendChild(ghostWrap);

    tile.classList.add('is-drag-source');
    try { tile.setPointerCapture(e.pointerId); } catch {}
    haptic(12);

    drag = {
      appId: tile.dataset.appId,
      pointerId: e.pointerId,
      ghost,
      ghostWrap,
      offsetX: e.clientX - rect.left,
      offsetY: e.clientY - rect.top,
      lastClientY: e.clientY,
    };
  }

  function updateDrag(e) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    drag.lastClientY = e.clientY;
    drag.ghost.style.left = `${e.clientX - drag.offsetX}px`;
    drag.ghost.style.top = `${e.clientY - drag.offsetY}px`;
    if (!scrollRaf && (e.clientY < 72 || e.clientY > window.innerHeight - 72)) {
      scrollRaf = requestAnimationFrame(tickAutoScroll);
    }

    const hit = document.elementFromPoint(e.clientX, e.clientY);
    const targetTile = hit?.closest?.('.app-tile');
    if (!targetTile) return;
    const targetId = targetTile.dataset.appId;
    if (!targetId || targetId === drag.appId) return;

    const fromIdx = state.apps.findIndex((a) => a.id === drag.appId);
    const toIdx = state.apps.findIndex((a) => a.id === targetId);
    if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return;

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
    stopAutoScroll();
    if (!drag) return;
    drag.ghostWrap.remove();
    const grid = $('app-grid');
    const sourceEl = grid?.querySelector('.app-tile.is-drag-source');
    if (sourceEl) sourceEl.classList.remove('is-drag-source');
    drag = null;
    if (grid) {
      const tiles = grid.querySelectorAll(':scope > article.app-tile');
      const lastIdx = tiles.length - 1;
      tiles.forEach((tile, idx) => {
        const upBtn = tile.querySelector('.reorder-move-btn[data-move="up"]');
        const downBtn = tile.querySelector('.reorder-move-btn[data-move="down"]');
        if (upBtn) upBtn.disabled = idx === 0;
        if (downBtn) downBtn.disabled = idx === lastIdx;
      });
    }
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
      triggerAppAction(appId, action);
    });

    const grid = $('app-grid');

    grid.addEventListener('pointerdown', (e) => {
      const tile = e.target.closest('.app-tile');
      if (!tile) return;

      if (state.reordering) {
        if (e.target.closest('.reorder-move-btn')) return;
        if (drag) return;
        if (e.button && e.button !== 0) return;
        e.preventDefault();
        startDrag(tile, e);
        return;
      }

      if (e.target.closest('button[data-action], button[data-tile-menu]')) return;
      longPressFired = false;
      pointerStart = { x: e.clientX, y: e.clientY, pointerId: e.pointerId };
      const appId = tile.dataset.appId;
      clearLongPress();
      longPressTimer = setTimeout(() => {
        longPressFired = true;
        openAppSheet(appId);
      }, 420);
    });

    document.addEventListener('pointermove', (e) => {
      if (drag) {
        if (e.pointerId !== drag.pointerId) return;
        e.preventDefault();
        updateDrag(e);
        return;
      }
      if (!longPressTimer || !pointerStart || e.pointerId !== pointerStart.pointerId) return;
      if (Math.hypot(e.clientX - pointerStart.x, e.clientY - pointerStart.y) > 10) {
        clearLongPress();
      }
    }, { passive: false });

    for (const ev of ['pointerup', 'pointercancel']) {
      window.addEventListener(ev, (e) => {
        if (!pointerStart || e.pointerId === pointerStart.pointerId) clearLongPress();
        if (drag && e.pointerId === drag.pointerId) cleanupDrag();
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
      const moveBtn = e.target.closest('button[data-move]');
      if (moveBtn && state.reordering) {
        moveAppByStep(moveBtn.dataset.id, moveBtn.dataset.move === 'up' ? -1 : 1);
        return;
      }
      if (state.reordering) return;

      const menuBtn = e.target.closest('button[data-tile-menu]');
      if (menuBtn) {
        openAppSheet(menuBtn.dataset.tileMenu);
        return;
      }

      const btn = e.target.closest('button[data-action]');
      if (btn) {
        if (btn.getAttribute('aria-disabled') === 'true') return;
        triggerAppAction(btn.dataset.id, btn.dataset.action);
        return;
      }

      if (longPressFired) {
        longPressFired = false;
        return;
      }

      const mainBtn = e.target.closest('button[data-tile-open]');
      if (mainBtn && (isCompactViewport() || e.detail === 0)) {
        triggerAppAction(mainBtn.dataset.tileOpen, 'open');
        return;
      }

      const tile = e.target.closest('.app-tile');
      if (tile && isCompactViewport()) {
        triggerAppAction(tile.dataset.appId, 'open');
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        const appSheet = $('app-action-sheet');
        if (!appSheet.hidden && !appSheet.classList.contains('is-closing')) closeAppSheet();
        else if (state.reordering) exitReorderMode(true);
      }
    });
  }

  return { bind, closeAppSheet, enterReorderMode, exitReorderMode };
}