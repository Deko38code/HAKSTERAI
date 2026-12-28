/* PWA install pill/card — extracted from src/layouts/Layout.astro on 2026-12-28.
 * Moved out of the page HTML so the served document stays small: this
 * block used to be inline on every page and made the HTML 40–130 KB
 * heavier than the copy it actually carried. Loaded with defer from the
 * same position, so execution order against the other page scripts is
 * unchanged. Do not edit here without also checking that page. */
(function () {
      var KEY = 'haksterai-pwa-dismissed';
      var state = window.__haksterInstall || (window.__haksterInstall = { evt: null, installed: false });
      var pill = document.getElementById('hakster-install-pill');
      var box = document.getElementById('hakster-install');
      if (!pill || !box) return;
      var go = document.getElementById('hakster-install-go');
      var no = document.getElementById('hakster-install-no');
      var title = document.getElementById('hakster-install-title');
      var copy = document.getElementById('hakster-install-copy');
      // Dismissal expires: the old permanent '1' marker is treated as expired so a pill that was
      // hidden once ("its not even showing pwa now") always comes back on its own. Owner (2026-11-22).
      var DISMISS_DAYS = 7;
      // Owner (2026-11-22): "the install shows with right lit but does nothing" / "not showing
      // widget popup either to install only in bar". Once the app is installed Chrome never
      // prompts again, so the pill used to come back and every tap after that dead-ended in
      // the manual fallback. A real install is now remembered permanently and the pill stays
      // gone; the '1' written under KEY used to mean "installed" but parsed as a 1 ms
      // timestamp, which is why the pill kept reappearing.
      var INSTALLED_KEY = 'haksterai-pwa-installed';
      var raw = null;
      try { raw = localStorage.getItem(KEY); } catch (e) {}
      // The old build wrote the literal '1' here on a successful install. That is an
      // install marker, not a timestamp: migrate it now, so a browser that installed
      // the app before this fix stops being offered it again.
      try { if (raw === '1') localStorage.setItem(INSTALLED_KEY, '1'); } catch (e) {}
      var installedBefore = false;
      try { installedBefore = localStorage.getItem(INSTALLED_KEY) === '1'; } catch (e) {}
      var dismissed = false;
      if (raw && raw !== '1') {
        var at = /^\d+$/.test(raw) ? parseInt(raw, 10) : 0;   // a real dismissal timestamp
        dismissed = at > 0 && (Date.now() - at) < DISMISS_DAYS * 86400000;
      }
      var standalone = false;
      try {
        standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
      } catch (e) {}
      function hide() { pill.hidden = true; box.hidden = true; }
      if (standalone || dismissed || state.installed || installedBefore) { hide(); return; }

      // If Chrome itself installed the app, our done handler never ran. Ask the
      // platform directly (the manifest lists this app as its own related
      // application); an installed app must never be offered again.
      try {
        if (typeof navigator.getInstalledRelatedApps === 'function') {
          navigator.getInstalledRelatedApps().then(function (apps) {
            if (apps && apps.length) {
              state.installed = true; state.evt = null;
              try { localStorage.setItem(INSTALLED_KEY, '1'); } catch (e) {}
              hide();
            }
          }).catch(function () {});
        }
      } catch (e) {}

      // Owner (2026-11-23): "phantomide and junkalot installed no issue". phantomide shows its
      // install button ONLY from inside beforeinstallprompt, so a visible button always installs.
      // Ours appeared at once, so a tap in the ~1-2 s before Chrome armed the event fell through to
      // the "Got it" instructions card. Gate the pill on the deferred prompt the same way phantomide
      // does: hidden until beforeinstallprompt has fired, then shown for a real, working install.
      var ua = navigator.userAgent || '';
      var ios = /iphone|ipad|ipod/i.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
      var android = /android/i.test(ua);
      var fallbackCopy = ios
        ? 'Open Share, then choose "Add to Home Screen".'
        : android
          ? 'Open the browser menu (⋮) and choose "Install app" or "Add to Home screen".'
          : 'Click the install icon at the right of the address bar, or open the browser menu (⋮) → "Cast, save, and share" → "Install page as app".';
      // Only offer install once Chrome has actually armed the prompt (state.evt) — phantomide parity.
      var showPill = function () { if (!dismissed && !state.installed && state.evt) pill.hidden = false; };
      showPill();
      window.addEventListener('hakster-install-ready', showPill);
      window.addEventListener('hakster-install-done', function () {
        state.installed = true; state.evt = null;
        try { localStorage.setItem(INSTALLED_KEY, '1'); localStorage.removeItem(KEY); } catch (e) {}
        hide();
      });

      var manualMode = false;
      function openCard() {
        if (!state.evt) { manualFallback(); return; }   // no prompt to call → say what to click
        manualMode = false;
        pill.hidden = true;
        box.hidden = false;
        title.textContent = 'Install HaksterAI';
        copy.textContent = 'One tap on your home screen, same site, no browser bar.';
        go.hidden = false;
        no.textContent = 'Not now';
      }
      function manualFallback() {
        state.evt = null;
        manualMode = true;
        pill.hidden = true;
        box.hidden = false;
        title.textContent = 'Install HaksterAI';
        copy.textContent = fallbackCopy;
        go.hidden = true;
        no.textContent = 'Got it';
      }

      // Owner (2026-11-22): "shows ... but does nothing". A tap that never becomes a
      // 'click' (touch handler eating it, or a scroll starting on the pill) must still
      // open the card, so pointerup opens it too and a click right after is ignored.
      var openedAt = 0;
      function onPillOpen(ev) {
        if (openedAt && Date.now() - openedAt < 700) return;
        openedAt = Date.now();
        if (ev && ev.cancelable) { try { ev.preventDefault(); } catch (e) {} }
        openCard();
      }
      pill.addEventListener('click', onPillOpen);
      pill.addEventListener('pointerup', onPillOpen);
      pill.addEventListener('touchend', onPillOpen, { passive: false });
      no.addEventListener('click', function () {
        // "Got it" on the manual-instructions card is not a dismissal — the pill comes
        // straight back so the next tap can retry. Only "Not now" on the real card
        // hides it for the 7-day window.
        if (!manualMode) { try { localStorage.setItem(KEY, String(Date.now())); } catch (e) {} }
        hide();
      });
      go.addEventListener('click', function () {
        var evt = state.evt;
        if (!evt || typeof evt.prompt !== 'function') { manualFallback(); return; }
        state.evt = null;              // a prompt object is single-use
        var answered = false;
        var done = function (choice) {
          if (answered) return;
          answered = true;
          if (choice && choice.outcome === 'accepted') {
            state.installed = true;
            try { localStorage.setItem(INSTALLED_KEY, '1'); localStorage.removeItem(KEY); } catch (e) {}
          }
          hide();
        };
        // Owner (2026-12-27): on Android the system install sheet stays on screen while the
        // user decides. The old 2.5 s timer fired regardless, so a slow tap stacked our own
        // "use the browser menu" card behind an install prompt that was already working, and a
        // successful install left the instruction card sitting there. Fall back only when no
        // dialog ever appeared; once prompt() resolves, userChoice (or appinstalled) owns it.
        var promptShown = false;
      try {
        var p = evt.prompt();
        if (p && p.then) p.then(
          function () { promptShown = true; hide(); },   // the sheet owns the screen now
          function () { if (!answered) { answered = true; manualFallback(); } }
        );
      } catch (err) { answered = true; manualFallback(); return; }
      if (evt.userChoice && evt.userChoice.then) evt.userChoice.then(done, function () { if (!answered) { answered = true; manualFallback(); } });
      // No dialog ever appeared: say what to click instead of leaving the click dead.
      setTimeout(function () { if (!answered && !promptShown) { answered = true; manualFallback(); } }, 2500);
      // Dialog shown but never answered (swiped away on Android): close quietly instead of
      // leaving the card pinned under a sheet the user already dismissed.
      setTimeout(function () { if (!answered) { answered = true; hide(); } }, 60000);

      });
    })();
