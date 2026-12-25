const CACHE_NAME = 'lumen-music-shell-v99';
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

const DL_NOTIF_TAG = 'lumen-bg-dl-agent';
const ADMIN_NOTIF_TAG = 'lumen-admin-upload';
const SYNC_TAG = 'lumen-bg-push-agent';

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
  const clean = await stripRedirect(resp);
  if (clean && clean.status === 200) {
    await cache.put(url, clean);
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await Promise.allSettled(CRITICAL_ASSETS.map((u) => cacheFreshUrl(cache, u)));
    Promise.allSettled(STATIC_ASSETS.map((u) => cacheFreshUrl(cache, u))).catch(() => {});
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)));
    await self.clients.claim();
    try {
      const q = await loadBgQueue();
      if (q.length > 0) await scheduleBgPushSync();
    } catch {}
  })());
});

// =========================================================================
// BACKGROUND DOWNLOAD PUSH AGENT (OS BackgroundFetch + SW Sync + Notifications)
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

async function bgQGet(key, fallbackVal = null) {
  try {
    const qdb = await openQueueDB();
    return await new Promise((resolve) => {
      const tx = qdb.transaction('queue', 'readonly');
      const r = tx.objectStore('queue').get(key);
      r.onsuccess = () => { try { qdb.close(); } catch {} resolve(r.result !== undefined ? r.result : fallbackVal); };
      r.onerror = () => { try { qdb.close(); } catch {} resolve(fallbackVal); };
    });
  } catch {
    return fallbackVal;
  }
}

async function bgQPut(key, val) {
  try {
    const qdb = await openQueueDB();
    await new Promise((resolve) => {
      const tx = qdb.transaction('queue', 'readwrite');
      tx.objectStore('queue').put(val, key);
      tx.oncomplete = () => { try { qdb.close(); } catch {} resolve(); };
      tx.onerror = () => { try { qdb.close(); } catch {} resolve(); };
    });
  } catch {}
}

async function bgQDelete(key) {
  try {
    const qdb = await openQueueDB();
    await new Promise((resolve) => {
      const tx = qdb.transaction('queue', 'readwrite');
      tx.objectStore('queue').delete(key);
      tx.oncomplete = () => { try { qdb.close(); } catch {} resolve(); };
      tx.onerror = () => { try { qdb.close(); } catch {} resolve(); };
    });
  } catch {}
}

async function saveBgQueue(items) {
  await bgQPut('pending', Array.isArray(items) ? items : []);
}

async function loadBgQueue() {
  const res = await bgQGet('pending', []);
  return Array.isArray(res) ? res : [];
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

async function hasActiveNativeBgFetch() {
  try {
    if (!self.registration || !self.registration.backgroundFetch) return false;
    const ids = await self.registration.backgroundFetch.getIds();
    return Array.isArray(ids) && ids.some((id) => id.indexOf('lumen-bg-fetch-') === 0);
  } catch {
    return false;
  }
}

// Unified Notification Controller (owned exclusively by SW Agent)
async function showAgentDlNotif(title, body, opts = {}) {
  try {
    if (!self.registration || !self.registration.showNotification) return;
    if (typeof Notification !== 'undefined' && Notification.permission !== 'granted') return;
    if (!opts.force && (await hasActiveNativeBgFetch())) return; // OS BackgroundFetch renders its own native bar

    const final = Boolean(opts.final);
    const withActions = opts.withActions !== false;
    const payload = {
      body,
      tag: DL_NOTIF_TAG,
      icon: './icons/icon-192.png',
      badge: './icons/icon-192.png',
      silent: !final,
      renotify: Boolean(opts.renotify),
      requireInteraction: Boolean(opts.requireInteraction),
      data: { kind: 'bg-dl', ts: Date.now() }
    };
    if (withActions && !final) {
      payload.actions = [
        { action: 'push-now', title: 'Push Now' },
        { action: 'open-app', title: 'Open Player' }
      ];
    }
    try {
      await self.registration.showNotification(title, payload);
    } catch {
      delete payload.actions;
      await self.registration.showNotification(title, payload);
    }
  } catch {}
}

async function showAdminAlertNotif(title, body) {
  try {
    if (!self.registration || !self.registration.showNotification) return;
    if (typeof Notification !== 'undefined' && Notification.permission !== 'granted') return;
    await self.registration.showNotification(title, {
      body,
      tag: ADMIN_NOTIF_TAG,
      icon: './icons/icon-192.png',
      badge: './icons/icon-192.png',
      renotify: true,
      silent: false,
      data: { kind: 'admin-upload' }
    });
  } catch {}
}

async function closeAgentDownloadNotifs() {
  try {
    if (!self.registration || !self.registration.getNotifications) return;
    const list = await self.registration.getNotifications({ tag: DL_NOTIF_TAG });
    for (const n of list) n.close();
  } catch {}
}

async function scheduleBgPushSync() {
  try {
    if (self.registration && self.registration.sync) {
      await self.registration.sync.register(SYNC_TAG);
    }
  } catch {}
}

async function bumpAgentStats(engine, statusText) {
  try {
    const prev = await bgQGet('agent_meta', {});
    await bgQPut('agent_meta', {
      lastPushAt: Date.now(),
      pushCount: (Number(prev && prev.pushCount) || 0) + 1,
      lastEngine: engine || (prev && prev.lastEngine) || 'sw-push',
      lastState: statusText || 'Active'
    });
  } catch {}
}

// Autonomously refresh signed read URL directly inside SW even if every tab is closed!
async function autonomousResignUrl(tr, force = false) {
  if (!tr || !tr.cloudPath) return tr ? tr.signedUrl : null;
  const ageMs = Date.now() - (Number(tr.signedUrlAt) || 0);
  if (!force && tr.signedUrl && /^https?:\/\//i.test(tr.signedUrl) && (!tr.signedUrlAt || ageMs < 2700000)) {
    return tr.signedUrl;
  }
  const auth = await bgQGet('auth', null);
  if (!auth || !auth.apiUrl || !auth.anonKey || !auth.token) {
    return tr.signedUrl || null;
  }
  try {
    const headers = {
      'Content-Type': 'application/json',
      'apikey': auth.anonKey,
      'x-lumen-token': auth.token
    };
    if (String(auth.anonKey).indexOf('eyJ') === 0) {
      headers['Authorization'] = `Bearer ${auth.anonKey}`;
    }
    const resp = await fetch(auth.apiUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        action: 'sign-read',
        audioPath: tr.cloudPath,
        storage: tr.storageProvider || 'supabase'
      })
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    if (data && data.ok && data.signedUrl) {
      tr.signedUrl = data.signedUrl;
      tr.signedUrlAt = Date.now();
      return data.signedUrl;
    }
  } catch {}
  return null;
}

async function storeDownloadedBlob(musicDb, tr, blob) {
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
  return await bgDbPutTrack(musicDb, rec);
}

async function runBgDownloadBatch(rawTracks, trigger = 'client') {
  if (bgRunning) return;
  const incoming = Array.isArray(rawTracks) && rawTracks.length > 0 ? rawTracks : await loadBgQueue();
  const tracks = (Array.isArray(incoming) ? incoming : [])
    .filter((t) => t && t.id && (t.cloudPath || (t.signedUrl && /^https?:\/\//i.test(t.signedUrl))))
    .sort((a, b) => (Number(a.size) || 2 * 1024 * 1024) - (Number(b.size) || 2 * 1024 * 1024));
  if (tracks.length === 0) return;

  bgRunning = true;
  bgCancel = false;
  bgLastBeatAt = Date.now();
  bgTotalCount = 0;
  bgDoneCount = 0;
  let musicDb = null;
  try {
    await bumpAgentStats('sw-push', `Running (${trigger})`);
    musicDb = await openMainMusicDB();
    const pending = [];
    for (const t of tracks) {
      if (!(await bgDbGetTrackExists(musicDb, t.id))) pending.push(t);
    }
    if (pending.length === 0) {
      await saveBgQueue([]);
      await closeAgentDownloadNotifs();
      await postToClients({ type: 'BG_DL_DONE', saved: 0, failed: 0, total: 0, remainingCount: 0 });
      return;
    }

    await saveBgQueue(pending);
    await scheduleBgPushSync();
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
    const authNeededIds = new Set();
    const concurrency = 4;

    await showAgentDlNotif(
      `LUMEN AGENT — Pushing Downloads (0/${total})`,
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
          let fetchUrl = await autonomousResignUrl(tr, attempt > 0);
          if (!fetchUrl) {
            authNeededIds.add(tr.id);
            break;
          }
          let resp = await fetch(fetchUrl, ac ? { signal: ac.signal } : undefined);
          if (resp.status === 400 || resp.status === 401 || resp.status === 403) {
            const fresh = await autonomousResignUrl(tr, true);
            if (!fresh) {
              authNeededIds.add(tr.id);
              break;
            }
            resp = await fetch(fresh, ac ? { signal: ac.signal } : undefined);
            if (!resp.ok) {
              authNeededIds.add(tr.id);
              break;
            }
          }
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          const blob = await resp.blob();
          if (!blob || blob.size <= 0) throw new Error('Empty audio');
          const wrote = await storeDownloadedBlob(musicDb, tr, blob);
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
        await showAgentDlNotif(
          `LUMEN AGENT — Downloading (${done}/${total})`,
          `${makeProgressBar(pct)}\n${tr.title} • ${remCount} left • ${leftMb} MB${etaText ? ` • ${etaText}` : ''}`
        );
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

    if (leftover.length > 0) {
      await scheduleBgPushSync();
      await bumpAgentStats('sw-push', `Paused (${leftover.length} waiting push)`);
      if (authNeededIds.size > 0) {
        await showAgentDlNotif(
          `LUMEN AGENT — ${leftover.length} Song${leftover.length === 1 ? '' : 's'} Waiting`,
          `Tap 'Push Now' or open LUMEN MUSIC briefly to refresh links & continue.`,
          { force: true, requireInteraction: true, final: false }
        );
        await postToClients({
          type: 'BG_DL_NEED_RESIGN',
          trackIds: leftover.map((x) => x.id),
          saved,
          failed,
          total
        });
      } else {
        await showAgentDlNotif(
          `LUMEN AGENT — Pushing ${leftover.length} Remaining`,
          `${saved} saved offline so far. Tap 'Push Now' to force immediate retry.`,
          { force: true, requireInteraction: true, final: false }
        );
        await postToClients({ type: 'BG_DL_DONE', saved, failed, total, remainingCount: leftover.length });
      }
    } else {
      await bumpAgentStats('sw-push', `Complete (${saved} saved)`);
      if (saved > 0) {
        await showAgentDlNotif(
          'LUMEN AGENT — All Songs Saved Offline!',
          `${makeProgressBar(100)}\n${saved} song${saved === 1 ? '' : 's'} ready without internet.`,
          { final: true, withActions: false }
        );
      }
      await postToClients({ type: 'BG_DL_DONE', saved, failed, total, remainingCount: 0 });
    }
  } finally {
    if (musicDb) { try { musicDb.close(); } catch {} }
    bgRunning = false;
    bgTotalCount = 0;
    bgDoneCount = 0;
  }
}

async function pushPendingFromSw(reason = 'sync') {
  if (bgRunning) return;
  if (await hasActiveNativeBgFetch()) return;
  const q = await loadBgQueue();
  if (q.length > 0) {
    await runBgDownloadBatch(q, reason);
  }
}

// =========================================================================
// NATIVE OS BACKGROUND FETCH HANDLERS (Chrome Android & WebAPK)
// =========================================================================
async function handleBgFetchCompletion(event, allSucceeded) {
  const reg = event.registration;
  const mapKey = 'bgfetch_' + reg.id;
  let musicDb = null;
  let saved = 0;
  let failed = 0;
  const completedIds = new Set();
  try {
    const batchTracks = (await bgQGet(mapKey, [])) || [];
    const byUrl = new Map();
    for (const t of batchTracks) {
      if (t && t.signedUrl) byUrl.set(t.signedUrl, t);
    }
    const records = await reg.matchAll();
    musicDb = await openMainMusicDB();

    for (let i = 0; i < records.length; i++) {
      const rec = records[i];
      const tr = byUrl.get(rec.request && rec.request.url ? rec.request.url : '') || batchTracks[i];
      if (!tr || !tr.id) continue;
      try {
        const resp = await rec.responseReady;
        if (!resp || !resp.ok) {
          failed++;
          continue;
        }
        const blob = await resp.blob();
        if (!blob || blob.size <= 0) {
          failed++;
          continue;
        }
        const wrote = await storeDownloadedBlob(musicDb, tr, blob);
        if (wrote) {
          completedIds.add(tr.id);
          saved++;
        } else {
          failed++;
        }
      } catch {
        failed++;
      }
    }

    const oldPending = await loadBgQueue();
    const mergedMap = new Map();
    for (const p of oldPending) if (p && p.id && !completedIds.has(p.id)) mergedMap.set(p.id, p);
    for (const b of batchTracks) if (b && b.id && !completedIds.has(b.id)) mergedMap.set(b.id, b);
    const leftover = Array.from(mergedMap.values());
    await saveBgQueue(leftover);
    await bgQDelete(mapKey);

    try {
      await event.updateUI({
        title: leftover.length === 0
          ? `LUMEN MUSIC — Saved ${saved} Songs Offline!`
          : `LUMEN MUSIC — ${saved} Saved (${leftover.length} Pending)`,
        icons: [{ src: './icons/icon-192.png', sizes: '192x192', type: 'image/png' }]
      });
    } catch {}

    await bumpAgentStats('bg-fetch', leftover.length === 0 ? `Saved ${saved}` : `${saved} saved, ${leftover.length} left`);
    await postToClients({
      type: 'BG_FETCH_FINISHED',
      id: reg.id,
      saved,
      failed,
      remainingCount: leftover.length,
      allSucceeded
    });

    if (leftover.length > 0) {
      await scheduleBgPushSync();
      await showAgentDlNotif(
        `LUMEN AGENT — ${leftover.length} Song${leftover.length === 1 ? '' : 's'} Left`,
        `${saved} saved! Tap 'Push Now' to force download the rest.`,
        { force: true, requireInteraction: true, final: false }
      );
      if (!allSucceeded && !bgRunning) {
        await runBgDownloadBatch(leftover, 'bgfetch-continue');
      }
    } else {
      await closeAgentDownloadNotifs();
    }
  } finally {
    if (musicDb) { try { musicDb.close(); } catch {} }
  }
}

self.addEventListener('backgroundfetchsuccess', (event) => {
  event.waitUntil(handleBgFetchCompletion(event, true));
});

self.addEventListener('backgroundfetchfail', (event) => {
  event.waitUntil(handleBgFetchCompletion(event, false));
});

self.addEventListener('backgroundfetchabort', (event) => {
  event.waitUntil((async () => {
    await bgQDelete('bgfetch_' + event.registration.id);
    const q = await loadBgQueue();
    if (q.length > 0) await scheduleBgPushSync();
    await postToClients({ type: 'BG_FETCH_FINISHED', id: event.registration.id, saved: 0, failed: 0, remainingCount: q.length, aborted: true });
  })());
});

self.addEventListener('backgroundfetchclick', (event) => {
  event.waitUntil((async () => {
    const clientsArr = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of clientsArr) {
      if ('focus' in c) return c.focus();
    }
    if (self.clients.openWindow) return self.clients.openWindow('./player');
  })());
});

self.addEventListener('sync', (event) => {
  if (event.tag === SYNC_TAG) {
    event.waitUntil(pushPendingFromSw('sync'));
  }
});

self.addEventListener('periodicsync', (event) => {
  if (event.tag === 'lumen-bg-push-keepalive') {
    event.waitUntil(pushPendingFromSw('periodicsync'));
  }
});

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
  } else if (type === 'AGENT_SET_AUTH') {
    if (event.data.auth) event.waitUntil(bgQPut('auth', event.data.auth));
  } else if (type === 'AGENT_CLEAR_AUTH') {
    bgCancel = true;
    event.waitUntil(Promise.all([bgQDelete('auth'), saveBgQueue([]), closeAgentDownloadNotifs()]));
  } else if (type === 'AGENT_ADMIN_NOTIFY') {
    event.waitUntil(showAdminAlertNotif(event.data.title || 'New Song Added', event.data.body || ''));
  } else if (type === 'AGENT_APP_VISIBLE') {
    if (!bgRunning && !event.data.isCaching) {
      event.waitUntil((async () => {
        if (!(await hasActiveNativeBgFetch())) {
          await closeAgentDownloadNotifs();
        }
      })());
    }
  } else if (type === 'START_BG_DOWNLOAD') {
    event.waitUntil(runBgDownloadBatch(event.data.tracks, event.data.trigger || 'start'));
  } else if (type === 'RESUME_BG_DOWNLOAD' || type === 'AGENT_PUSH_NOW') {
    event.waitUntil((async () => {
      await scheduleBgPushSync();
      await pushPendingFromSw(type === 'AGENT_PUSH_NOW' ? 'force-push' : 'resume');
    })());
  } else if (type === 'STOP_BG_DOWNLOAD') {
    bgCancel = true;
  } else if (type === 'GET_BG_STATUS') {
    event.waitUntil((async () => {
      const [activeBgFetch, queue, meta] = await Promise.all([
        hasActiveNativeBgFetch(),
        loadBgQueue(),
        bgQGet('agent_meta', null)
      ]);
      const payload = {
        type: 'BG_DL_STATUS',
        running: bgRunning,
        activeBgFetch,
        agentRunning: Boolean(bgRunning || activeBgFetch),
        pendingCount: Array.isArray(queue) ? queue.length : 0,
        lastBeatAt: bgLastBeatAt,
        done: bgDoneCount,
        total: bgTotalCount,
        meta
      };
      if (event.source && typeof event.source.postMessage === 'function') {
        try { event.source.postMessage(payload); } catch {}
      } else {
        await postToClients(payload);
      }
    })());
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
  const action = event.action || '';
  event.notification.close();
  if (action === 'push-now') {
    event.waitUntil((async () => {
      await scheduleBgPushSync();
      await pushPendingFromSw('notif-push-now');
      await postToClients({ type: 'AGENT_FORCE_PUSH' });
    })());
    return;
  }
  event.waitUntil((async () => {
    const clientsArr = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clientsArr) {
      try { client.postMessage({ type: 'AGENT_FORCE_PUSH' }); } catch {}
      if ('focus' in client) return client.focus();
    }
    if (self.clients.openWindow) return self.clients.openWindow('./player');
  })());
});
