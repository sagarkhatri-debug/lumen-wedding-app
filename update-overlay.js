/* LUMEN MUSIC — Luxurious Auto-Update Waiting Screen (shared by index.html & player.html) */
(function () {
  'use strict';

  var OVERLAY_ID = 'lumenLuxuryUpdateOverlay';
  var RELOAD_GUARD_KEY = 'lumen_sw_reloaded';
  var SESSION_TOKEN_KEY = 'lumen_lounge_token';
  var SESSION_EXP_KEY = 'lumen_lounge_exp';
  var MIN_SHOW_MS = 1800;
  var MAX_WAIT_MS = 18000;

  var isShowing = false;
  var shownAt = 0;
  var progressTimer = null;
  var safetyTimer = null;
  var redirecting = false;
  var currentProgress = 12;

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
      '@keyframes lumenSpinSlow { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }',
      '@keyframes lumenPulseAura { 0%, 100% { opacity: 0.55; transform: scale(1); } 50% { opacity: 0.9; transform: scale(1.06); } }',
      '@keyframes lumenShimmerBar { 0% { background-position: 0% 50%; } 100% { background-position: 200% 50%; } }',
      '@keyframes lumenFloatIn { from { opacity: 0; transform: translateY(10px) scale(0.98); } to { opacity: 1; transform: translateY(0) scale(1); } }',
      '#' + OVERLAY_ID + ' {',
      '  position: fixed; inset: 0; z-index: 99999;',
      '  display: flex; align-items: center; justify-content: center; padding: 24px;',
      '  background: radial-gradient(circle at 20% 20%, rgba(124,58,237,0.22), transparent 46%),',
      '              radial-gradient(circle at 80% 80%, rgba(6,182,212,0.18), transparent 48%),',
      '              radial-gradient(circle at 50% 0%, rgba(251,191,36,0.12), transparent 42%),',
      '              linear-gradient(160deg, #07060d 0%, #0d0b1a 48%, #070913 100%);',
      '  color: #f8fafc;',
      '  font-family: "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;',
      '  opacity: 0; pointer-events: none; transition: opacity 0.35s ease;',
      '}',
      '#' + OVERLAY_ID + '.is-visible { opacity: 1; pointer-events: auto; }',
      '#' + OVERLAY_ID + ' .lumen-upd-card {',
      '  width: 100%; max-width: 410px; border-radius: 30px; padding: 34px 28px 28px;',
      '  text-align: center; position: relative; overflow: hidden;',
      '  background: linear-gradient(180deg, rgba(255,255,255,0.065) 0%, rgba(255,255,255,0.025) 100%);',
      '  border: 1px solid rgba(251,191,36,0.26);',
      '  box-shadow: 0 30px 90px rgba(0,0,0,0.68), inset 0 1px 0 rgba(255,255,255,0.14);',
      '  animation: lumenFloatIn 0.45s cubic-bezier(0.22,1,0.36,1) both;',
      '}',
      '#' + OVERLAY_ID + ' .lumen-upd-card::before {',
      '  content: ""; position: absolute; left: 18%; right: 18%; top: 0; height: 2px;',
      '  background: linear-gradient(90deg, transparent, rgba(251,191,36,0.9), rgba(139,92,246,0.9), transparent);',
      '}',
      '#' + OVERLAY_ID + ' .lumen-upd-emblem-wrap {',
      '  position: relative; width: 88px; height: 88px; margin: 0 auto 22px;',
      '  display: flex; align-items: center; justify-content: center;',
      '}',
      '#' + OVERLAY_ID + ' .lumen-upd-ring {',
      '  position: absolute; inset: 0; border-radius: 999px;',
      '  background: conic-gradient(from 0deg, rgba(251,191,36,0.95), rgba(139,92,246,0.95), rgba(6,182,212,0.9), rgba(251,191,36,0.12), rgba(251,191,36,0.95));',
      '  -webkit-mask: radial-gradient(farthest-side, transparent calc(100% - 3px), #000 calc(100% - 2px));',
      '  mask: radial-gradient(farthest-side, transparent calc(100% - 3px), #000 calc(100% - 2px));',
      '  animation: lumenSpinSlow 2.4s linear infinite;',
      '}',
      '#' + OVERLAY_ID + ' .lumen-upd-aura {',
      '  position: absolute; inset: 6px; border-radius: 999px;',
      '  background: radial-gradient(circle, rgba(139,92,246,0.34), rgba(251,191,36,0.12) 60%, transparent 72%);',
      '  animation: lumenPulseAura 2.2s ease-in-out infinite;',
      '}',
      '#' + OVERLAY_ID + ' .lumen-upd-core {',
      '  position: relative; width: 62px; height: 62px; border-radius: 20px;',
      '  background: linear-gradient(145deg, #1b1636, #0d1224);',
      '  border: 1px solid rgba(255,255,255,0.14);',
      '  display: flex; align-items: center; justify-content: center;',
      '  box-shadow: 0 12px 30px rgba(0,0,0,0.45);',
      '}',
      '#' + OVERLAY_ID + ' .lumen-upd-bars { display: flex; align-items: center; gap: 4px; height: 24px; }',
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
      '  box-shadow: 0 0 10px rgba(251,191,36,0.9);',
      '}',
      '#' + OVERLAY_ID + ' .lumen-upd-title {',
      '  margin: 0; font-size: 22px; font-weight: 800; letter-spacing: -0.02em;',
      '  background: linear-gradient(90deg, #ffffff 0%, #fde68a 52%, #c4b5fd 100%);',
      '  -webkit-background-clip: text; background-clip: text; color: transparent;',
      '}',
      '#' + OVERLAY_ID + ' .lumen-upd-status {',
      '  margin: 10px 0 18px; font-size: 13px; color: rgba(226,232,240,0.82); min-height: 20px;',
      '}',
      '#' + OVERLAY_ID + ' .lumen-upd-track {',
      '  width: 100%; height: 7px; border-radius: 999px; overflow: hidden;',
      '  background: rgba(255,255,255,0.09); border: 1px solid rgba(255,255,255,0.06);',
      '}',
      '#' + OVERLAY_ID + ' .lumen-upd-fill {',
      '  height: 100%; width: 12%; border-radius: 999px;',
      '  background: linear-gradient(90deg, #fbbf24, #a78bfa, #22d3ee, #fbbf24);',
      '  background-size: 200% 100%;',
      '  animation: lumenShimmerBar 2.1s linear infinite;',
      '  transition: width 0.45s cubic-bezier(0.22,1,0.36,1);',
      '}',
      '#' + OVERLAY_ID + ' .lumen-upd-meta {',
      '  display: flex; justify-content: space-between; align-items: center;',
      '  margin-top: 9px; font-size: 11px; color: rgba(148,163,184,0.92);',
      '}',
      '#' + OVERLAY_ID + ' .lumen-upd-safe {',
      '  margin: 18px 0 0; padding-top: 14px; border-top: 1px solid rgba(255,255,255,0.08);',
      '  font-size: 11px; color: rgba(148,163,184,0.9); line-height: 1.5;',
      '}',
      'html.low-ram #' + OVERLAY_ID + ' .lumen-upd-ring,',
      'html.low-ram #' + OVERLAY_ID + ' .lumen-upd-aura,',
      'html.low-ram #' + OVERLAY_ID + ' .lumen-upd-fill { animation: none; }'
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
      '    <div class="lumen-upd-aura"></div>',
      '    <div class="lumen-upd-ring"></div>',
      '    <div class="lumen-upd-core">',
      '      <div class="lumen-upd-bars">',
      '        <span style="height:10px"></span>',
      '        <span style="height:22px"></span>',
      '        <span style="height:16px"></span>',
      '        <span style="height:12px"></span>',
      '      </div>',
      '    </div>',
      '  </div>',
      '  <div class="lumen-upd-badge"><span class="lumen-upd-dot"></span><span>Lumen Music • Live Update</span></div>',
      '  <h2 class="lumen-upd-title">Upgrading Your Experience</h2>',
      '  <p class="lumen-upd-status" id="lumenUpdStatus">Preparing the latest studio update...</p>',
      '  <div class="lumen-upd-track"><div class="lumen-upd-fill" id="lumenUpdFill"></div></div>',
      '  <div class="lumen-upd-meta"><span id="lumenUpdHint">Please stay for a moment</span><span id="lumenUpdPct">12%</span></div>',
      '  <p class="lumen-upd-safe">Your songs, playlists &amp; offline library stay 100% safe.<br>Unlocked devices return directly without the lock screen.</p>',
      '</div>'
    ].join('');
    document.body.appendChild(el);
    return el;
  }

  function setStatus(text, pct, hint) {
    var statusEl = document.getElementById('lumenUpdStatus');
    var fillEl = document.getElementById('lumenUpdFill');
    var pctEl = document.getElementById('lumenUpdPct');
    var hintEl = document.getElementById('lumenUpdHint');
    if (typeof pct === 'number') {
      currentProgress = Math.max(currentProgress, Math.min(100, pct));
      if (fillEl) fillEl.style.width = currentProgress + '%';
      if (pctEl) pctEl.textContent = Math.round(currentProgress) + '%';
    }
    if (statusEl && text) statusEl.textContent = text;
    if (hintEl && hint) hintEl.textContent = hint;
  }

  function showUpdateOverlay(initialStatus) {
    if (isShowing) {
      if (initialStatus) setStatus(initialStatus);
      return;
    }
    isShowing = true;
    shownAt = Date.now();
    var el = ensureOverlay();
    requestAnimationFrame(function () { el.classList.add('is-visible'); });
    setStatus(initialStatus || 'New update detected — installing now...', 16, 'Updating smoothly');

    clearInterval(progressTimer);
    progressTimer = setInterval(function () {
      if (currentProgress < 42) {
        setStatus('Downloading fresh studio assets...', currentProgress + 6, 'Syncing files');
      } else if (currentProgress < 72) {
        setStatus('Polishing interface & audio engine...', currentProgress + 5, 'Almost ready');
      } else if (currentProgress < 92) {
        setStatus('Finalizing update...', currentProgress + 2, 'Just a second');
      }
    }, 450);

    clearTimeout(safetyTimer);
    safetyTimer = setTimeout(function () {
      finishUpdateAndReturn();
    }, MAX_WAIT_MS);
  }

  function finishUpdateAndReturn() {
    if (redirecting) return;
    redirecting = true;
    clearInterval(progressTimer);
    clearTimeout(safetyTimer);

    var unlocked = hasValidSession();
    setStatus(
      unlocked ? 'Update complete! Opening your music...' : 'Update complete! Redirecting to lock screen...',
      100,
      'Ready'
    );

    var elapsed = Date.now() - shownAt;
    var waitMore = Math.max(350, MIN_SHOW_MS - elapsed);

    setTimeout(function () {
      try { sessionStorage.setItem(RELOAD_GUARD_KEY, '1'); } catch (e) {}
      var target = unlocked ? './player.html' : './index.html';
      var isOnPlayer = /\/player\.html$/i.test(location.pathname);
      var isOnIndex = !isOnPlayer;
      if ((unlocked && isOnPlayer) || (!unlocked && isOnIndex)) {
        location.reload();
      } else {
        location.replace(target);
      }
    }, waitMore);
  }

  function askWaitingWorkerToActivate(reg) {
    if (reg && reg.waiting) {
      showUpdateOverlay('Installing latest Lumen Music update...');
      try { reg.waiting.postMessage({ type: 'SKIP_WAITING' }); } catch (e) {}
    }
  }

  function watchRegistration(reg) {
    if (!reg) return;
    askWaitingWorkerToActivate(reg);
    reg.addEventListener('updatefound', function () {
      var installing = reg.installing;
      if (!installing) return;
      // Only show full-screen updating page when a controller already exists (real update, not very first install)
      if (!navigator.serviceWorker.controller) return;
      showUpdateOverlay('New version found — updating Lumen Music...');
      installing.addEventListener('statechange', function () {
        if (installing.state === 'installed' && navigator.serviceWorker.controller) {
          setStatus('Activating updated version...', 88, 'Switching over');
          try { installing.postMessage({ type: 'SKIP_WAITING' }); } catch (e) {}
        }
      });
    });
  }

  function init() {
    if (!('serviceWorker' in navigator)) return;
    var okProto = location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1';
    if (!okProto) return;

    var hadController = Boolean(navigator.serviceWorker.controller);
    var alreadyReloaded = false;
    try {
      alreadyReloaded = sessionStorage.getItem(RELOAD_GUARD_KEY) === '1';
      if (alreadyReloaded) sessionStorage.removeItem(RELOAD_GUARD_KEY);
    } catch (e) {}

    navigator.serviceWorker.addEventListener('controllerchange', function () {
      if (!hadController) return;
      if (!isShowing) {
        showUpdateOverlay('Applying latest update...');
      }
      finishUpdateAndReturn();
    });

    function checkAndRegister() {
      navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' })
        .then(function (reg) {
          watchRegistration(reg);
          // Poll immediately when online so newly pushed updates are detected right away
          if (navigator.onLine) {
            reg.update().catch(function () {});
          }
          document.addEventListener('visibilitychange', function () {
            if (document.visibilityState === 'visible' && navigator.onLine) {
              reg.update().catch(function () {});
            }
          });
          // Periodic lightweight update check every 90 seconds while app is open
          setInterval(function () {
            if (navigator.onLine && !document.hidden) {
              reg.update().catch(function () {});
            }
          }, 90000);
        })
        .catch(function () {});
    }

    if (document.readyState === 'complete') {
      checkAndRegister();
    } else {
      window.addEventListener('load', checkAndRegister);
    }
  }

  // Expose optional manual preview/trigger for debugging if needed
  window.LumenUpdateScreen = {
    show: showUpdateOverlay,
    hasValidSession: hasValidSession
  };

  init();
})();
