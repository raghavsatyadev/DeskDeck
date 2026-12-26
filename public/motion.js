const sheetCloseTimers = new WeakMap();
const onceClassTimers = new WeakMap();
const tileSettleTimers = new WeakMap();
const tileOpenTimers = new WeakMap();
const SELECTABLE_SELECTOR = 'input:not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]):not([type="reset"]), textarea, pre, code, .mono-pill, .form-error, [contenteditable="true"]';

export function clearTileOpening(state, appId) {
  if (!state) return;
  const map = tileOpenTimers.get(state);
  if (map?.has(appId)) {
    clearTimeout(map.get(appId));
    map.delete(appId);
  }
  state.openingIds?.delete(appId);
}

export function holdTileOpening(state, appId, onTimeout, timeoutMs = 15000) {
  if (!state) return;
  clearTileOpening(state, appId);
  let map = tileOpenTimers.get(state);
  if (!map) {
    map = new Map();
    tileOpenTimers.set(state, map);
  }
  state.openingIds.add(appId);
  map.set(appId, setTimeout(() => {
    map.delete(appId);
    state.openingIds.delete(appId);
    if (onTimeout) onTimeout();
  }, timeoutMs));
}

export function settleOpenedApps(state, apps, onDone) {
  if (!state || !state.openingIds?.size) return;
  for (const item of apps) {
    if (item.running && state.openingIds.has(item.id)) {
      clearTileOpening(state, item.id);
      markTileSettling(state, item.id, onDone);
    }
  }
}

export function clearAllTileTimers(state) {
  if (!state) return;
  for (const store of [tileOpenTimers, tileSettleTimers]) {
    const map = store.get(state);
    if (map) {
      for (const timer of map.values()) clearTimeout(timer);
      map.clear();
    }
  }
  state.openingIds?.clear();
  state.settlingIds?.clear();
}

export function clearTileSettling(state, appId) {
  if (!state) return;
  const map = tileSettleTimers.get(state);
  if (map?.has(appId)) {
    clearTimeout(map.get(appId));
    map.delete(appId);
  }
  state.settlingIds?.delete(appId);
}

export function markTileSettling(state, appId, onDone, durationMs = 460) {
  if (!state) return;
  clearTileSettling(state, appId);
  if (prefersReducedMotion()) return;
  let map = tileSettleTimers.get(state);
  if (!map) {
    map = new Map();
    tileSettleTimers.set(state, map);
  }
  state.settlingIds.add(appId);
  map.set(appId, setTimeout(() => {
    map.delete(appId);
    state.settlingIds.delete(appId);
    if (onDone) onDone();
  }, durationMs));
}

export function installTouchSelectionGuard() {
  if (typeof document === 'undefined') return;
  document.addEventListener('selectstart', (e) => {
    const el = e.target instanceof Element ? e.target : e.target?.parentElement;
    if (el?.closest(SELECTABLE_SELECTOR)) return;
    e.preventDefault();
  });
  document.addEventListener('contextmenu', (e) => {
    const el = e.target instanceof Element ? e.target : e.target?.parentElement;
    if (el?.closest('button, [role="button"], label.drawer-toggle-row')) {
      e.preventDefault();
    }
  });
}

export function prefersReducedMotion() {
  return typeof window !== 'undefined'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function triggerOnceClass(el, className, durationMs = 420) {
  if (!el || prefersReducedMotion()) return;
  const key = `${className}`;
  let map = onceClassTimers.get(el);
  if (!map) {
    map = new Map();
    onceClassTimers.set(el, map);
  }
  if (map.has(key)) {
    clearTimeout(map.get(key));
    map.delete(key);
  }
  el.classList.remove(className);
  void el.offsetWidth;
  el.classList.add(className);
  map.set(key, setTimeout(() => {
    el.classList.remove(className);
    map.delete(key);
  }, durationMs));
}

export function openAnimatedSheet(sheetEl, onFocus) {
  if (!sheetEl) return;
  const prevTimer = sheetCloseTimers.get(sheetEl);
  if (prevTimer) {
    clearTimeout(prevTimer);
    sheetCloseTimers.delete(sheetEl);
  }

  sheetEl.classList.remove('is-closing');
  sheetEl.hidden = false;

  if (prefersReducedMotion()) {
    sheetEl.classList.add('is-open');
    if (onFocus) setTimeout(onFocus, 20);
    return;
  }

  sheetEl.classList.remove('is-open');
  void sheetEl.offsetWidth;
  requestAnimationFrame(() => {
    sheetEl.classList.add('is-open');
  });
  if (onFocus) setTimeout(onFocus, 60);
}

export function closeAnimatedSheet(sheetEl, onClosed) {
  if (!sheetEl || sheetEl.hidden) {
    if (onClosed) onClosed();
    return;
  }

  const prevTimer = sheetCloseTimers.get(sheetEl);
  if (prevTimer) {
    clearTimeout(prevTimer);
    sheetCloseTimers.delete(sheetEl);
  }

  if (prefersReducedMotion()) {
    sheetEl.classList.remove('is-open', 'is-closing');
    sheetEl.hidden = true;
    if (onClosed) onClosed();
    return;
  }

  sheetEl.classList.remove('is-open');
  sheetEl.classList.add('is-closing');
  const timer = setTimeout(() => {
    sheetCloseTimers.delete(sheetEl);
    sheetEl.hidden = true;
    sheetEl.classList.remove('is-closing');
    if (onClosed) onClosed();
  }, 175);
  sheetCloseTimers.set(sheetEl, timer);
}

export function syncFilterPill(barEl, { immediate = false, scrollIntoView = false } = {}) {
  if (!barEl || barEl.hidden) return;
  let pill = barEl.querySelector('.filter-pill-indicator');
  if (!pill) {
    pill = document.createElement('span');
    pill.className = 'filter-pill-indicator';
    pill.setAttribute('aria-hidden', 'true');
    barEl.prepend(pill);
  }
  barEl.classList.add('has-pill');

  const activeChip = barEl.querySelector('.chip.is-active');
  if (!activeChip) {
    pill.classList.remove('is-ready');
    return;
  }

  const shouldSkipAnim = immediate || prefersReducedMotion() || !pill.classList.contains('is-ready');
  if (shouldSkipAnim) pill.classList.add('no-transition');

  pill.style.width = `${activeChip.offsetWidth}px`;
  pill.style.height = `${activeChip.offsetHeight}px`;
  pill.style.top = `${activeChip.offsetTop}px`;
  pill.style.transform = `translate3d(${activeChip.offsetLeft}px, 0, 0)`;
  pill.classList.add('is-ready');

  if (shouldSkipAnim) {
    void pill.offsetWidth;
    pill.classList.remove('no-transition');
  }

  if (scrollIntoView) {
    activeChip.scrollIntoView({
      behavior: prefersReducedMotion() ? 'auto' : 'smooth',
      inline: 'nearest',
      block: 'nearest',
    });
  }
}

export function renderFilterChips(barEl, filters, activeFilter, labels, escapeHtml, { rebuilt, scrollActive }) {
  if (rebuilt) {
    barEl.innerHTML = filters
      .map((key) => {
        const label = escapeHtml(labels[key] || key);
        const safeKey = escapeHtml(key);
        const isActive = key === activeFilter;
        return `<button type="button" class="chip${isActive ? ' is-active' : ''}" data-filter="${safeKey}" aria-pressed="${isActive}"><span>${label}</span></button>`;
      })
      .join('');
  } else {
    for (const btn of barEl.querySelectorAll('button.chip')) {
      const isActive = btn.dataset.filter === activeFilter;
      btn.classList.toggle('is-active', isActive);
      btn.setAttribute('aria-pressed', String(isActive));
    }
  }
  syncFilterPill(barEl, { immediate: rebuilt, scrollIntoView: scrollActive });
}

export function flipReorderGrid(gridEl, dragSourceId, mutateDom) {
  if (!gridEl || prefersReducedMotion()) {
    mutateDom();
    return;
  }

  const tiles = [...gridEl.querySelectorAll('.app-tile')];
  const beforeRects = new Map();
  for (const tile of tiles) {
    if (tile.dataset.appId === dragSourceId) continue;
    beforeRects.set(tile, tile.getBoundingClientRect());
  }

  mutateDom();

  for (const [tile, first] of beforeRects) {
    const last = tile.getBoundingClientRect();
    const dx = first.left - last.left;
    const dy = first.top - last.top;
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;

    tile.style.transition = 'none';
    tile.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
    void tile.offsetWidth;
    tile.style.transition = 'transform 220ms cubic-bezier(0.22, 1, 0.36, 1)';
    tile.style.transform = 'translate3d(0, 0, 0)';
    tile.addEventListener('transitionend', () => {
      tile.style.transition = '';
      tile.style.transform = '';
    }, { once: true });
  }
}

export function showAnimatedToast(el, message, isError = false, timers = {}) {
  if (!el) return;
  clearTimeout(timers.show);
  clearTimeout(timers.hide);
  if (timers.frame) cancelAnimationFrame(timers.frame);
  el.classList.toggle('is-error', isError);
  el.textContent = '';
  if (prefersReducedMotion()) {
    el.classList.add('is-visible');
    timers.frame = requestAnimationFrame(() => {
      el.textContent = message;
    });
  } else {
    el.classList.remove('is-visible');
    void el.offsetWidth;
    timers.frame = requestAnimationFrame(() => {
      el.textContent = message;
      el.classList.add('is-visible');
    });
  }
  timers.show = setTimeout(() => {
    el.classList.remove('is-visible');
    if (prefersReducedMotion()) {
      el.textContent = '';
    } else {
      timers.hide = setTimeout(() => { el.textContent = ''; }, 210);
    }
  }, 2800);
}

export function updateActivityBar(bar, running, total) {
  if (!bar) return;
  if (total === 0) { bar.innerHTML = ''; return; }
  const idle = total - running;
  let liveSeg = bar.querySelector('.activity-seg.is-live');
  let idleSeg = bar.querySelector('.activity-seg.is-idle');
  if (!liveSeg || !idleSeg) {
    bar.innerHTML = '<span class="activity-seg is-live"></span><span class="activity-seg is-idle"></span>';
    liveSeg = bar.querySelector('.activity-seg.is-live');
    idleSeg = bar.querySelector('.activity-seg.is-idle');
  }
  bar.style.gap = running > 0 && idle > 0 ? '3px' : '0px';
  liveSeg.style.flexGrow = String(running);
  liveSeg.style.flexBasis = '0';
  liveSeg.style.opacity = running > 0 ? '1' : '0';
  idleSeg.style.flexGrow = String(idle);
  idleSeg.style.flexBasis = '0';
  idleSeg.style.opacity = idle > 0 ? '1' : '0';
}
