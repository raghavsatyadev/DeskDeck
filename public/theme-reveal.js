const REVEAL_MS = 1000;
const REVEAL_FEATHER = 36;
const GROW_TO = 0.10;
const EASE_BACK = 0.02;
const GROW_END = 0.30;
const BACK_END = 0.55;

function buildRevealEase(n = 96) {
  const out = (u) => Math.sin((u * Math.PI) / 2);
  const io = (u) => (1 - Math.cos(u * Math.PI)) / 2;
  const pts = [];
  for (let i = 0; i <= n; i++) {
    const p = i / n;
    const v = p < GROW_END
      ? GROW_TO * out(p / GROW_END)
      : p < BACK_END
        ? GROW_TO - EASE_BACK * io((p - GROW_END) / (BACK_END - GROW_END))
        : (GROW_TO - EASE_BACK) + (1 - GROW_TO + EASE_BACK) * io((p - BACK_END) / (1 - BACK_END));
    pts.push((i === n ? 1 : v).toFixed(4));
  }
  return `linear(${pts.join(',')})`;
}

const REVEAL_EASE = buildRevealEase();
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
let activeVt = null;
let fallbackTimer = 0;
let switchSeq = 0;

export function runThemeReveal(originEl, applyTheme, syncMeta) {
  const root = document.documentElement;
  const seq = ++switchSeq;
  const isStale = () => seq !== switchSeq;
  clearTimeout(fallbackTimer);

  if (activeVt) {
    try { activeVt.skipTransition(); } catch {}
    activeVt = null;
  }

  if (!document.startViewTransition || reducedMotion.matches) {
    root.classList.remove('theme-switching');
    applyTheme(false);
    return;
  }

  const rect = originEl?.getBoundingClientRect?.();
  const x = rect ? rect.left + rect.width / 2 : window.innerWidth / 2;
  const y = rect ? rect.top + rect.height / 2 : 24;
  const viewH = Math.max(window.innerHeight, root.clientHeight);
  const viewW = Math.max(window.innerWidth, root.clientWidth);
  const radius = Math.ceil(Math.hypot(Math.max(x, viewW - x), Math.max(y, viewH - y)));
  const cx = Math.round(x);
  const cy = Math.round(y);

  let st = document.getElementById('vt-origin');
  if (!st) {
    st = document.createElement('style');
    st.id = 'vt-origin';
    document.head.appendChild(st);
  }

  const end = radius + REVEAL_FEATHER;
  const grad = `radial-gradient(circle at ${cx}px ${cy}px,#000 calc(var(--vt-r) - ${REVEAL_FEATHER}px),transparent var(--vt-r))`;
  st.textContent = `@keyframes theme-reveal{from{--vt-r:0px}to{--vt-r:${end}px}}::view-transition-new(root){--vt-r:0px;-webkit-mask-image:${grad};mask-image:${grad};animation:theme-reveal ${REVEAL_MS}ms ${REVEAL_EASE} both}`;
  root.classList.add('theme-switching');

  const endSwitch = () => {
    activeVt = null;
    clearTimeout(fallbackTimer);
    root.classList.remove('theme-switching');
    const styleEl = document.getElementById('vt-origin');
    if (styleEl) styleEl.remove();
    syncMeta();
  };

  let applied = false;
  const apply = () => {
    if (applied || isStale()) return;
    applied = true;
    clearTimeout(fallbackTimer);
    applyTheme(true);
  };

  const vt = document.startViewTransition(apply);
  activeVt = vt;
  fallbackTimer = setTimeout(() => {
    if (!applied && activeVt === vt) {
      apply();
      endSwitch();
    }
  }, REVEAL_MS + 400);

  vt.finished.catch(() => {}).then(() => {
    if (activeVt === vt) endSwitch();
  });
}