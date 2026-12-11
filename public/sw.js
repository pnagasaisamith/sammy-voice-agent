// Sammy service worker — app-shell caching only.
//
// Rule Zero applies here too: this must never let Sammy claim to know
// something it doesn't. That means /api/* is NEVER intercepted — every live
// answer (weather, schedule, chat, guardian nudges, anything real-time)
// always goes straight to the network. Caching an API response and replaying
// it later would be exactly the "stale answer disguised as a real one"
// failure class this whole codebase has spent real effort hunting down
// elsewhere (see core/ai.js's brain-fallback fix). What this DOES cache is
// the static shell (HTML/CSS/JS/icons) so the installed app opens instantly
// instead of blanking on a slow connection — the shell is trusted, static
// code, not live data.

const CACHE_VERSION = 'sammy-shell-v1';
const SHELL_FILES = [
  '/',
  '/index.html',
  '/app.css',
  '/app.js',
  '/config.js',
  '/manifest.json',
  '/icon.svg',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_VERSION).then((cache) => cache.addAll(SHELL_FILES)).catch(() => {
      // A single missing/renamed shell file must never block install — the
      // worker still activates, it just won't have that one file cached.
    })
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_VERSION).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // Never touch API calls, SSE streams, or anything cross-origin — network
  // only, full stop. This is the one rule this whole file exists to enforce.
  if (url.pathname.startsWith('/api/') || url.origin !== self.location.origin) return;

  if (event.request.method !== 'GET') return;

  // Shell files: cache-first for instant load, but always revalidate in the
  // background so a real code update (a new deploy) doesn't get stuck behind
  // a stale cached copy forever.
  event.respondWith(
    caches.match(event.request).then((cached) => {
      const network = fetch(event.request)
        .then((res) => {
          if (res && res.ok) caches.open(CACHE_VERSION).then((cache) => cache.put(event.request, res.clone()));
          return res;
        })
        .catch(() => null);
      return cached || network || fetch(event.request);
    })
  );
});
