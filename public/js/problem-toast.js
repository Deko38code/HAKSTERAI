/* Server problem toast — extracted from src/layouts/Layout.astro on 2026-12-28.
 * Moved out of the page HTML so the served document stays small: this
 * block used to be inline on every page and made the HTML 40–130 KB
 * heavier than the copy it actually carried. Loaded with defer from the
 * same position, so execution order against the other page scripts is
 * unchanged. Do not edit here without also checking that page. */
(() => {
        const problem = document.getElementById('haksterai-problem-toast');
        const message = document.getElementById('haksterai-problem-message');
        let lastProblem = '';
        const showProblem = (value) => {
          const text = String(value || 'An unexpected error occurred.').replace(/[\\r\\n\\t]+/g, ' ').slice(0, 900);
          if (!problem || !message || !text || text === lastProblem) return;
          lastProblem = text;
          message.textContent = text;
          problem.hidden = false;
        };
        window.addEventListener('error', (event) => showProblem(event.message || 'A page script failed to load.'));
        window.addEventListener('unhandledrejection', (event) => showProblem(event.reason?.message || event.reason || 'A background request failed.'));
        window.addEventListener('haksterai:problem', (event) => showProblem(event.detail?.message || event.detail));
        document.getElementById('haksterai-problem-close')?.addEventListener('click', () => { problem.hidden = true; });
        document.getElementById('haksterai-problem-copy')?.addEventListener('click', async () => {
          try { await navigator.clipboard.writeText(message.textContent || ''); } catch { showProblem('Clipboard access was blocked by this browser.'); }
        });
        document.getElementById('haksterai-problem-popout')?.addEventListener('click', () => {
          const win = window.open('', '_blank');
          if (!win) return showProblem('The browser blocked the pop-out window.');
          win.opener = null;
          const title = win.document.createElement('title'); title.textContent = 'HaksterAI problem details';
          const heading = win.document.createElement('h1'); heading.textContent = 'HaksterAI noticed a problem';
          const body = win.document.createElement('pre'); body.textContent = message.textContent || '';
          win.document.head.append(title); win.document.body.append(heading, body);
        });

        const update = document.getElementById('haksterai-update-toast');
        const updateDetail = document.getElementById('haksterai-update-detail');
        const currentBuild = document.documentElement.dataset.haksterBuild || '';
        const laterKey = 'haksterai-update-later-until';
        // How old the new build is, in plain words, from its build timestamp.
        const ago = (iso) => {
          const t = Date.parse(iso || '');
          if (!Number.isFinite(t)) return '';
          const secs = Math.max(0, Math.round((Date.now() - t) / 1000));
          if (secs < 60) return secs + 's ago';
          if (secs < 3600) return Math.round(secs / 60) + 'm ago';
          if (secs < 86400) return Math.round(secs / 3600) + 'h ago';
          return Math.round(secs / 86400) + 'd ago';
        };
        // Every update the widget surfaces is stamped and written to the server's
        // update log, so we can always see when each build went out and who saw it.
        const logUpdateSeen = (build, from) => {
          try {
            fetch('/api/version/seen', {
              method: 'POST',
              cache: 'no-store',
              credentials: 'same-origin',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ build, from, path: location.pathname, at: new Date().toISOString() }),
              keepalive: true,
            }).catch(() => {});
          } catch {}
        };
        // Runs for every signed-in user (owner and customers), every two minutes
        // while the tab is visible. Primary check: the tiny /api/version endpoint,
        // which reports the build id actually deployed. Fallback: re-fetch this
        // page and read its own build meta, for older servers without the endpoint.
        const remoteBuildId = async () => {
          try {
            const res = await fetch('/api/version?t=' + Date.now(), { cache: 'no-store', credentials: 'same-origin' });
            if (res.ok) {
              const data = await res.json();
              if (data && data.build) return String(data.build);
            }
          } catch { /* fall through to the page check */ }
          const url = new URL(location.pathname, location.origin);
          url.searchParams.set('_hakster_version_check', String(Date.now()));
          const response = await fetch(url, { cache: 'no-store', credentials: 'same-origin', headers: { 'x-hakster-version-check': '1' } });
          if (!response.ok) return '';
          const html = await response.text();
          const match = html.match(/<meta\s+name=["']haksterai-build["']\s+content=["']([^"']+)/i);
          return match ? match[1] : '';
        };
        let announcedBuild = '';
        const checkUpdate = async () => {
          if (!currentBuild || document.visibilityState !== 'visible') return;
          try {
            const latest = await remoteBuildId();
            if (!latest || latest === currentBuild) return;
            // Only a build the server is actually *ahead* on is an update. A page
            // stamped ahead of the id /api/version publishes (one build can carry
            // two ids milliseconds apart) has nothing to fetch, and reloading it
            // for that difference is a loop. ISO ids compare as times; anything
            // else (a git sha) falls back to plain inequality.
            const t = (v) => { const n = Date.parse(String(v || '')); return Number.isFinite(n) ? n : NaN; };
            const latestT = t(latest); const currentT = t(currentBuild);
            if (Number.isFinite(latestT) && Number.isFinite(currentT) && latestT <= currentT) return;
            // The Phantom server applet in the bottom-right corner owns the update
            // UI on every page that carries it (the same widget as junkalot.co).
            // This top banner stays as the fallback for pages without the applet,
            // and the "seen" log keeps recording either way.
            if (document.getElementById('phantom-server-applet')) {
              if (update && !update.hidden) { update.hidden = true; cancelAutoApply(); }
              if (announcedBuild !== latest) {
                announcedBuild = latest;
                logUpdateSeen(latest, currentBuild);
              }
              return;
            }
            const deferredUntil = Number(localStorage.getItem(laterKey) || 0);
            if (updateDetail) {
              const built = Number.isFinite(Date.parse(latest)) ? new Date(latest).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : latest;
              updateDetail.textContent = 'New build ' + built + (ago(latest) ? ' · ' + ago(latest) : '') + '.';
            }
            if (Date.now() >= deferredUntil && update) {
              update.hidden = false;
              armAutoApply();
            }
            if (announcedBuild !== latest) {
              announcedBuild = latest;
              logUpdateSeen(latest, currentBuild);
            }
          } catch { /* Offline checks are quiet; retry on the next interval. */ }
        };
        // Update never reloads blind. A blind reload can land in the half-second a
        // deploy restarts the server, which shows a dead page instead of the site.
        // So: ask the server first, and if it is restarting, keep this page alive
        // and let hakster-resume.js reload the moment it answers again.
        const updateNow = document.getElementById('haksterai-update-now');
        const applyUpdate = async () => {
          cancelAutoApply();
          localStorage.removeItem(laterKey);
          if (updateNow?.dataset.busy) return;
          if (updateNow) {
            updateNow.dataset.busy = '1';
            updateNow.textContent = 'Updating…';
            updateNow.style.opacity = '0.8';
          }
          let ok = false;
          try { ok = typeof window.haksterServerHealthy === 'function' ? await window.haksterServerHealthy() : true; } catch { ok = false; }
          if (ok) { location.reload(); return; }
          // Server is mid-restart: hand off to the resume helper, which retries and
          // reloads automatically when the new build is serving.
          if (typeof window.haksterUpdateWhenReady === 'function') {
            window.haksterUpdateWhenReady();
            if (updateNow) updateNow.textContent = 'Waiting…';
            return;
          }
          window.setTimeout(() => location.reload(), 4000);
        };
        updateNow?.addEventListener('click', applyUpdate);

        // Owner, 2026-11-21: "no updates waiting always need to auto apply" —
        // the fallback banner (pages without the applet) applies a ready build
        // on its own too. "Later" is a deliberate answer and cancels it. The
        // countdown is real and shown in the banner's detail line.
        const AUTO_APPLY_MS = 12000;
        let autoApplyTimer = 0;
        let autoApplyTick = 0;
        let autoApplyUntil = 0;
        let autoApplyBase = '';
        function cancelAutoApply() {
          if (autoApplyTimer) { clearTimeout(autoApplyTimer); autoApplyTimer = 0; }
          if (autoApplyTick) { clearInterval(autoApplyTick); autoApplyTick = 0; }
          autoApplyUntil = 0;
        }
        function armAutoApply() {
          if (autoApplyTimer || !update || update.hidden) return;
          autoApplyBase = String((updateDetail && updateDetail.textContent) || '')
            .replace(/\s*·\s*applies automatically.*$/, '')
            .replace(/\s*·\s*Update opens the new build.*$/, '');
          autoApplyUntil = Date.now() + AUTO_APPLY_MS;
          autoApplyTick = window.setInterval(() => {
            const left = Math.max(0, Math.ceil((autoApplyUntil - Date.now()) / 1000));
            if (updateDetail) updateDetail.textContent = autoApplyBase + (left > 0
              ? ' · applies automatically in ' + left + 's unless you click Later.'
              : ' · applying now…');
            if (left > 0) return;
            // Never reload over a focused form field — wait for quiet.
            const a = document.activeElement;
            const typing = !!(a && a.matches && a.matches('input,textarea,select,[contenteditable=""],[contenteditable="true"]'));
            if (typing) { autoApplyUntil = Date.now() + 5000; return; }
            cancelAutoApply();
            applyUpdate();
          }, 1000);
        }
        document.getElementById('haksterai-update-later')?.addEventListener('click', () => {
          // "Later" is a deliberate choice, so it cancels the one-minute auto-apply
          // and defers the banner for 30 minutes.
          cancelAutoApply();
          localStorage.setItem(laterKey, String(Date.now() + 30 * 60 * 1000));
          if (update) update.hidden = true;
        });
        window.setTimeout(checkUpdate, 15000);
        window.setInterval(checkUpdate, 120000);
        // Coming back to the tab counts as a fresh moment to check — no waiting
        // for the next two-minute tick.
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') checkUpdate();
        });
      })();
