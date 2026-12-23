import { runThemeReveal } from '/theme-reveal.js';

export async function api(path, options = {}) {
  const { timeoutMs = 10000, ...fetchOpts } = options;
  const signal = fetchOpts.signal || (typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined);
  const res = await fetch(path, {
    credentials: 'same-origin',
    signal,
    headers: { 'Content-Type': 'application/json', ...(fetchOpts.headers || {}) },
    ...fetchOpts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

export function createThemeController($, haptic) {
  function getEffectiveTheme() {
    return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
  }

  function themeLabel(theme) {
    return theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme';
  }

  function syncThemeChrome() {
    const theme = getEffectiveTheme();
    const btn = $('theme-btn');
    btn.setAttribute('aria-label', themeLabel(theme));
    btn.title = themeLabel(theme);
    const drawerToggle = $('drawer-theme-toggle');
    if (drawerToggle) drawerToggle.checked = theme === 'dark';
    const drawerSub = $('drawer-theme-sub');
    if (drawerSub) drawerSub.textContent = theme === 'dark' ? 'Dark' : 'Light';
    const meta = $('meta-theme-color');
    if (meta) meta.setAttribute('content', theme === 'dark' ? '#14131A' : '#FAF8F5');
  }

  function applySavedTheme() {
    let saved = null;
    try { saved = localStorage.getItem('deskdeck_theme'); } catch {}
    document.documentElement.dataset.theme = saved === 'light' ? 'light' : 'dark';
    syncThemeChrome();
  }

  function toggleTheme(originEl) {
    const next = getEffectiveTheme() === 'dark' ? 'light' : 'dark';
    haptic(10);
    runThemeReveal(
      originEl instanceof Element ? originEl : $('theme-btn'),
      (deferMeta) => {
        document.documentElement.dataset.theme = next;
        try { localStorage.setItem('deskdeck_theme', next); } catch {}
        const btn = $('theme-btn');
        btn.setAttribute('aria-label', themeLabel(next));
        btn.title = themeLabel(next);
        if (!deferMeta) syncThemeChrome();
      },
      syncThemeChrome
    );
  }

  return { applySavedTheme, toggleTheme };
}
