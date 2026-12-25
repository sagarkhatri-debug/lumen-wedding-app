const CACHE_NAME = 'lumen-music-shell-v89';
const CRITICAL_ASSETS = [
  './',
  './player',
  './update-overlay.js',
  './manifest.webmanifest'
];
const STATIC_ASSETS = [
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png',
  './icons/cover-1.jpg',
  './icons/cover-2.jpg',
  './icons/cover-3.jpg',
  './icons/cover-4.jpg',
  './icons/sagar-profile.jpg',
  './icons/icon-192.svg',
  './icons/icon-512.svg',
  './vendor/lame.min.js'
];

// Strip the redirected flag so Chrome & Samsung Internet never throw ERR_FAILED on navigate
async function stripRedirect(resp) {
  if (!resp || !resp.redirected) return resp;
  const buf = await resp.arrayBuffer();
  return new Response(buf, {
    status: resp.status,
    statusText: resp.statusText,
    headers: new Headers(resp.headers)
  });
}

async function cacheFreshUrl(cache, url) {
  const resp = await fetch(url, { cache: 'reload', redirect: 'follow' });
  if (resp && resp.status === 200 && resp.type === 'basic') {
    const clean = await stripRedirect(resp);
    await cache.put(url, clean.clone());
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await Promise.allSettled(CRITICAL_ASSETS.map((url) => cacheFreshUrl(cache, url)));
    await Promise.allSettled(STATIC_ASSETS.map((url) => cache.add(url)));
  })());
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  if (!event.data) return;
  if (event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  } else if (event.data.type === 'PRUNE_OLD_CACHES') {
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).catch(() => {});
  } else if (event.data.type === 'CLEAR_ALL_CACHES') {
    caches.keys().then((keys) =>
      Promise.all(keys.map((k) => caches.delete(k)))
    ).catch(() => {});
  }
});

// Safe network-first Service Worker for Chrome, Samsung Internet & TWA APK.
// 1) Never intercepts version.json or ?_u= force-update navigations (browser fetches natively).
// 2) Strips redirected flag from cached/fetched responses to prevent Samsung Internet ERR_FAILED.
// 3) Never caches cross-origin audio/API requests (Supabase / Backblaze B2).
self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const reqUrl = new URL(event.request.url);
  if (reqUrl.origin !== self.location.origin) return;

  const p = reqUrl.pathname;
  if (p.endsWith('/version.json')) return;
  if (event.request.mode === 'navigate' && reqUrl.searchParams.has('_u')) return;

  const isFreshRequest = event.request.mode === 'navigate' ||
    p === '/' ||
    p === '/player' ||
    p.endsWith('/') ||
    p.endsWith('.html') ||
    p.endsWith('/update-overlay.js') ||
    p.endsWith('.webmanifest');

  if (isFreshRequest) {
    event.respondWith((async () => {
      try {
        const netResp = await fetch(event.request.url, { cache: 'no-store', redirect: 'follow' });
        if (netResp && netResp.status === 200) {
          const clean = await stripRedirect(netResp);
          const clone = clean.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(reqUrl.pathname, clone)).catch(() => {});
          return clean;
        }
        return await stripRedirect(netResp);
      } catch {
        const cached = await caches.match(reqUrl.pathname, { ignoreSearch: true })
          || await caches.match(event.request, { ignoreSearch: true })
          || await caches.match('./player')
          || await caches.match('./');
        if (cached) return await stripRedirect(cached);
        return new Response('Offline — please check internet and refresh.', {
          status: 503,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' }
        });
      }
    })());
    return;
  }

  event.respondWith(
    caches.match(event.request).then((cached) => {
      if (cached) return cached;
      return fetch(event.request).then((resp) => {
        if (resp && resp.status === 200 && resp.type === 'basic') {
          const clone = resp.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone)).catch(() => {});
        }
        return resp;
      }).catch(() => caches.match('./'));
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientsArr) => {
      for (const client of clientsArr) {
        if ('focus' in client) return client.focus();
      }
      if (self.clients.openWindow) return self.clients.openWindow('./player');
    })
  );
});
