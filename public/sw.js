// DeskDeck shell-only service worker: caches static UI assets and an offline page.
// Never caches /api/*, /login, or /deskdeck-ca.crt.
const CACHE_NAME = 'deskdeck-shell-v7';
// A sleeping PC drops packets silently, so a page load would hang without this.
const NAVIGATE_TIMEOUT_MS = 8000;
const SHELL_ASSETS = [
  '/offline.html',
  '/offline.js',
  '/reconnect.js',
  '/theme-init.js',
  '/manifest.json',
  '/icon-192.png',
  '/GoogleSansFlex.woff2',
  '/GoogleSansCode.woff2',
  '/tokens.css',
  '/styles.css',
  '/deck.css',
  '/sheets.css',
  '/launcher.css',
  '/motion.css',
  '/onboarding.css',
  '/home-modes.css',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

async function fetchPage(req) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), NAVIGATE_TIMEOUT_MS);
  try {
    return await fetch(req, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname === '/deskdeck-ca.crt' || url.pathname.startsWith('/__deskdeck')) {
    return;
  }

  if (req.mode === 'navigate') {
    event.respondWith(
      fetchPage(req).catch(() => caches.match('/offline.html'))
    );
    return;
  }

  if (SHELL_ASSETS.includes(url.pathname)) {
    event.respondWith(
      fetch(req).catch(() => caches.match(req))
    );
  }
});
