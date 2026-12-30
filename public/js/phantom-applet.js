/* Phantom server applet (build/update status card) — extracted from src/layouts/Layout.astro on 2026-12-28.
 * Moved out of the page HTML so the served document stays small: this
 * block used to be inline on every page and made the HTML 40–130 KB
 * heavier than the copy it actually carried. Loaded with defer from the
 * same position, so execution order against the other page scripts is
 * unchanged. Do not edit here without also checking that page. */
(() => {
        const root = document.getElementById('phantom-server-applet');
        if (!root) return;
        // No real data yet: the rings spin until the first frame lands.
        root.dataset.ready = '0';
        const el = (id) => document.getElementById(id);
        const iconEl = el('psa-icon');
        const titleEl = el('psa-title');
        const detailEl = el('psa-detail');
        const debugEl = el('psa-debug');
        const debugBodyEl = el('psa-debug-body');
        const debugScopeEl = el('psa-debug-scope');
        const siteBuildEl = el('psa-site-build');
        const buildTimeEl = el('psa-build-time');
        const uptimeEl = el('psa-uptime');
        const serverEl = el('psa-server');
        const pendingEl = el('psa-pending');
        const checkedEl = el('psa-checked');
        const actionsEl = el('psa-actions');
        const updateBtn = el('psa-update-now');
        const laterBtn = el('psa-later');
        const barEl = el('psa-bar');
        const ghostEl = el('psa-ghost');
        const barTrackEl = el('psa-bar-track');
        const barFillEl = el('psa-bar-fill');
        const barLabelEl = el('psa-bar-label');
        const barPctEl = el('psa-bar-pct');
        const chipTitleEl = el('psa-chip-title');
        const chipCodeEl = el('psa-chip-code');
        // Live build feed (spinner / progress / stability). Same measured data
        // the isolated preview streams — nothing here is simulated.
        const liveEl = el('psa-live');
        const stageEl = el('psa-stage');
        const clockEl = el('psa-clock');
        const elapsedEl = el('psa-elapsed');
        const etaEl = el('psa-eta');
        const updatesEl = el('psa-updates');
        const termEl = el('psa-term');
        const termBodyEl = el('psa-term-body');
        const termToggleEl = el('psa-term-toggle');
        const errorEl = el('psa-error');
        const stabEl = el('psa-stab');
        const stabStateEl = el('psa-stab-state');
        const stabDetailEl = el('psa-stab-detail');
        const stabCornerEl = el('psa-stab-corner');
        const stabCornerTextEl = el('psa-stab-corner-text');
        const tabPctEl = el('psa-tab-pct');
        const live = { job: null, stability: null, at: 0, connected: false, audited: {}, lastStage: '', lastState: '', closedBuild: '', jobBase: null, stabBase: null, firstTryAt: 0, noFrameReported: false, openTimer: 0, lastSeq: 0, failedAt: 0 };
        // Build-terminal UI state, declared before setMode reads it.
        let termExpanded = false;

        // Same timings junkalot.co runs, so both sites behave identically.
        const POLL_MS = 2000;          // live-feed re-poll: a pushed build shows within ~2 s
        const CHECK_MS = 10000;        // version check cycle: the "Checked" cell counts 0→10 s, then restarts (owner, 2026-11-21: "make the checked time go to 10 and restart")
        const FEED_MS = 5000;          // live applet feed re-poll cadence
        const OFFLINE_AFTER = 3;       // three misses (~6 s) means the site really is not answering
        const DOCK_AFTER_MS = 10000;   // up-to-date card stays 10 s, then docks to a chip
        // Owner, 2026-11-22: "the widget is showing when it builds but real fast
        // is why cant see it". An update card now stays up long enough to read
        // and to watch its measured bar, then docks to the chip that keeps the
        // ▲ until the tab applies it.
        const UPDATE_CARD_DWELL_MS = 20000;
        const NO_UPDATE_CLOSE_MS = 4000; // nothing pending: tuck away fast (owner, 2026-11-22)
        const HIDE_AFTER_MS = 20000;   // chip stays 20 s, then tucks into the edge tab
        const CLOSE_AFTER_UPDATE_MS = 5000; // junkalot's done-hide: a finished update closes its card in 5 s
        // Owner spec (2026-11-21, "FIX LIVE UPDATE APPLET, HARD REFRESH, QUEUE
        // AND AUTO-HIDE"): a VERIFIED completion shows its success state for
        // about two seconds, then fades and closes. This is deliberately
        // shorter than CLOSE_AFTER_UPDATE_MS above; the 5 s figure stays for
        // junkalot-parity announcements, the 2 s figure governs the build's
        // own completion.
        const SUCCESS_CLOSE_MS = 2000;
        // A build that FAILED shows its error briefly and then closes; the
        // details stay in the server audit log and in this build's frames.
        const FAILED_CLOSE_MS = 6000;
        const LATER_MS = 30 * 60 * 1000;
        const LATER_KEY = 'phantom-applet-later';
        // Owner, 2026-11-21: "if haksterai.com has update queing need to be
        // applied after no click assumes" / "no updates waiting always need to
        // auto apply" — a ready update is never left waiting for a click. It
        // applies itself a few seconds after it is announced. Typing or a
        // focused form field is an answer, so the reload waits for a quiet
        // moment instead of landing under someone's hands.
        const AUTO_APPLY_MS = 12000;        // owner: "12 sec auto apply feat"
        const AUTO_APPLY_QUIET_MS = 5000;   // after a real click/key, wait this long
        const AUTO_APPLY_FOCUS_MAX_MS = 60000; // a focused field holds it at most this long
        // One apply per build per tab (owner, 2026-12-30: the admin dashboard
        // "keeps updating threw applet"). An apply is a reload; if the reloaded
        // page still reports the build this tab already reloaded for, reloading
        // again cannot change anything — that is a loop, so the applet rests on
        // the tab and says so instead. Keyed by build, so the next real build
        // clears it by itself.
        const APPLY_GUARD_KEY = 'phantom-applet-apply-guard';
        const APPLY_GUARD_MS = 10 * 60 * 1000;

        let state = 'checking';
        let serverApplying = false;
        // A build the server is deliberately NOT applying yet. The server now
        // reports `cliAttached` and a `holdReason` (serverBuild.js: a queued
        // build waits out a live CLI session instead of bouncing it). Showing
        // that honestly matters: a held build that reads as "waiting" looks
        // stuck, and the drop that follows a forced apply looks like a crash
        // from the sofa. Null when nothing is holding. Never inferred — the
        // reason string comes from the server's own report.
        let serverHold = null;
        let misses = 0;
        let wasOffline = false;
        let lastCheck = 0;
        // A page refresh announces a ready update once; later checks only update
        // the chip (owner, 2026-11-21: "when refreshed the pg etc only should pop
        // out if update is ready only").
        let firstVersionCheck = true;
        // Debug strip state — counted from real frames and real fetch failures,
        // never estimated (owner, 2026-11-21: "add debugger strip on applet to
        // find issue").
        const dbg = { frames: 0, errors: 0, lastFrameAt: 0, lastSnap: null };
        let dockTimer = 0;
        let dockPending = false;   // a close is already scheduled; polls must not push it out
        let dockDelay = 0;         // how far away that pending close is, so a sooner one can replace it
        let hideTimer = 0;
        let readyBuild = '';
        let busy = false;
        // Auto-apply clock (see AUTO_APPLY_MS): armed when a newer build is
        // detected, cleared the moment this tab is on that build, the visitor
        // postpones, or the update stops being newer.
        let autoApplyAt = 0;
        let autoApplyBuild = '';
        let autoApplyTimer = 0;
        let lastInputAt = 0;   // 0 = nobody has touched this page yet
        let readySinceAt = 0;  // when this tab first saw the build as newer
        // Owner, 2026-11-22: "fix the widget to open on live updates with
        // progress 1-100". While a new build is being verified, the applet
        // shows the monitor's own window (configuredSec / remainingSec) as a
        // measured 1-100 bar instead of an empty panel. null = not verifying.
        let verifyWindow = null;
        // Owner, 2026-11-22: "bra its not staying closed on hard refreshes".
        // A page that nobody has touched cannot have the card opened on it
        // automatically. The flag flips on the first real pointer, touch or key
        // on this page; a click on the tab opens it regardless (expand()).
        // openReason records which path opened the card, for the debug strip
        // and the headless checks — it never changes what is displayed.
        let pageEngaged = false;
        let openReason = '';
        // Owner, 2026-12-30: the update card landed on top of the per-message
        // Copy button in chat views. A chat surface owns the bottom-right of the
        // screen, so on one the applet behaves like it does on the main page: it
        // never opens the card by itself (the edge tab carries the ▲ for a
        // waiting update) and a card that was already open retracts. Clicking the
        // tab still expands it on demand.
        const chatSurface = () => {
          try {
            const overlay = document.getElementById('chat-overlay');
            if (overlay && !overlay.hidden && overlay.getClientRects().length) return true;
            const msgs = document.getElementById('messages-area');
            if (msgs && !msgs.classList.contains('hidden') && msgs.getClientRects().length) return true;
            if (document.querySelector('.haksterai-chat-frame')) return true;
            return false;
          } catch { return false; }
        };

        // Owner, 2026-12-30: "the update applet shows over copy button in all
        // chats". A chat surface owns the bottom-right of the screen — the
        // per-message Copy / Paste and code-block copy actions live there, and
        // both the card and the resting edge tab landed on top of them. The card
        // already refused to open on a chat; now the whole applet auto-hides
        // here and comes back the instant the chat view is left. Updates still
        // apply on their own — this only takes the applet out of the way.
        const syncChatVisibility = () => {
          try {
            if (chatSurface()) {
              if (root.dataset.onchat !== '1') { root.dataset.onchat = '1'; publishHeight(); }
            } else if (root.dataset.onchat) {
              delete root.dataset.onchat;
              publishHeight();
            }
          } catch {}
        };
        // A tab that reloaded itself for an update shows the finished line once,
        // on the build it landed on. sessionStorage survives the reload and the
        // marker is removed the moment it is read, so it never repeats.
        const APPLIED_KEY = 'phantom-applet-applied';
        let appliedNoteUntil = 0;
        // How long the little circle may show a verification check after an
        // update passed inspection. Set only from measured state, never on a
        // timer alone (owner, 2026-11-21: "on applet make circle when update is
        // done a check for verification" / "when stable").
        let verifiedUntil = 0;
        let appliedMarker = null;
        try { appliedMarker = JSON.parse(sessionStorage.getItem(APPLIED_KEY) || 'null'); sessionStorage.removeItem(APPLIED_KEY); } catch { appliedMarker = null; }
        let queuedShown = '';      // which queued server update already opened the card
        let pollTimer = 0;

        const pageBuildNow = () => document.documentElement.dataset.haksterBuild || '';
        const short = (v) => {
          const s = String(v || '');
          return s.length > 18 ? s.slice(0, 8) + '…' + s.slice(-6) : (s || '—');
        };
        // Build ids are ISO timestamps. In the grid the clock part is what a
        // reader needs; the full id stays in the element's title.
        const shortClock = (v) => {
          const s = String(v || '');
          const t = Date.parse(s);
          if (!Number.isFinite(t) || s.length < 16) return short(v);
          const d = new Date(t);
          return pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes()) + ':' + pad2(d.getUTCSeconds()) + 'Z';
        };
        const ago = (ts) => {
          const secs = Math.max(0, Math.round((Date.now() - ts) / 1000));
          if (secs < 60) return secs + 's ago';
          if (secs < 3600) return Math.round(secs / 60) + 'm ago';
          return Math.round(secs / 3600) + 'h ago';
        };

        // Real build time and real server uptime, taken straight from the live
        // snapshot (build.builtAt is the moment dist/index.html was written;
        // server.uptimeSec is the running server's own process uptime). The
        // uptime is re-painted once a second from that measured base, so the
        // corner shows a clock that climbs — not a number frozen at page load.
        const pad2 = (n) => String(n).padStart(2, '0');
        // Bottom-right corner of the card: when the builds were measured
        // stable. It repeats the monitor's own state and verification stamp —
        // a green light plus a check only when the monitor says STABLE, amber
        // while the window verifies, red on DEGRADED/FAILED, grey when nothing
        // has been measured yet (owner, 2026-11-21: "add when are builds are
        // stable on card", "add it to bottom right corner off card", "with
        // check when stable green light"). No guess is ever painted here.
        const paintStabCorner = (stateIn) => {
          if (!stabCornerEl || !stabCornerTextEl) return;
          const stab = live.stability || {};
          const s = String(stateIn || stab.state || 'UNKNOWN');
          stabCornerEl.dataset.state = s;
          stabCornerEl.hidden = false;
          let text;
          if (s === 'STABLE') {
            const at = stab.timestamps && stab.timestamps.buildFirstStableAt
              ? new Date(stab.timestamps.buildFirstStableAt) : null;
            const stamp = at && !Number.isNaN(at.getTime())
              ? pad2(at.getUTCHours()) + ':' + pad2(at.getUTCMinutes()) + 'Z' : null;
            text = '✓ builds stable' + (stamp ? ' · ' + stamp : '');
          } else if (s === 'VERIFYING') {
            const b = live.stabBase;
            const left = b && b.remaining != null ? Math.max(0, b.remaining - (Date.now() - b.at) / 1000) : null;
            text = 'verifying builds' + (left != null ? ' · ' + fmtSecs(left) : '');
          } else if (s === 'UNKNOWN') {
            text = 'builds UNKNOWN';
          } else {
            text = 'builds ' + s;
          }
          stabCornerTextEl.textContent = text;
          stabCornerEl.title = 'Build stability ' + s + ' — measured by the stability monitor';
        };
        // The "finished" line, shared by the poll, the reload note and stability
        // frames so none of them can disagree about the word stable (§10).
        const stabilityTail = () => {
          const stab = live.stability || {};
          const s = String(stab.state || '');
          const at = stab.timestamps && stab.timestamps.buildFirstStableAt
            ? new Date(stab.timestamps.buildFirstStableAt) : null;
          const stamp = at && !Number.isNaN(at.getTime())
            ? pad2(at.getUTCHours()) + ':' + pad2(at.getUTCMinutes()) + ':' + pad2(at.getUTCSeconds()) + 'Z' : null;
          return s === 'STABLE' ? ' · stable' + (stamp ? ' (verified ' + stamp + ')' : '')
            : (s === 'VERIFYING' ? ' · verifying stability' : '');
        };
        // Four-point inspection of the finished build (owner, 2026-11-21: "must
        // pass 4 point inspection", "all checks", "when stable"). Every point is
        // measured from the status payload — none of them is assumed:
        //   1. the build this tab is serving is the build the server reports
        //   2. the stability monitor says STABLE for it
        //   3. every stability check it ran is passing
        //   4. the watchdog's evidence is fresh (not stale)
        const inspectionFor = () => {
          const stab = live.stability || {};
          const ev = stab.evidence || {};
          const wd = stab.watchdog || {};
          const page = pageBuildNow();
          const deployed = String((stab.timestamps && stab.timestamps.deployedBuildId) || '');
          const checks = Number(ev.checks) || 0;
          const passing = Number(ev.passing) || 0;
          return [
            { id: 'build served', ok: !!page && deployed === page },
            { id: 'stability verified', ok: String(stab.state || '') === 'STABLE' },
            { id: 'all checks passing', ok: checks > 0 && passing >= checks },
            { id: 'watchdog fresh', ok: wd.stale === false },
          ];
        };
        // The four checkpoints are taken 12 s apart (owner, 2026-11-21: "each
        // checkpoint 12 sec appart"): point N is only stamped once it measures
        // true AND at least N×12 s have passed since the inspection started.
        // A point that stops being true loses its stamp, so a degraded build
        // never keeps a check it no longer earns.
        const INSPECTION_STEP_MS = 12000;
        let inspection = { startedAt: 0, doneAt: [0, 0, 0, 0] };
        let inspectionTimer = 0;

        const inspectionProgress = () => {
          const pts = inspectionFor();
          const now = Date.now();
          pts.forEach((p, i) => {
            if (!inspection.startedAt || !p.ok) {
              inspection.doneAt[i] = 0;
            } else if (!inspection.doneAt[i] && now - inspection.startedAt >= i * INSPECTION_STEP_MS) {
              inspection.doneAt[i] = now;
            }
          });
          const done = inspection.doneAt.filter(Boolean).length;
          const all = pts.every((p) => p.ok) && done === pts.length;
          const nextAt = inspection.startedAt
            ? inspection.startedAt + done * INSPECTION_STEP_MS : null;
          const nextIn = nextAt && !all ? Math.max(0, Math.ceil((nextAt - now) / 1000)) : null;
          return { pts, done, all, nextIn, missing: pts.filter((p) => !p.ok).map((p) => p.id) };
        };
        const inspectionText = () => {
          const p = inspectionProgress();
          if (p.all) return ' · 4/4 inspection passed';
          if (!inspection.startedAt) return ' · inspection not started';
          return ' · inspection ' + p.done + '/4'
            + (p.nextIn != null && p.nextIn > 0 ? ' — checkpoint ' + (p.done + 1) + ' of 4 in ' + p.nextIn + 's' : '')
            + (p.missing.length ? ' — waiting on ' + p.missing.join(', ') : '');
        };
        const paintVerified = () => {
          const p = inspectionProgress();
          // The check window opens only while the finished-update note is up —
          // a verified update, not a permanent badge on an idle widget.
          if (p.all && appliedNoteUntil > Date.now()) {
            verifiedUntil = Math.max(verifiedUntil, Date.now() + CLOSE_AFTER_UPDATE_MS + 60000);
          }
          const show = p.all && verifiedUntil > Date.now();
          root.dataset.verified = show ? '1' : '0';
          return show;
        };
        const startInspection = () => {
          inspection = { startedAt: Date.now(), doneAt: [0, 0, 0, 0] };
          verifiedUntil = 0;
          root.dataset.verified = '0';
          clearTimeout(inspectionTimer); inspectionTimer = 0;
          const tick = () => {
            inspectionTimer = 0;
            paintVerified();
            const finished = inspectionProgress().all || appliedNoteUntil <= Date.now();
            if (root.dataset.state === 'live' && detailEl) detailEl.textContent = appliedTextFor(pageBuildNow());
            if (!finished) inspectionTimer = window.setTimeout(tick, 1000);
          };
          inspectionTimer = window.setTimeout(tick, 1000);
        };
        const appliedTextFor = (build) => 'Update applied' + inspectionText()
          + (inspectionProgress().all ? stabilityTail() : '')
          + ' — site build ' + shortClock(build) + ', server current.';
        const fmtBuildTime = (iso) => {
          const t = Date.parse(String(iso || ''));
          if (!Number.isFinite(t)) return '';
          const d = new Date(t);
          const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()];
          return d.getUTCDate() + ' ' + month + ' ' + pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes()) + ' UTC';
        };
        const fmtUptime = (secs) => {
          if (!Number.isFinite(secs) || secs < 0) return '';
          const total = Math.floor(secs);
          const d = Math.floor(total / 86400);
          const h = Math.floor((total % 86400) / 3600);
          const m = Math.floor((total % 3600) / 60);
          const s = total % 60;
          if (d) return d + 'd ' + h + 'h ' + pad2(m) + 'm';
          if (h) return h + 'h ' + pad2(m) + 'm ' + pad2(s) + 's';
          return m + 'm ' + pad2(s) + 's';
        };
        let uptimeBase = null;   // { sec: measured uptime, at: when the frame arrived }
        const paintBuildTime = (build) => {
          if (!buildTimeEl || !build || !build.builtAt) return;
          const shown = fmtBuildTime(build.builtAt);
          if (!shown) return;
          buildTimeEl.textContent = shown;
          const age = Number.isFinite(Number(build.ageSec)) ? Number(build.ageSec) : Math.max(0, Math.round((Date.now() - Date.parse(build.builtAt)) / 1000));
          buildTimeEl.title = build.builtAt + (Number.isFinite(age) ? ' · ' + fmtUptime(age) + ' ago' : '');
        };
        const paintUptime = () => {
          if (!uptimeEl || !uptimeBase) return;
          const secs = uptimeBase.sec + (Date.now() - uptimeBase.at) / 1000;
          uptimeEl.textContent = fmtUptime(secs);
          uptimeEl.title = 'haksterai server process uptime, measured on the server';
        };
        const paintLiveMeta = (snap) => {
          if (!snap || typeof snap !== 'object') return;
          paintBuildTime(snap.build);
          const secs = Number(snap.server && snap.server.uptimeSec);
          if (Number.isFinite(secs) && secs >= 0) {
            // The feed caches its snapshot for a few seconds, so a poll can
            // arrive with an earlier measurement than one already on screen.
            // Taking it ticks the clock backwards (owner, 2026-11-21: "time
            // keeps going forward then back"). Uptime only moves forward; a
            // large drop is a real restart and does reset it.
            const shown = uptimeBase ? uptimeBase.sec + (Date.now() - uptimeBase.at) / 1000 : null;
            if (shown === null || secs >= shown || shown - secs > 60) {
              uptimeBase = { sec: secs, at: Date.now() };
              paintUptime();
            }
          }
        };

        // Builder decoder: plain English from the raw builder frame. Percent and
        // ETA are printed only when the builder reported them; a missing value is
        // named unknown rather than guessed (§10).
        const decodeBuilder = (job) => {
          if (!job || typeof job !== 'object') return 'no builder frame';
          const bits = [String(job.state || 'UNKNOWN')];
          const pct = Number(job.percent);
          bits.push(Number.isFinite(pct) ? 'measured ' + Math.round(pct) + '%' : 'percent not reported');
          const stage = job.stage && (job.stage.label || job.stage.id);
          const stages = Array.isArray(job.stages) ? job.stages : [];
          const done = stages.filter((s) => s && s.status === 'done').length;
          if (stage) bits.push('stage ' + stage + (stages.length ? ' (' + done + '/' + stages.length + ' done)' : ''));
          else if (stages.length) bits.push('stages ' + done + '/' + stages.length + ' done');
          if (Number.isFinite(Number(job.elapsedSec))) bits.push('elapsed ' + fmtSecs(Number(job.elapsedSec)));
          if (Number.isFinite(Number(job.etaSec))) bits.push('ETA ~' + fmtSecs(Number(job.etaSec)) + (job.etaBasis ? ' from ' + String(job.etaBasis) : ''));
          else bits.push('ETA unknown');
          if (job.error) bits.push('error: ' + String(job.error).slice(0, 60));
          return bits.join(' · ');
        };

        // Debug strip: every line is a value the applet actually received.
        const paintDebug = () => {
          if (!debugBodyEl) return;
          const snap = dbg.lastSnap;
          const lines = [];
          const row = (key, value) => lines.push(key.padEnd(8) + ' ' + value);
          row('scope', snap ? String(snap.scope || 'public') : 'no frame yet');
          row('frames', dbg.frames + ' received · ' + (dbg.lastFrameAt ? Math.max(0, Math.round((Date.now() - dbg.lastFrameAt) / 1000)) + 's ago' : 'none'));
          row('poll', 'check ' + Math.round(CHECK_MS / 1000) + 's · feed ' + Math.round(FEED_MS / 1000) + 's · errors ' + dbg.errors + ' · misses ' + misses);
          // Why the card is open, and whether this page has been touched yet.
          // Owner, 2026-11-22: if a refresh ever opens the card again, this row
          // names the path that did it and whether the page had been used.
          row('open', (openReason || 'shut') + ' · engaged ' + (pageEngaged ? 'yes' : 'no') + ' · load ' + (firstVersionCheck ? 'pending' : 'done'));
          // Watch CPU: the server's own measured load and heap, when this scope
          // carries them (public view does not — it says so instead of guessing).
          if (snap && snap.server && Number.isFinite(Number(snap.server.load1))) {
            const cores = Number(snap.server.cores) || null;
            row('cpu', 'load ' + Number(snap.server.load1).toFixed(2) + (cores ? '/' + cores + ' cores' : '') + (Number.isFinite(Number(snap.server.heapPct)) ? ' · heap ' + snap.server.heapPct + '%' : ''));
          } else row('cpu', 'not in this scope');
          const st = snap && snap.stability;
          if (st) {
            row('state', String(st.state || 'unknown'));
            row('reason', String(st.reason || '—'));
            const ev = st.evidence;
            if (ev) row('evidence', ev.passing + '/' + ev.checks + ' pass · measured ' + (ev.measured == null ? '?' : ev.measured) + ' · pass ratio ' + ev.ratio + ' · evidence ratio ' + (ev.evidenceRatio == null ? ev.ratio : ev.evidenceRatio));
            const heal = st.heal;
            if (heal) row('heal', (heal.healed && heal.healed.length ? 'retry saved ' + heal.healed.join(',') : 'no retry needed') + (heal.escalated && heal.escalated.length ? ' · escalated ' + heal.escalated.join(',') : '') + ' · retry only, no restart');
            const wd = st.watchdog;
            if (wd) row('watchdog', (wd.stale ? 'STALE' : 'ok') + ' · evidence ' + (wd.evidenceAgeSec == null ? '?' : wd.evidenceAgeSec) + 's old');
            else row('watchdog', 'not exposed in this scope');
            const win = st.window || {};
            if (win.remainingSec != null) row('window', Math.round(win.remainingSec) + 's left of ' + win.configuredSec + 's' + (win.approved ? ' · approved' : ' · NOT approved'));
            for (const c of (st.checks || [])) row('check', c.id + ' = ' + c.status + (c.detail ? ' — ' + c.detail : ''));
          }
          row('build', 'page ' + short(pageBuildNow()) + ' · server ' + short(snap && snap.build && snap.build.id));
          if (snap && snap.server && Number.isFinite(Number(snap.server.uptimeSec))) row('uptime', fmtUptime(Number(snap.server.uptimeSec)));
          if (snap && snap.job) row('job', String(snap.job.state || '?') + (snap.job.label ? ' — ' + snap.job.label : ''));
          // Builder decoder (owner, 2026-11-21: "add builder decoder"): the raw
          // builder frame turned into one plain-English line. Only fields the
          // builder actually sent are decoded; anything missing says unknown.
          if (snap && snap.job) row('builder', decodeBuilder(snap.job));
          // Learned build timings: medians of recorded builds only, never estimates.
          const pat = snap && snap.pattern;
          if (pat) {
            row('pattern', pat.sampledBuilds + ' build' + (pat.sampledBuilds === 1 ? '' : 's') + ' · median ' + fmtSecs(Math.round(pat.medianTotalMs / 1000))
              + (pat.slowestStage ? ' · slowest ' + pat.slowestStage.id + ' ' + fmtSecs(Math.round(pat.slowestStage.medianMs / 1000)) : '')
              + (pat.trend ? ' · ' + pat.trend : ''));
          } else row('pattern', 'no recorded builds yet');
          debugBodyEl.textContent = lines.join('\n');
          if (debugScopeEl) debugScopeEl.textContent = snap ? String(snap.scope || 'public') : 'no frame';
        };
        const toggleDebug = () => {
          if (!debugEl) return;
          const open = debugEl.hidden;
          debugEl.hidden = !open;
          if (stabEl) { stabEl.setAttribute('aria-expanded', open ? 'true' : 'false'); stabEl.title = open ? 'Tap to close the debug strip' : 'Tap to open the debug strip'; }
          if (open) paintDebug();
        };

        // Grid-width clock: hours and minutes only for the server cell; the full
        // timestamp stays available in the title.
        const clockHM = (v) => {
          const t = Date.parse(String(v || ''));
          if (!Number.isFinite(t)) return short(v);
          const d = new Date(t);
          return pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes()) + 'Z';
        };

        const readLater = () => {
          try {
            const raw = JSON.parse(localStorage.getItem(LATER_KEY) || 'null');
            return raw && Number.isFinite(raw.until) && raw.until > Date.now() ? raw : null;
          } catch { return null; }
        };
        const setLater = (build) => {
          try { localStorage.setItem(LATER_KEY, JSON.stringify({ until: Date.now() + LATER_MS, build })); } catch {}
        };
        const clearLater = () => { try { localStorage.removeItem(LATER_KEY); } catch {} };

        // ── reload-loop guard ────────────────────────────────────────────
        // An auto-apply is a reload. If the page comes back still reporting the
        // same build, a second reload would do exactly nothing — so this tab
        // applies once per build and then leaves the update to a human.
        const applyGuard = () => {
          try {
            const g = JSON.parse(localStorage.getItem(APPLY_GUARD_KEY) || 'null');
            if (!g || !g.build || !Number.isFinite(Number(g.at))) return null;
            return Date.now() - Number(g.at) < APPLY_GUARD_MS ? g : null;
          } catch { return null; }
        };
        const guardHolds = (build) => {
          const g = applyGuard();
          return !!(g && build && String(g.build) === String(build));
        };
        const markApplied = (build) => {
          if (!build) return;
          try { localStorage.setItem(APPLY_GUARD_KEY, JSON.stringify({ build: String(build), at: Date.now() })); } catch {}
        };

        // ── automatic apply ──────────────────────────────────────────────
        // A ready build is applied, not parked. The countdown shown in the
        // detail line is computed from this clock, so what the card says and
        // what happens are the same number (§10).
        const editableFocused = () => {
          try {
            const a = document.activeElement;
            return !!(a && a.matches && a.matches('input,textarea,select,[contenteditable=""],[contenteditable="true"]'));
          } catch { return false; }
        };
        const quietEnough = () => {
          // A page nobody has touched is quiet; a focused field starts its own
          // clock at focus, and an abandoned focus never parks the update
          // forever (AUTO_APPLY_FOCUS_MAX_MS).
          const since = lastInputAt ? Date.now() - lastInputAt : Infinity;
          return editableFocused() ? since >= AUTO_APPLY_FOCUS_MAX_MS : since >= AUTO_APPLY_QUIET_MS;
        };
        const autoApplyLeftSec = () => (autoApplyAt ? Math.max(0, Math.ceil((autoApplyAt - Date.now()) / 1000)) : 0);
        // The card's progress bar, copied from Junkalot's update applet word for
        // word (owner, 2026-11-21: "my widget is missing progress bar while
        // updateing like junkalots has", "copy code word for word"): same track,
        // gradient fill, shine sweep, indeterminate pulse, aria attributes and
        // label row. The RULE is Junkalot's too — only a real measurement is a
        // percentage; everything else is indeterminate and shows no number
        // (§10, "real counts timers no fabs ever").
        const paintBar = () => {
          if (!barEl || !barTrackEl || !barFillEl) return;
          const applying = state === 'applying' || serverApplying;
          const readyish = state === 'ready' && !!readyBuild;
          const job = live.job || null;
          // Spec (owner 2026-11-21): the progress bar is for RUNNING work
          // only. A QUEUED deployment never paints a bar, percentage or
          // countdown — and an idle card never shows a bar at all, so a full
          // track can never be mistaken for invented 100% progress.
          const running = !!(job && (job.state === 'RUNNING'
            || (job.state === 'VERIFYING' && String(job.status || '') !== 'completed')));
          // A build sitting in the stability window is real, measured work: the
          // monitor publishes how far through its window it is, so the card can
          // count 1→100 instead of showing nothing while it waits.
          const verifying = !!(readyish && verifyWindow && verifyWindow.totalSec > 0);
          const visible = applying || running || (readyish && !!autoApplyAt) || verifying;
          // Junkalot spins the card's ghost while the deploy is working —
          // its DEPLOY_WORKING list starts at "queued" and runs through
          // "verifying"; once it is done the ghost stands still
          // (src/components/UpdateToast.tsx, copied 2026-11-22).
          if (ghostEl) ghostEl.classList.toggle('phantom-spin', applying || running || readyish || state === 'queued');
          barEl.hidden = !visible;
          if (!visible) return;
          let value = 0;
          let indeterminate = true;
          let label;
          if (applying || running) {
            const pct = job && job.percent != null && Number.isFinite(Number(job.percent))
              ? Math.max(0, Math.min(100, Math.round(Number(job.percent)))) : null;
            indeterminate = pct == null;
            value = pct == null ? 0 : pct;
            label = (job && job.stage && job.stage.label) || 'Applying update';
          } else if (verifying) {
            // Measured: elapsed part of the stability monitor's own window.
            const { totalSec, leftSec } = verifyWindow;
            value = Math.max(1, Math.min(99, Math.round(((totalSec - leftSec) / totalSec) * 100)));
            indeterminate = false;
            label = 'Verifying build — ' + leftSec + 's left';
          } else {
            // readyish: the verified-update reload countdown — a measured
            // number of seconds to a real reload, never a build percentage.
            const left = autoApplyLeftSec();
            value = Math.max(0, Math.min(100, Math.round(((AUTO_APPLY_MS / 1000 - left) / (AUTO_APPLY_MS / 1000)) * 100)));
            indeterminate = false;
            label = left > 0 ? 'Waiting for the reload' : 'Applying now';
          }
          if (indeterminate) barTrackEl.removeAttribute('aria-valuenow');
          else barTrackEl.setAttribute('aria-valuenow', String(value));
          // An indeterminate bar carries no number at all: the accessible value
          // says the server has not measured progress, so a screen reader never
          // hears an invented percentage (owner spec 2026-11-21).
          barTrackEl.setAttribute('aria-valuetext', indeterminate
            ? label + ' — the server reports no measured percentage'
            : label + ' ' + value + '%');
          barFillEl.className = indeterminate ? 'jl-fill jl-indeterminate' : 'jl-fill';
          barFillEl.style.width = indeterminate ? '100%' : value + '%';
          if (barLabelEl) barLabelEl.textContent = label;
          if (barPctEl) { barPctEl.hidden = indeterminate; barPctEl.textContent = value + '%'; }
        };
        const cancelAutoApply = () => {
          if (autoApplyTimer) { clearTimeout(autoApplyTimer); autoApplyTimer = 0; }
          autoApplyAt = 0;
          autoApplyBuild = '';
        };
        // The card's ready line is the countdown — one composition so the
        // version poll and the one-second clock cannot disagree.
        const paintReadyDetail = () => {
          if (!detailEl || state !== 'ready' || !readyBuild || readLater()) return;
          if (guardHolds(readyBuild)) {
            // This tab already reloaded for this build and came back on the same
            // one. Say that plainly instead of promising a countdown that would
            // only reload it again (§10: no invented progress, no silent loop).
            detailEl.textContent = 'Build ' + short(readyBuild) + ' is live — this tab is still on '
              + short(pageBuildNow()) + ' after one reload. Reload the page yourself when you are ready.';
            return;
          }
          const left = autoApplyLeftSec();
          detailEl.textContent = 'Update ready — page build ' + short(readyBuild) + ' is live; this tab is on ' + short(pageBuildNow())
            + (left > 0
              ? '. Applying automatically in ' + left + 's — click Later to postpone.'
              : (quietEnough() ? '. Applying now…' : '. Waiting for a quiet moment — applying as soon as you are not typing.'));
        };
        const tickAutoApply = () => {
          autoApplyTimer = 0;
          if (!autoApplyAt) return;
          if (state !== 'ready' || !readyBuild || readyBuild !== autoApplyBuild || readLater()) { cancelAutoApply(); return; }
          paintReadyDetail();
          paintBar();
          if (autoApplyLeftSec() > 0) { autoApplyTimer = window.setTimeout(tickAutoApply, 1000); return; }
          if (!quietEnough()) {
            // Someone is typing or a form has focus: never reload under their
            // hands. The deadline stays reached, so the card says it is
            // waiting and the apply lands at the first quiet second.
            autoApplyTimer = window.setTimeout(tickAutoApply, 1000);
            return;
          }
          audit('applet.auto-apply', { build: autoApplyBuild });
          apiApply();
        };
        const armAutoApply = (build) => {
          if (!build) return;
          // One apply per build per tab: a second reload of the same build
          // cannot land anywhere new (see APPLY_GUARD_KEY).
          if (guardHolds(build)) return;
          if (autoApplyBuild === build && autoApplyAt) return;
          clearTimeout(autoApplyTimer);
          autoApplyBuild = build;
          autoApplyAt = Date.now() + AUTO_APPLY_MS;
          autoApplyTimer = window.setTimeout(tickAutoApply, 1000);
        };

        // Publish how much room the applet takes from the bottom of the screen, so
        // other fixed panels (the sponsored ads card) can dock ABOVE it on phones
        // instead of being buried underneath it. Measured from the visible mode's
        // own box, so it follows the card -> chip -> tab transitions.
        const publishHeight = () => {
          try {
            const mode = root.dataset.mode || 'card';
            // Hidden is faded out, not display:none, so it still has a box.
            // It must never reserve space: a hidden applet publishes 0 and the
            // panels that dock above it move back down.
            if (mode === 'hidden') {
              document.documentElement.style.setProperty('--phantom-applet-h', '0px');
              return;
            }
            const visible = root.querySelector(mode === 'chip' ? '.psa-chip' : mode === 'tab' ? '.psa-tab' : mode === 'ring' ? '.psa-start' : '.psa-card');
            const rect = visible ? visible.getBoundingClientRect() : null;
            const gap = rect && rect.height ? Math.max(0, Math.round(window.innerHeight - rect.top)) : 0;
            document.documentElement.style.setProperty('--phantom-applet-h', gap + 'px');
          } catch {}
        };
        // Owner, 2026-12-30: on a chat view there is no resting spot for the
        // applet that clears the per-message Copy button — the tab and the chip
        // both sit exactly where a bubble's Copy/Paste row lands. So on a chat
        // the applet leaves entirely and comes back when the chat closes, the
        // same way the miniforge bot console hides it the moment a chat opens
        // ("make it auto hide like main pg does"). naturalMode is the mode the
        // page would show outside a chat; auto-apply keeps running while hidden.
        let naturalMode = root.dataset.mode || 'tab';
        const applyMode = () => {
          const onChat = chatSurface();
          const mode = onChat ? 'hidden' : naturalMode;
          // Layout.astro's [data-onchat="1"] rule removes it outright
          // (display:none); the hidden mode is the fallback if that stylesheet
          // is not the one serving the page.
          root.dataset.onchat = onChat ? '1' : '0';
          root.dataset.mode = mode;
          // A docked/closed applet always leaves the compact card behind, so the
          // next open shows the small terminal, never a stale expanded one.
          if (mode !== 'card' && termExpanded) setTermExpanded(false);
          if (mode !== 'card') { openReason = ''; root.dataset.openReason = ''; }
          publishHeight();
        };
        const setMode = (mode) => { naturalMode = mode; applyMode(); };
        const expand = () => {
          setMode('card');
          pageEngaged = true;
          openReason = 'click'; root.dataset.openReason = openReason;
          clearTimeout(dockTimer); clearTimeout(hideTimer); dockPending = false; dockDelay = 0;
          const activeJob = live.job && ['RUNNING', 'QUEUED', 'VERIFYING'].includes(live.job.state);
          if (!activeJob && state !== 'failed' && state !== 'offline' && !serverApplying) scheduleDock();
        };

        const paintState = (next) => {
          state = next;
          root.dataset.state = next;
          // Owner, 2026-11-22: "stay closed to edge when idle and pop open only
          // when updates are available", then "junkalots only opens on updates
          // or if its clicked". Junkalot's toast has no hidden mode: its
          // resting state is the slim edge tab, and the card opens only for an
          // available update or a click. Match it exactly: the tab is the
          // resting mode for idle, checking and work in progress (its ring
          // carries live progress); the card is opened only by check()'s
          // newerBuild branch or by expand(). Nothing in paintState opens or
          // hides the applet any more.
          if (root.dataset.mode !== 'card' && root.dataset.mode !== 'chip'
            && root.dataset.mode !== 'tab') {
            setMode('tab');
          }
          const icon = { checking: '●', live: '✓', restored: '✓', ready: '▲', queued: '▲', applying: '⚙', offline: '⚠', building: '⚙', failed: '✗' }[next] || '●';
          // A queued build that a CLI session is holding says so wherever the
          // applet names it — title, edge tab, chip — so "nothing is happening"
          // never reads as "stuck" or "down".
          const queuedHeld = next === 'queued' && !!serverHold;
          // Only the held state reveals the card's detail sentence (see the
          // data-held rule in the stylesheet). Every other state keeps the
          // minimal card exactly as it was.
          root.dataset.held = queuedHeld ? '1' : '0';
          const title = {
            checking: 'haksterai.com — checking',
            live: 'haksterai.com is up to date',
            restored: 'haksterai.com is answering again',
            ready: 'Update ready',
            queued: queuedHeld ? 'Held — waiting for idle' : 'Update queued on the server',
            applying: 'Update applying on the server',
            offline: 'haksterai.com is not answering',
            building: 'Build running',
            failed: 'Build failed',
          }[next] || 'haksterai.com';
          if (iconEl) iconEl.textContent = icon;
          if (titleEl) titleEl.textContent = title;
          // The resting edge tab carries the same truth as the panel, so an
          // update found while the card stays shut can never be missed (owner,
          // 2026-11-22: "its still opening on hard refreshes" — the card stays
          // shut on a load, so the tab has to say an update is waiting).
          const tabEl = el('psa-tab');
          if (tabEl) {
            const tabLabel = {
              ready: 'Update ready — open to update',
              queued: queuedHeld
                ? 'Update held — a CLI session is attached — open for details'
                : 'Update queued on the server — open for details',
              applying: 'Update applying on the server — open for details',
              building: 'Build running — open for progress',
              failed: 'Build failed — open for the log',
              offline: 'haksterai.com is not answering — open for status',
              checking: 'haksterai.com — checking for updates',
            }[next] || 'haksterai.com is up to date. Open the update status.';
            tabEl.title = tabLabel;
            tabEl.setAttribute('aria-label', tabLabel);
          }
          // A waiting update is marked ▲ in accent green on the tab itself; any
          // real build frame repaints its measured percentage in renderLive.
          if (tabPctEl && next === 'ready') { tabPctEl.textContent = '▲'; tabPctEl.style.color = '#00ff41'; }
          if (chipTitleEl) {
            // The docked chip carries the same truth as the panel — an offline
            // or failing site never reads "Up to date".
            chipTitleEl.textContent = {
              ready: 'Update ready',
              queued: queuedHeld ? 'Held · CLI' : 'Build queued',
              offline: 'Offline',
              failed: 'Build failed',
              applying: 'Updating',
              building: 'Building',
            }[next] || 'Up to date';
          }
          publishHeight();
          paintBar();
        };

        const scheduleDock = (delayMs) => {
          // The version poll runs every 2 s and asks for a short close after an
          // update finishes. Restarting the timer on every poll would push the
          // close out forever, so a pending close is never restarted by an equal
          // or longer one — only a sooner close may replace it (the 10 s close a
          // freshly opened card arms is cut to 5 s the moment the build is done).
          const pendingUpdate = state === 'ready' || state === 'applying';
          const fallbackDock = pendingUpdate ? UPDATE_CARD_DWELL_MS : NO_UPDATE_CLOSE_MS;
          const wanted = Number.isFinite(delayMs) ? delayMs : fallbackDock;
          if (dockPending) {
            if (!Number.isFinite(delayMs)) return;
            const pending = dockDelay || DOCK_AFTER_MS;
            if (wanted >= pending) return;
          }
          clearTimeout(dockTimer); clearTimeout(hideTimer);
          dockPending = true;
          dockDelay = wanted;
          dockTimer = window.setTimeout(() => {
            dockPending = false;
            dockDelay = 0;
            if (root.dataset.mode !== 'card' || root.dataset.state === 'failed') return;
            // 'ready' is a build sitting on the server waiting for this tab;
            // like junkalot's toast it announces that and then docks to its chip.
            // A verified-finished build paints as 'applying' while its frames
            // arrive; it still earns the short close the spec asks for.
            const doneNow = live.job && live.job.state === 'VERIFYING'
              && String(live.job.status || '') === 'completed';
            if (state !== 'live' && state !== 'restored' && state !== 'ready'
              && !(state === 'applying' && doneNow)) return;
            // Never dock away while a build is actually running — the spinner
            // belongs on screen for the whole build, not after it.
            if (live.job && (live.job.state === 'RUNNING' || live.job.state === 'QUEUED'
              || (live.job.state === 'VERIFYING' && String(live.job.status || '') !== 'completed'))) return;
            setMode('chip');
            // Remember which build this close was for: its later frames must not
            // re-open the card, while a genuinely new build still can.
            live.closedBuild = (live.job && live.job.buildId) || live.closedBuild;
            audit('applet.collapse', { buildId: live.job && live.job.buildId });
            hideTimer = window.setTimeout(() => {
              // Idle after an update: the chip tucks back into the slim edge
              // tab — the same resting state junkalot's toast keeps (owner,
              // 2026-11-22: "stay closed to edge when idle"). It never
              // disappears entirely.
              if (root.dataset.mode === 'chip' && (state === 'live' || state === 'restored')) setMode('tab');
            }, HIDE_AFTER_MS);
          }, wanted);
        };

        // Spec (owner 2026-11-21): a build that failed or was cancelled shows
        // its error briefly and then closes. Progress stops immediately (the
        // FAILED frame paints no bar and no percentage), nothing is ever
        // painted as success, the error tail stays in this build's frames and
        // in the server audit log, and the docked chip keeps the red ✗ until
        // the normal hide window ends.
        const armFailureClose = (buildId) => {
          clearTimeout(dockTimer); clearTimeout(hideTimer);
          dockPending = true; dockDelay = FAILED_CLOSE_MS;
          dockTimer = window.setTimeout(() => {
            dockPending = false; dockDelay = 0;
            if (root.dataset.mode !== 'card') return;
            const j = live.job || {};
            // The live job is the server truth; the painted state is a view of
            // it. A failure still closes even if another poll repainted the
            // label, and a build that has since started running does not.
            if (j.state ? j.state !== 'FAILED' : state !== 'failed') return;
            setMode('chip');
            live.closedBuild = buildId || j.buildId || live.closedBuild;
            audit('applet.collapse', { buildId: j.buildId, reason: 'failed' });
            hideTimer = window.setTimeout(() => {
              const jj = live.job || {};
              // A failed build's chip also retires to the resting edge tab,
              // never to nothing (Junkalot parity, 2026-11-22).
              if (root.dataset.mode === 'chip' && (jj.state === 'FAILED' || state === 'failed')) setMode('tab');
            }, HIDE_AFTER_MS);
          }, FAILED_CLOSE_MS);
        };

        const apiApply = async () => {
          if (busy) return;
          busy = true;
          cancelAutoApply();
          clearLater();
          // Show the card and its bar while the tab applies the update — the
          // owner wants to watch the update, not see the page blink (§ owner
          // 2026-11-22: "need live progress bar when updating … on widget card").
          if (root.dataset.mode !== 'card') setMode('card');
          if (updateBtn) { updateBtn.disabled = true; updateBtn.textContent = 'Updating…'; }
          if (detailEl) detailEl.textContent = 'Checking that the server is answering before this tab reloads…';
          // Leave a one-shot note for the reloaded page: it shows "Update
          // applied · stable" for the build it lands on (owner, 2026-11-21:
          // "make go from update ready to when finished says update applied
          // stable").
          try { sessionStorage.setItem(APPLIED_KEY, JSON.stringify({ build: readyBuild || (live.job && live.job.buildId) || '', at: Date.now() })); } catch {}
          // Remember this tab already reloaded for this build, so the reloaded
          // page cannot arm the same apply again (reload-loop guard).
          markApplied(readyBuild || (live.job && live.job.buildId) || '');
          let ok = true;
          try { ok = typeof window.haksterServerHealthy === 'function' ? await window.haksterServerHealthy() : true; } catch { ok = false; }
          if (ok) { location.reload(); return; }
          if (typeof window.haksterUpdateWhenReady === 'function') {
            if (detailEl) detailEl.textContent = 'The server is restarting — this tab reloads by itself as soon as the new build answers.';
            window.haksterUpdateWhenReady();
            return;
          }
          if (detailEl) detailEl.textContent = 'The server is restarting — reloading in a few seconds.';
          window.setTimeout(() => location.reload(), 4000);
        };

        // A queued update — server code on disk ahead of the running process,
        // or files waiting to be applied. Owner spec 2026-11-21: QUEUED IS
        // HIDDEN. It is recorded truthfully (state 'queued', the pending count
        // in the card's own Pending cell) but it never opens the applet, never
        // spins, never paints a bar or a percentage and never starts a
        // countdown. The panel appears only when a build is genuinely RUNNING.
        const announceQueued = (serverInfo = {}) => {
          const count = Number.isFinite(Number(serverInfo.pending)) ? Number(serverInfo.pending) : 0;
          paintState('queued');
          if (barEl) barEl.hidden = true;
          if (actionsEl) actionsEl.hidden = true;
          if (detailEl) detailEl.textContent = serverHold
            ? 'Update queued on the server — '
              + (count ? count + ' file' + (count === 1 ? '' : 's') : 'server changes')
              + ' waiting. Held until the box is idle (' + serverHold.reason
              + ') — it applies by itself as soon as that clears, with or without a CLI open.'
            : 'Update queued on the server — '
              + (count ? count + ' file' + (count === 1 ? '' : 's') : 'server changes')
              + ' waiting to be applied; it applies itself when the server is idle.';
          // Kept for the "just finished applying" retraction in check(); the
          // card itself stays exactly where it is (the resting edge tab — a
          // queued update never opens the card, Junkalot parity 2026-11-22).
          queuedShown = 'queued';
        };

        const check = async () => {
          try {
            syncChatVisibility();
            const res = await fetch('/api/version?t=' + Date.now(), { cache: 'no-store', credentials: 'same-origin' });
            if (!res.ok) throw new Error('status ' + res.status);
            const data = await res.json();
            root.dataset.ready = '1';
            // The first version answer this page ever received is a page load:
            // the applet must stay closed for it (owner: "keep closed when
            // refrshhehing unless update is ready"). Consumed here so an early
            // return can never leave the flag set for a later poll.
            const freshLoad = firstVersionCheck;
            firstVersionCheck = false;
            const server = (data && data.server) || {};
            serverApplying = !!server.applying;
            // A card this applet opened by itself never stays up over a chat.
            if (root.dataset.mode === 'card' && openReason !== 'click' && chatSurface()) {
              clearTimeout(dockTimer); clearTimeout(hideTimer); dockPending = false;
              setMode('tab');
            }
            // What holds an apply is live work — a turn in flight, or a stream
            // still open — not a CLI being attached (serverBuild.js, 2026-12-27).
            // The server reports the reason; this only relays it.
            serverHold = server.holdReason
              ? {
                  cli: !!server.cliAttached,
                  reason: String(server.holdReason),
                  seenSec: Number(server.secondsSinceCliSeen) || 0,
                }
              : null;
            lastCheck = Date.now();
            misses = 0;
            if (siteBuildEl) { siteBuildEl.textContent = shortClock(data && data.build); siteBuildEl.title = String((data && data.build) || ''); }
            // Real state only (owner 2026-11-21: "still shows zero files should
            // always be files or remove that title"). At rest there is nothing
            // pending, so the tile says "up to date" rather than "0 files"; when
            // the server has files waiting it names the real count.
            if (pendingEl) {
              const pendingN = Number(server.pending);
              pendingEl.textContent = Number.isFinite(pendingN) && pendingN > 0
                ? pendingN + ' file' + (pendingN === 1 ? '' : 's')
                : (server.applying ? 'applying'
                  : server.cliAttached ? 'held · CLI'
                  : server.stale ? 'waiting' : 'up to date');
            }
            if (checkedEl) checkedEl.textContent = ago(lastCheck);
            if (chipCodeEl) chipCodeEl.textContent = shortClock(data && data.build);

            const pageBuild = pageBuildNow();
            // "Newer" means the server is ahead of this tab — not merely
            // different. Build ids are ISO stamps, so compare them as times: a
            // page stamped a couple of milliseconds ahead of the id /api/version
            // publishes (a single build that evaluated its config in two render
            // processes, 2026-12-29) used to read as a permanent update, and the
            // auto-apply reloaded the admin dashboard in a loop for good. A
            // page ahead of the server has nothing to fetch. Non-ISO ids (a git
            // sha) fall back to plain inequality, which is all they can support.
            const buildTime = (v) => { const t = Date.parse(String(v || '')); return Number.isFinite(t) ? t : NaN; };
            const serverT = buildTime(data && data.build);
            const pageT = buildTime(pageBuild);
            const newerBuild = !!(data && data.build && pageBuild && data.build !== pageBuild
              && (Number.isFinite(serverT) && Number.isFinite(pageT) ? serverT > pageT : true));
            // While a build owns the card, the version poll must not overwrite
            // the measured stage/percent with "up to date" — but it keeps the
            // build ids and checked timestamp fresh underneath.
            // A finished build must not keep the card open. livejob reports a
            // completed build as VERIFYING, so the moment the server answers
            // with the build this page is already on — and nothing newer is
            // waiting — the update is done and the card closes itself.
            const buildDone = !!(live.job && live.job.state === 'VERIFYING'
              && String(live.job.status || '') === 'completed'
              && !server.applying && !newerBuild);
            // An update is queued when the server has code or files waiting to
            // apply. It must announce itself, not sit silently behind the word
            // "stale" in a detail line.
            const queuedUpdate = !server.applying && !!(server.stale || Number(server.pending) > 0);
            // Was the card announcing a queued update a moment ago? Then the
            // update has just finished applying and this card retracts.
            const wasQueued = !!queuedShown;
            const shownBuild = readyBuild || (live.job && live.job.buildId) || pageBuild;
            const verifiedApplied = !server.applying && !server.stale && Number(server.pending) === 0
              && !!data.build && String(data.build) === String(shownBuild);
            // The finished line names the real stability state of the build this
            // tab is now on (owner, 2026-11-21: "when finished says update
            // applied stable"). Nothing is called stable until the monitor says so.
            const appliedText = () => appliedTextFor(data && data.build);
            if (!queuedUpdate) queuedShown = '';
            // Owner, 2026-11-22: an update that is applying on the server must
            // not force the card open either. If the visitor already has it
            // open (their own click, or the Update now card) it stays open and
            // keeps showing real progress; otherwise the slim edge tab carries
            // the state. Only "an update is available" opens the card.
            if (liveOwns() && !buildDone) { if (checkedEl) checkedEl.textContent = ago(lastCheck); return; }
            if (server.error) {
              if (serverEl) serverEl.textContent = 'unavailable';
            } else {
              if (serverEl) { serverEl.textContent = clockHM(server.build) + (server.stale ? ' · behind disk' : ' · current'); serverEl.title = String(server.build || ''); }
            }

            if (server.applying) {
              // The update is running: hold an already-open card until it
              // reports done. Never open one for it (see the note above).
              verifyWindow = null;
              clearTimeout(dockTimer); clearTimeout(hideTimer); dockPending = false; dockDelay = 0;
              queuedShown = 'queued';
              // The socket is about to drop because the server is applying, not
              // because it died. Tell the resume helper the cause so its banner
              // says "restarting to apply an update" instead of reading as a
              // crash (owner, 2026-11-24: "something is doing it making it
              // crash" — it was this apply, labelled badly).
              if (typeof window.haksterNoteRestart === 'function') window.haksterNoteRestart('apply');
              paintState('applying');
              if (actionsEl) actionsEl.hidden = true;
              if (barEl) barEl.hidden = false;
              if (detailEl) detailEl.textContent = 'The server is applying a new build. This tab reloads when the new one is answering.';
              // Owner, 2026-11-22: "need live progress bar when updating … on
              // widget card" and "the page refreshes but no widget opens".
              // While a build is actually being applied the card opens so the
              // measured bar (never an invented percentage, §10) is visible,
              // and it stays open until the finished build closes it.
              if (root.dataset.mode !== 'card' && !chatSurface()) {
                setMode('card');
                openReason = 'update'; root.dataset.openReason = openReason;
                audit('applet.expand', { stage: 'applying' });
              }
              clearTimeout(dockTimer); clearTimeout(hideTimer); dockPending = false; dockDelay = 0;
            } else if (newerBuild) {
              serverApplying = false;
              // A ready build fires the card once; the 2 s poll must not keep
              // throwing it back open after it has docked for this same build.
              const nextReady = String(data.build);
              const newlyReady = nextReady !== readyBuild;
              readyBuild = nextReady;
              if (newlyReady) readySinceAt = Date.now();
              const postponed = readLater();
              if (postponed && postponed.build === readyBuild) {
                // A person clicked Later: that is a real answer, so the
                // apply waits for the 30-minute deferral or Update now.
                cancelAutoApply();
                verifyWindow = null;
                paintState('ready');
                if (barEl) barEl.hidden = true;
                if (actionsEl) actionsEl.hidden = false;
                if (detailEl) detailEl.textContent = 'New build ' + short(readyBuild) + ' is live — this tab is on ' + short(pageBuild) + '. Postponed — Update now applies it.';
              } else {
                // Owner, 2026-11-21: "where update ready is after verified" —
                // the new build is not called ready (and not applied) until the
                // stability monitor has verified it. Until then the card says
                // it is verifying, and the apply clock has not started.
                const st = live.stability || {};
                const deployed = String((st.timestamps && st.timestamps.deployedBuildId) || '');
                const verified = st.state === 'STABLE' && deployed === readyBuild;
                // If verification never reports (feed down), do not park the
                // update forever: apply after a bounded wait and say so.
                const verifyOverrun = readySinceAt > 0 && Date.now() - readySinceAt > 180000;
                // Owner, 2026-11-22: an available update is the one and only
                // event that opens the card by itself ("pop open only when
                // updates are available so i or users can choose to update now
                // or later"). It opens once per new build; the 2 s poll cannot
                // reopen it after a Later deferral or after it has docked.
                if (newlyReady) {
                  // Owner, 2026-11-22: "its still opening on hard refreshes".
                  // A page load is not an event. The first version answer this
                  // page receives (freshLoad) always rests on the edge tab and
                  // marks it ▲ — even when the server is already ahead of the
                  // page — so a hard refresh can never pop the card open. The
                  // card opens by itself only when a new build appears while
                  // the page is already open: a real update during the session.
                  if (!freshLoad && pageEngaged && !chatSurface() && !guardHolds(readyBuild)) {
                    clearTimeout(dockTimer); clearTimeout(hideTimer); dockPending = false; dockDelay = 0;
                    setMode('card');
                    openReason = 'session-update'; root.dataset.openReason = openReason;
                    audit('applet.expand', { buildId: readyBuild, stage: 'update-available' });
                    // Owner, 2026-11-22: "the widget still is open" on separate
                    // pages — the update-available card announced itself and then
                    // never closed, because this open path armed no dock timer
                    // (unlike every other self-open in the applet). Announce it,
                    // then tuck back to the edge tab like junkalot's toast: the
                    // chip carries "Update ready" and the ▲ survives on the tab,
                    // so Update now / Later stay one click away. Auto-apply is
                    // unaffected — it still reloads when the build verifies.
                    scheduleDock(UPDATE_CARD_DWELL_MS);
                  } else {
                    // Load time, or a page nobody has touched yet: the tab
                    // carries the update and the card stays shut.
                    openReason = freshLoad ? 'load-tab' : 'untouched-tab';
                    root.dataset.openReason = openReason;
                  }
                }
                paintState('ready');
                if (barEl) barEl.hidden = true;
                if (actionsEl) actionsEl.hidden = false;
                if (verified || verifyOverrun) {
                  // Owner: "no updates waiting always need to auto apply".
                  verifyWindow = null;
                  armAutoApply(readyBuild);
                  paintReadyDetail();
                } else {
                  cancelAutoApply();
                  const win = st.window || {};
                  const totalSec = Number(win.configuredSec) || 0;
                  const left = win.remainingSec != null && Number.isFinite(Number(win.remainingSec))
                    ? Math.max(0, Math.round(Number(win.remainingSec))) : null;
                  // Measured window, not a guess: the card counts 1→100 through
                  // the monitor's own verification clock.
                  verifyWindow = totalSec > 0 && left != null ? { totalSec, leftSec: left } : null;
                  if (detailEl) detailEl.textContent = 'New page build ' + short(readyBuild) + ' is live — verifying stability before it is called ready'
                    + (left != null ? ' (' + left + 's left)' : '') + '. It applies automatically once verified.';
                }
                paintBar();
              }
              // An available update opens the card once (above) so the visitor
              // can pick Update now or Later; the apply clock closes it after
              // the reload, and Later docks it back to the edge. Running work
              // never opens it — that lives on the edge tab until the update is
              // actually available (owner, 2026-11-22).
            } else {
              readyBuild = '';
              readySinceAt = 0;
              verifyWindow = null;
              cancelAutoApply();
              if (barEl) barEl.hidden = true;
              if (actionsEl) actionsEl.hidden = true;
              if (wasOffline) {
                paintState('restored');
                if (detailEl) detailEl.textContent = 'haksterai.com is answering again — site build ' + shortClock(data && data.build) + '.';
                wasOffline = false;
                window.setTimeout(() => { if (state === 'restored') { paintState('live'); scheduleDock(); } }, 6000);
                // Answering again is reported on the chip; it does not pop the
                // panel open (only work that is actually updating does).
              } else if (state !== 'live') {
                if (queuedUpdate && !buildDone) announceQueued(server, { fresh: freshLoad });
                else {
                  const justFinished = (buildDone || wasQueued) && verifiedApplied;
                  paintState('live');
                  if (justFinished) { appliedNoteUntil = Date.now() + 120000; startInspection(); }
                  if (detailEl) detailEl.textContent = (appliedNoteUntil > Date.now() ? appliedText() : justFinished ? appliedText()
                    : (buildDone || wasQueued ? 'The server is still reporting the update as outstanding — site build ' + shortClock(data && data.build) + '.'
                      : 'haksterai.com is up to date — site build ' + shortClock(data && data.build) + ', server current.'));
                  if (justFinished && root.dataset.mode === 'card') scheduleDock(SUCCESS_CLOSE_MS);
                  // This tab reloaded itself for this build: say so once.
                  if (appliedMarker && String(appliedMarker.build || '') === pageBuildNow()) {
                    appliedMarker = null;
                    appliedNoteUntil = Date.now() + 120000;
                    if (detailEl) detailEl.textContent = appliedText();
                    startInspection();
                    audit('applet.applied', { build: pageBuildNow() });
                  }
                }
              } else {
                if (queuedUpdate && !buildDone) announceQueued(server, { fresh: freshLoad });
                else {
                  const justFinished = (buildDone || wasQueued) && verifiedApplied;
                  if (justFinished) { appliedNoteUntil = Date.now() + 120000; startInspection(); }
                  if (detailEl) detailEl.textContent = (appliedNoteUntil > Date.now() ? appliedText() : justFinished ? appliedText()
                    : (buildDone || wasQueued ? 'The server is still reporting the update as outstanding — site build ' + shortClock(data && data.build) + '.'
                      : 'haksterai.com is up to date — site build ' + shortClock(data && data.build) + ', server current.'));
                  // Re-opened or already showing live while an update just
                  // finished: still close, on the same short timer.
                  if (justFinished && root.dataset.mode === 'card') scheduleDock(SUCCESS_CLOSE_MS);
                }
              }
              // Idle after the check: the edge tab is the resting state now
              // (Junkalot parity, 2026-11-22), so a legacy startup ring or a
              // stale hidden frame is retired to it — with or without a build
              // running. Nothing is hidden here any more (codex review,
              // 2026-11-22: this block used to hide a live tab).
              if (root.dataset.mode === 'ring' || root.dataset.mode === 'hidden') setMode('tab');
            }
            if (!busy && updateBtn) { updateBtn.disabled = false; updateBtn.textContent = 'Update now'; }
          } catch {
            misses += 1;
            dbg.errors += 1;
            if (misses >= OFFLINE_AFTER) {
              wasOffline = true;
              paintState('offline');
              // Reported on the chip/tab (red). The panel never pops open for a
              // non-update event (owner, 2026-11-21).
              clearTimeout(dockTimer); clearTimeout(hideTimer); dockPending = false; dockDelay = 0;
              if (barEl) barEl.hidden = true;
              if (actionsEl) actionsEl.hidden = true;
              if (serverEl) serverEl.textContent = 'no response';
              if (detailEl) detailEl.textContent = 'haksterai.com has not answered — the server is restarting, or the tunnel is not routing.';
            }
          }
          firstVersionCheck = false;
          if (checkedEl && lastCheck) checkedEl.textContent = ago(lastCheck);
        };

        updateBtn?.addEventListener('click', (event) => { event.stopPropagation(); apiApply(); });
        laterBtn?.addEventListener('click', () => {
          cancelAutoApply();
          setLater(readyBuild);
          if (barEl) barEl.hidden = true;
          if (actionsEl) actionsEl.hidden = false;
          if (detailEl) detailEl.textContent = 'Postponed for 30 minutes — Update now applies it sooner.';
          scheduleDock();
        });
        // Any real interaction counts as "someone is here" for the quiet window,
        // and the first one on the page also arms automatic card opens (see
        // pageEngaged). Capture phase so a handler that stops propagation still
        // counts as real contact.
        const noteInput = () => { lastInputAt = Date.now(); pageEngaged = true; };
        document.addEventListener('pointerdown', noteInput, { passive: true, capture: true });
        document.addEventListener('keydown', noteInput, { passive: true, capture: true });
        document.addEventListener('touchstart', noteInput, { passive: true, capture: true });
        // Focusing a field also starts the quiet clock, so a form nobody types
        // in is released after AUTO_APPLY_FOCUS_MAX_MS instead of blocking forever.
        document.addEventListener('focusin', (event) => {
          const t = event.target;
          if (t && t.matches && t.matches('input,textarea,select,[contenteditable=""],[contenteditable="true"]')) noteInput();
        }, true);
        el('psa-x')?.addEventListener('click', (event) => {
          event.stopPropagation();
          clearTimeout(dockTimer); clearTimeout(hideTimer); dockPending = false; dockDelay = 0;
          // The user's own close: tuck to the "Update ready" chip when an update
          // is waiting, otherwise to the slim edge tab. Update state untouched.
          setMode(state === 'ready' ? 'chip' : 'tab');
          audit('applet.close', { buildId: live.job && live.job.buildId });
        });
        el('psa-chip')?.addEventListener('click', expand);
        el('psa-tab')?.addEventListener('click', expand);
        // A chat opens or closes whenever a conversation starts or the bot
        // overlay is dismissed. Watch that cheaply (a cached boolean, three
        // times a second) and re-apply the mode the moment it flips, so the
        // applet never lingers over a Copy button and comes straight back when
        // the chat closes.
        let chatShown = chatSurface();
        if (chatShown) applyMode();
        window.setInterval(() => {
          const now = chatSurface();
          if (now === chatShown) return;
          chatShown = now;
          applyMode();
        }, 350);
        stabEl?.addEventListener('click', toggleDebug);
        stabEl?.addEventListener('keydown', (event) => {
          if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); toggleDebug(); }
        });

        const startPolling = () => {
          if (pollTimer) return;
          pollTimer = window.setInterval(() => {
            if (document.visibilityState !== 'visible') return;
            check();
          }, CHECK_MS);
        };
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') check();
        });
        // Keep the published height honest as the card's text reflows or the
        // window changes size.
        window.addEventListener('resize', publishHeight);
        window.addEventListener('orientationchange', publishHeight);
        if (typeof ResizeObserver === 'function') {
          const cardBox = root.querySelector('.psa-card');
          if (cardBox) new ResizeObserver(publishHeight).observe(cardBox);
        }
        publishHeight();

        // Exposed after check() exists, for the headless runtime check and for a
        // manual re-check from the console. Read-only: it only re-runs the poll.
        // ── Live build feed ────────────────────────────────────────────────
        // Server-sent events carry the same measured snapshot the isolated
        // preview uses. Auth is header-only: EventSource cannot send headers,
        // so this uses fetch + a stream reader and never puts the key in a URL.
        // A build that stops reporting is aged out to DISCONNECTED/UNKNOWN —
        // there is no path here that shows success without a fresh frame.

        const audit = (event, extra) => {
          try {
            let key = '';
            try { key = localStorage.getItem('hakster_api_key') || ''; } catch {}
            if (!key) return; // public visitors cannot write the audit log
            const now = Date.now();
            const dedupe = event + '|' + ((extra && extra.buildId) || '');
            if (live.audited[dedupe] && now - live.audited[dedupe] < 3000) return;
            live.audited[dedupe] = now;
            fetch('/api/applet/event', {
              method: 'POST',
              cache: 'no-store',
              credentials: 'same-origin',
              headers: { 'Content-Type': 'application/json', 'x-api-key': key },
              body: JSON.stringify(Object.assign({ event }, extra || {})),
              keepalive: true,
            }).catch(() => {});
          } catch {}
        };

        const liveOwns = () => {
          const j = live.job;
          if (!j) return false;
          // Only a RUNNING build owns the card. A QUEUED one is hidden by the
          // spec; a VERIFYING one owns it only while the build is not done.
          if (j.state === 'RUNNING') return true;
          if (j.state === 'VERIFYING' && String(j.status || '') !== 'completed') {
            // Three minutes, not fifteen: livejob reports a COMPLETED build as
            // VERIFYING, so a long window left the card pinned open long after
            // the update had finished. Long enough to cover a restart + health
            // check, short enough that the card cannot outstay the update.
            return !!(j.startedAt && Date.now() - Date.parse(j.startedAt) < 3 * 60 * 1000);
          }
          // A failure this tab watched owns the card for its short close window.
          // Without this the 2 s version poll repainted the card to "up to date"
          // over the error and the failure never closed (spec: failed shows its
          // error briefly, then closes — never a false success in between).
          if (j.state === 'FAILED' && live.failedAt && Date.now() - live.failedAt < FAILED_CLOSE_MS + 1000) return true;
          return false;
        };
        const fmtSecs = (s) => {
          if (!Number.isFinite(s) || s < 0) return '—';
          const m = Math.floor(s / 60);
          const r = Math.round(s % 60);
          return m ? m + 'm ' + String(r).padStart(2, '0') + 's' : r + 's';
        };
        const utcClock = (iso) => {
          const t = Date.parse(iso || '');
          if (!Number.isFinite(t)) return '';
          const d = new Date(t);
          return String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0')
            + ':' + String(d.getUTCSeconds()).padStart(2, '0');
        };
        /* ── build terminal (read-only) ──────────────────────────────────────
           Every line comes from the server's own frame: job.updates (the
           recorder's timestamped stage transitions), job.stages when a scope
           does not carry updates, job.errorTail on failure, and — for an
           owner — the PM2 process table and recorded deployments. Nothing is
           simulated, nothing is re-worded into fake npm output, and a line the
           server did not report is never printed. It is a viewer: there is no
           command input, no shell and no write path. Secrets are already
           redacted server-side; the client re-redacts as a second layer. */
        const termSeen = new Set();
        let termPinned = true;      // auto-scroll while the newest line is in view
        let termBuild = '';
        const termRedact = (s) => String(s == null ? '' : s)
          .replace(/\b(sk|pk|rk)_(live|test)_[A-Za-z0-9]{6,}/g, '$1_$2_[redacted]')
          .replace(/\b(api[_-]?key|token|secret|password|passwd|bearer)\b(\s*[:=]\s*)\S+/gi, '$1$2[redacted]')
          .slice(0, 400);
        const termScrollToEnd = () => {
          if (!termBodyEl) return;
          try { termBodyEl.scrollTop = termBodyEl.scrollHeight; } catch {}
        };
        const termClear = () => {
          termSeen.clear();
          if (updatesEl) updatesEl.replaceChildren();
          termPinned = true;
        };
        const termAdd = (at, text, key, kind) => {
          if (!updatesEl || !text) return false;
          const k = String(key || '');
          if (k && termSeen.has(k)) return false;
          if (k) termSeen.add(k);
          const li = document.createElement('li');
          if (kind) li.dataset.kind = kind;
          const t = document.createElement('span');
          t.className = 't';
          t.textContent = utcClock(at);   // '' when the server gave no timestamp
          const x = document.createElement('span');
          x.textContent = termRedact(text);
          li.append(t, x);
          updatesEl.appendChild(li);
          // Keep the DOM bounded: the oldest lines fall off first, exactly like
          // a real scrollback. The recorded build keeps the full log.
          while (updatesEl.children.length > 400) updatesEl.removeChild(updatesEl.firstChild);
          if (termSeen.size > 1200) termSeen.clear();
          return true;
        };
        const feedTerm = (job, snap) => {
          if (!updatesEl) return;
          const j = job || {};
          const buildId = String(j.buildId || '');
          // A new build starts a new log; an old build's lines are never mixed
          // into the new one (owner spec: real activity, nothing stale).
          if (buildId && termBuild && buildId !== termBuild) termClear();
          if (buildId) termBuild = buildId;
          let added = false;
          const upd = Array.isArray(j.updates) ? j.updates : [];
          if (upd.length) {
            for (const u of upd) added = termAdd(u && u.at, u && u.text, 'u|' + (u && u.at) + '|' + (u && u.text)) || added;
          } else if (Array.isArray(j.stages) && j.stages.length) {
            // No update rows in this scope (a public frame): report the stage
            // table itself, which is the same measured truth, without a clock.
            for (const st of j.stages) {
              if (!st || !st.status || st.status === 'pending') continue;
              const ms = Number.isFinite(st.ms) ? ' (' + (Math.round(st.ms / 100) / 10).toFixed(1) + 's)' : '';
              added = termAdd(null, String(st.label || st.id) + ' — ' + st.status + ms, 'st|' + st.id + '|' + st.status + '|' + st.ms,
                st.status === 'failed' ? 'err' : '') || added;
            }
          }
          if (Array.isArray(j.errorTail)) {
            for (const line of j.errorTail.slice(-20)) {
              added = termAdd(null, line, 'e|' + line, 'err') || added;
            }
          }
          if (Array.isArray(snap && snap.pm2)) {
            for (const p of snap.pm2.slice(0, 8)) {
              if (!p || !p.name) continue;
              added = termAdd(null, 'pm2 ' + p.name + ' ' + (p.status || 'unknown')
                + ' · pid ' + (p.pid || '—') + ' · restarts ' + (p.restarts || 0)
                + (Number.isFinite(p.memory) ? ' · ' + Math.round(p.memory / 1024 / 1024) + ' MB' : ''),
                'pm2|' + p.name + '|' + p.status + '|' + p.pid + '|' + p.restarts) || added;
            }
          }
          if (Array.isArray(snap && snap.deployments)) {
            for (const d of snap.deployments.slice(0, 5)) {
              if (!d) continue;
              added = termAdd(d.at, 'deploy ' + (d.action || 'update') + ' · build ' + (d.build || 'unknown')
                + ' · ' + (d.actor || 'anonymous'), 'd|' + d.at + '|' + d.build + '|' + d.action) || added;
            }
          }
          if (added && termPinned) termScrollToEnd();
          updatesEl.hidden = updatesEl.children.length === 0;
        };
        const setTermExpanded = (on) => {
          const cardEl = root.querySelector('.psa-card');
          // The expanded log is an overlay inside the card, so it leaves the
          // flow. Pin the card's measured height for the duration so expanding
          // can never resize the applet (owner spec: same size, same corner).
          if (cardEl && !termExpanded && on) {
            cardEl.style.minHeight = Math.round(cardEl.getBoundingClientRect().height) + 'px';
          } else if (cardEl && termExpanded && !on) {
            cardEl.style.minHeight = '';
          }
          termExpanded = !!on;
          if (termEl) termEl.dataset.expanded = termExpanded ? '1' : '0';
          if (termToggleEl) {
            termToggleEl.textContent = termExpanded ? 'collapse' : 'expand';
            termToggleEl.setAttribute('aria-expanded', termExpanded ? 'true' : 'false');
          }
          if (termExpanded) { termPinned = true; requestAnimationFrame(termScrollToEnd); }
        };
        termToggleEl?.addEventListener('click', (event) => {
          event.stopPropagation();
          setTermExpanded(!termExpanded);
        });
        termEl?.addEventListener('keydown', (event) => {
          if (event.key === 'Escape' && termExpanded) {
            event.stopPropagation();
            setTermExpanded(false);
            termToggleEl?.focus();
          }
        });
        // Auto-scroll until the person scrolls up; a new line never yanks the
        // view away from where they are reading. Scrolling back to the bottom
        // re-pins the terminal.
        termBodyEl?.addEventListener('scroll', () => {
          if (!termBodyEl) return;
          termPinned = termBodyEl.scrollTop + termBodyEl.clientHeight >= termBodyEl.scrollHeight - 8;
        }, { passive: true });
        const paintLive = (stateName, title, detail) => {
          paintState(stateName);
          if (titleEl) titleEl.textContent = title;
          if (detailEl) detailEl.textContent = detail;
        };
        const setSpinner = (mode, failed) => {
          [el('psa-chip'), el('psa-tab')].forEach((b) => {
            if (!b) return;
            b.dataset.active = mode ? '1' : '0';
            b.dataset.failed = failed ? '1' : '0';
          });
          // The startup ring is the only thing on screen in ring mode, so it keeps
          // spinning while the first checks settle instead of freezing when the
          // first idle status frame arrives. Measured progress still takes over
          // the ring through paintRingProgress.
          const start = el('psa-start');
          if (start) {
            start.dataset.active = '1';
            start.dataset.failed = failed ? '1' : '0';
          }
        };
        // Draws the measured fraction on the little ring. Only a percent the
        // server actually reported reaches this function; null means unknown and
        // the ring keeps spinning (indeterminate) instead of showing a guess.
        const paintRingProgress = (pct, failed) => {
          const value = Number.isFinite(pct) ? Math.max(0, Math.min(100, Number(pct))) : null;
          [el('psa-chip-ring'), el('psa-tab-ring'), el('psa-start-ring'), el('psa-load-ring'), el('psa-live-spin')].forEach((r) => {
            if (!r) return;
            r.dataset.failed = failed ? '1' : '0';
            if (value == null) {
              delete r.dataset.progress;
              r.style.removeProperty('--p');
            } else {
              r.dataset.progress = '1';
              r.style.setProperty('--p', String(Math.round(value)) + '%');
            }
          });
        };

        const renderLive = (snap) => {
          if (!snap || typeof snap !== 'object') return;
          // Authoritative-snapshot ordering (owner spec 2026-11-21, §6): every
          // frame carries a server sequence. A frame generated before one this
          // applet already applied is dropped, so the stream and the 5 s poll
          // can never fight over the bar, the clocks or the state.
          const seq = Number(snap.seq);
          if (Number.isFinite(seq)) {
            if (Number.isFinite(live.lastSeq) && live.lastSeq > 0 && seq < live.lastSeq) return;
            live.lastSeq = seq;
          }
          root.dataset.ready = '1';
          dbg.frames += 1;
          dbg.lastFrameAt = Date.now();
          dbg.lastSnap = snap;
          if (debugEl && !debugEl.hidden) paintDebug();
          // Real build time + server uptime come from every live frame, so the
          // card is correct on the first snapshot instead of only after a build.
          paintLiveMeta(snap);
          const firstFrame = !live.at;
          live.at = Date.now();
          const job = snap.job || {};
          // Baseline for the one-second clock. Every value in it was measured on
          // the server; the local second hand only advances it from the moment
          // this frame arrived. Without it the elapsed/ETA/remaining text sat
          // frozen on the 5 s poll and read as stuck at zero (owner 2026-11-21:
          // "make sure the secs and update time ... is correct live always").
          live.jobBase = (Number.isFinite(job.elapsedSec) || Number.isFinite(job.etaSec)) ? {
            elapsed: Number.isFinite(job.elapsedSec) ? Number(job.elapsedSec) : null,
            eta: Number.isFinite(job.etaSec) ? Number(job.etaSec) : null,
            state: String(job.state || ''),
            stage: job.stage && job.stage.label ? String(job.stage.label) : '',
            at: live.at,
          } : null;
          const prevState = live.job && live.job.state;
          live.job = job;
          // Repaint from each accepted telemetry frame so the card bar follows
          // the server's latest measured percentage without waiting for a
          // separate state transition or the one-second clock.
          paintBar();

          // Spec (owner 2026-11-21): a QUEUED deployment is not running work.
          // It must not open the applet, must not spin and must not paint a
          // bar, a percentage or a countdown — only a real RUNNING build does.
          const running = job.state === 'RUNNING';
          const queued = job.state === 'QUEUED' || job.state === 'BLOCKED';
          const verifying = job.state === 'VERIFYING';
          // livejob reports a FINISHED build as VERIFYING. That frame should open
          // the card once — an update must still announce itself — but once the
          // applet has closed for that build it must not re-open it on the next
          // 5 s poll. Treating every such frame as work was what kept the card
          // open forever; ignoring them entirely meant an update could pass
          // without the applet ever showing. One open per build, then closed.
          const doneBuild = verifying && String(job.status || '') === 'completed';
          // An update this tab has not applied yet, still on offer. While one
          // is offered, a finished-build frame must not take the card over or
          // close it: that is exactly what made the update card flash for ~2 s
          // and hide ("the widget is showing when it builds but real fast is
          // why cant see it", owner 2026-11-22).
          const updateOffered = !!(readyBuild && pageBuildNow() && String(readyBuild) !== pageBuildNow());
          const alreadyClosed = doneBuild && !!job.buildId && live.closedBuild === job.buildId;
          const verifyingLive = verifying && !alreadyClosed;
          const failed = job.state === 'FAILED';
          const unknown = job.state === 'UNKNOWN';
          const work = running || verifyingLive || failed || unknown;

          setSpinner(running || verifyingLive, failed);
          // The little ring carries the real fraction while the panel is still
          // docked, so measured progress is visible before anything pops open.
          // Queued has no progress to show, so the ring is not handed a number.
          paintRingProgress(failed || queued ? null : job.percent, failed);
          if (tabPctEl) {
            // A waiting update keeps its ▲ on the tab for as long as the card
            // is shut — an idle telemetry frame must not wipe the one marker
            // that says an update is available (owner, 2026-11-22).
            const waitingUpdate = !running && !verifyingLive && !failed && !unknown && !queued
              && root.dataset.state === 'ready' && !!readyBuild;
            tabPctEl.textContent = failed ? '✗'
              : waitingUpdate ? '▲'
              : queued ? '·'
              : Number.isFinite(job.percent) ? Math.round(job.percent) + '%' : '·';
            tabPctEl.style.color = failed ? '#f87171' : '#00ff41';
          }

          // Owner, 2026-11-22: a build that is running must never pop the card
          // open by itself — not on a push, and not on a hard refresh that lands
          // mid-build. Progress stays on the slim edge tab (paintState above
          // moves hidden -> tab while work is active and tab -> hidden when it
          // ends). The card is opened only by check() when an update is
          // available, so the visitor gets the Update now / Later choice.
          // A failure only opens the card if this tab watched the build fail.
          // On a hard refresh the first frame may already say FAILED for a build
          // that died minutes ago — that is history, not an update in progress,
          // so the applet stays shut (owner, 2026-11-21: "only opens when
          // updating ever"). prevState is undefined on the first frame.
          const failedLive = failed && (prevState === 'RUNNING' || prevState === 'QUEUED' || prevState === 'VERIFYING');
          if (failedLive && pageEngaged && !chatSurface()) {
            setMode('card');
            openReason = 'watched-failure'; root.dataset.openReason = openReason;
            live.failedAt = Date.now();
            clearTimeout(dockTimer); clearTimeout(hideTimer); dockPending = false; dockDelay = 0;
            // Spec (owner 2026-11-21): failed/cancelled shows its error briefly,
            // then closes. The details stay in the server audit log and in this
            // build's frames — they are never silently discarded.
            armFailureClose(job.buildId);
          }
          // A running build, or a health check that is genuinely still running,
          // keeps the card up. A FINISHED build is only announcing itself and
          // must be allowed to close on check()'s short timer — clearing its
          // pending dock here was what kept the card pinned after an update.
          if (running || (verifyingLive && !doneBuild)) { clearTimeout(dockTimer); clearTimeout(hideTimer); dockPending = false; dockDelay = 0; }

          if (liveEl) liveEl.hidden = !work;
          if (stageEl) stageEl.textContent = failed ? (job.label || 'FAILED') + ' — build failed' : (job.stage && job.stage.label ? job.stage.label : (unknown ? 'UNKNOWN' : (job.label || '—')));
          // A failed build shows no percentage: progress stopped, and a number
          // here would read as work still in flight (owner spec 2026-11-21).
          if (clockEl) clockEl.textContent = failed ? 'FAILED' : unknown ? 'UNKNOWN' : Number.isFinite(job.percent) ? Math.round(job.percent) + '%' : 'in progress';
          if (elapsedEl) elapsedEl.textContent = unknown ? 'elapsed UNKNOWN' : 'elapsed ' + fmtSecs(job.elapsedSec);
          if (etaEl) etaEl.textContent = Number.isFinite(job.etaSec) ? 'ETA ~' + fmtSecs(job.etaSec) : 'ETA unknown';
          // The terminal keeps its own scrollback: every real line the server
          // reported for this build stays until the build changes, instead of
          // showing only the last handful.
          feedTerm(job, snap);
          if (errorEl) {
            const tail = Array.isArray(job.errorTail) && job.errorTail.length ? job.errorTail.join('\n') : String(job.error || '');
            errorEl.textContent = failed ? tail.slice(-1200) : '';
            errorEl.hidden = !(failed && errorEl.textContent);
          }

          if (running) {
            paintLive('building',
              'Building — ' + (Number.isFinite(job.percent) ? Math.round(job.percent) + '%' : 'in progress'),
              (job.stage && job.stage.label ? job.stage.label + ' · ' : '')
                + 'elapsed ' + fmtSecs(job.elapsedSec) + ' · ' + (Number.isFinite(job.etaSec) ? 'ETA ~' + fmtSecs(job.etaSec) : 'ETA unknown'));
            if (prevState !== 'RUNNING' && prevState !== 'QUEUED') audit('spinner.activate', { buildId: job.buildId, stage: job.stage && job.stage.id, percent: job.percent });
            const stageId = job.stage && job.stage.id;
            if (stageId && stageId !== live.lastStage) {
              live.lastStage = stageId;
              if (prevState === 'RUNNING' || prevState === 'QUEUED') audit('job.stage', { buildId: job.buildId, stage: stageId, percent: job.percent });
            }
          } else if (verifyingLive) {
            // The card that already offers this update keeps its own state and
            // its measured bar; only a card with nothing on offer flips to
            // "build complete" here.
            if (!updateOffered) {
              paintLive('applying', 'Build complete — verifying health',
                (job.label || 'Health verification running') + ' · stability window is separate');
            }
            if (prevState === 'RUNNING' || prevState === 'QUEUED') audit('job.complete', { buildId: job.buildId, percent: job.percent });
          } else if (failed) {
            paintLive('failed', 'Build failed', job.error || job.label || 'The build failed — log preserved below.');
            if (prevState !== 'FAILED') audit('job.failed', { buildId: job.buildId, stage: job.stage && job.stage.id });
          } else if (unknown) {
            paintLive('offline', 'Build telemetry lost — state UNKNOWN', job.label || 'No frame from the build for over 3 minutes.');
            if (prevState !== 'UNKNOWN') audit('telemetry.lost', { buildId: job.buildId });
          } else if (!firstFrame && live.connected === false) {
            // back from a disconnect with an idle job: say so, don't fake success
            paintLive('restored', 'Telemetry restored', 'Build ' + short(job.buildId || '') + ' state: ' + (job.state || 'IDLE'));
            scheduleDock();
          }

          // A finished build closes on the verified-completion clock (owner
          // spec 2026-11-21: success shows for about two seconds, then fades
          // and closes), armed straight from the telemetry frame instead of
          // waiting out the version poll — but never on top of a card that is
          // still offering an un-applied update.
          if (doneBuild && root.dataset.mode === 'card' && !updateOffered) scheduleDock(SUCCESS_CLOSE_MS);

          // Stability is independent of the server update lifecycle.
          const st = snap.stability;
          if (st) live.stability = st;
          // "Update ready" waits for the new build's verification (owner,
          // 2026-11-21: "where update ready is after verified"). This frame may
          // be the one that reports STABLE before the next version poll, so the
          // apply clock starts the moment verification lands, not up to 10 s later.
          if (st && root.dataset.state === 'ready' && readyBuild && !autoApplyAt && !readLater()
            && String(st.state || '') === 'STABLE'
            && String((st.timestamps && st.timestamps.deployedBuildId) || '') === readyBuild) {
            armAutoApply(readyBuild);
            paintReadyDetail();
          }
          if (st && stabEl) {
            const state = String(st.state || 'UNKNOWN');
            const win = st.window || {};
            stabEl.hidden = false;
            stabEl.dataset.state = state;
            if (stabStateEl) stabStateEl.textContent = state === 'STABLE' ? '✓ STABLE' : state;
            // The countdown is painted from a monotonic base, never from the raw
            // frame. The feed caches snapshots, so a cached "27s left" landing
            // after "20s left" used to flick the clock backwards (owner,
            // 2026-11-21: "fix time again keeps going foward thrn back").
            const nextRemaining = Number.isFinite(win.remainingSec) ? Number(win.remainingSec) : null;
            const prevBase = live.stabBase;
            const shownRemaining = prevBase && prevBase.remaining != null
              ? Math.max(0, prevBase.remaining - (Date.now() - prevBase.at) / 1000)
              : null;
            const keepPrev = prevBase && prevBase.state === state && nextRemaining != null && shownRemaining != null &&
              nextRemaining > shownRemaining + 1 && nextRemaining - shownRemaining <= 30;
            if (!keepPrev) {
              live.stabBase = {
                state,
                remaining: nextRemaining,
                configured: Number.isFinite(win.configuredSec) ? Number(win.configuredSec) : null,
                at: Date.now(),
              };
            }
            let detail = '';
            if (state === 'VERIFYING' && live.stabBase && live.stabBase.remaining != null) {
              const shown = Math.max(0, live.stabBase.remaining - (Date.now() - live.stabBase.at) / 1000);
              detail = '· ' + fmtSecs(shown) + ' left of ' + fmtSecs(live.stabBase.configured) + ' window';
            }
            else if (state === 'STABLE') {
              // Verified stability carries its UTC verification time, not just a
              // duration (owner, 2026-11-21: "when it verify stability add
              // timestamed").
              const stableAt = st.timestamps && st.timestamps.buildFirstStableAt;
              const at = stableAt ? new Date(stableAt) : null;
              const stamp = at && !Number.isNaN(at.getTime())
                ? pad2(at.getUTCHours()) + ':' + pad2(at.getUTCMinutes()) + ':' + pad2(at.getUTCSeconds()) + 'Z'
                : null;
              const held = st.timestamps && Number.isFinite(Number(st.timestamps.stableForSec)) ? fmtSecs(Number(st.timestamps.stableForSec)) : null;
              detail = '· verified ' + (stamp || '—') + (held ? ' · ' + held + ' stable' : '');
            }
            else detail = '· ' + String(st.reason || 'no reason reported');
            if (stabDetailEl) stabDetailEl.textContent = detail;
            paintStabCorner(state);
            // While the finished-update note is showing, keep it in step with
            // the real stability state (verifying → stable).
            if (appliedNoteUntil > Date.now() && root.dataset.state === 'live' && detailEl) {
              detailEl.textContent = appliedTextFor(pageBuildNow());
            }
            // A stability frame can be the first place the finished build is
            // reported STABLE with every check passing — that is the moment the
            // circle earns its verification check.
            paintVerified();
            if (state === 'STABLE' && live.lastState !== 'STABLE') {
              live.lastState = 'STABLE';
              audit('stability.verified', { buildId: job.buildId });
            }
          }

          if (firstFrame && (running || verifying)) audit('spinner.activate', { buildId: job.buildId, stage: job.stage && job.stage.id, percent: job.percent });
          live.connected = true;
        };

        let liveTimer = 0;
        const pollLive = async () => {
          if (!live.firstTryAt) live.firstTryAt = Date.now();
          const readSnap = async () => {
            let key = '';
            try { key = localStorage.getItem('hakster_api_key') || ''; } catch {}
            const res = await fetch('/api/applet/status?t=' + Date.now(), {
              headers: key ? { 'x-api-key': key } : {},
              cache: 'no-store',
              credentials: 'same-origin',
            });
            if (!res.ok) throw new Error('status ' + res.status);
            return res.json();
          };
          try {
            renderLive(await readSnap());
          } catch {
            // One quick self-retry (owner, 2026-11-21: "add auto fix heal"):
            // a restart or a dropped keep-alive answers once and then recovers,
            // and one lost poll should not be shown as a lost feed.
            try {
              await new Promise((r) => setTimeout(r, 600));
              renderLive(await readSnap());
            } catch { dbg.errors += 1; }
          }
          scheduleLivePoll();
        };
        const scheduleLivePoll = () => {
          clearTimeout(liveTimer);
          liveTimer = window.setTimeout(pollLive, FEED_MS);
        };
        // One managed stream per applet (owner spec 2026-11-21, §6). A dropped
        // stream reconnects with exponential backoff (1 s doubling to 30 s),
        // and each reconnect first takes one authoritative snapshot so the
        // applet resumes from server truth, not from whatever it last painted.
        // Nothing can open a second stream: streamOpen is checked before every
        // connect and init calls this exactly once.
        let streamOpen = false;
        let streamRetry = 0;
        let streamBackoff = 1000;
        const connectLive = async () => {
          if (streamOpen) return;
          streamOpen = true;
          clearTimeout(streamRetry);
          let key = '';
          let gotFrame = false;
          try { key = localStorage.getItem('hakster_api_key') || ''; } catch {}
          try {
            const res = await fetch('/api/applet/stream?t=' + Date.now(), {
              headers: key ? { 'x-api-key': key } : {},
              cache: 'no-store',
              credentials: 'same-origin',
            });
            if (!res.ok || !res.body || !res.body.getReader) throw new Error('stream ' + res.status);
            const reader = res.body.getReader();
            const decoder = new TextDecoder();
            let buf = '';
            for (;;) {
              const { value, done } = await reader.read();
              if (done) break;
              buf += decoder.decode(value, { stream: true });
              let cut = buf.indexOf('\n\n');
              while (cut >= 0) {
                const frame = buf.slice(0, cut);
                buf = buf.slice(cut + 2);
                const data = frame.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('');
                if (data) {
                  try {
                    const msg = JSON.parse(data);
                    if (msg && msg.type === 'snapshot') { gotFrame = true; renderLive(msg); }
                  } catch {}
                }
                cut = buf.indexOf('\n\n');
              }
            }
          } catch {}
          streamOpen = false;
          // A stream that delivered at least one frame resets the backoff; a
          // stream that died without a frame doubles it, so a server refusing
          // streams is retried 1 s, 2 s, 4 s … 30 s — never in a tight loop.
          if (gotFrame) streamBackoff = 1000;
          // Authoritative snapshot on reconnect, then schedule the next try.
          clearTimeout(liveTimer);
          pollLive();
          streamRetry = window.setTimeout(() => { connectLive(); }, streamBackoff);
          if (!gotFrame) streamBackoff = Math.min(streamBackoff * 2, 30000);
        };

        // One-second heartbeat: the server uptime and the "checked" age move
        // between the 5 s snapshots instead of sitting frozen on screen. The
        // uptime is only advanced while a snapshot is fresh (60 s); after that
        // the last measured value stays as the last known truth.
        // Move the measured build and stability clocks forward between frames.
        // The base is always a server value; nothing here invents progress, the
        // percent stays exactly what the server reported, and every clock stops
        // once its frame is past the 30 s telemetry limit (the watchdog below
        // then turns the whole panel to UNKNOWN).
        const tickLiveClocks = () => {
          if (!live.at || Date.now() - live.at > 30000) return;
          const delta = (Date.now() - live.at) / 1000;
          const b = live.jobBase;
          if (b && b.state === 'RUNNING') {
            const elapsed = b.elapsed == null ? null : b.elapsed + delta;
            const eta = b.eta == null ? null : Math.max(0, b.eta - delta);
            if (elapsedEl && elapsed != null) elapsedEl.textContent = 'elapsed ' + fmtSecs(elapsed);
            if (etaEl) etaEl.textContent = eta == null ? 'ETA unknown' : 'ETA ~' + fmtSecs(eta);
            if (detailEl) {
              detailEl.textContent = (b.stage ? b.stage + ' · ' : '')
                + 'elapsed ' + fmtSecs(elapsed == null ? NaN : elapsed)
                + ' · ' + (eta == null ? 'ETA unknown' : 'ETA ~' + fmtSecs(eta));
            }
          }
          const s = live.stabBase;
          if (s && s.state === 'VERIFYING' && s.remaining != null && s.configured != null && stabDetailEl) {
            // Count from the base's OWN accept time, not from the latest frame:
            // when a cached frame is ignored the base keeps its older timestamp
            // while live.at moves on, and counting from live.at visibly reset
            // the countdown upward (owner, 2026-11-21: "time again keeps going
            // foward thrn back").
            stabDetailEl.textContent = '· ' + fmtSecs(Math.max(0, s.remaining - (Date.now() - s.at) / 1000)) + ' left of ' + fmtSecs(s.configured) + ' window';
            paintStabCorner('VERIFYING');
            paintBar();
          }
        };

        window.setInterval(() => {
          if (document.visibilityState !== 'visible') return;
          if (uptimeBase && Date.now() - uptimeBase.at <= 60000) paintUptime();
          if (debugEl && !debugEl.hidden) paintDebug();
          if (checkedEl && lastCheck) checkedEl.textContent = ago(lastCheck);
          tickLiveClocks();
        }, 1000);

        // A frame older than 30 s means the telemetry path is gone. Everything
        // on screen becomes UNKNOWN — never the last percentage, never success.
        // A hidden tab is not a dead server: nothing is judged while the page is
        // in the background, and on return the fresh poll gets a short grace
        // before a missing frame can be called DISCONNECTED. Without this, coming
        // back to the tab flashed the red "?" tab until the first poll landed
        // (owner, 2026-11-21: "shows red cirlce with question mark at the moment
        // now its hgreen").
        let resumeGraceUntil = 0;
        window.setInterval(() => {
          if (document.visibilityState !== 'visible') return;
          if (Date.now() < resumeGraceUntil) return;
          // Never connected at all: give the first fetches a full minute of
          // retries before declaring the telemetry lost. Previously a page whose
          // very first frame never arrived stayed on "checking" forever.
          const stale = live.at ? (Date.now() - live.at > 30000) : (live.firstTryAt > 0 && Date.now() - live.firstTryAt > 60000);
          if (!stale) return;
          if (live.at ? !live.connected : live.noFrameReported) return;
          if (live.at) live.connected = false; else live.noFrameReported = true;
          setSpinner(false, true);
          paintRingProgress(null, true);
          if (tabPctEl) { tabPctEl.textContent = '?'; tabPctEl.style.color = '#f87171'; }
          if (liveEl) liveEl.hidden = false;
          if (stageEl) stageEl.textContent = 'UNKNOWN';
          if (clockEl) clockEl.textContent = 'UNKNOWN';
          if (elapsedEl) elapsedEl.textContent = 'elapsed UNKNOWN';
          if (etaEl) etaEl.textContent = 'ETA unknown';
          if (updatesEl) updatesEl.replaceChildren();
          if (errorEl) errorEl.hidden = true;
          if (stabEl) {
            stabEl.hidden = false;
            stabEl.dataset.state = 'UNKNOWN';
            if (stabStateEl) stabStateEl.textContent = 'UNKNOWN';
            if (stabDetailEl) stabDetailEl.textContent = '· no telemetry';
            paintStabCorner('UNKNOWN');
          }
          paintLive('offline', 'DISCONNECTED — state UNKNOWN',
            'No frame from the server for ' + Math.round((Date.now() - (live.at || live.firstTryAt)) / 1000) + 's. Nothing here is being reported as success.');
          audit('telemetry.lost', { buildId: live.job && live.job.buildId });
        }, 1000);

        document.addEventListener('visibilitychange', () => {
          // Watch CPU: animations only run while the tab is actually visible.
          root.dataset.paused = document.visibilityState === 'visible' ? '0' : '1';
          if (document.visibilityState === 'visible') {
            // Fresh poll first; the staleness watchdog stays quiet until it has
            // had a fair chance to answer (see the DISCONNECTED interval above).
            resumeGraceUntil = Date.now() + 5000;
            pollLive();
          }
        });
        el('psa-chip')?.addEventListener('click', () => audit('applet.expand', { buildId: live.job && live.job.buildId }));
        el('psa-tab')?.addEventListener('click', () => audit('applet.expand', { buildId: live.job && live.job.buildId }));

        window.__phantomApplet = {
          check, renderLive,
          // Read-only view of the applet's own timers. The headless checks read
          // this instead of guessing from the DOM alone; it changes nothing.
          snapshot: () => ({
            mode: root.dataset.mode, state, dockPending, dockDelay,
            hasDockTimer: Boolean(dockTimer), closedBuild: live.closedBuild,
            jobState: live.job ? live.job.state : null,
            openReason, pageEngaged,
          }),
        };

        // React the moment the chat view opens or closes instead of waiting for
        // the next 2 s version poll. Idempotent, so watching several nodes and
        // firing on every class/style flip is cheap.
        const watchChatSurface = () => {
          syncChatVisibility();
          if (typeof MutationObserver !== 'function') return;
          const observe = (node) => {
            if (!node) return;
            new MutationObserver(syncChatVisibility)
              .observe(node, { attributes: true, attributeFilter: ['class', 'hidden', 'style'] });
          };
          const msgs = document.getElementById('messages-area');
          if (msgs) { observe(msgs); observe(msgs.parentElement); }
          observe(document.getElementById('chat-overlay'));
        };
        watchChatSurface();
        check();
        startPolling();
        // Take one live snapshot immediately, then keep polling every 5 s. The
        // snapshot carries the measured build time and server uptime; waiting
        // for the SSE stream to end first (the old behaviour) meant those values
        // never arrived when a proxy held the stream open.
        pollLive();
        connectLive();
      })();
