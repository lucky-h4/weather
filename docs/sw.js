// App-shell service worker. Weather data itself is cached by the app in localStorage.
const CACHE = 'iomw-v23';
const SHELL = ['./', 'index.html', 'styles.css', 'astro.js', 'app.js', 'manifest.webmanifest',
  'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png'];

// GitHub Pages lets browsers reuse each file for 10 minutes. Left alone, a phone opening the app just
// after a push can pair the new page with an old app.js, so every fetch here checks with the server:
// 'reload' skips the browser's copy, 'no-cache' reuses it only if the server says it hasn't changed.
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE)
    .then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    const old = (await caches.keys()).filter((k) => k !== CACHE);
    await Promise.all(old.map((k) => caches.delete(k)));
    await self.clients.claim();
    if (!old.length) return;   // first install, not an update
    // The open page was loaded by the previous version, so load it once more with the new files.
    // Not awaited: the reload's own requests wait for this event to finish. The #hash is dropped
    // because navigating to the same address with one only scrolls.
    for (const c of await self.clients.matchAll({ type: 'window' })) c.navigate(c.url.split('#')[0]).catch(() => {});
  })());
});

// Network-first for our own files (so updates show straight away), cache as fallback offline.
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  e.respondWith(
    fetch(e.request, { cache: 'no-cache' })
      .then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
        return res;
      })
      .catch(async () => {   // offline: this version's own files only, never a mix
        const c = await caches.open(CACHE);
        return (await c.match(e.request, { ignoreSearch: true })) || c.match('index.html');
      }),
  );
});
