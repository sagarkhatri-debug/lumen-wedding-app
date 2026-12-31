const CACHE_NAME = 'lumen-music-shell-v1.0.0.13';
const VENDOR_CACHE_NAME = 'lumen-vendor-v1';
const FONT_CACHE_NAME = 'lumen-fonts-v1';
const SHELL_ASSETS = [
  './',
  './install',
  './player',
  './update-overlay.js'
];
const VENDOR_ASSETS = [
  './manifest.webmanifest',
  './vendor/tailwind.min.js',
  './vendor/lucide.min.js',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png',
  './icons/sagar-profile.jpg',
  './icons/icon-192.svg',
  './icons/icon-512.svg'
];
const LAZY_PRELOAD_ASSETS = [
  './icons/cover-1.jpg',
  './icons/cover-2.jpg',
  './icons/cover-3.jpg',
  './icons/cover-4.jpg',
  './vendor/lame.min.js'
];
const CRITICAL_ASSETS = [...SHELL_ASSETS, './manifest.webmanifest', './vendor/tailwind.min.js', './vendor/lucide.min.js'];
const STATIC_ASSETS = [...VENDOR_ASSETS, ...LAZY_PRELOAD_ASSETS];

// Single unified notification tag across the entire app (never 2 download notification bars)
const DL_NOTIF_TAG = 'lumen-offline-sync';
const LEGACY_DL_TAG = 'lumen-bg-dl-agent';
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

async function cacheFreshUrl(cache, url, bypassHttpCache = true) {
  const resp = await fetch(url, { cache: bypassHttpCache ? 'no-store' : 'default', redirect: 'follow' });
  const clean = await stripRedirect(resp);
  if (clean && clean.status === 200) {
    await cache.put(url, clean);
    return true;
  }
  return false;
}

async function ensureAssetCached(cache, url, forceRefresh = false) {
  if (!forceRefresh) {
    const hit = await cache.match(url, { ignoreSearch: true });
    if (hit) return true;
  }
  return cacheFreshUrl(cache, url, forceRefresh);
}

let swPreloadInFlight = null;
let swLastPreloadAt = 0;
async function runSwPreloadAll(forceShellRefresh = false) {
  if (swPreloadInFlight) return swPreloadInFlight;
  if (!forceShellRefresh && swLastPreloadAt && (Date.now() - swLastPreloadAt) < 30000) return 0;
  swPreloadInFlight = (async () => {
    let okCount = 0;
    try {
      const [shellCache, vendorCache] = await Promise.all([
        caches.open(CACHE_NAME),
        caches.open(VENDOR_CACHE_NAME)
      ]);
      const shellRes = await Promise.allSettled(
        SHELL_ASSETS.map((u) => ensureAssetCached(shellCache, u, forceShellRefresh))
      );
      shellRes.forEach((r) => { if (r.status === 'fulfilled' && r.value) okCount++; });
      const vendorRes = await Promise.allSettled(
        VENDOR_ASSETS.map((u) => ensureAssetCached(vendorCache, u, false))
      );
      vendorRes.forEach((r) => { if (r.status === 'fulfilled' && r.value) okCount++; });
      // Lazy covers & lamejs warm softly after critical vendor & shell are safe
      const conn = self.navigator && self.navigator.connection;
      if (!conn || !conn.saveData) {
        const lazyRes = await Promise.allSettled(
          LAZY_PRELOAD_ASSETS.map((u) => ensureAssetCached(vendorCache, u, false))
        );
        lazyRes.forEach((r) => { if (r.status === 'fulfilled' && r.value) okCount++; });
      }
      swLastPreloadAt = Date.now();
      await postToClients({ type: 'SW_PRELOAD_DONE', okCount, ts: swLastPreloadAt, cache: CACHE_NAME });
    } catch {} finally {
      swPreloadInFlight = null;
    }
    return okCount;
  })();
  return swPreloadInFlight;
}

self.addEventListener('install', (event) => {
  // Fast non-blocking install: never trap mobile or Chrome navigations waiting for SW install
  event.waitUntil((async () => {
    try {
      const shellCache = await caches.open(CACHE_NAME);
      await Promise.race([
        Promise.allSettled(
          ['./', './install', './update-overlay.js'].map((u) => cacheFreshUrl(shellCache, u, true))
        ),
        new Promise((resolve) => setTimeout(resolve, 2500))
      ]);
    } catch {}
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  // Complete activate in <50ms so Chrome NEVER queues navigations behind state="activating"!
  // Defer cleanupLegacyNotifsAndFetches, IndexedDB queue checks, and preload outside event.waitUntil.
  event.waitUntil((async () => {
    try {
      const keys = await caches.keys();
      await Promise.race([
        Promise.all(
          keys
            .filter((k) => k !== CACHE_NAME && k !== VENDOR_CACHE_NAME && k !== FONT_CACHE_NAME)
            .map((k) => caches.delete(k).catch(() => {}))
        ),
        new Promise((resolve) => setTimeout(resolve, 900))
      ]);
    } catch {}
  })());
  setTimeout(() => {
    postToClients({ type: 'SW_ACTIVATED_NEW_VERSION', cache: CACHE_NAME }).catch(() => {});
    cleanupLegacyNotifsAndFetches().catch(() => {});
    loadBgQueue().then((q) => {
      if (q && q.length > 0) return scheduleBgPushSync();
    }).catch(() => {});
  }, 600);
  setTimeout(() => { runSwPreloadAll(false).catch(() => {}); }, 5000);
});

// =========================================================================
// SILENT BACKGROUND AUTO-DOWNLOAD & PUSH AGENT (1 Unified Notification Bar)
// =========================================================================
let bgRunning = false;
let bgCancel = false;
let bgLastBeatAt = 0;
let bgLastErrorCode = '';
let bgTotalCount = 0;
let bgDoneCount = 0;
let bgRetryTimer = null;

function openMainMusicDB() {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (ok, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(t);
      if (ok) resolve(val);
      else reject(val);
    };
    const t = setTimeout(() => finish(false, new Error('IDB open timeout')), 4500);
    try {
      const req = indexedDB.open('LumenMusicDB', 1);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('userTracks')) d.createObjectStore('userTracks', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('playlists')) d.createObjectStore('playlists', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('appState')) d.createObjectStore('appState', { keyPath: 'key' });
      };
      req.onsuccess = () => {
        const d = req.result;
        d.onversionchange = () => { try { d.close(); } catch {} };
        finish(true, d);
      };
      req.onerror = () => finish(false, req.error || new Error('IDB open error'));
      req.onblocked = () => finish(false, new Error('IDB open blocked'));
    } catch (e) {
      finish(false, e);
    }
  });
}

function bgDbGetTrackExists(db, id) {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction('userTracks', 'readonly');
      const req = tx.objectStore('userTracks').get(id);
      req.onsuccess = () => {
        const rec = req.result;
        resolve(Boolean(rec && rec.audioBlob && rec.audioBlob.size >= 256));
      };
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
      tx.oncomplete = () => resolve({ ok: true, errorCode: '' });
      tx.onerror = () => {
        const nm = tx.error && tx.error.name ? tx.error.name : '';
        resolve({ ok: false, errorCode: nm === 'QuotaExceededError' ? 'quota_full' : 'idb_error' });
      };
      tx.onabort = () => {
        const nm = tx.error && tx.error.name ? tx.error.name : '';
        resolve({ ok: false, errorCode: nm === 'QuotaExceededError' ? 'quota_full' : 'idb_error' });
      };
    } catch (err) {
      const nm = err && err.name ? err.name : '';
      resolve({ ok: false, errorCode: nm === 'QuotaExceededError' ? 'quota_full' : 'idb_error' });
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

async function mergeIntoBgQueue(newTracks) {
  if (!Array.isArray(newTracks) || newTracks.length === 0) return;
  const cur = await loadBgQueue();
  const byId = new Map();
  for (const t of cur) if (t && t.id) byId.set(t.id, t);
  for (const t of newTracks) if (t && t.id) byId.set(t.id, t);
  await saveBgQueue(Array.from(byId.values()));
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

async function cleanupLegacyNotifsAndFetches() {
  try {
    if (self.registration && self.registration.getNotifications) {
      const legacy = await self.registration.getNotifications({ tag: LEGACY_DL_TAG });
      for (const n of legacy) n.close();
    }
  } catch {}
  try {
    if (self.registration && self.registration.backgroundFetch) {
      const ids = await self.registration.backgroundFetch.getIds();
      for (const id of ids) {
        if (id.indexOf('lumen-bg-fetch-') === 0) {
          const bf = await self.registration.backgroundFetch.get(id);
          if (bf && typeof bf.abort === 'function') bf.abort().catch(() => {});
          await bgQDelete('bgfetch_' + id);
        }
      }
    }
  } catch {}
}

// Single unified notification controller (tag: 'lumen-offline-sync' ONLY — never 2 bars)
async function showAgentDlNotif(title, body, final = false) {
  try {
    if (!self.registration || !self.registration.showNotification) return;
    if (typeof Notification !== 'undefined' && Notification.permission !== 'granted') return;
    try {
      const legacy = await self.registration.getNotifications({ tag: LEGACY_DL_TAG });
      for (const n of legacy) n.close();
    } catch {}
    await self.registration.showNotification(title, {
      body,
      tag: DL_NOTIF_TAG,
      icon: './icons/icon-192.png',
      badge: './icons/icon-192.png',
      silent: !final,
      renotify: false,
      data: { kind: 'bg-dl', ts: Date.now() }
    });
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
    const [dlList, legacyList] = await Promise.all([
      self.registration.getNotifications({ tag: DL_NOTIF_TAG }),
      self.registration.getNotifications({ tag: LEGACY_DL_TAG })
    ]);
    for (const n of dlList) n.close();
    for (const n of legacyList) n.close();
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
      lastEngine: engine || (prev && prev.lastEngine) || 'sw-auto',
      lastState: statusText || 'Active'
    });
  } catch {}
}

// Autonomously refresh signed read URL directly inside SW without bothering user!
async function autonomousResignUrl(tr, force = false) {
  if (!tr || !tr.cloudPath) return tr ? tr.signedUrl : null;
  const ageMs = Date.now() - (Number(tr.signedUrlAt) || 0);
  const stillLooksFresh = tr.signedUrl && /^https?:\/\//i.test(tr.signedUrl) && (!tr.signedUrlAt || ageMs < 12600000);
  if (!force && stillLooksFresh) {
    return tr.signedUrl;
  }
  const auth = await bgQGet('auth', null);
  if (!auth || !auth.apiUrl || !auth.anonKey || !auth.token) {
    return force ? null : (tr.signedUrl || null);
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
    if (!resp.ok) {
      return force ? null : (tr.signedUrl || null);
    }
    const data = await resp.json();
    if (data && data.ok && data.signedUrl) {
      tr.signedUrl = data.signedUrl;
      tr.signedUrlAt = Date.now();
      return data.signedUrl;
    }
  } catch {}
  return force ? null : (tr.signedUrl || null);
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

async function fetchAudioBlobWithStallGuard(fetchUrl, bypassCache = false, onBeat = null) {
  const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let stallReason = '';
  let stallTimer = null;
  let hardTimer = null;
  const resetStall = (ms) => {
    if (!ac) return;
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      stallReason = 'timeout';
      try { ac.abort(); } catch {}
    }, ms);
  };
  if (ac) {
    resetStall(30000);
    hardTimer = setTimeout(() => {
      stallReason = 'timeout';
      try { ac.abort(); } catch {}
    }, 180000);
  }
  try {
    const resp = await fetch(fetchUrl, {
      cache: bypassCache ? 'no-store' : 'default',
      redirect: 'follow',
      signal: ac ? ac.signal : undefined
    });
    if (resp.status === 400 || resp.status === 401 || resp.status === 403) {
      return { ok: false, authError: true, status: resp.status, errorCode: 'auth_expired' };
    }
    // Never store partial 206 byte ranges as complete offline tracks
    if (resp.status !== 200) {
      return { ok: false, authError: false, status: resp.status, errorCode: resp.status === 206 ? 'partial_206' : `http_${resp.status}` };
    }
    resetStall(35000);
    const expectedLen = Number(resp.headers && resp.headers.get('content-length') || 0);
    const mimeType = (resp.headers && resp.headers.get('content-type')) || 'audio/mpeg';
    let blob = null;
    if (resp.body && typeof resp.body.getReader === 'function') {
      const reader = resp.body.getReader();
      const chunks = [];
      let totalRead = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          chunks.push(value);
          totalRead += value.byteLength;
          resetStall(35000);
          bgLastBeatAt = Date.now();
          if (onBeat) onBeat();
        }
      }
      if (expectedLen > 0 && totalRead < expectedLen * 0.96) {
        return { ok: false, authError: false, status: 200, errorCode: 'truncated' };
      }
      blob = new Blob(chunks, { type: mimeType });
    } else {
      blob = await resp.blob();
    }
    if (!blob || blob.size < 256) {
      return { ok: false, authError: false, status: 200, errorCode: 'empty_blob' };
    }
    return { ok: true, blob };
  } catch (err) {
    if (stallReason === 'timeout' || (err && err.name === 'AbortError')) {
      return { ok: false, authError: false, status: 0, errorCode: 'timeout' };
    }
    return { ok: false, authError: false, status: 0, errorCode: 'network' };
  } finally {
    if (stallTimer) clearTimeout(stallTimer);
    if (hardTimer) clearTimeout(hardTimer);
  }
}

async function runBgDownloadBatch(rawTracks, trigger = 'auto') {
  if (bgRunning) {
    // Auto-recover if previous SW batch froze without updating beat for > 35s
    if (bgLastBeatAt && (Date.now() - bgLastBeatAt) > 35000) {
      bgRunning = false;
      bgCancel = false;
    } else {
      if (Array.isArray(rawTracks) && rawTracks.length > 0) {
        await mergeIntoBgQueue(rawTracks);
      }
      return;
    }
  }
  if (bgRetryTimer) {
    clearTimeout(bgRetryTimer);
    bgRetryTimer = null;
  }

  bgRunning = true;
  bgCancel = false;
  bgLastErrorCode = '';
  bgLastBeatAt = Date.now();
  bgTotalCount = 0;
  bgDoneCount = 0;
  let musicDb = null;

  try {
    await cleanupLegacyNotifsAndFetches();
    const initialList = Array.isArray(rawTracks) && rawTracks.length > 0 ? rawTracks : await loadBgQueue();
    const tracks = (Array.isArray(initialList) ? initialList : [])
      .filter((t) => t && t.id && (t.cloudPath || (t.signedUrl && /^https?:\/\//i.test(t.signedUrl))))
      .sort((a, b) => (Number(a.size) || 2 * 1024 * 1024) - (Number(b.size) || 2 * 1024 * 1024));
    if (tracks.length === 0) return;

    await bumpAgentStats('sw-auto', `Pushing (${trigger})`);
    musicDb = await openMainMusicDB();

    const pending = [];
    for (const t of tracks) {
      if (!(await bgDbGetTrackExists(musicDb, t.id))) pending.push(t);
    }
    if (pending.length === 0) {
      await saveBgQueue([]);
      await closeAgentDownloadNotifs();
      await postToClients({ type: 'BG_DL_DONE', saved: 0, failed: 0, total: 0, remainingCount: 0, errorCode: '' });
      return;
    }

    await saveBgQueue(pending);
    await scheduleBgPushSync();

    // Process up to 10 songs per background wake-up so Android Chrome finishes reliably before SW sleep
    const batch = pending.slice(0, 10);
    const total = batch.length;
    const totalPending = pending.length;
    bgTotalCount = totalPending;
    let remainingBytes = pending.reduce((sum, t) => sum + Math.max(0, Number(t.size) || 2 * 1024 * 1024), 0);
    let done = 0;
    let saved = 0;
    let failed = 0;
    let downloadedBytes = 0;
    let nextIdx = 0;
    let lastNotifAt = 0;
    let quotaHit = false;
    const startedAt = Date.now();
    const completedIds = new Set();
    const failedIds = new Set();
    const authNeededIds = new Set();
    const concurrency = 2;

    await showAgentDlNotif(
      `Lumen Music Player — Saving Offline (0/${totalPending})`,
      `${makeProgressBar(0)}\n${batch[0].title} • ${totalPending} left • ${(remainingBytes / (1024 * 1024)).toFixed(1)} MB`
    );

    const downloadOne = async (tr) => {
      if (bgCancel || quotaHit) return;
      const est = Math.max(0, Number(tr.size) || 2 * 1024 * 1024);
      let ok = false;
      let forceRefreshNext = false;
      let useNoStore = false;

      for (let attempt = 0; attempt < 4 && !bgCancel && !quotaHit; attempt++) {
        const fetchUrl = await autonomousResignUrl(tr, forceRefreshNext);
        forceRefreshNext = false;
        if (!fetchUrl) {
          authNeededIds.add(tr.id);
          bgLastErrorCode = 'auth_expired';
          break;
        }
        const dlRes = await fetchAudioBlobWithStallGuard(fetchUrl, useNoStore);
        if (dlRes.authError) {
          forceRefreshNext = true;
          useNoStore = true;
          const fresh = await autonomousResignUrl(tr, true);
          if (!fresh) {
            authNeededIds.add(tr.id);
            bgLastErrorCode = 'auth_expired';
            break;
          }
          continue;
        }
        if (!dlRes.ok || !dlRes.blob) {
          bgLastErrorCode = dlRes.errorCode || 'network';
          useNoStore = true;
          if (attempt < 2) {
            await new Promise((r) => setTimeout(r, 650 * (attempt + 1)));
            continue;
          }
          break;
        }
        const writeRes = await storeDownloadedBlob(musicDb, tr, dlRes.blob);
        if (!writeRes || !writeRes.ok) {
          bgLastErrorCode = (writeRes && writeRes.errorCode) || 'idb_error';
          if (bgLastErrorCode === 'quota_full') {
            quotaHit = true;
            bgCancel = true;
            break;
          }
          if (attempt < 2) {
            await new Promise((r) => setTimeout(r, 500));
            continue;
          }
          break;
        }
        downloadedBytes += dlRes.blob.size;
        saved++;
        completedIds.add(tr.id);
        ok = true;
        break;
      }

      if (!ok) {
        failed++;
        failedIds.add(tr.id);
      }
      remainingBytes = Math.max(0, remainingBytes - est);
      done++;
      bgDoneCount = done;
      bgLastBeatAt = Date.now();

      const elapsedSec = Math.max(0.5, (Date.now() - startedAt) / 1000);
      const speedBps = downloadedBytes > 0 ? downloadedBytes / elapsedSec : 0;
      const speedText = speedBps > 1024 ? `${(speedBps / (1024 * 1024) >= 1 ? (speedBps / (1024 * 1024)).toFixed(1) + ' MB/s' : Math.round(speedBps / 1024) + ' KB/s')}` : '';
      const etaText = speedBps > 1000 ? formatSwEta(remainingBytes / speedBps) : '';
      const remCount = Math.max(0, totalPending - completedIds.size);
      const nowMs = Date.now();

      if (done === total || (nowMs - lastNotifAt) >= 1000) {
        lastNotifAt = nowMs;
        const pct = totalPending > 0 ? Math.round((completedIds.size / totalPending) * 100) : 0;
        const leftMb = (remainingBytes / (1024 * 1024)).toFixed(1);
        await showAgentDlNotif(
          `Lumen Music Player — Offline Sync (${completedIds.size}/${totalPending})`,
          `${makeProgressBar(pct)}\n${tr.title} • ${remCount} left • ${leftMb} MB${speedText ? ` • ${speedText}` : ''}${etaText ? ` • ${etaText}` : ''}`
        );
        if (remCount > 0) {
          saveBgQueue(pending.filter((item) => !completedIds.has(item.id))).catch(() => {});
        }
      }
      await postToClients({
        type: 'BG_DL_PROGRESS',
        trackId: ok ? tr.id : '',
        done: completedIds.size,
        total: totalPending,
        saved,
        failed,
        remainingCount: remCount,
        remainingBytes,
        title: tr.title,
        etaText,
        lastBeatAt: bgLastBeatAt,
        errorCode: bgLastErrorCode
      });
    };

    const workers = Array.from({ length: Math.min(concurrency, total) }, async () => {
      while (nextIdx < total && !bgCancel && !quotaHit) {
        const idx = nextIdx++;
        if (batch[idx]) await downloadOne(batch[idx]);
      }
    });
    await Promise.all(workers);

    // Preserve any newly queued items while removing completed ones
    const currentStored = await loadBgQueue();
    const pendingById = new Map();
    for (const item of pending) if (item && item.id && !completedIds.has(item.id)) pendingById.set(item.id, item);
    for (const item of currentStored) if (item && item.id && !completedIds.has(item.id)) pendingById.set(item.id, item);
    const leftover = Array.from(pendingById.values());
    await saveBgQueue(leftover);

    if (leftover.length > 0 && !bgCancel && !quotaHit) {
      await scheduleBgPushSync();
      await bumpAgentStats('sw-auto', `Chunk done (${leftover.length} left)`);
      if (authNeededIds.size > 0) {
        await postToClients({
          type: 'BG_DL_NEED_RESIGN',
          trackIds: leftover.map((x) => x.id),
          saved,
          failed,
          total: totalPending,
          errorCode: 'auth_expired'
        });
      } else {
        await postToClients({
          type: 'BG_DL_DONE',
          saved,
          failed,
          total: totalPending,
          remainingCount: leftover.length,
          savedIds: Array.from(completedIds),
          failedIds: Array.from(failedIds),
          errorCode: bgLastErrorCode
        });
      }
      await showAgentDlNotif(
        `Lumen Music Player — Offline Sync (${saved} saved, ${leftover.length} pending)`,
        `Continuing automatically in background...`,
        false
      );
      // Chain next chunk shortly if any tracks succeeded and user isn't open (client resumes directly if open)
      const openClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true }).catch(() => []);
      const anyVisible = Array.isArray(openClients) && openClients.some((c) => c.visibilityState === 'visible');
      if (!anyVisible && saved > 0) {
        bgRetryTimer = setTimeout(() => {
          bgRetryTimer = null;
          pushPendingFromSw('auto-chunk').catch(() => {});
        }, 1200);
      } else if (!anyVisible) {
        bgRetryTimer = setTimeout(() => {
          bgRetryTimer = null;
          pushPendingFromSw('auto-retry').catch(() => {});
        }, 10000);
      }
    } else if (quotaHit) {
      await bumpAgentStats('sw-auto', 'Storage full — paused');
      await showAgentDlNotif(
        'Lumen Music Player — Device Storage Full',
        'Free up phone storage space so remaining songs can save offline.',
        true
      );
      await postToClients({
        type: 'BG_DL_DONE',
        saved,
        failed,
        total: totalPending,
        remainingCount: leftover.length,
        savedIds: Array.from(completedIds),
        failedIds: Array.from(failedIds),
        errorCode: 'quota_full'
      });
    } else {
      await bumpAgentStats('sw-auto', `Complete (${saved} saved)`);
      if (saved > 0) {
        await showAgentDlNotif(
          'Lumen Music Player — All Songs Saved Offline!',
          `${makeProgressBar(100)}\n${saved} song${saved === 1 ? '' : 's'} ready without internet.`,
          true
        );
      } else {
        await closeAgentDownloadNotifs();
      }
      await postToClients({
        type: 'BG_DL_DONE',
        saved,
        failed,
        total: totalPending,
        remainingCount: 0,
        savedIds: Array.from(completedIds),
        failedIds: Array.from(failedIds),
        errorCode: ''
      });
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
  const q = await loadBgQueue();
  if (q.length > 0) {
    await runBgDownloadBatch(q, reason);
  }
}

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
  } else if (type === 'PRELOAD_APP_ALL') {
    event.waitUntil(runSwPreloadAll(Boolean(event.data.forceRefresh)));
  } else if (type === 'PRUNE_OLD_CACHES' || type === 'AUTO_CLEAR_STALE_CACHES') {
    event.waitUntil((async () => {
      try {
        const keys = await caches.keys();
        // Auto-clear only outdated shell caches — keep active shell, vendor libs & fonts permanently cached for max smoothness
        await Promise.all(keys.filter((k) => k !== CACHE_NAME && k !== VENDOR_CACHE_NAME && k !== FONT_CACHE_NAME).map((k) => caches.delete(k)));
      } catch {}
      if (event.ports && event.ports[0]) {
        try { event.ports[0].postMessage({ ok: true, mode: 'stale-cleared', cache: CACHE_NAME }); } catch {}
      }
    })());
  } else if (type === 'CLEAR_ALL_USER_CACHES') {
    event.waitUntil((async () => {
      try {
        const keys = await caches.keys();
        await Promise.all(keys.map((k) => caches.delete(k)));
      } catch {}
      // Re-warm fresh shell cleanly in background (offline songs in LumenMusicDB stay 100% safe!)
      try {
        const shellCache = await caches.open(CACHE_NAME);
        await Promise.race([
          Promise.allSettled(SHELL_ASSETS.map((u) => cacheFreshUrl(shellCache, u, true))),
          new Promise((resolve) => setTimeout(resolve, 4500))
        ]);
      } catch {}
      await postToClients({ type: 'SW_CACHES_CLEARED', ts: Date.now(), cache: CACHE_NAME });
      if (event.ports && event.ports[0]) {
        try { event.ports[0].postMessage({ ok: true, mode: 'all-cleared', cache: CACHE_NAME }); } catch {}
      }
    })());
  } else if (type === 'CLEAR_ALL_CACHES' || type === 'PURGE_FOR_UPDATE') {
    event.waitUntil((async () => {
      try {
        const keys = await caches.keys();
        // Purge stale shell caches cleanly (<10ms) while keeping vendor libs & fonts permanently cached
        await Promise.all(keys.filter((k) => k !== VENDOR_CACHE_NAME && k !== FONT_CACHE_NAME).map((k) => caches.delete(k)));
      } catch {}
      if (event.ports && event.ports[0]) {
        try { event.ports[0].postMessage({ ok: true, cache: CACHE_NAME }); } catch {}
      }
    })());
  } else if (type === 'AGENT_SET_AUTH') {
    if (event.data.auth) event.waitUntil(bgQPut('auth', event.data.auth));
  } else if (type === 'AGENT_CLEAR_AUTH') {
    bgCancel = true;
    event.waitUntil(Promise.all([bgQDelete('auth'), saveBgQueue([]), closeAgentDownloadNotifs()]));
  } else if (type === 'AGENT_ADMIN_NOTIFY') {
    event.waitUntil(showAdminAlertNotif(event.data.title || 'New Song Added', event.data.body || ''));
  } else if (type === 'AGENT_APP_VISIBLE') {
    if (!bgRunning && !event.data.isCaching) {
      event.waitUntil(closeAgentDownloadNotifs());
    }
  } else if (type === 'START_BG_DOWNLOAD') {
    event.waitUntil(runBgDownloadBatch(event.data.tracks, event.data.trigger || 'auto'));
  } else if (type === 'RESUME_BG_DOWNLOAD' || type === 'AGENT_PUSH_NOW') {
    event.waitUntil((async () => {
      await scheduleBgPushSync();
      await pushPendingFromSw('auto-resume');
    })());
  } else if (type === 'STOP_BG_DOWNLOAD') {
    bgCancel = true;
  } else if (type === 'FORCE_RESET_AGENT') {
    bgCancel = true;
    bgRunning = false;
    bgLastErrorCode = '';
    bgTotalCount = 0;
    bgDoneCount = 0;
    if (bgRetryTimer) {
      clearTimeout(bgRetryTimer);
      bgRetryTimer = null;
    }
    event.waitUntil((async () => {
      await bumpAgentStats('sw-auto', 'Self-Heal Reset');
      if (event.ports && event.ports[0]) {
        try { event.ports[0].postMessage({ ok: true, reset: true }); } catch {}
      }
    })());
  } else if (type === 'GET_BG_STATUS') {
    event.waitUntil((async () => {
      // Self-heal stalled internal lock if SW hasn't beat in > 35s
      if (bgRunning && bgLastBeatAt && (Date.now() - bgLastBeatAt) > 35000) {
        bgRunning = false;
        bgCancel = true;
        bgLastErrorCode = 'sw_stalled';
      }
      const [queue, meta] = await Promise.all([
        loadBgQueue(),
        bgQGet('agent_meta', null)
      ]);
      const payload = {
        type: 'BG_DL_STATUS',
        running: bgRunning,
        activeBgFetch: false,
        agentRunning: Boolean(bgRunning),
        pendingCount: Array.isArray(queue) ? queue.length : 0,
        lastBeatAt: bgLastBeatAt,
        lastErrorCode: bgLastErrorCode,
        done: bgDoneCount,
        total: bgTotalCount,
        meta
      };
      if (event.ports && event.ports[0]) {
        try { event.ports[0].postMessage(payload); } catch {}
      } else if (event.source && typeof event.source.postMessage === 'function') {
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
  // Permanently cache Google Fonts CSS & WOFF2 so typography stays instant & zero-lag offline and online
  if (reqUrl.origin === 'https://fonts.googleapis.com' || reqUrl.origin === 'https://fonts.gstatic.com') {
    event.respondWith(
      caches.open(FONT_CACHE_NAME).then((fc) =>
        fc.match(event.request).then((hit) => {
          if (hit) return hit;
          return fetch(event.request).then((resp) => {
            if (resp && (resp.status === 200 || resp.type === 'opaque')) {
              fc.put(event.request, resp.clone()).catch(() => {});
            }
            return resp;
          }).catch(() => hit || new Response('', { status: 504 }));
        })
      )
    );
    return;
  }
  if (reqUrl.origin !== self.location.origin) return;

  const p = reqUrl.pathname;
  if (p.endsWith('/version.json')) return;
  if (event.request.mode === 'navigate' && reqUrl.searchParams.has('_u')) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = ac ? setTimeout(() => ac.abort(), 15000) : null;
      try {
        const netResp = await fetch(event.request.url, {
          cache: 'no-store',
          redirect: 'follow',
          signal: ac ? ac.signal : undefined
        });
        const clean = await stripRedirect(netResp);
        if (clean && clean.status === 200) {
          cache.put(reqUrl.pathname, clean.clone()).catch(() => {});
          // Defer background preload so the active navigation completes first without bandwidth contention
          setTimeout(() => { runSwPreloadAll(false).catch(() => {}); }, 2500);
          return clean;
        }
        return clean;
      } catch {
        const cachedFallback = await cache.match(reqUrl.pathname, { ignoreSearch: true })
          || await caches.match('./player', { ignoreSearch: true })
          || await caches.match('./', { ignoreSearch: true });
        if (cachedFallback) return await stripRedirect(cachedFallback);
        return new Response('Connection slow — please refresh.', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
      } finally {
        if (timer) clearTimeout(timer);
      }
    })());
    return;
  }

  // Always prefer live network for update-overlay.js so devices immediately get the latest updater logic
  if (p.endsWith('/update-overlay.js')) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = ac ? setTimeout(() => ac.abort(), 2500) : null;
      try {
        const netResp = await fetch(event.request.url, {
          cache: 'no-store',
          redirect: 'follow',
          signal: ac ? ac.signal : undefined
        });
        if (netResp && netResp.status === 200) {
          const clean = await stripRedirect(netResp);
          cache.put(reqUrl.pathname, clean.clone()).catch(() => {});
          return clean;
        }
      } catch {} finally {
        if (timer) clearTimeout(timer);
      }
      const cachedUpd = await cache.match(reqUrl.pathname, { ignoreSearch: true })
        || await cache.match(event.request, { ignoreSearch: true });
      return cachedUpd ? await stripRedirect(cachedUpd) : fetch(event.request);
    })());
    return;
  }

  const isFreshRequest = event.request.mode === 'navigate' ||
    p === '/' ||
    p === '/install' ||
    p === '/player' ||
    p.endsWith('/') ||
    p.endsWith('.html') ||
    p.endsWith('.webmanifest');

  if (isFreshRequest) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      const isInstallPage = p === '/install' || p === '/install.html';

      // Tiny /install page (~32KB): network-first (3s timeout) so users always get latest install flow immediately
      if (isInstallPage) {
        const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer = ac ? setTimeout(() => ac.abort(), 3000) : null;
        try {
          const netResp = await fetch(event.request.url, {
            cache: 'no-store',
            redirect: 'follow',
            signal: ac ? ac.signal : undefined
          });
          if (netResp && netResp.status === 200) {
            const clean = await stripRedirect(netResp);
            cache.put(reqUrl.pathname, clean.clone()).catch(() => {});
            return clean;
          }
          return await stripRedirect(netResp);
        } catch {
          const cachedIns = await cache.match(reqUrl.pathname, { ignoreSearch: true })
            || await cache.match(event.request, { ignoreSearch: true });
          if (cachedIns) return await stripRedirect(cachedIns);
          return new Response('Offline — please check internet and refresh.', {
            status: 503,
            headers: { 'Content-Type': 'text/plain; charset=utf-8' }
          });
        } finally {
          if (timer) clearTimeout(timer);
        }
      }

      // Navigation requests (/, /player, /install): network-first (4.5s timeout) -> cached fallback offline!
      // Eliminates Chrome COOP + Service Worker cached-navigation deadlocks and stale-HTML loops.
      if (event.request.mode === 'navigate') {
        const acNav = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const navTimer = acNav ? setTimeout(() => acNav.abort(), 4500) : null;
        try {
          const netResp = await fetch(event.request.url, {
            cache: 'no-cache',
            redirect: 'follow',
            signal: acNav ? acNav.signal : undefined
          });
          if (netResp && netResp.status === 200) {
            const clean = await stripRedirect(netResp);
            cache.put(reqUrl.pathname, clean.clone()).catch(() => {});
            return clean;
          }
          return await stripRedirect(netResp);
        } catch {
          const cachedNav = await cache.match(reqUrl.pathname, { ignoreSearch: true })
            || await cache.match(event.request, { ignoreSearch: true })
            || await caches.match(reqUrl.pathname, { ignoreSearch: true });
          if (cachedNav) return await stripRedirect(cachedNav);
          return new Response('Offline — please check internet and refresh.', {
            status: 503,
            headers: { 'Content-Type': 'text/plain; charset=utf-8' }
          });
        } finally {
          if (navTimer) clearTimeout(navTimer);
        }
      }

      // Non-navigate prefetch/subresource requests: serve cached shell fast when available
      const cached = await cache.match(reqUrl.pathname, { ignoreSearch: true })
        || await cache.match(event.request, { ignoreSearch: true })
        || await caches.match(reqUrl.pathname, { ignoreSearch: true });
      if (cached) {
        return await stripRedirect(cached);
      }

      // First visit with empty cache: clean 10s timeout
      const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = ac ? setTimeout(() => ac.abort(), 10000) : null;
      try {
        const netResp = await fetch(event.request.url, {
          cache: 'no-store',
          redirect: 'follow',
          signal: ac ? ac.signal : undefined
        });
        if (netResp && netResp.status === 200) {
          const clean = await stripRedirect(netResp);
          cache.put(reqUrl.pathname, clean.clone()).catch(() => {});
          return clean;
        }
        return await stripRedirect(netResp);
      } catch {
        const fb = await caches.match(reqUrl.pathname, { ignoreSearch: true });
        if (fb) return await stripRedirect(fb);
        return new Response('Offline — please check internet and refresh.', {
          status: 503,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' }
        });
      } finally {
        if (timer) clearTimeout(timer);
      }
    })());
    return;
  }

  event.respondWith(
    caches.match(event.request, { ignoreSearch: p.indexOf('/vendor/') === 0 || p.indexOf('/icons/') === 0 }).then((cached) => {
      if (cached) return cached;
      return fetch(event.request).then((resp) => {
        if (resp && resp.status === 200 && resp.type === 'basic') {
          const clone = resp.clone();
          const targetCache = (p.indexOf('/vendor/') === 0 || p.indexOf('/icons/') === 0 || p.endsWith('.webmanifest'))
            ? VENDOR_CACHE_NAME
            : CACHE_NAME;
          caches.open(targetCache).then((cache) => cache.put(event.request, clone)).catch(() => {});
        }
        return resp;
      }).catch(() => caches.match('./'));
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const clientsArr = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clientsArr) {
      if ('focus' in client) return client.focus();
    }
    if (self.clients.openWindow) return self.clients.openWindow('./player');
  })());
});
