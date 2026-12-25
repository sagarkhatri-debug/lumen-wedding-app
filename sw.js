const CACHE_NAME = 'lumen-music-shell-v88';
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

async function cacheFreshUrl(cache, url) {
  const resp = await fetch(new Request(url, { cache: 'reload', redirect: 'follow' }));
  if (resp && resp.status === 200 && resp.type === 'basic') {
    await cache.put(url, resp.clone());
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

// Network-first with a 3.5s cache fallback for HTML, routes, updater, and manifest.
// Never cache version.json or cross-origin audio/API requests (Supabase / Backblaze B2).
self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const reqUrl = new URL(event.request.url);
  if (reqUrl.origin !== self.location.origin) return;

  const p = reqUrl.pathname;
  if (p.endsWith('/version.json')) {
    event.respondWith(fetch(new Request(event.request.url, { cache: 'no-store' })));
    return;
  }

  const isFreshRequest = event.request.mode === 'navigate' ||
    p === '/' ||
    p === '/player' ||
    p.endsWith('/') ||
    p.endsWith('.html') ||
    p.endsWith('/update-overlay.js') ||
    p.endsWith('.webmanifest');

  if (isFreshRequest) {
    // Explicit force-update reload (?_u=...) must ALWAYS hit fresh network, never stale cache!
    if (reqUrl.searchParams.has('_u')) {
      event.respondWith(
        fetch(new Request(event.request.url, { cache: 'no-store', redirect: 'follow' })).then((resp) => {
          if (resp && resp.status === 200 && resp.type === 'basic') {
            const clone = resp.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(reqUrl.pathname, clone)).catch(() => {});
          }
          return resp;
        }).catch(() => caches.match(event.request, { ignoreSearch: true }).then((c) => c || caches.match('./player') || caches.match('./')))
      );
      return;
    }

    event.respondWith(
      new Promise((resolve) => {
        let settled = false;
        const finish = (resp) => {
          if (settled) return;
          settled = true;
          resolve(resp);
        };

        const timer = setTimeout(() => {
          caches.match(event.request, { ignoreSearch: true }).then((cached) => {
            if (cached) finish(cached);
          });
        }, 6500);

        fetch(new Request(event.request.url, { cache: 'no-store', redirect: 'follow' })).then((resp) => {
          clearTimeout(timer);
          if (resp && resp.status === 200 && resp.type === 'basic') {
            const clone = resp.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone)).catch(() => {});
          }
          finish(resp);
        }).catch(() => {
          clearTimeout(timer);
          caches.match(event.request, { ignoreSearch: true }).then((c) =>
            finish(c || caches.match('./player') || caches.match('./'))
          );
        });
      })
    );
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
