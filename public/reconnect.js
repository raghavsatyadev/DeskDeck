// Reconnecting after the PC sleeps: a request sent while it was away can hang on a dead
// connection for seconds, so a manual retry must replace it instead of waiting for it.

/** One request at a time; a newer run() aborts the older one, which then reports `stale`. */
export function createLatestRequest(api) {
  let current = null;
  return {
    get busy() { return current !== null; },
    async run(path, timeoutMs) {
      current?.abort();
      const controller = new AbortController();
      current = controller;
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
      try {
        const data = await api(path, { signal: controller.signal });
        return { data, stale: current !== controller };
      } catch (err) {
        const error = timedOut ? new Error('no answer') : err;
        return { error, stale: current !== controller };
      } finally {
        clearTimeout(timer);
        if (current === controller) current = null;
      }
    },
  };
}

const PROBE_BURST = 6; // browsers keep at most 6 HTTP/1.1 sockets per host
const PROBE_ROUND_MS = 1500;
const TAP_ROUNDS = 6;
const AUTO_ROUNDS = 2; // short, so the "not reachable" banner is not held back

/**
 * After the PC slept, the browser may still queue requests on dead sockets. Each round sends a
 * burst of tiny requests and cancels the silent ones, which makes the browser drop those sockets
 * and open new ones. Resolves true as soon as the PC answers, false after `rounds` or an abort.
 */
export async function wakeConnection({ rounds = 6, signal } = {}) {
  for (let round = 0; round < rounds && !signal?.aborted; round += 1) {
    const controller = new AbortController();
    const stop = () => controller.abort();
    signal?.addEventListener('abort', stop, { once: true });
    const started = performance.now();
    const timer = setTimeout(stop, PROBE_ROUND_MS);
    const probe = () => fetch('/api/auth/status', { cache: 'no-store', signal: controller.signal })
      .then((res) => { if (!res.ok) throw new Error(`status ${res.status}`); });
    const answered = await Promise.any(Array.from({ length: PROBE_BURST }, probe)).then(() => true, () => false);
    clearTimeout(timer);
    controller.abort();
    signal?.removeEventListener('abort', stop);
    if (answered) return !signal?.aborted;
    // A refused connection fails at once: wait out the round instead of hammering.
    const left = PROBE_ROUND_MS - (performance.now() - started);
    if (left > 0 && round < rounds - 1) await new Promise((resolve) => { setTimeout(resolve, left); });
  }
  return false;
}

export function bindReconnect({ $, state, haptic, refreshApps, schedulePoll, bootstrapStatus }) {
  const IDLE_TEXT = 'Showing last known status. Retrying automatically…';
  let lastTap = 0;
  let waking = null;

  async function reconnect(rounds) {
    const firstLoad = !$('unreachable-view').hidden;
    if (!firstLoad && (!state.authenticated || state.reordering)) return;
    waking?.abort();
    const controller = new AbortController();
    waking = controller;
    const retryBtn = $('unreachable-retry-btn');
    if (firstLoad && retryBtn) { retryBtn.setAttribute('aria-busy', 'true'); retryBtn.textContent = 'Trying…'; }
    await wakeConnection({ rounds, signal: controller.signal });
    if (waking !== controller) return;
    waking = null;
    if (firstLoad) { await bootstrapStatus(true); return; }
    await refreshApps({ fresh: true });
    schedulePoll();
  }

  $('unreachable-retry-btn')?.addEventListener('click', () => { haptic(10); reconnect(TAP_ROUNDS); });

  $('offline-retry-btn')?.addEventListener('click', async (event) => {
    const btn = event.currentTarget;
    const sub = $('offline-banner-sub');
    haptic(10);
    const tap = ++lastTap;
    btn.setAttribute('aria-busy', 'true');
    btn.textContent = 'Trying…';
    state.pollFailCount = 0;
    try {
      await reconnect(TAP_ROUNDS);
    } finally {
      // A second tap restarts the attempt, so only the newest tap resets the button.
      if (tap === lastTap) {
        btn.removeAttribute('aria-busy');
        btn.textContent = 'Retry';
        sub.textContent = state.pcReachable ? IDLE_TEXT : 'Still no answer from your PC. Retrying automatically…';
      }
    }
  });

  window.addEventListener('online', () => reconnect(AUTO_ROUNDS));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') reconnect(AUTO_ROUNDS);
  });
}
