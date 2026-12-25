const CACHE_NAME = 'lumen-music-shell-v85';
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
    // Always bypass HTTP cache for critical app shell files so every phone gets the latest update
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

function storeSharedPayload(payload) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('lumen_share_inbox_v1', 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('pending')) {
        db.createObjectStore('pending');
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction('pending', 'readwrite');
      tx.objectStore('pending').put(payload, 'latest');
      tx.oncomplete = () => { try { db.close(); } catch {} resolve(); };
      tx.onerror = () => { try { db.close(); } catch {} reject(tx.error); };
    };
    req.onerror = () => reject(req.error);
  });
}

// Network-first (no-store) with 3.5s fallback to cache for HTML, routes (/ & /player),
// update-overlay.js, and manifest so every phone & installed PWA always receives updates immediately.
// Also intercepts Android Web Share Target POST (/player?share-target=1) from VidMate, Snaptube, etc.
// Never cache cross-origin audio/API requests (e.g., Supabase Storage / Backblaze B2).
self.addEventListener('fetch', (event) => {
  const reqUrl = new URL(event.request.url);
  if (reqUrl.origin === self.location.origin && event.request.method === 'POST' && reqUrl.searchParams.has('share-target')) {
    event.respondWith((async () => {
      try {
        const formData = await event.request.formData();
        const files = formData.getAll('media').filter((f) => f && typeof f.size === 'number' && f.size > 0).slice(0, 25);
        const title = String(formData.get('title') || '').trim();
        const text = String(formData.get('text') || '').trim();
        const url = String(formData.get('url') || '').trim();
        await storeSharedPayload({ files, title, text, url, receivedAt: Date.now() });
      } catch (err) {
        console.warn('Share target save failed:', err);
      }
      return Response.redirect('./player?shared=1', 303);
    })());
    return;
  }

  if (event.request.method !== 'GET') return;
  if (reqUrl.origin !== self.location.origin) return;

  const p = reqUrl.pathname;
  // Never cache version.json in SW — always hit network so every phone detects updates immediately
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
        }, 3500);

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
