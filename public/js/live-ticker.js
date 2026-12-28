/* Live activity ticker — extracted from src/components/LiveTicker.astro on 2026-12-28.
 * Moved out of the page HTML so the served document stays small: this
 * block used to be inline on every page and made the HTML 40–130 KB
 * heavier than the copy it actually carried. Loaded with defer from the
 * same position, so execution order against the other page scripts is
 * unchanged. Do not edit here without also checking that page. */
(function () {
        var bar = document.getElementById('hk-ticker');
        if (!bar) return;
        var path = (window.location.pathname || '').replace(/\/+$/, '');
        if (path === '/admin' || path.indexOf('/admin/') === 0 || path === '/dashboard' ||
            path.indexOf('/dashboard/') === 0 || path.indexOf('/hakterm') === 0 ||
            path.indexOf('/terminal') === 0 || path.indexOf('/hack') === 0) return;
        var track = document.getElementById('hk-ticker-track');
        var onlineEl = document.getElementById('hk-ticker-online');
        var onlineLbl = document.getElementById('hk-ticker-online-lbl');
        var signupsEl = document.getElementById('hk-ticker-signups');
        var signupsWrap = document.getElementById('hk-ticker-signups-wrap');
        var bumpChip = document.getElementById('hk-ticker-bump');
        var tokensEl = document.getElementById('hk-ticker-tokens');
        var tokensWrap = document.getElementById('hk-ticker-tokens-wrap');
        var tokensChip = document.getElementById('hk-ticker-tokens-bump');
        var cliEl = document.getElementById('hk-ticker-cli');
        var cliWrap = document.getElementById('hk-ticker-cli-wrap');
        var viewport = bar.querySelector('.hk-ticker-viewport');
        if (!track || !onlineEl || !viewport) return;

        var fmt = function (n) { return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ','); };
        var compact = function (n) {
          if (n >= 1000000) { var m = n / 1000000; return (m >= 10 ? Math.round(m) : Math.round(m * 10) / 10) + 'M'; }
          if (n >= 10000) return Math.round(n / 1000) + 'K';
          return fmt(n);
        };

        var cliVersion = '';
        try { cliVersion = bar.getAttribute('data-cli-version') || ''; } catch (e) {}
        var buildId = '';
        try { buildId = document.documentElement.getAttribute('data-hakster-build') || ''; } catch (e) {}
        (function () {
          var m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(buildId);
          if (m) buildId = m[2] + '/' + m[3] + ' ' + m[4] + ':' + m[5] + 'Z';
        })();

        // Relative age, recomputed every second, so a signup reads "12s ago"
        // and keeps counting instead of freezing when the page loaded.
        function agoText(ts) {
          var d = Math.max(0, Math.floor(Date.now() / 1000) - ts);
          if (d < 5) return 'just now';
          if (d < 60) return d + 's ago';
          if (d < 3600) return Math.floor(d / 60) + 'm ago';
          if (d < 86400) return Math.floor(d / 3600) + 'h ago';
          return Math.floor(d / 86400) + 'd ago';
        }

        // Real facts only, strongest first: the live signup feed (first initial,
        // plan, age), then answers served. Tokens used to ride here as a static
        // item; it is now a headline figure that counts up (owner, 2026-12-19),
        // and one figure in one place is also what "no dupes" asked for.
        function makeItems(s) {
          var list = [];
          if (s && s.recent && s.recent.length) {
            for (var i = 0; i < s.recent.length && i < 4; i++) {
              var r = s.recent[i];
              if (!r || !r.ts) continue;
              list.push(['&#127881;', String(r.n || 'Someone'), 'signed up &middot; ' + String(r.plan || 'free') + ' ', r.ts]);
            }
          }
          if (s && s.totalRequests > 0) list.push(['&#129351;', compact(s.totalRequests), 'answers served']);
          if (buildId) list.push(['&#127959;', buildId, 'live build']);
          list.push(['&#129513;', 'HAKSTERAI-FLASH', 'runs every answer']);
          if (cliVersion) list.push(['&#9000;', 'hakster CLI', 'v' + cliVersion + ' &middot; always running']);
          list.push(['&#128230;', 'hakster CLI', 'installs from this site']);
          return list;
        }

        function itemsHtml(items, hidden) {
          var html = '';
          for (var i = 0; i < items.length; i++) {
            var it = items[i];
            var what = it[2];
            if (it[3]) what += '<span class="hk-ticker-ago" data-ts="' + it[3] + '">' + agoText(it[3]) + '</span>';
            html += '<span class="hk-ticker-item"' + (hidden ? ' aria-hidden="true"' : '') + '>' +
              '<span class="hk-ticker-ico" aria-hidden="true">' + it[0] + '</span>' +
              '<span class="hk-ticker-name">' + it[1] + '</span>' +
              '<span class="hk-ticker-what">' + what + '</span>' +
            '</span>';
          }
          return html;
        }

        var setW = 0, offset = 0, lastItems = null;
        function rebuild(items) {
          var prevW = setW;
          lastItems = items;
          var one = itemsHtml(items, false);
          track.innerHTML = '<span class="hk-ticker-set">' + one + '</span>';
          setW = track.firstElementChild ? track.firstElementChild.offsetWidth : 0;
          if (!setW) return;
          var vw = viewport.clientWidth || 1;
          var copies = Math.max(2, Math.ceil(vw / setW) + 1);
          var all = '';
          for (var i = 0; i < copies; i++) all += '<span class="hk-ticker-set"' + (i ? ' aria-hidden="true"' : '') + '>' + (i ? itemsHtml(items, true) : one) + '</span>';
          track.innerHTML = all;
          // Keep the scroll position (scaled if the strip width changed) so a
          // live refresh never snaps the marquee back to the start.
          if (prevW > 0 && setW > 0) offset = offset * (setW / prevW);
          if (offset <= -setW) offset += setW;
          if (offset > 0) offset = 0;
          track.style.transform = 'translate3d(' + offset.toFixed(2) + 'px,0,0)';
        }

        // Count-up tween for the headline figures. Presentation only — the number
        // rendered is always the value the server measured, never a made-up one.
        var nowFn = (window.performance && performance.now) ? function () { return performance.now(); } : function () { return Date.now(); };
        var raf = window.requestAnimationFrame ? function (f) { window.requestAnimationFrame(f); } : function (f) { setTimeout(function () { f(nowFn()); }, 16); };
        // A rise in a real counter is announced: the figure pops and a short
        // "+N" chip fades in beside it. Only an actual increase on a value the
        // page already showed triggers it, so the first paint (0 -> N) is silent.
        function tickUp(el, delta, chip, chipFmt) {
          if (!el || !(delta > 0)) return;
          if (!reduced) {
            el.classList.remove('hk-ticker-pop');
            void el.offsetWidth;
            el.classList.add('hk-ticker-pop');
          }
          if (chip && !reduced) {
            chip.textContent = '+' + (chipFmt ? chipFmt(delta) : delta);
            chip.classList.remove('hk-ticker-bump-show');
            void chip.offsetWidth;
            chip.classList.add('hk-ticker-bump-show');
            clearTimeout(chip._t);
            chip._t = setTimeout(function () { chip.classList.remove('hk-ticker-bump-show'); }, 1900);
          }
        }
        function setNum(el, target, fn, announce, chip, chipFmt) {
          if (!el) return;
          var from = parseFloat(el.getAttribute('data-v') || '0') || 0;
          if (!el.textContent || el.textContent === '—') el.textContent = fn(from);
          if (from === target) { el.setAttribute('data-v', String(target)); el.textContent = fn(target); return; }
          el.setAttribute('data-v', String(target));
          el.classList.remove('hk-ticker-flash');
          void el.offsetWidth;
          el.classList.add('hk-ticker-flash');
          if (announce && from > 0 && target > from) tickUp(el, target - from, chip, chipFmt);
          var start = nowFn();
          function step() {
            var p = Math.min(1, (nowFn() - start) / 650);
            var eased = 1 - Math.pow(1 - p, 3);
            el.textContent = fn(Math.round(from + (target - from) * eased));
            if (p < 1) raf(step); else { el.textContent = fn(target); publishHeight(); }
          }
          raf(step);
        }

        var SPEED = 32;
        var reduced = false;
        try { reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) {}
        var paused = false, lastT = 0;
        // The marquee only paints while the bar is on screen and the tab is
        // visible — a scrolled-away or background strip costs no frames.
        var inView = true;
        try {
          if (window.IntersectionObserver) {
            new IntersectionObserver(function (entries) {
              for (var ii = 0; ii < entries.length; ii++) inView = !!entries[ii].isIntersecting;
            }, { threshold: 0 }).observe(bar);
          }
        } catch (e) {}

        function frame(ts) {
          if (!lastT) lastT = ts;
          var dt = Math.min(0.1, (ts - lastT) / 1000);
          lastT = ts;
          if (!paused && !reduced && setW > 0 && inView && !document.hidden) {
            offset -= SPEED * dt;
            if (offset <= -setW) offset += setW;
            track.style.transform = 'translate3d(' + offset.toFixed(2) + 'px,0,0)';
          }
          window.requestAnimationFrame(frame);
        }

        var lastH = -1;
        function publishHeight() {
          document.documentElement.classList.add('hk-ticker-on');
          // Only write when the measured height actually changed, so the tween
          // and every poll cost no layout writes on a bar that has not moved.
          var h = bar.offsetHeight;
          if (h && h !== lastH) {
            lastH = h;
            document.documentElement.style.setProperty('--hk-ticker-h', h + 'px');
          }
        }

        var shown = false, lastSig = '', lastStats = null;
        function paint(s) {
          if (!s || typeof s !== 'object') return;
          lastStats = s;
          var hasOnline = !!(s.online && typeof s.online.now === 'number');
          if (!hasOnline && !(s.totalRequests > 0)) return;
          // Unhide BEFORE the first rebuild: a display:none bar measures 0 px,
          // so building the marquee while hidden leaves it stuck on one copy.
          if (!shown) { bar.hidden = false; shown = true; publishHeight(); }
          if (hasOnline) {
            setNum(onlineEl, s.online.now, fmt);
            if (onlineLbl) onlineLbl.textContent = 'online now';
          } else {
            setNum(onlineEl, s.totalRequests, fmt);
            if (onlineLbl) onlineLbl.textContent = 'requests served';
          }
          if (signupsEl && s.users && typeof s.users.total === 'number') {
            // A new signup raises the account total — announce that tick, it is
            // the one figure a visitor is meant to see move (owner, 2026-12-19).
            setNum(signupsEl, s.users.total, fmt, true, bumpChip, fmt);
            if (signupsWrap) signupsWrap.hidden = false;
          }
          // Tokens processed: the server's measured total, tweened up on every
          // real increase so the figure is visibly counting rather than a
          // frozen marquee string (owner, 2026-12-19: "tokens proccessed it live
          // counting"). The chip shows the real delta, compacted.
          if (tokensEl && typeof s.totalTokens === 'number' && s.totalTokens > 0) {
            setNum(tokensEl, s.totalTokens, fmt, true, tokensChip, compact);
            if (tokensWrap) tokensWrap.hidden = false;
          }
          // Active CLI sessions: a poll of /api/tui/status in the last 25 s on the
          // server, counted from per-process salted digests. Shown only when the
          // server reports it — an older server without the counter says nothing
          // rather than a made-up zero (§10, §13).
          if (cliEl && s.online && typeof s.online.cli === 'number') {
            setNum(cliEl, s.online.cli, fmt);
            if (cliWrap) cliWrap.hidden = false;
          }
          var items = makeItems(s);
          if (!items.length) return;
          var sig = items.map(function (it) { return it[0] + it[1] + it[2] + (it[3] || ''); }).join('|');
          if (sig !== lastSig) { lastSig = sig; rebuild(items); }
          // The tween changes digit widths, which can flip the wrap on a narrow
          // screen; republish the measured height so `main` is never covered.
          publishHeight();
        }

        // This browser TAB's own random id: it makes an open page a counted
        // visitor, so "online now" reflects real people on the site instead of
        // only accounts with a logged action. The id is kept in sessionStorage,
        // which is scoped to one browser tab and one origin — so navigating the
        // nav tabs keeps ONE id and the count stays flat, while a genuinely new
        // tab is a genuinely new open page and counts once (owner, 2026-12-19:
        // "each time i click tab the user counter goes up"). A fresh id per page
        // load inflated the figure by one per click until it aged out. Nothing
        // personal is stored — a random hex string with no name, address,
        // cookie or IP — and the server forgets it 45 s after the last poll
        // (§9, §25, §34).
        var LIVE_TAB_KEY = 'hk_live_tab_id';
        var tabId = '';
        try { tabId = String(sessionStorage.getItem(LIVE_TAB_KEY) || ''); } catch (e) { tabId = ''; }
        if (!/^[A-Za-z0-9_-]{6,64}$/.test(tabId)) {
          try {
            var buf = new Uint8Array(9);
            if (window.crypto && window.crypto.getRandomValues) window.crypto.getRandomValues(buf);
            else for (var bi = 0; bi < buf.length; bi++) buf[bi] = Math.floor(Math.random() * 256);
            tabId = Array.prototype.map.call(buf, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
            sessionStorage.setItem(LIVE_TAB_KEY, tabId);
          } catch (e) { tabId = ''; }
        }

        var lastLoad = 0;
        function load() {
          lastLoad = Date.now();
          try {
            fetch('/api/stats' + (tabId ? '?b=' + tabId : ''), {
              headers: { accept: 'application/json' },
              credentials: 'omit',
              cache: 'no-store'
            })
              .then(function (r) { return r.ok ? r.json() : null; })
              .then(paint)
              .catch(function () {});
          } catch (e) {}
        }

        // The CLI version reaches an already-open tab on its own (§39.3).
        // /cli/latest.json is computed per request from cli/package.json, so a
        // version bump shows here without a rebuild — on load, every 60 s while
        // the tab is visible, and when it comes back. Same three triggers the
        // removed hero badge used, now feeding the one banner the page keeps.
        function refreshVersion() {
          try {
            fetch('/cli/latest.json', { cache: 'no-store', credentials: 'omit' })
              .then(function (r) { return r.ok ? r.json() : null; })
              .then(function (j) {
                var v = j && typeof j.version === 'string' ? j.version.trim() : '';
                if (!v || !/^\d+\.\d+\.\d+/.test(v) || v === cliVersion) return;
                cliVersion = v;
                try { bar.setAttribute('data-cli-version', v); } catch (e) {}
                if (lastStats) {
                  var items = makeItems(lastStats);
                  // Rebuild only on a real change; the marquee keeps its offset.
                  if (items.length) { lastSig = ''; rebuild(items); publishHeight(); }
                }
              })
              .catch(function () {});
          } catch (e) {}
        }
        refreshVersion();
        window.setInterval(function () { if (!document.hidden) refreshVersion(); }, 60000);

        load();
        // Live: figures refresh every 8 s while the page is visible; a hidden
        // tab backs off to one poll every ~32 s, which keeps the tab inside the
        // server's 45 s presence window (so the online count stays honest)
        // while cutting background traffic by about three quarters (owner,
        // 2026-12-19: "the live banner runs smooth not making server lag").
        // Coming back to the tab refreshes at once. The ages are rendered from
        // local state, so the 1 s ticker pauses while hidden too.
        window.setInterval(function () {
          if (document.hidden && Date.now() - lastLoad < 30000) return;
          load();
        }, 8000);
        window.setInterval(function () {
          if (document.hidden) return;
          var nodes = track.querySelectorAll('.hk-ticker-ago[data-ts]');
          for (var i = 0; i < nodes.length; i++) {
            var ts = parseInt(nodes[i].getAttribute('data-ts'), 10);
            if (ts) nodes[i].textContent = agoText(ts);
          }
        }, 1000);
        document.addEventListener('visibilitychange', function () {
          if (!document.hidden) { load(); refreshVersion(); }
        });
        bar.addEventListener('mouseenter', function () { paused = true; });
        bar.addEventListener('mouseleave', function () { paused = false; });
        window.addEventListener('resize', function () {
          publishHeight();
          if (lastItems) rebuild(lastItems);
        });
        window.addEventListener('load', publishHeight);
        if (!reduced) window.requestAnimationFrame(frame);
      })();
