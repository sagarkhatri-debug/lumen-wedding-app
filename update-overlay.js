/* LUMEN MUSIC PLAYER — Silent Auto-Update + Clean Minimal Update Overlay + Self-Heal Failsafe (v1.0.0.28) */
(function () {
  'use strict';

  var APP_VERSION = '1.0.0.28';
  var OVERLAY_ID = 'lumenLuxuryUpdateOverlay';
  var GATE_ID = 'lumenMandatoryUpdateGate';
  var RELOAD_GUARD_KEY = 'lumen_sw_reloaded_ts';
  var RELOAD_VER_KEY = 'lumen_sw_reloaded_ver';
  var ACKED_VER_KEY = 'lumen_acked_version_v1';
  var SESSION_TOKEN_KEY = 'lumen_lounge_token';
  var SESSION_EXP_KEY = 'lumen_lounge_exp';
  var HARD_RELOAD_STATS_KEY = 'lumen_hard_reload_stats_v1';
  var PENDING_HR_KEY = 'lumen_pending_hard_reload_v1';
  var HARD_RELOAD_ENABLED_KEY = 'lumen_auto_hard_reload_v1';
  var SILENT_TRIED_KEY = 'lumen_silent_tried_v1';
  var MIN_SHOW_MS = 650;
  var MAX_WAIT_MS = 5500;
  var COOLDOWN_MS = 4000;

  var isShowing = false;
  var isGateOpen = false;
  var isFinishing = false;
  var silentUpdateInFlight = false;
  var pendingSilentReloadVer = '';
  var silentReloadHooksBound = false;
  var pendingRemoteVer = '';
  var pendingGateData = null;
  var shownAt = 0;
  var progressTimer = null;
  var safetyTimer = null;
  var currentProgress = 0.14;
  var lastHiddenAt = 0;
  var lastCheckAt = 0;
  var versionCheckInFlight = false;
  var justVerifiedEvent = null;

  function readHardReloadStats() {
    var enabled = true;
    try {
      var enRaw = localStorage.getItem(HARD_RELOAD_ENABLED_KEY);
      if (enRaw === '0' || enRaw === 'false') enabled = false;
    } catch (e) {}
    var def = {
      enabled: enabled,
      working: enabled,
      status: 'armed',
      appVersion: APP_VERSION,
      verifiedVersion: APP_VERSION,
      triggerCount: 0,
      recoverCount: 0,
      lastTriggerAt: 0,
      lastVerifiedAt: Date.now(),
      lastRecoveredAt: 0,
      lastMethod: 'armed'
    };
    try {
      var raw = localStorage.getItem(HARD_RELOAD_STATS_KEY);
      if (raw) {
        var parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          return Object.assign(def, parsed, { enabled: enabled, working: enabled, appVersion: APP_VERSION });
        }
      }
    } catch (e) {}
    try { localStorage.setItem(HARD_RELOAD_STATS_KEY, JSON.stringify(def)); } catch (e) {}
    return def;
  }

  function writeHardReloadStats(patch) {
    var next = Object.assign(readHardReloadStats(), patch || {});
    try { localStorage.setItem(HARD_RELOAD_STATS_KEY, JSON.stringify(next)); } catch (e) {}
    return next;
  }

  // Clean one-time ?_u=<ver> and &_hr=... cache-bust params from address bar after reloading
  try {
    var curUrl = new URL(location.href);
    var dirtyUrl = false;
    ['_u', '_hr', 'retry'].forEach(function (pk) {
      if (curUrl.searchParams.has(pk)) {
        curUrl.searchParams.delete(pk);
        dirtyUrl = true;
      }
    });
    if (dirtyUrl) {
      history.replaceState(null, '', curUrl.pathname + curUrl.search + curUrl.hash);
    }
  } catch (e) {}

  function escapeText(str) {
    return String(str || '').replace(/[&<>"']/g, function (c) {
      return c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&#39;';
    });
  }

  /**
   * Parse semantic & 4-part versions:
   * - Legacy integer ("94".."100") -> [0, 0, 0, 0, N]
   * - Legacy 3-part ("1.0.0".."1.2.33") -> [1, major, minor, patch, 0]
   * - Current 4-part series ("1.0.0.1"+) -> [2, a, b, c, d]
   */
  function parseVerTuple(verStr) {
    var s = String(verStr || '').trim().replace(/^v/i, '');
    if (!s) return [0, 0, 0, 0, 0];
    if (s.indexOf('.') === -1 && /^\d+$/.test(s)) {
      return [0, 0, 0, 0, parseInt(s, 10) || 0];
    }
    var parts = s.split('.');
    if (parts.length >= 4) {
      return [
        2,
        parseInt(parts[0], 10) || 0,
        parseInt(parts[1], 10) || 0,
        parseInt(parts[2], 10) || 0,
        parseInt(parts[3], 10) || 0
      ];
    }
    return [
      1,
      parseInt(parts[0], 10) || 0,
      parseInt(parts[1], 10) || 0,
      parseInt(parts[2], 10) || 0,
      0
    ];
  }

  function compareVer(aStr, bStr) {
    var a = parseVerTuple(aStr);
    var b = parseVerTuple(bStr);
    for (var i = 0; i < 5; i++) {
      if (a[i] > b[i]) return 1;
      if (a[i] < b[i]) return -1;
    }
    return 0;
  }

  function prevSeriesFallback(remStr) {
    var t = parseVerTuple(remStr);
    if (t[0] === 0) return String(Math.max(1, t[4] - 1));
    if (t[0] === 2) {
      if (t[1] === 1 && t[2] === 0 && t[3] === 0 && t[4] === 1) return '1.2.33';
      if (t[4] > 0) return t[1] + '.' + t[2] + '.' + t[3] + '.' + (t[4] - 1);
      if (t[3] > 0) return t[1] + '.' + t[2] + '.' + (t[3] - 1) + '.9';
      if (t[2] > 0) return t[1] + '.' + (t[2] - 1) + '.0.0';
      return Math.max(1, t[1] - 1) + '.0.0.0';
    }
    if (t[3] > 0) return t[1] + '.' + t[2] + '.' + (t[3] - 1);
    if (t[2] > 0) return t[1] + '.' + (t[2] - 1) + '.0';
    if (t[1] === 1 && t[2] === 0 && t[3] === 0) return '100';
    return Math.max(0, t[1] - 1) + '.0.0';
  }

  function isInPostUpdateCooldown() {
    try {
      var ts = Number(sessionStorage.getItem(RELOAD_GUARD_KEY) || localStorage.getItem(RELOAD_GUARD_KEY) || 0);
      return Boolean(ts && (Date.now() - ts) < COOLDOWN_MS);
    } catch (e) {
      return false;
    }
  }

  function getAckedVersion() {
    try {
      var v = localStorage.getItem(ACKED_VER_KEY);
      return v ? String(v).trim() : '';
    } catch (e) {
      return '';
    }
  }

  function setAckedVersion(ver) {
    if (!ver) return;
    try { localStorage.setItem(ACKED_VER_KEY, String(ver).trim()); } catch (e) {}
  }

  function markUpdateReloadDone(ver) {
    var nowStr = String(Date.now());
    try { sessionStorage.setItem(RELOAD_GUARD_KEY, nowStr); } catch (e) {}
    try { localStorage.setItem(RELOAD_GUARD_KEY, nowStr); } catch (e) {}
    if (ver) {
      try { sessionStorage.setItem(RELOAD_VER_KEY, String(ver)); } catch (e) {}
      setAckedVersion(ver);
    }
  }

  function hasValidSession() {
    var token = '';
    var exp = 0;
    try {
      token = localStorage.getItem(SESSION_TOKEN_KEY) || '';
      exp = Number(localStorage.getItem(SESSION_EXP_KEY) || 0);
      if (!token) {
        token = sessionStorage.getItem(SESSION_TOKEN_KEY) || '';
        exp = Number(sessionStorage.getItem(SESSION_EXP_KEY) || 0);
      }
    } catch (e) {}
    return Boolean(token && (!exp || exp > Date.now()));
  }

  function clearAllAppCachesAndUpdateSW() {
    var tasks = [];
    if ('caches' in window) {
      tasks.push(
        caches.keys().then(function (keys) {
          // Keep static vendor libs & fonts permanently cached so phones never cold-fetch 900KB+ again after every update
          return Promise.all(keys.filter(function (k) {
            return String(k).indexOf('lumen-vendor-') !== 0 && String(k).indexOf('lumen-fonts-') !== 0;
          }).map(function (k) { return caches.delete(k); }));
        }).catch(function () {})
      );
    }
    if ('serviceWorker' in navigator) {
      tasks.push(
        navigator.serviceWorker.getRegistrations().then(function (regs) {
          return Promise.all(regs.map(function (r) {
            return r.update().catch(function () {}).then(function () {
              var sw = r.waiting || r.installing;
              if (sw) {
                try { sw.postMessage({ type: 'SKIP_WAITING' }); } catch (e) {}
              }
              if (r.active) {
                try { r.active.postMessage({ type: 'PURGE_FOR_UPDATE' }); } catch (e) {}
              }
              if (r.waiting) {
                return new Promise(function (resolve) {
                  var done = false;
                  var finish = function () { if (!done) { done = true; resolve(); } };
                  try {
                    navigator.serviceWorker.addEventListener('controllerchange', finish, { once: true });
                  } catch (e) {}
                  setTimeout(finish, 1800);
                });
              }
            });
          }));
        }).catch(function () {})
      );
    }
    // No competing fetch burst here — let the single hard navigation use 100% of network bandwidth
    return Promise.race([
      Promise.all(tasks),
      new Promise(function (resolve) { setTimeout(resolve, 2200); })
    ]);
  }

  function injectStyles() {
    if (document.getElementById('lumenLuxuryUpdateStyles')) return;
    var style = document.createElement('style');
    style.id = 'lumenLuxuryUpdateStyles';
    style.textContent = [
      '@keyframes lumenSpinSmooth { from { transform: rotate3d(0,0,1,0deg); } to { transform: rotate3d(0,0,1,360deg); } }',
      '#' + OVERLAY_ID + ', #' + GATE_ID + ' {',
      '  position: fixed; inset: 0; z-index: 999999;',
      '  display: flex; align-items: center; justify-content: center; padding: 20px;',
      '  background-color: #07060d;',
      '  background-image: radial-gradient(circle at 20% 20%, rgba(124,58,237,0.28), transparent 48%),',
      '                    radial-gradient(circle at 80% 80%, rgba(6,182,212,0.22), transparent 48%),',
      '                    radial-gradient(circle at 50% 0%, rgba(251,191,36,0.18), transparent 42%);',
      '  color: #f8fafc;',
      '  font-family: "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;',
      '  opacity: 0; visibility: visible !important; pointer-events: auto; transition: opacity 0.24s ease;',
      '  will-change: opacity;',
      '}',
      '#' + OVERLAY_ID + '.is-visible, #' + GATE_ID + '.is-visible { opacity: 1; }',
      '.lumen-upd-card {',
      '  width: 100%; max-width: 420px; max-height: 90dvh; overflow-y: auto;',
      '  border-radius: 28px; padding: 28px 24px 24px;',
      '  text-align: center; position: relative;',
      '  background: rgba(18, 16, 32, 0.96);',
      '  border: 1px solid rgba(251,191,36,0.34);',
      '  box-shadow: 0 28px 80px rgba(0,0,0,0.78), inset 0 1px 0 rgba(255,255,255,0.14);',
      '  transform: translate3d(0, 8px, 0); transition: transform 0.28s cubic-bezier(0.22,1,0.36,1);',
      '}',
      '.is-visible .lumen-upd-card { transform: translate3d(0, 0, 0); }',
      '.lumen-upd-card::before {',
      '  content: ""; position: absolute; left: 16%; right: 16%; top: 0; height: 2px;',
      '  background: linear-gradient(90deg, transparent, rgba(251,191,36,0.95), rgba(139,92,246,0.95), transparent);',
      '}',
      '.lumen-upd-emblem-wrap {',
      '  position: relative; width: 78px; height: 78px; margin: 0 auto 16px;',
      '  display: flex; align-items: center; justify-content: center;',
      '}',
      '.lumen-upd-ring {',
      '  position: absolute; inset: 0; border-radius: 999px;',
      '  background: conic-gradient(from 0deg, rgba(251,191,36,0.95), rgba(139,92,246,0.95), rgba(6,182,212,0.9), rgba(251,191,36,0.12), rgba(251,191,36,0.95));',
      '  -webkit-mask: radial-gradient(farthest-side, transparent calc(100% - 3px), #000 calc(100% - 2px));',
      '  mask: radial-gradient(farthest-side, transparent calc(100% - 3px), #000 calc(100% - 2px));',
      '  animation: lumenSpinSmooth 2.1s linear infinite;',
      '  will-change: transform;',
      '}',
      '.lumen-upd-core {',
      '  position: relative; width: 54px; height: 54px; border-radius: 17px;',
      '  background: linear-gradient(145deg, #1b1636, #0d1224);',
      '  border: 1px solid rgba(255,255,255,0.16);',
      '  display: flex; align-items: center; justify-content: center;',
      '  box-shadow: 0 12px 26px rgba(0,0,0,0.45); font-size: 22px;',
      '}',
      '.lumen-upd-bars { display: flex; align-items: center; gap: 4px; height: 22px; }',
      '.lumen-upd-bars span {',
      '  width: 4px; border-radius: 999px;',
      '  background: linear-gradient(180deg, #fde68a, #a78bfa, #22d3ee);',
      '}',
      '.lumen-upd-badge {',
      '  display: inline-flex; align-items: center; gap: 6px;',
      '  padding: 5px 12px; border-radius: 999px; margin-bottom: 10px;',
      '  font-size: 10px; font-weight: 800; letter-spacing: 0.14em; text-transform: uppercase;',
      '  color: #fde68a; background: rgba(251,191,36,0.14); border: 1px solid rgba(251,191,36,0.34);',
      '}',
      '.lumen-upd-dot { width: 6px; height: 6px; border-radius: 999px; background: #fbbf24; }',
      '.lumen-upd-title {',
      '  margin: 0; font-size: 22px; font-weight: 800; letter-spacing: -0.02em; line-height: 1.2;',
      '  background: linear-gradient(90deg, #ffffff 0%, #fde68a 52%, #c4b5fd 100%);',
      '  -webkit-background-clip: text; background-clip: text; color: transparent;',
      '}',
      '.lumen-upd-status {',
      '  margin: 9px 0 14px; font-size: 13px; color: rgba(226,232,240,0.88); line-height: 1.5;',
      '}',
      '.lumen-upd-ver-pill {',
      '  display: inline-block; font-size: 11px; font-weight: 700; color: #67e8f9;',
      '  background: rgba(6,182,212,0.14); border: 1px solid rgba(6,182,212,0.35);',
      '  padding: 3px 10px; border-radius: 999px; margin-bottom: 12px;',
      '}',
      '.lumen-upd-list {',
      '  text-align: left; max-height: 190px; overflow-y: auto; margin: 0 0 16px;',
      '  padding: 10px; border-radius: 16px;',
      '  background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.10);',
      '}',
      '.lumen-upd-item { padding: 7px 6px; border-bottom: 1px solid rgba(255,255,255,0.07); }',
      '.lumen-upd-item:last-child { border-bottom: 0; }',
      '.lumen-upd-item-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12px; font-weight: 700; color: #f8fafc; }',
      '.lumen-upd-item-ver { font-size: 10px; color: #fde68a; background: rgba(251,191,36,0.14); padding: 1px 6px; border-radius: 999px; flex-shrink: 0; }',
      '.lumen-upd-item-note { font-size: 11px; color: rgba(203,213,225,0.85); margin-top: 2px; line-height: 1.4; }',
      '.lumen-upd-btn {',
      '  width: 100%; border: 0; border-radius: 999px; padding: 14px 20px;',
      '  font-size: 14px; font-weight: 800; letter-spacing: 0.01em; color: #0b0a14;',
      '  background: linear-gradient(90deg, #fbbf24 0%, #c084fc 52%, #22d3ee 100%);',
      '  box-shadow: 0 12px 30px rgba(139,92,246,0.38); cursor: pointer;',
      '  transition: transform 0.15s ease, opacity 0.15s ease;',
      '}',
      '.lumen-upd-btn:active { transform: scale(0.98); }',
      '.lumen-upd-btn:disabled { opacity: 0.72; cursor: wait; }',
      '.lumen-upd-track {',
      '  width: 100%; height: 7px; border-radius: 999px; overflow: hidden;',
      '  background: rgba(255,255,255,0.10); border: 1px solid rgba(255,255,255,0.06);',
      '}',
      '.lumen-upd-fill {',
      '  height: 100%; width: 100%; border-radius: 999px;',
      '  transform-origin: left center; transform: scaleX(0.14);',
      '  background: linear-gradient(90deg, #fbbf24, #a78bfa, #22d3ee);',
      '  transition: transform 0.35s cubic-bezier(0.22,1,0.36,1);',
      '  will-change: transform;',
      '}',
      '.lumen-upd-meta {',
      '  display: flex; justify-content: space-between; align-items: center;',
      '  margin-top: 9px; font-size: 11px; color: rgba(148,163,184,0.92);',
      '}',
      '.lumen-upd-safe {',
      '  margin: 14px 0 0; padding-top: 12px; border-top: 1px solid rgba(255,255,255,0.08);',
      '  font-size: 11px; color: rgba(148,163,184,0.9); line-height: 1.45;',
      '}'
    ].join('\n');
    document.head.appendChild(style);
  }

  function lockBackgroundInteractions() {
    try { document.documentElement.style.overflow = 'hidden'; } catch (e) {}
    try { document.body.style.overflow = 'hidden'; } catch (e) {}
  }

  function preventGateDismissKeys(e) {
    if (!isGateOpen) return;
    if (e.key === 'Escape' || e.key === ' ' || e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (e.target && e.target.id === 'lumenMandatoryUpdateBtn') return;
      e.preventDefault();
      e.stopPropagation();
    }
  }

  function isAnyAudioPlayingNow() {
    try {
      var audios = document.querySelectorAll('audio');
      for (var i = 0; i < audios.length; i++) {
        if (!audios[i].paused && !audios[i].ended) return true;
      }
    } catch (e) {}
    return false;
  }

  function bindSilentReloadHooks() {
    if (silentReloadHooksBound) return;
    silentReloadHooksBound = true;
    var tryFlushSilent = function () {
      if (!pendingSilentReloadVer || isFinishing || window.__lumenLockingOut) return;
      if (document.visibilityState === 'hidden' || !isAnyAudioPlayingNow()) {
        var ver = pendingSilentReloadVer;
        pendingSilentReloadVer = '';
        finishUpdateAndReturn(ver, 'silent-auto-update', true);
      }
    };
    try {
      document.addEventListener('visibilitychange', function () {
        if (document.visibilityState === 'hidden') tryFlushSilent();
      });
      document.addEventListener('pause', tryFlushSilent, true);
      document.addEventListener('ended', tryFlushSilent, true);
    } catch (e) {}
  }

  function wasSilentTriedRecently(ver) {
    try {
      var raw = sessionStorage.getItem(SILENT_TRIED_KEY) || localStorage.getItem(SILENT_TRIED_KEY);
      if (!raw) return false;
      var parsed = JSON.parse(raw);
      return Boolean(parsed && parsed.ver === String(ver) && (Date.now() - Number(parsed.at || 0)) < 45000);
    } catch (e) {
      return false;
    }
  }

  function markSilentTried(ver) {
    var payload = JSON.stringify({ ver: String(ver), at: Date.now() });
    try { sessionStorage.setItem(SILENT_TRIED_KEY, payload); } catch (e) {}
    try { localStorage.setItem(SILENT_TRIED_KEY, payload); } catch (e) {}
  }

  function performSilentUpdate(remoteVer) {
    if (window.__lumenLockingOut || isFinishing || silentUpdateInFlight) return Promise.resolve(false);
    var v = String(remoteVer || '').trim();
    if (!v || compareVer(v, APP_VERSION) <= 0) return Promise.resolve(false);
    if (wasSilentTriedRecently(v)) return Promise.resolve(false);
    silentUpdateInFlight = true;
    pendingRemoteVer = v;
    markSilentTried(v);
    setAckedVersion(v);
    return clearAllAppCachesAndUpdateSW()
      .catch(function () {})
      .then(function () {
        silentUpdateInFlight = false;
        if (window.__lumenLockingOut || isFinishing) return false;
        // If audio is NOT actively playing (or tab is hidden), silently swap into the new version right away.
        // If a song is playing right now, defer silently until pause/end/background so playback never glitches.
        if (document.visibilityState === 'hidden' || !isAnyAudioPlayingNow()) {
          finishUpdateAndReturn(v, 'silent-auto-update', true);
          return true;
        }
        pendingSilentReloadVer = v;
        bindSilentReloadHooks();
        return true;
      });
  }

  function showMandatoryUpdateGate(remoteVer) {
    if (window.__lumenLockingOut || isFinishing) return;
    if (!document.body) {
      document.addEventListener('DOMContentLoaded', function () {
        showMandatoryUpdateGate(remoteVer);
      }, { once: true });
      return;
    }
    pendingRemoteVer = String(remoteVer || APP_VERSION);
    pendingGateData = { remoteVer: pendingRemoteVer, missed: [], isBigBundle: false };

    injectStyles();
    try { document.documentElement.style.visibility = ''; } catch (e) {}
    lockBackgroundInteractions();
    if (!isGateOpen) {
      isGateOpen = true;
      document.addEventListener('keydown', preventGateDismissKeys, true);
    }

    var el = document.getElementById(GATE_ID);
    if (!el) {
      el = document.createElement('div');
      el.id = GATE_ID;
      el.setAttribute('role', 'status');
      el.setAttribute('aria-modal', 'true');
      el.setAttribute('aria-live', 'polite');
      document.body.appendChild(el);
    }

    el.innerHTML = [
      '<div class="lumen-upd-card">',
      '  <div class="lumen-upd-emblem-wrap">',
      '    <div class="lumen-upd-ring"></div>',
      '    <div class="lumen-upd-core">',
      '      <div class="lumen-upd-bars">',
      '        <span style="height:10px"></span>',
      '        <span style="height:20px"></span>',
      '        <span style="height:14px"></span>',
      '        <span style="height:11px"></span>',
      '      </div>',
      '    </div>',
      '  </div>',
      '  <div class="lumen-upd-badge"><span class="lumen-upd-dot"></span><span>Updating</span></div>',
      '  <h2 class="lumen-upd-title">Updating App</h2>',
      '  <p class="lumen-upd-status">Applying the latest update automatically...</p>',
      '  <button id="lumenMandatoryUpdateBtn" type="button" class="lumen-upd-btn" disabled>Updating...</button>',
      '  <p class="lumen-upd-safe">Your songs, playlists &amp; login stay 100% safe.</p>',
      '</div>'
    ].join('');

    void el.offsetWidth;
    el.classList.add('is-visible');

    // Never expose version numbers or changelogs — apply update automatically right away.
    setAckedVersion(pendingRemoteVer);
    clearAllAppCachesAndUpdateSW().then(function () {
      try { el.remove(); } catch (e) {}
      isGateOpen = false;
      finishUpdateAndReturn(pendingRemoteVer, 'update-complete', true);
    });
  }

  function ensureOverlay() {
    injectStyles();
    var el = document.getElementById(OVERLAY_ID);
    if (el) return el;
    el = document.createElement('div');
    el.id = OVERLAY_ID;
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    el.innerHTML = [
      '<div class="lumen-upd-card">',
      '  <div class="lumen-upd-emblem-wrap">',
      '    <div class="lumen-upd-ring"></div>',
      '    <div class="lumen-upd-core">',
      '      <div class="lumen-upd-bars">',
      '        <span style="height:10px"></span>',
      '        <span style="height:20px"></span>',
      '        <span style="height:14px"></span>',
      '        <span style="height:11px"></span>',
      '      </div>',
      '    </div>',
      '  </div>',
      '  <div class="lumen-upd-badge"><span class="lumen-upd-dot"></span><span>Lumen Music Player &bull; Updating</span></div>',
      '  <h2 class="lumen-upd-title">Updating Your App</h2>',
      '  <p class="lumen-upd-status" id="lumenUpdStatus">Preparing the latest update...</p>',
      '  <div class="lumen-upd-track"><div class="lumen-upd-fill" id="lumenUpdFill"></div></div>',
      '  <div class="lumen-upd-meta"><span id="lumenUpdHint">Please wait a moment</span><span id="lumenUpdPct">14%</span></div>',
      '  <p class="lumen-upd-safe">Your songs, playlists &amp; offline library stay 100% safe.</p>',
      '</div>'
    ].join('');
    document.body.appendChild(el);
    return el;
  }

  function setStatus(text, ratio, hint) {
    var statusEl = document.getElementById('lumenUpdStatus');
    var fillEl = document.getElementById('lumenUpdFill');
    var pctEl = document.getElementById('lumenUpdPct');
    var hintEl = document.getElementById('lumenUpdHint');
    if (typeof ratio === 'number') {
      currentProgress = Math.max(currentProgress, Math.min(1, ratio));
      if (fillEl) fillEl.style.transform = 'scaleX(' + currentProgress.toFixed(3) + ')';
      if (pctEl) pctEl.textContent = Math.round(currentProgress * 100) + '%';
    }
    if (statusEl && text) statusEl.textContent = text;
    if (hintEl && hint) hintEl.textContent = hint;
  }

  function showUpdateOverlay(initialStatus) {
    if (window.__lumenLockingOut) return;
    if (isShowing) {
      if (initialStatus) setStatus(initialStatus);
      return;
    }
    isShowing = true;
    shownAt = Date.now();
    try { document.documentElement.style.visibility = ''; } catch (e) {}
    lockBackgroundInteractions();
    var el = ensureOverlay();
    void el.offsetWidth;
    el.classList.add('is-visible');
    setStatus(initialStatus || 'Installing latest update...', 0.18, 'Updating smoothly');

    clearInterval(progressTimer);
    progressTimer = setInterval(function () {
      if (isFinishing || window.__lumenLockingOut) return;
      if (currentProgress < 0.44) {
        setStatus('Downloading fresh studio assets...', currentProgress + 0.08, 'Syncing files');
      } else if (currentProgress < 0.78) {
        setStatus('Applying all updates cleanly...', currentProgress + 0.06, 'Almost ready');
      } else if (currentProgress < 0.92) {
        setStatus('Activating Auto Hard Reload...', currentProgress + 0.03, 'Refreshing app');
      }
    }, 360);

    clearTimeout(safetyTimer);
    safetyTimer = setTimeout(function () {
      setStatus('Stuck screen cleared — Auto Hard Reloading...', 1, 'Auto Hard Reload');
      finishUpdateAndReturn(pendingRemoteVer || APP_VERSION, 'stuck-watchdog');
    }, MAX_WAIT_MS);
  }

  function purgeStaleShellCachesForced() {
    if (!('caches' in window)) return Promise.resolve();
    return Promise.race([
      caches.keys().then(function (keys) {
        return Promise.all(keys.filter(function (k) {
          return String(k).indexOf('lumen-vendor-') !== 0 && String(k).indexOf('lumen-fonts-') !== 0;
        }).map(function (k) { return caches.delete(k).catch(function () {}); }));
      }).catch(function () {}),
      new Promise(function (r) { setTimeout(r, 600); })
    ]);
  }

  function finishUpdateAndReturn(targetVer, reason, silent) {
    if (window.__lumenLockingOut || isFinishing) return;
    isFinishing = true;
    clearInterval(progressTimer);
    clearTimeout(safetyTimer);
    var v = String(targetVer || pendingRemoteVer || APP_VERSION);
    var hrReason = String(reason || 'auto-hard-reload');
    var isSilent = Boolean(silent);
    markUpdateReloadDone(v);

    var hrStats = readHardReloadStats();
    var hrEnabled = hrStats.enabled !== false;
    var prevPending = null;
    try { prevPending = JSON.parse(localStorage.getItem(PENDING_HR_KEY) || 'null'); } catch (e) {}
    var attemptNum = (prevPending && prevPending.targetVer === v ? Number(prevPending.attempts || 0) : 0) + 1;

    try {
      localStorage.setItem(PENDING_HR_KEY, JSON.stringify({
        targetVer: v,
        startedAt: Date.now(),
        attempts: attemptNum,
        reason: hrReason
      }));
    } catch (e) {}

    writeHardReloadStats({
      status: hrReason === 'stuck-watchdog' ? 'recovered' : 'triggered',
      triggerCount: (hrStats.triggerCount || 0) + 1,
      recoverCount: (hrStats.recoverCount || 0) + (hrReason === 'stuck-watchdog' ? 1 : 0),
      lastTriggerAt: Date.now(),
      lastRecoveredAt: hrReason === 'stuck-watchdog' ? Date.now() : hrStats.lastRecoveredAt,
      lastMethod: hrReason,
      verifiedVersion: v
    });

    var unlocked = hasValidSession();
    if (!isSilent) {
      setStatus(
        unlocked ? 'Update complete! Opening your app...' : 'Update complete! Ready to continue...',
        1,
        'Complete'
      );
    }

    var elapsed = isSilent ? MIN_SHOW_MS : (Date.now() - shownAt);
    var waitMore = isSilent ? 60 : Math.max(260, MIN_SHOW_MS - elapsed);

    var didLeavePage = false;
    var markLeft = function () { didLeavePage = true; };
    try {
      window.addEventListener('pagehide', markLeft, { once: true });
      window.addEventListener('beforeunload', markLeft, { once: true });
    } catch (e) {}

    setTimeout(function () {
      if (window.__lumenLockingOut) return;
      var base = unlocked ? './player' : './';
      var hrStamp = Date.now().toString(36);
      var nextUrl = base + '?_u=' + encodeURIComponent(v) + '&_hr=' + hrStamp;
      var fireHardNav = function (navUrl, forceReloadFlag) {
        try {
          if (forceReloadFlag) {
            try { location.assign(navUrl); } catch (e2) { location.href = navUrl; }
          } else {
            location.replace(navUrl);
          }
        } catch (e) {
          location.href = navUrl;
        }
      };

      if (hrEnabled) {
        purgeStaleShellCachesForced().then(function () {
          fireHardNav(nextUrl, false);
        });
      } else {
        fireHardNav(nextUrl, false);
      }

      // Never cancel an in-flight 720KB navigation! Instead, reveal a safe manual button at 4.5s & auto-unlock at 12s.
      setTimeout(function () {
        if (!didLeavePage && !window.__lumenLockingOut && document.visibilityState === 'visible') {
          setStatus('Taking longer than usual — tap below to enter directly.', 1, 'Ready');
          try {
            var card = document.querySelector('#' + OVERLAY_ID + ' .lumen-upd-card');
            if (card && !document.getElementById('lumenUpdManualEnterBtn')) {
              var mBtn = document.createElement('button');
              mBtn.id = 'lumenUpdManualEnterBtn';
              mBtn.type = 'button';
              mBtn.className = 'lumen-gate-btn';
              mBtn.style.marginTop = '14px';
              mBtn.textContent = 'Open App Now →';
              mBtn.addEventListener('click', function () {
                try { location.href = base + '?_u=' + encodeURIComponent(v) + '&_hr=m_' + Date.now().toString(36); } catch (e) {
                  var ov = document.getElementById(OVERLAY_ID);
                  if (ov) ov.remove();
                  document.documentElement.style.overflow = '';
                  document.body.style.overflow = '';
                }
              });
              card.appendChild(mBtn);
            }
          } catch (e) {}
        }
      }, 4500);

      // Final offline safety release (12s): never leave user permanently trapped on a 100% update overlay
      setTimeout(function () {
        if (!didLeavePage && !window.__lumenLockingOut) {
          isShowing = false;
          isFinishing = false;
          try {
            var ov = document.getElementById(OVERLAY_ID);
            if (ov) ov.remove();
            var gt = document.getElementById(GATE_ID);
            if (gt) gt.remove();
            document.documentElement.style.overflow = '';
            document.body.style.overflow = '';
          } catch (e) {}
        }
      }, 12000);
    }, waitMore);
  }

  var initRetriedOnce = false;
  function runVersionCheck(manual) {
    if (versionCheckInFlight || isFinishing || window.__lumenLockingOut || !navigator.onLine) {
      return Promise.resolve({ updated: false, version: APP_VERSION });
    }
    if (!manual && isInPostUpdateCooldown()) {
      return Promise.resolve({ updated: false, version: APP_VERSION });
    }
    versionCheckInFlight = true;
    lastCheckAt = Date.now();
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var fetchTimer = ctrl ? setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, 5000) : null;
    var vUrl = './version.json?t=' + Date.now() + '&r=' + Math.random().toString(36).slice(2, 7);
    var reqOpts = {
      cache: 'no-store',
      headers: { 'Cache-Control': 'no-cache', 'Pragma': 'no-cache' }
    };
    if (ctrl) reqOpts.signal = ctrl.signal;
    return fetch(vUrl, reqOpts)
      .then(function (r) {
        if (fetchTimer) clearTimeout(fetchTimer);
        return r && r.ok ? r.json() : null;
      })
      .then(function (data) {
        var remoteVer = data && data.version ? String(data.version).trim() : '';
        var ackedVer = getAckedVersion();
        // If this loaded page ALREADY runs remoteVer or newer, never re-trigger the update gate
        if (remoteVer && compareVer(remoteVer, APP_VERSION) <= 0) {
          if (ackedVer !== remoteVer) setAckedVersion(remoteVer);
          if (manual) {
            showUpdateOverlay('Refreshing app cache...');
            return clearAllAppCachesAndUpdateSW().then(function () {
              finishUpdateAndReturn(remoteVer || APP_VERSION);
              return { updated: true, version: remoteVer || APP_VERSION };
            });
          }
          return { updated: false, version: remoteVer };
        }
        var isNewVisitor = !ackedVer && !hasValidSession();
        if (isNewVisitor && remoteVer) {
          setAckedVersion(remoteVer);
          ackedVer = remoteVer;
        }
        var needsUpdate = Boolean(remoteVer && compareVer(remoteVer, APP_VERSION) > 0);
        if (needsUpdate) {
          if (manual) {
            showUpdateOverlay('Updating app...');
            return clearAllAppCachesAndUpdateSW().then(function () {
              finishUpdateAndReturn(remoteVer, 'manual-update', false);
              return { updated: true, version: remoteVer };
            });
          }
          // Silent auto-update for every outdated client — zero version pill, zero changelog, zero blocking gate!
          performSilentUpdate(remoteVer);
          return { updated: true, silent: true, version: remoteVer };
        }
        return { updated: false, version: remoteVer || APP_VERSION };
      })
      .catch(function () {
        if (fetchTimer) clearTimeout(fetchTimer);
        if (manual) {
          showUpdateOverlay('Refreshing app cache...');
          return clearAllAppCachesAndUpdateSW().then(function () {
            finishUpdateAndReturn(APP_VERSION);
            return { updated: true, version: APP_VERSION };
          });
        }
        if (!initRetriedOnce && navigator.onLine) {
          initRetriedOnce = true;
          setTimeout(function () { runVersionCheck(false); }, 1100);
        }
        return { updated: false, version: APP_VERSION };
      })
      .finally(function () {
        versionCheckInFlight = false;
      });
  }

  function watchRegistration(reg) {
    if (!reg || window.__lumenLockingOut) return;
    // When a new service worker is detected, fetch version.json immediately so the user gets
    // the clear mandatory "Update Available — Update the App" gate (with combined changelog).
    if (reg.waiting && navigator.serviceWorker.controller) {
      runVersionCheck(false);
    }
    reg.addEventListener('updatefound', function () {
      var installing = reg.installing;
      if (!installing || !navigator.serviceWorker.controller || window.__lumenLockingOut) return;
      installing.addEventListener('statechange', function () {
        if (installing.state === 'installed' && navigator.serviceWorker.controller) {
          runVersionCheck(false);
        }
      });
    });
  }

  function verifyHardReloadOnBoot() {
    var stats = readHardReloadStats();
    var pending = null;
    try { pending = JSON.parse(localStorage.getItem(PENDING_HR_KEY) || 'null'); } catch (e) {}
    if (pending && pending.targetVer) {
      if (compareVer(APP_VERSION, pending.targetVer) >= 0) {
        var wasRecovered = Boolean(pending.reason === 'stuck-watchdog' || pending.reason === 'version-mismatch-recovery' || (pending.attempts || 0) > 1);
        try { localStorage.removeItem(PENDING_HR_KEY); } catch (e) {}
        var updatedStats = writeHardReloadStats({
          status: 'verified',
          working: stats.enabled !== false,
          verifiedVersion: APP_VERSION,
          lastVerifiedAt: Date.now(),
          lastRecoveredAt: wasRecovered ? Date.now() : stats.lastRecoveredAt,
          recoverCount: (stats.recoverCount || 0) + (wasRecovered ? 1 : 0),
          lastMethod: wasRecovered ? 'recovered-and-verified' : 'auto-hard-reload-verified'
        });
        justVerifiedEvent = {
          eventType: wasRecovered ? 'recovered' : 'verified',
          deviceVersion: APP_VERSION,
          recoverCount: updatedStats.recoverCount,
          triggerCount: updatedStats.triggerCount
        };
      } else if (stats.enabled !== false && (pending.attempts || 0) < 1 && navigator.onLine) {
        // Loaded page STILL had old version after update -> force one automatic hard reload recovery!
        justVerifiedEvent = null;
        try {
          localStorage.setItem(PENDING_HR_KEY, JSON.stringify({
            targetVer: pending.targetVer,
            startedAt: pending.startedAt || Date.now(),
            attempts: (pending.attempts || 0) + 1,
            reason: 'version-mismatch-recovery'
          }));
        } catch (e) {}
        writeHardReloadStats({
          status: 'recovering',
          recoverCount: (stats.recoverCount || 0) + 1,
          lastRecoveredAt: Date.now(),
          lastMethod: 'version-mismatch-recovery'
        });
        purgeStaleShellCachesForced().then(function () {
          try {
            var b = hasValidSession() ? './player' : './';
            location.replace(b + '?_u=' + encodeURIComponent(pending.targetVer) + '&_hr=rec_' + Date.now().toString(36));
          } catch (e) {
            try { location.reload(); } catch (e2) {}
          }
        });
        return;
      } else {
        try { localStorage.removeItem(PENDING_HR_KEY); } catch (e) {}
      }
    } else if (!stats.lastVerifiedAt) {
      writeHardReloadStats({ status: 'verified', verifiedVersion: APP_VERSION, lastVerifiedAt: Date.now(), lastMethod: 'boot-active' });
    }
  }

  var versionCheckInterval = null;
  var swPostListenersBound = false;

  function init() {
    if (window.__lumenUpdaterInitDone) return;
    window.__lumenUpdaterInitDone = true;
    verifyHardReloadOnBoot();
    // Self-heal guard: never let page stay trapped invisible / black screen after boot
    setTimeout(function () {
      try {
        if (document.documentElement.style.visibility === 'hidden' && !window.__lumenLockingOut) {
          document.documentElement.style.visibility = '';
        }
        var sp = document.getElementById('splashScreen');
        if (sp && !sp.classList.contains('hidden-splash')) {
          sp.classList.add('hidden-splash');
        }
      } catch (e) {}
    }, 3200);
    // Check version.json IMMEDIATELY (don't wait for slow mobile window.load!)
    if (navigator.onLine) {
      runVersionCheck(false);
    }

    var activeSwReg = null;

    // Global focus/visibility/interval checks (independent of Service Worker registration timing)
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') {
        lastHiddenAt = Date.now();
        return;
      }
      if (
        document.visibilityState === 'visible' &&
        navigator.onLine &&
        !window.__lumenLockingOut &&
        ((Date.now() - lastHiddenAt) > 1000 || (Date.now() - lastCheckAt) > 3500)
      ) {
        if (activeSwReg) activeSwReg.update().catch(function () {});
        runVersionCheck(false);
      }
    });
    window.addEventListener('focus', function () {
      if (navigator.onLine && !window.__lumenLockingOut && (Date.now() - lastCheckAt) > 3500) {
        if (activeSwReg) activeSwReg.update().catch(function () {});
        runVersionCheck(false);
      }
    });
    function startVersionInterval() {
      if (versionCheckInterval) clearInterval(versionCheckInterval);
      versionCheckInterval = setInterval(function () {
        if (navigator.onLine && !document.hidden && !isShowing && !isGateOpen && !window.__lumenLockingOut) {
          if (activeSwReg) activeSwReg.update().catch(function () {});
          runVersionCheck(false);
        }
      }, 10000);
    }
    startVersionInterval();
    window.addEventListener('pagehide', function () {
      if (versionCheckInterval) { clearInterval(versionCheckInterval); versionCheckInterval = null; }
      if (progressTimer) { clearInterval(progressTimer); progressTimer = null; }
      if (safetyTimer) { clearTimeout(safetyTimer); safetyTimer = null; }
    });
    window.addEventListener('pageshow', function (ev) {
      if (ev && ev.persisted) startVersionInterval();
    });

    if (!('serviceWorker' in navigator)) return;
    var okProto = location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1';
    if (!okProto) return;

    try {
      navigator.serviceWorker.addEventListener('controllerchange', function () {
        if (navigator.onLine && !isShowing && !isGateOpen && !window.__lumenLockingOut) {
          runVersionCheck(false);
        }
      });
      navigator.serviceWorker.addEventListener('message', function (ev) {
        if (ev && ev.data && ev.data.type === 'SW_ACTIVATED_NEW_VERSION') {
          if (navigator.onLine && !isShowing && !isGateOpen && !window.__lumenLockingOut) {
            runVersionCheck(false);
          }
        }
      });
    } catch (e) {}

    function checkAndRegister() {
      if (window.__lumenLockingOut) return;
      navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' })
        .then(function (reg) {
          activeSwReg = reg;
          watchRegistration(reg);
          if (navigator.onLine) {
            reg.update().catch(function () {});
            runVersionCheck(false);
          }
          if (!swPostListenersBound) {
            swPostListenersBound = true;
            window.addEventListener('pageshow', function () {
              if (navigator.onLine && !window.__lumenLockingOut) {
                reg.update().catch(function () {});
                runVersionCheck(false);
              }
            });
            window.addEventListener('online', function () {
              if (!window.__lumenLockingOut) {
                reg.update().catch(function () {});
                runVersionCheck(false);
              }
            });
          }
        })
        .catch(function () {
          runVersionCheck(false);
        });
    }

    if (document.readyState !== 'loading') {
      checkAndRegister();
    } else {
      document.addEventListener('DOMContentLoaded', checkAndRegister);
    }
  }

  window.LumenUpdateScreen = {
    version: APP_VERSION,
    show: showUpdateOverlay,
    showGate: showMandatoryUpdateGate,
    hasValidSession: hasValidSession,
    checkUpdate: function () { return runVersionCheck(false); },
    forceCheckAndUpdate: function () { return runVersionCheck(true); },
    getHardReloadInfo: function () {
      var st = readHardReloadStats();
      return Object.assign({}, st, { justVerifiedEvent: justVerifiedEvent });
    },
    consumeVerifiedEvent: function () {
      var ev = justVerifiedEvent;
      justVerifiedEvent = null;
      return ev;
    },
    setAutoHardReloadEnabled: function (on) {
      try { localStorage.setItem(HARD_RELOAD_ENABLED_KEY, on === false ? '0' : '1'); } catch (e) {}
      return writeHardReloadStats({ enabled: on !== false, working: on !== false, status: on === false ? 'paused' : 'verified' });
    },
    triggerHardReloadNow: function (reason) {
      if (isShowing) return;
      showUpdateOverlay('Auto Hard Reloading app...');
      return clearAllAppCachesAndUpdateSW().then(function () {
        finishUpdateAndReturn(APP_VERSION, reason || 'manual-test');
      });
    },
    preloadAppShell: function (forceRefresh) {
      var sent = false;
      try {
        if ('serviceWorker' in navigator && navigator.serviceWorker.controller) {
          navigator.serviceWorker.controller.postMessage({ type: 'PRELOAD_APP_ALL', forceRefresh: Boolean(forceRefresh) });
          sent = true;
        }
      } catch (e) {}
      if (!sent) {
        ['./', './player', './vendor/tailwind.min.js', './vendor/lucide.min.js'].forEach(function (u) {
          try { fetch(u, { cache: forceRefresh ? 'reload' : 'force-cache' }).catch(function () {}); } catch (e) {}
        });
      }
      return Promise.resolve(true);
    }
  };

  init();
})();
