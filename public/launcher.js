export function createLauncherController({
  $, state, api, haptic, showToast, renderGrid, triggerAppAction, buildIconBoxHtml,
}) {
  let activeSheetAppId = null;
  let originalOrder = [];
  let longPressTimer = null;
  let longPressFired = false;
  let pointerStart = null;

  function isCompactViewport() {
    return window.matchMedia('(max-width: 639px)').matches;
  }

  function closeAppSheet() {
    $('app-action-sheet').hidden = true;
    const deck = $('deck-view');
    if (deck) deck.inert = false;
    activeSheetAppId = null;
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
    $('app-sheet-kill-btn').hidden = !app.running;
    $('app-sheet-force-btn').hidden = !app.running;
    const deck = $('deck-view');
    if (deck) deck.inert = true;
    $('app-action-sheet').hidden = false;
    setTimeout(() => $('app-sheet-close-btn')?.focus(), 40);
  }

  function enterReorderMode() {
    if (state.apps.length < 2) {
      showToast('Add at least 2 apps to rearrange');
      return;
    }
    state.reordering = true;
    state.activeFilter = 'all';
    originalOrder = state.apps.map((a) => a.id);
    $('reorder-bar').hidden = false;
    $('reorder-btn').classList.add('is-active');
    state.lastGridSig = '';
    renderGrid();
    haptic(12);
  }

  function exitReorderMode(restore = false) {
    if (restore && originalOrder.length > 0) {
      const byId = new Map(state.apps.map((a) => [a.id, a]));
      state.apps = originalOrder.map((id) => byId.get(id)).filter(Boolean);
    }
    state.reordering = false;
    originalOrder = [];
    $('reorder-bar').hidden = true;
    $('reorder-btn').classList.remove('is-active');
    state.lastGridSig = '';
    renderGrid();
  }

  function moveApp(appId, delta) {
    const idx = state.apps.findIndex((a) => a.id === appId);
    const targetIdx = idx + delta;
    if (idx < 0 || targetIdx < 0 || targetIdx >= state.apps.length) return;
    const copy = [...state.apps];
    const [item] = copy.splice(idx, 1);
    copy.splice(targetIdx, 0, item);
    state.apps = copy;
    state.lastGridSig = '';
    haptic(8);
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

  function clearLongPress() {
    if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = null; }
  }

  function bind() {
    $('reorder-btn').addEventListener('click', () => {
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

    // Long-press on mobile tiles opens Kill / Open action sheet
    grid.addEventListener('pointerdown', (e) => {
      if (state.reordering) return;
      const tile = e.target.closest('.app-tile');
      if (!tile || e.target.closest('button')) return;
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
      if (!longPressTimer || !pointerStart) return;
      if (Math.hypot(e.clientX - pointerStart.x, e.clientY - pointerStart.y) > 10) {
        clearLongPress();
      }
    });

    for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) {
      grid.addEventListener(ev, clearLongPress);
    }

    // Right-click on desktop/Android also opens the app action sheet
    grid.addEventListener('contextmenu', (e) => {
      const tile = e.target.closest('.app-tile');
      if (!tile || state.reordering) return;
      e.preventDefault();
      clearLongPress();
      openAppSheet(tile.dataset.appId);
    });

    grid.addEventListener('click', (e) => {
      const nudge = e.target.closest('button[data-nudge]');
      if (nudge) {
        moveApp(nudge.dataset.id, Number(nudge.dataset.nudge));
        return;
      }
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
      if (e.key === 'Escape' && !$('app-action-sheet').hidden) closeAppSheet();
    });
  }

  return { bind, closeAppSheet, exitReorderMode };
}