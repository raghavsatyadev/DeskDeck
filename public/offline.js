// Cached page shown when the PC did not answer. Checks first, then loads the app, so a
// sleeping PC never leaves the phone on a hanging page load.
import { wakeConnection } from '/reconnect.js';

const btn = document.getElementById('retry-btn');
const statusEl = document.getElementById('retry-status');
let current = null;

async function check(manual) {
  if (current && !manual) return;
  current?.abort();
  const controller = new AbortController();
  current = controller;
  if (manual) { btn.setAttribute('aria-busy', 'true'); btn.textContent = 'Trying…'; }
  const answered = await wakeConnection({ rounds: manual ? 6 : 1, signal: controller.signal });
  if (current !== controller) return;
  if (answered) { location.reload(); return; }
  current = null;
  btn.removeAttribute('aria-busy');
  btn.textContent = 'Retry';
  if (manual) statusEl.textContent = 'Still no answer. Wake your PC and check this phone is on the same Wi-Fi. Trying again automatically…';
}

btn.addEventListener('click', () => check(true));
window.addEventListener('online', () => check(true));
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') check(true);
});
setInterval(() => { if (document.visibilityState === 'visible') check(false); }, 6000);
