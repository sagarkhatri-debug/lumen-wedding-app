const CACHE_NAME = 'lumen-music-shell-v97';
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

// =========================================================================
// BACKGROUND OFFLINE DOWNLOAD ENGINE (runs in SW thread when app minimized / screen locked)
// =========================================================================
let bgRunning = false;
let bgCancel = false;
let bgLastBeatAt = 0;
let bgTotalCount = 0;
let bgDoneCount = 0;

function openMainMusicDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('LumenMusicDB', 1);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains('userTracks')) d.createObjectStore('userTracks', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('playlists')) d.createObjectStore('playlists', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('appState')) d.createObjectStore('appState', { keyPath: 'key' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function bgDbGetTrackExists(db, id) {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction('userTracks', 'readonly');
      const req = tx.objectStore('userTracks').getKey(id);
      req.onsuccess = () => resolve(req.result !== undefined && req.result !== null);
      req.onerror = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

function bgDbPutTrack(db, record) {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction('userTracks', 'readwrite');
      tx.objectStore('userTracks').put(record);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

function openQueueDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('lumen_bg_queue_v1', 1);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains('queue')) d.createObjectStore('queue');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function saveBgQueue(items) {
  try {
    const qdb = await openQueueDB();
    await new Promise((resolve) => {
      const tx = qdb.transaction('queue', 'readwrite');
      tx.objectStore('queue').put(items, 'pending');
      tx.oncomplete = () => { try { qdb.close(); } catch {} resolve(); };
      tx.onerror = () => { try { qdb.close(); } catch {} resolve(); };
    });
  } catch {}
}

async function loadBgQueue() {
  try {
    const qdb = await openQueueDB();
    return await new Promise((resolve) => {
      const tx = qdb.transaction('queue', 'readonly');
      const r = tx.objectStore('queue').get('pending');
      r.onsuccess = () => { try { qdb.close(); } catch {} resolve(Array.isArray(r.result) ? r.result : []); };
      r.onerror = () => { try { qdb.close(); } catch {} resolve([]); };
    });
  } catch {
    return [];
  }
}

async function postToClients(msg) {
  try {
    const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of list) {
      try { c.postMessage(msg); } catch {}
    }
  } catch {}
}

function formatSwEta(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return '';
  if (sec < 60) return `${Math.max(1, Math.round(sec))}s left`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return s > 0 ? `${m}m ${s}s left` : `${m}m left`;
}

function makeProgressBar(pct) {
  const clamped = Math.max(0, Math.min(100, Math.round(pct || 0)));
  const totalBlocks = 12;
  const filled = Math.round((clamped / 100) * totalBlocks);
  return '█'.repeat(filled) + '░'.repeat(totalBlocks - filled) + ` ${clamped}%`;
}

async function showSwBgNotif(title, body, final = false) {
  try {
    if (!self.registration || !self.registration.showNotification) return;
    if (typeof Notification !== 'undefined' && Notification.permission !== 'granted') return;
    await self.registration.showNotification(title, {
      body,
      tag: 'lumen-offline-sync',
      icon: './icons/icon-192.png',
      badge: './icons/icon-192.png',
      silent: !final,
      renotify: false,
      ongoing: !final
    });
  } catch {}
}

async function runBgDownloadBatch(rawTracks) {
  if (bgRunning) return;
  const tracks = (Array.isArray(rawTracks) ? rawTracks : [])
    .filter((t) => t && t.id && t.signedUrl && /^https?:\/\//i.test(t.signedUrl))
    .sort((a, b) => (Number(a.size) || 2 * 1024 * 1024) - (Number(b.size) || 2 * 1024 * 1024));
  if (tracks.length === 0) return;

  bgRunning = true;
  bgCancel = false;
  bgLastBeatAt = Date.now();
  bgTotalCount = 0;
  bgDoneCount = 0;
  let musicDb = null;
  try {
    musicDb = await openMainMusicDB();
    // Skip songs already saved in IndexedDB
    const pending = [];
    for (const t of tracks) {
      if (!(await bgDbGetTrackExists(musicDb, t.id))) pending.push(t);
    }
    if (pending.length === 0) {
      await saveBgQueue([]);
      await postToClients({ type: 'BG_DL_DONE', saved: 0, failed: 0, total: 0 });
      return;
    }

    await saveBgQueue(pending);
    const total = pending.length;
    bgTotalCount = total;
    let remainingBytes = pending.reduce((sum, t) => sum + Math.max(0, Number(t.size) || 2 * 1024 * 1024), 0);
    let done = 0;
    let saved = 0;
    let failed = 0;
    let downloadedBytes = 0;
    let nextIdx = 0;
    let lastNotifAt = 0;
    const startedAt = Date.now();
    const completedIds = new Set();
    const expiredIds = new Set();
    const concurrency = 4;

    await showSwBgNotif(
      `LUMEN MUSIC — Saving Offline (0/${total})`,
      `${makeProgressBar(0)}\n${pending[0].title} • ${total} left • ${(remainingBytes / (1024 * 1024)).toFixed(1)} MB`
    );

    const downloadOne = async (tr) => {
      if (bgCancel) return;
      const est = Math.max(0, Number(tr.size) || 2 * 1024 * 1024);
      let ok = false;
      for (let attempt = 0; attempt < 3 && !bgCancel; attempt++) {
        const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer = ac ? setTimeout(() => ac.abort(), 25000) : null;
        try {
          const resp = await fetch(tr.signedUrl, ac ? { signal: ac.signal } : undefined);
          if (resp.status === 400 || resp.status === 401 || resp.status === 403) {
            expiredIds.add(tr.id);
            break;
          }
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          const blob = await resp.blob();
          if (!blob || blob.size <= 0) throw new Error('Empty audio');
          const rec = {
            id: tr.id,
            title: tr.title || 'Untitled Track',
            artist: tr.artist || 'Unknown Artist',
            album: tr.album || 'Shared Library',
            genre: tr.genre || 'Shared Audio',
            duration: Number(tr.duration) || 0,
            size: blob.size || tr.size || 0,
            mimeType: blob.type || tr.mimeType || 'audio/mpeg',
            coverDataUrl: tr.cover || '',
            audioBlob: blob,
            addedAt: Number(tr.addedAt) || Date.now(),
            uploadedBy: tr.uploadedBy || '',
            uploadSource: tr.uploadSource || '',
            cloudPath: tr.cloudPath || '',
            metadataPath: tr.metadataPath || null
          };
          const wrote = await bgDbPutTrack(musicDb, rec);
          if (!wrote) throw new Error('IndexedDB full');
          downloadedBytes += blob.size;
          saved++;
          completedIds.add(tr.id);
          ok = true;
          break;
        } catch {
          if (attempt < 2) await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
        } finally {
          if (timer) clearTimeout(timer);
        }
      }
      if (!ok) failed++;
      remainingBytes = Math.max(0, remainingBytes - est);
      done++;
      bgDoneCount = done;
      bgLastBeatAt = Date.now();

      const elapsedSec = Math.max(0.5, (Date.now() - startedAt) / 1000);
      const speedBps = downloadedBytes > 0 ? downloadedBytes / elapsedSec : 0;
      const etaText = speedBps > 1000 ? formatSwEta(remainingBytes / speedBps) : '';
      const remCount = Math.max(0, total - done);
      const nowMs = Date.now();
      if (done === total || (nowMs - lastNotifAt) >= 900) {
        lastNotifAt = nowMs;
        const pct = total > 0 ? Math.round((done / total) * 100) : 0;
        const leftMb = (remainingBytes / (1024 * 1024)).toFixed(1);
        await showSwBgNotif(
          `LUMEN MUSIC — Saving Offline (${done}/${total})`,
          `${makeProgressBar(pct)}\n${tr.title} • ${remCount} left • ${leftMb} MB${etaText ? ` • ${etaText}` : ''}`
        );
        // Periodically checkpoint remaining queue in case Android kills SW in deep Doze
        if (remCount > 0) {
          saveBgQueue(pending.filter((item) => !completedIds.has(item.id))).catch(() => {});
        }
      }
      await postToClients({
        type: 'BG_DL_PROGRESS',
        trackId: ok ? tr.id : '',
        done,
        total,
        saved,
        failed,
        remainingCount: remCount,
        remainingBytes,
        title: tr.title,
        etaText
      });
    };

    const workers = Array.from({ length: Math.min(concurrency, total) }, async () => {
      while (nextIdx < total && !bgCancel) {
        const idx = nextIdx++;
        if (pending[idx]) await downloadOne(pending[idx]);
      }
    });
    await Promise.all(workers);

    const leftover = pending.filter((item) => !completedIds.has(item.id));
    await saveBgQueue(leftover);
    if (leftover.length > 0 && expiredIds.size > 0) {
      await showSwBgNotif(
        'LUMEN MUSIC — Refreshing Links...',
        `${saved} saved so far • Reopen app briefly to refresh ${leftover.length} expired download link${leftover.length === 1 ? '' : 's'}.`,
        true
      );
      await postToClients({
        type: 'BG_DL_NEED_RESIGN',
        trackIds: leftover.map((x) => x.id),
        saved,
        failed,
        total
      });
    } else {
      if (saved > 0) {
        const finTitle = leftover.length === 0 ? 'LUMEN MUSIC — All Songs Saved!' : 'LUMEN MUSIC — Offline Sync Paused';
        const finBody = leftover.length === 0
          ? `${makeProgressBar(100)}\n${saved} song${saved === 1 ? '' : 's'} ready for offline playback.`
          : `${makeProgressBar(Math.round((done / Math.max(1, total)) * 100))}\n${saved} saved • ${leftover.length} remaining (resumes when unlocked).`;
        await showSwBgNotif(finTitle, finBody, true);
      }
      await postToClients({ type: 'BG_DL_DONE', saved, failed, total, remainingCount: leftover.length });
    }
  } finally {
    if (musicDb) { try { musicDb.close(); } catch {} }
    bgRunning = false;
    bgTotalCount = 0;
    bgDoneCount = 0;
  }
}

self.addEventListener('message', (event) => {
  if (!event.data) return;
  const type = event.data.type;
  if (type === 'SKIP_WAITING') {
    self.skipWaiting();
  } else if (type === 'PRUNE_OLD_CACHES') {
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).catch(() => {});
  } else if (type === 'CLEAR_ALL_CACHES') {
    caches.keys().then((keys) =>
      Promise.all(keys.map((k) => caches.delete(k)))
    ).catch(() => {});
  } else if (type === 'START_BG_DOWNLOAD') {
    event.waitUntil(runBgDownloadBatch(event.data.tracks));
  } else if (type === 'RESUME_BG_DOWNLOAD') {
    if (!bgRunning) {
      event.waitUntil(loadBgQueue().then((q) => { if (q.length > 0) return runBgDownloadBatch(q); }));
    }
  } else if (type === 'STOP_BG_DOWNLOAD') {
    bgCancel = true;
  } else if (type === 'GET_BG_STATUS') {
    const payload = { type: 'BG_DL_STATUS', running: bgRunning, lastBeatAt: bgLastBeatAt, done: bgDoneCount, total: bgTotalCount };
    if (event.source && typeof event.source.postMessage === 'function') {
      try { event.source.postMessage(payload); } catch {}
    } else {
      event.waitUntil(postToClients(payload));
    }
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
