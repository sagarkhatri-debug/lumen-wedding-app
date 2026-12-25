/* LUMEN MUSIC — Smooth Glitch-Free Auto-Update Waiting Screen */
(function () {
  'use strict';

  var APP_VERSION = '83';
  var OVERLAY_ID = 'lumenLuxuryUpdateOverlay';
  var RELOAD_GUARD_KEY = 'lumen_sw_reloaded_ts';
  var RELOAD_VER_KEY = 'lumen_sw_reloaded_ver';
  var SESSION_TOKEN_KEY = 'lumen_lounge_token';
  var SESSION_EXP_KEY = 'lumen_lounge_exp';
  var MIN_SHOW_MS = 1400;
  var MAX_WAIT_MS = 28000;
  var COOLDOWN_MS = 12000;

  var isShowing = false;
  var isFinishing = false;
  var pendingRemoteVer = '';
  var shownAt = 0;
  var progressTimer = null;
  var safetyTimer = null;
  var currentProgress = 0.14;
  var lastHiddenAt = 0;
  var versionCheckInFlight = false;

  // Clean one-time ?_u=<ver> cache-bust param from address bar after reloading
  try {
    var curUrl = new URL(location.href);
    if (curUrl.searchParams.has('_u')) {
      curUrl.searchParams.delete('_u');
      history.replaceState(null, '', curUrl.pathname + curUrl.search + curUrl.hash);
    }
  } catch (e) {}

  function isInPostUpdateCooldown() {
    try {
      var ts = Number(sessionStorage.getItem(RELOAD_GUARD_KEY) || localStorage.getItem(RELOAD_GUARD_KEY) || 0);
      return Boolean(ts && (Date.now() - ts) < COOLDOWN_MS);
    } catch (e) {
      return false;
    }
  }

  function alreadyTriedVersion(ver) {
    if (!ver) return false;
    try {
      var lastVer = sessionStorage.getItem(RELOAD_VER_KEY) || '';
      var ts = Number(sessionStorage.getItem(RELOAD_GUARD_KEY) || 0);
      return lastVer === String(ver) && Boolean(ts && (Date.now() - ts) < 90000);
    } catch (e) {
      return false;
    }
  }

  function markUpdateReloadDone(ver) {
    var nowStr = String(Date.now());
    try { sessionStorage.setItem(RELOAD_GUARD_KEY, nowStr); } catch (e) {}
    try { localStorage.setItem(RELOAD_GUARD_KEY, nowStr); } catch (e) {}
    if (ver) {
      try { sessionStorage.setItem(RELOAD_VER_KEY, String(ver)); } catch (e) {}
    }
  }

  function clearAllAppCachesAndUpdateSW() {
    var tasks = [];
    if ('caches' in window) {
      tasks.push(
        caches.keys().then(function (keys) {
          return Promise.all(keys.map(function (k) { return caches.delete(k); }));
        }).catch(function () {})
      );
    }
    if ('serviceWorker' in navigator) {
      tasks.push(
        navigator.serviceWorker.getRegistrations().then(function (regs) {
          return Promise.all(regs.map(function (r) {
            try { if (r.waiting) r.waiting.postMessage({ type: 'SKIP_WAITING' }); } catch (e) {}
            try { if (r.active) r.active.postMessage({ type: 'CLEAR_ALL_CACHES' }); } catch (e) {}
            return r.update().catch(function () {});
          }));
        }).catch(function () {})
      );
    }
    return Promise.all(tasks);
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

  function injectStyles() {
    if (document.getElementById('lumenLuxuryUpdateStyles')) return;
    var style = document.createElement('style');
    style.id = 'lumenLuxuryUpdateStyles';
    style.textContent = [
      '@keyframes lumenSpinSmooth { from { transform: rotate3d(0,0,1,0deg); } to { transform: rotate3d(0,0,1,360deg); } }',
      '#' + OVERLAY_ID + ' {',
      '  position: fixed; inset: 0; z-index: 99999;',
      '  display: flex; align-items: center; justify-content: center; padding: 24px;',
      '  background-color: #07060d;',
      '  background-image: radial-gradient(circle at 20% 20%, rgba(124,58,237,0.22), transparent 48%),',
      '                    radial-gradient(circle at 80% 80%, rgba(6,182,212,0.18), transparent 48%),',
      '                    radial-gradient(circle at 50% 0%, rgba(251,191,36,0.14), transparent 42%);',
      '  color: #f8fafc;',
      '  font-family: "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;',
      '  opacity: 0; pointer-events: none; transition: opacity 0.24s ease;',
      '  will-change: opacity;',
      '}',
      '#' + OVERLAY_ID + '.is-visible { opacity: 1; pointer-events: auto; }',
      '#' + OVERLAY_ID + ' .lumen-upd-card {',
      '  width: 100%; max-width: 400px; border-radius: 28px; padding: 32px 26px 26px;',
      '  text-align: center; position: relative; overflow: hidden;',
      '  background: rgba(18, 16, 32, 0.96);',
      '  border: 1px solid rgba(251,191,36,0.28);',
      '  box-shadow: 0 28px 80px rgba(0,0,0,0.72), inset 0 1px 0 rgba(255,255,255,0.14);',
      '  transform: translate3d(0, 6px, 0); transition: transform 0.28s cubic-bezier(0.22,1,0.36,1);',
      '}',
      '#' + OVERLAY_ID + '.is-visible .lumen-upd-card { transform: translate3d(0, 0, 0); }',
      '#' + OVERLAY_ID + ' .lumen-upd-card::before {',
      '  content: ""; position: absolute; left: 18%; right: 18%; top: 0; height: 2px;',
      '  background: linear-gradient(90deg, transparent, rgba(251,191,36,0.9), rgba(139,92,246,0.9), transparent);',
      '}',
      '#' + OVERLAY_ID + ' .lumen-upd-emblem-wrap {',
      '  position: relative; width: 84px; height: 84px; margin: 0 auto 20px;',
      '  display: flex; align-items: center; justify-content: center;',
      '}',
      '#' + OVERLAY_ID + ' .lumen-upd-ring {',
      '  position: absolute; inset: 0; border-radius: 999px;',
      '  background: conic-gradient(from 0deg, rgba(251,191,36,0.95), rgba(139,92,246,0.95), rgba(6,182,212,0.9), rgba(251,191,36,0.12), rgba(251,191,36,0.95));',
      '  -webkit-mask: radial-gradient(farthest-side, transparent calc(100% - 3px), #000 calc(100% - 2px));',
      '  mask: radial-gradient(farthest-side, transparent calc(100% - 3px), #000 calc(100% - 2px));',
      '  animation: lumenSpinSmooth 1.9s linear infinite;',
      '  will-change: transform;',
      '}',
      '#' + OVERLAY_ID + ' .lumen-upd-core {',
      '  position: relative; width: 58px; height: 58px; border-radius: 18px;',
      '  background: linear-gradient(145deg, #1b1636, #0d1224);',
      '  border: 1px solid rgba(255,255,255,0.14);',
      '  display: flex; align-items: center; justify-content: center;',
      '  box-shadow: 0 12px 26px rgba(0,0,0,0.45);',
      '}',
      '#' + OVERLAY_ID + ' .lumen-upd-bars { display: flex; align-items: center; gap: 4px; height: 22px; }',
      '#' + OVERLAY_ID + ' .lumen-upd-bars span {',
      '  width: 4px; border-radius: 999px;',
      '  background: linear-gradient(180deg, #fde68a, #a78bfa, #22d3ee);',
      '}',
      '#' + OVERLAY_ID + ' .lumen-upd-badge {',
      '  display: inline-flex; align-items: center; gap: 6px;',
      '  padding: 5px 12px; border-radius: 999px; margin-bottom: 12px;',
      '  font-size: 10px; font-weight: 700; letter-spacing: 0.16em; text-transform: uppercase;',
      '  color: #fde68a; background: rgba(251,191,36,0.12); border: 1px solid rgba(251,191,36,0.28);',
      '}',
      '#' + OVERLAY_ID + ' .lumen-upd-dot {',
      '  width: 6px; height: 6px; border-radius: 999px; background: #fbbf24;',
      '}',
      '#' + OVERLAY_ID + ' .lumen-upd-title {',
      '  margin: 0; font-size: 21px; font-weight: 800; letter-spacing: -0.02em;',
      '  background: linear-gradient(90deg, #ffffff 0%, #fde68a 52%, #c4b5fd 100%);',
      '  -webkit-background-clip: text; background-clip: text; color: transparent;',
      '}',
      '#' + OVERLAY_ID + ' .lumen-upd-status {',
      '  margin: 9px 0 18px; font-size: 13px; color: rgba(226,232,240,0.86); min-height: 20px;',
      '}',
      '#' + OVERLAY_ID + ' .lumen-upd-track {',
      '  width: 100%; height: 7px; border-radius: 999px; overflow: hidden;',
      '  background: rgba(255,255,255,0.10); border: 1px solid rgba(255,255,255,0.06);',
      '}',
      '#' + OVERLAY_ID + ' .lumen-upd-fill {',
      '  height: 100%; width: 100%; border-radius: 999px;',
      '  transform-origin: left center; transform: scaleX(0.14);',
      '  background: linear-gradient(90deg, #fbbf24, #a78bfa, #22d3ee);',
      '  transition: transform 0.35s cubic-bezier(0.22,1,0.36,1);',
      '  will-change: transform;',
      '}',
      '#' + OVERLAY_ID + ' .lumen-upd-meta {',
      '  display: flex; justify-content: space-between; align-items: center;',
      '  margin-top: 9px; font-size: 11px; color: rgba(148,163,184,0.92);',
      '}',
      '#' + OVERLAY_ID + ' .lumen-upd-safe {',
      '  margin: 18px 0 0; padding-top: 14px; border-top: 1px solid rgba(255,255,255,0.08);',
      '  font-size: 11px; color: rgba(148,163,184,0.9); line-height: 1.5;',
      '}'
    ].join('\n');
    document.head.appendChild(style);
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
      '  <div class="lumen-upd-badge"><span class="lumen-upd-dot"></span><span>Lumen Music • Updating</span></div>',
      '  <h2 class="lumen-upd-title">Upgrading Your Experience</h2>',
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
    var el = ensureOverlay();
    // Force clean frame before adding .is-visible so fade-in never skips or flickers
    void el.offsetWidth;
    el.classList.add('is-visible');
    setStatus(initialStatus || 'New update detected — installing now...', 0.16, 'Updating smoothly');

    clearInterval(progressTimer);
    progressTimer = setInterval(function () {
      if (isFinishing || window.__lumenLockingOut) return;
      if (currentProgress < 0.44) {
        setStatus('Downloading fresh studio assets...', currentProgress + 0.05, 'Syncing files');
      } else if (currentProgress < 0.76) {
        setStatus('Polishing interface & audio engine...', currentProgress + 0.04, 'Almost ready');
      } else if (currentProgress < 0.92) {
        setStatus('Finishing update activation...', currentProgress + 0.015, 'Just a moment');
      }
    }, 520);

    clearTimeout(safetyTimer);
    safetyTimer = setTimeout(finishUpdateAndReturn, MAX_WAIT_MS);
  }

  function hideOverlayCleanly() {
    clearInterval(progressTimer);
    clearTimeout(safetyTimer);
    var el = document.getElementById(OVERLAY_ID);
    if (el) {
      el.classList.remove('is-visible');
      setTimeout(function () { try { el.remove(); } catch (e) {} }, 280);
    }
    isShowing = false;
    isFinishing = false;
  }

  function finishUpdateAndReturn(targetVer) {
    if (window.__lumenLockingOut) {
      hideOverlayCleanly();
      return;
    }
    if (isFinishing) return;
    isFinishing = true;
    clearInterval(progressTimer);
    clearTimeout(safetyTimer);
    var v = String(targetVer || pendingRemoteVer || APP_VERSION);
    markUpdateReloadDone(v);

    var unlocked = hasValidSession();
    setStatus(
      unlocked ? 'Update complete! Opening your music...' : 'Update complete! Ready to sign in...',
      1,
      'Complete'
    );

    var elapsed = Date.now() - shownAt;
    var waitMore = Math.max(420, MIN_SHOW_MS - elapsed);

    setTimeout(function () {
      if (window.__lumenLockingOut) return;
      var base = unlocked ? './player' : './';
      location.replace(base + '?_u=' + encodeURIComponent(v) + '_' + Date.now().toString(36));
    }, waitMore);
  }

  function runVersionCheck(manual) {
    if (versionCheckInFlight || isFinishing || window.__lumenLockingOut || !navigator.onLine) {
      return Promise.resolve({ updated: false, version: APP_VERSION });
    }
    if (!manual && isInPostUpdateCooldown()) {
      return Promise.resolve({ updated: false, version: APP_VERSION });
    }
    versionCheckInFlight = true;
    return fetch('./version.json?t=' + Date.now(), { cache: 'no-store' })
      .then(function (r) { return r && r.ok ? r.json() : null; })
      .then(function (data) {
        var remoteVer = data && data.version ? String(data.version).trim() : '';
        var needsUpdate = Boolean(remoteVer && remoteVer !== APP_VERSION && (manual || !alreadyTriedVersion(remoteVer)));
        if (needsUpdate || manual) {
          if (needsUpdate) {
            pendingRemoteVer = remoteVer;
            showUpdateOverlay('New update (v' + remoteVer + ') found — refreshing...');
            return clearAllAppCachesAndUpdateSW().then(function () {
              finishUpdateAndReturn(remoteVer);
              return { updated: true, version: remoteVer };
            });
          }
          // Manual tap even when version matches: clear stale caches & reload cleanly
          showUpdateOverlay('Checking & refreshing app files...');
          return clearAllAppCachesAndUpdateSW().then(function () {
            finishUpdateAndReturn(remoteVer || APP_VERSION);
            return { updated: true, version: remoteVer || APP_VERSION };
          });
        }
        return { updated: false, version: remoteVer || APP_VERSION };
      })
      .catch(function () {
        if (manual) {
          showUpdateOverlay('Refreshing app cache...');
          return clearAllAppCachesAndUpdateSW().then(function () {
            finishUpdateAndReturn(APP_VERSION);
            return { updated: true, version: APP_VERSION };
          });
        }
        return { updated: false, version: APP_VERSION };
      })
      .finally(function () {
        versionCheckInFlight = false;
      });
  }

  function watchInstallingWorker(worker) {
    if (!worker || window.__lumenLockingOut) return;
    showUpdateOverlay('Downloading latest Lumen Music update...');
    worker.addEventListener('statechange', function () {
      if (window.__lumenLockingOut) {
        hideOverlayCleanly();
        return;
      }
      if (worker.state === 'installed' && navigator.serviceWorker.controller) {
        setStatus('Activating updated version...', 0.88, 'Switching over');
        try { worker.postMessage({ type: 'SKIP_WAITING' }); } catch (e) {}
      } else if (worker.state === 'activated') {
        finishUpdateAndReturn();
      } else if (worker.state === 'redundant' && isShowing && !isFinishing) {
        hideOverlayCleanly();
      }
    });
  }

  function watchRegistration(reg) {
    if (!reg || window.__lumenLockingOut) return;
    if (reg.waiting && navigator.serviceWorker.controller && !isInPostUpdateCooldown()) {
      showUpdateOverlay('Installing latest Lumen Music update...');
      try { reg.waiting.postMessage({ type: 'SKIP_WAITING' }); } catch (e) {}
      return;
    }
    if (reg.installing && navigator.serviceWorker.controller && !isInPostUpdateCooldown()) {
      watchInstallingWorker(reg.installing);
    }
    reg.addEventListener('updatefound', function () {
      var installing = reg.installing;
      if (!installing || !navigator.serviceWorker.controller || isInPostUpdateCooldown() || window.__lumenLockingOut) return;
      watchInstallingWorker(installing);
    });
  }

  function init() {
    if (!('serviceWorker' in navigator)) return;
    var okProto = location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1';
    if (!okProto) return;

    var hadController = Boolean(navigator.serviceWorker.controller);

    navigator.serviceWorker.addEventListener('controllerchange', function () {
      if (!hadController || window.__lumenLockingOut || isInPostUpdateCooldown()) return;
      if (!isShowing) showUpdateOverlay('Applying latest update...');
      setTimeout(finishUpdateAndReturn, 180);
    });

    function checkAndRegister() {
      if (window.__lumenLockingOut) return;
      navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' })
        .then(function (reg) {
          watchRegistration(reg);
          if (navigator.onLine && !isInPostUpdateCooldown()) {
            reg.update().catch(function () {});
            runVersionCheck(false);
          }
          document.addEventListener('visibilitychange', function () {
            if (document.visibilityState === 'hidden') {
              lastHiddenAt = Date.now();
              return;
            }
            if (
              document.visibilityState === 'visible' &&
              navigator.onLine &&
              !window.__lumenLockingOut &&
              !isInPostUpdateCooldown() &&
              (Date.now() - lastHiddenAt) > 5000
            ) {
              reg.update().catch(function () {});
              runVersionCheck(false);
            }
          });
          window.addEventListener('pageshow', function () {
            if (navigator.onLine && !window.__lumenLockingOut && !isInPostUpdateCooldown()) {
              reg.update().catch(function () {});
              runVersionCheck(false);
            }
          });
          window.addEventListener('online', function () {
            if (!window.__lumenLockingOut && !isInPostUpdateCooldown()) {
              reg.update().catch(function () {});
              runVersionCheck(false);
            }
          });
          setInterval(function () {
            if (navigator.onLine && !document.hidden && !isShowing && !window.__lumenLockingOut && !isInPostUpdateCooldown()) {
              reg.update().catch(function () {});
              runVersionCheck(false);
            }
          }, 120000);
        })
        .catch(function () {
          runVersionCheck(false);
        });
    }

    if (document.readyState === 'complete') {
      checkAndRegister();
    } else {
      window.addEventListener('load', checkAndRegister);
    }
  }

  window.LumenUpdateScreen = {
    version: APP_VERSION,
    show: showUpdateOverlay,
    hasValidSession: hasValidSession,
    checkUpdate: function () { return runVersionCheck(false); },
    forceCheckAndUpdate: function () { return runVersionCheck(true); }
  };

  init();
})();
