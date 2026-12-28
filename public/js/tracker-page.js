/* HaksterAI tracker page — extracted from src/pages/tracker.astro to keep HTML light.
   Behaviour is unchanged: classic script, runs after parse via defer. */
    var API = location.port === '4321' ? 'http://localhost:3579' : '';
    var cards = document.getElementById('cards');
    var alertsBox = document.getElementById('alerts');

    function money(cents) { return '$' + (Number(cents) / 100).toFixed(2).replace(/\.00$/, ''); }
    function usd(n) { if (n == null || isNaN(n)) return '—'; var v = Number(n); if (v >= 1000) return '$' + v.toLocaleString('en-US', { maximumFractionDigits: 0 }); return '$' + v.toFixed(v < 1 ? 6 : 2); }
    function pct(n) { return (n == null || isNaN(n)) ? '—' : (Number(n) > 0 ? '+' : '') + Number(n).toFixed(1) + '%'; }
    function num(n) { return (n == null || isNaN(n)) ? '—' : Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 }); }
    function ago(iso) { if (!iso) return '—'; var s = Math.round((Date.now() - new Date(iso).getTime()) / 1000); if (s < 60) return s + 's ago'; if (s < 3600) return Math.round(s / 60) + 'm ago'; return Math.round(s / 3600) + 'h ago'; }

    function line(label, value, cls) {
      var row = document.createElement('div');
      row.className = 'flex items-center justify-between gap-2 text-xs';
      var l = document.createElement('span'); l.className = 'text-[#64748b]'; l.textContent = label;
      var v = document.createElement('span'); v.className = 'font-mono ' + (cls || 'text-[#e2e8f0]'); v.textContent = value;
      row.appendChild(l); row.appendChild(v); return row;
    }

    function verdictColor(v) {
      if (v === 'automated') return '#ef4444';
      if (v === 'mixed') return '#f59e0b';
      if (v === 'human-paced') return '#00ff41';
      return '#94a3b8';
    }

    function tokenCard(t) {
      var card = document.createElement('div');
      card.className = 'rounded-2xl border border-[#1e1e2e] bg-[#111118] p-5 flex flex-col';

      var head = document.createElement('div');
      head.className = 'flex items-baseline justify-between gap-2';
      var name = document.createElement('h2'); name.className = 'text-lg font-semibold'; name.textContent = t.label || t.address.slice(0, 8);
      head.appendChild(name);
      if (t.symbol && t.symbol !== t.label) { var sym = document.createElement('span'); sym.className = 'text-xs text-[#64748b]'; sym.textContent = '$' + t.symbol; head.appendChild(sym); }
      card.appendChild(head);

      var priceRow = document.createElement('div');
      priceRow.className = 'mt-2 flex items-baseline gap-2';
      var price = document.createElement('span'); price.className = 'text-2xl font-bold'; price.textContent = usd(t.priceUsd);
      var chg = document.createElement('span');
      chg.className = 'text-sm font-semibold';
      chg.style.color = (t.chgH24 == null) ? '#94a3b8' : (t.chgH24 >= 0 ? '#00ff41' : '#ef4444');
      chg.textContent = pct(t.chgH24) + ' 24h';
      priceRow.appendChild(price); priceRow.appendChild(chg); card.appendChild(priceRow);

      var stats = document.createElement('div');
      stats.className = 'mt-3 space-y-1.5';
      stats.appendChild(line('Liquidity', usd(t.totalLiqUsd)));
      stats.appendChild(line('24h volume', usd(t.vol24Usd)));
      stats.appendChild(line('24h trades', num(t.tx24)));
      stats.appendChild(line('Avg trade', usd(t.avgTradeUsd)));
      card.appendChild(stats);

      var div = document.createElement('div'); div.className = 'my-3 border-t border-[#1e1e2e]'; card.appendChild(div);

      var regime = document.createElement('div');
      regime.className = 'space-y-1.5';
      var badge = document.createElement('div');
      badge.className = 'inline-block w-fit rounded-full px-2 py-0.5 text-[11px] font-semibold';
      badge.style.color = verdictColor(t.verdict);
      badge.style.background = 'rgba(255,255,255,0.04)';
      badge.style.border = '1px solid ' + verdictColor(t.verdict) + '55';
      badge.textContent = t.verdict ? ('trade regime: ' + t.verdict) : 'trade regime: —';
      regime.appendChild(badge);
      regime.appendChild(line('Rate', (t.txPerHour == null ? '—' : num(t.txPerHour) + ' tx/h')));
      regime.appendChild(line('Median gap', (t.gapMedianSec == null ? '—' : t.gapMedianSec + 's')));
      regime.appendChild(line('Top-1 holder', (t.top1Pct == null ? '—' : Number(t.top1Pct).toFixed(1) + '%')));
      regime.appendChild(line('Top-10', (t.top10Pct == null ? '—' : Number(t.top10Pct).toFixed(1) + '%')));
      card.appendChild(regime);

      if (t.accounts && t.accounts.length) {
        var d2 = document.createElement('div'); d2.className = 'my-3 border-t border-[#1e1e2e]'; card.appendChild(d2);
        var wl = document.createElement('div'); wl.className = 'text-[11px] font-semibold text-[#c4b5fd] mb-1.5'; wl.textContent = 'Watched wallets'; card.appendChild(wl);
        t.accounts.forEach(function (a) {
          var v = [];
          if (a.sol != null) v.push(num(a.sol) + ' SOL');
          if (a.token != null) v.push(num(a.token) + ' tokens');
          card.appendChild(line(a.label || a.address.slice(0, 8), v.length ? v.join(' · ') : '—'));
        });
      }

      var foot = document.createElement('div');
      foot.className = 'mt-3 text-[11px] text-[#64748b]';
      foot.textContent = 'updated ' + ago(t.updatedAt);
      card.appendChild(foot);

      return card;
    }

    function renderStatus(st) {
      document.getElementById('tok-count').textContent = String(st.tokenCount != null ? st.tokenCount : '—');
      document.getElementById('cycles').textContent = String(st.cycles != null ? st.cycles : '—');
      document.getElementById('last-run').textContent = ago(st.lastRunAt);
      document.getElementById('interval').textContent = st.intervalMs ? Math.round(st.intervalMs / 1000) + 's' : '—';
      var dot = document.getElementById('dot');
      var state = document.getElementById('run-state');
      if (st.running) { dot.style.background = '#00ff41'; state.textContent = 'running'; state.style.color = '#00ff41'; }
      else { dot.style.background = '#f59e0b'; state.textContent = 'idle'; state.style.color = '#f59e0b'; }

      cards.textContent = '';
      latestTokens = (st && st.tokens) || [];
      if (!latestTokens.length) {
        var e = document.createElement('div'); e.className = 'rounded-2xl border border-[#1e1e2e] bg-[#111118] p-5 text-sm text-[#94a3b8]'; e.textContent = 'No tokens watched yet.'; cards.appendChild(e); calcValue(); return;
      }
      latestTokens.forEach(function (t) { cards.appendChild(tokenCard(t)); });
      calcValue();
    }

    function renderPending() {
      var dot = document.getElementById('dot'); dot.style.background = '#f59e0b';
      var state = document.getElementById('run-state'); state.textContent = 'starting…'; state.style.color = '#f59e0b';
      cards.textContent = '';
      var e = document.createElement('div');
      e.className = 'rounded-2xl border border-[#1e1e2e] bg-[#111118] p-5 text-sm text-[#94a3b8] sm:col-span-2 lg:col-span-3';
      e.textContent = 'The sentinel is starting up — first live data lands within a minute, then refreshes on its own.';
      cards.appendChild(e);
    }

    function sevColor(s) { return s === 'critical' ? '#ef4444' : s === 'warn' ? '#f59e0b' : '#38bdf8'; }

    function renderAlerts(list) {
      alertsBox.textContent = '';
      if (!list || !list.length) {
        var e = document.createElement('div'); e.className = 'p-4 text-[#94a3b8]';
        e.textContent = 'No alerts yet — the bot records one the first time anything actually changes.';
        alertsBox.appendChild(e); return;
      }
      list.forEach(function (a) {
        var row = document.createElement('div'); row.className = 'p-3 flex items-start gap-3';
        var tag = document.createElement('span');
        tag.className = 'mt-0.5 shrink-0 rounded-full px-2 py-0.5 text-[10px] font-bold uppercase';
        tag.style.color = sevColor(a.sev); tag.style.border = '1px solid ' + sevColor(a.sev) + '66';
        tag.textContent = a.sev || 'info';
        var body = document.createElement('div'); body.className = 'min-w-0';
        var msg = document.createElement('div'); msg.className = 'text-sm text-[#e2e8f0] break-words'; msg.textContent = a.msg || a.kind || 'change';
        var meta = document.createElement('div'); meta.className = 'text-[11px] text-[#64748b] mt-0.5';
        // Show which bot raised it so the feeds (KIMCHI + top coins) read as one.
        var src = a.source === 'coins' ? 'top coins' : a.source === 'kimchi' ? 'KIMCHI' : '';
        meta.textContent = (src ? src + ' · ' : '') + (a.label ? a.label + ' · ' : '') + (a.kind || '') + ' · ' + ago(a.at);
        body.appendChild(msg); body.appendChild(meta);
        row.appendChild(tag); row.appendChild(body);
        alertsBox.appendChild(row);
      });
    }

    // ---- live Bitcoin / market stats -------------------------------------
    function bigUsd(v) {
      if (v == null || isNaN(v)) return '—';
      var n = Number(v), a = Math.abs(n);
      if (a >= 1e12) return '$' + (n / 1e12).toFixed(2) + 'T';
      if (a >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
      if (a >= 1e6) return '$' + (n / 1e6).toFixed(2) + 'M';
      if (a >= 1000) return '$' + n.toLocaleString('en-US', { maximumFractionDigits: 0 });
      return '$' + n.toFixed(a < 1 ? 4 : 2);
    }
    function compactNum(v, dp) {
      if (v == null || isNaN(v)) return '—';
      var n = Number(v), a = Math.abs(n);
      if (a >= 1e9) return (n / 1e9).toFixed(2) + 'B';
      if (a >= 1e6) return (n / 1e6).toFixed(2) + 'M';
      if (a >= 1e3) return n.toLocaleString('en-US', { maximumFractionDigits: 0 });
      return n.toFixed(dp == null ? 2 : dp);
    }
    function hashRate(hs) {
      if (hs == null || isNaN(hs)) return '—';
      var n = Number(hs);
      if (n >= 1e18) return (n / 1e18).toFixed(1) + ' EH/s';
      if (n >= 1e15) return (n / 1e15).toFixed(1) + ' PH/s';
      return (n / 1e12).toFixed(1) + ' TH/s';
    }
    function diffT(d) { return (d == null || isNaN(d)) ? '—' : (Number(d) / 1e12).toFixed(2) + ' T'; }
    function pctColor(v) { return (v == null || isNaN(v)) ? '#94a3b8' : (Number(v) >= 0 ? '#00ff41' : '#ef4444'); }

    function tile(label, value, sub) {
      var box = document.createElement('div');
      box.className = 'min-w-0 rounded-xl border border-[#1e1e2e] bg-[#0d0d13] px-3 py-2';
      var l = document.createElement('div'); l.className = 'text-[11px] text-[#64748b] truncate'; l.textContent = label;
      var v = document.createElement('div'); v.className = 'font-mono text-sm text-[#e2e8f0] truncate'; v.textContent = value;
      box.appendChild(l); box.appendChild(v);
      if (sub) { var s = document.createElement('div'); s.className = 'text-[10px] mt-0.5 truncate'; s.style.color = sub.color || '#64748b'; s.textContent = sub.text; box.appendChild(s); }
      return box;
    }
    function mline(label, value, color) {
      var row = document.createElement('div');
      row.className = 'flex items-baseline justify-between gap-3 text-xs';
      var l = document.createElement('span'); l.className = 'text-[#64748b] shrink-0'; l.textContent = label;
      var v = document.createElement('span'); v.className = 'font-mono text-right break-words'; v.style.color = color || '#e2e8f0'; v.textContent = value;
      row.appendChild(l); row.appendChild(v); return row;
    }

    function renderMarket(m) {
      var hero = document.getElementById('mkt-hero');
      var stats = document.getElementById('mkt-stats');
      var net = document.getElementById('mkt-network');
      var glob = document.getElementById('mkt-global');
      var topBox = document.getElementById('mkt-top');
      var upd = document.getElementById('mkt-updated');

      if (!m || !m.ok) {
        hero.textContent = (m && m.warming)
          ? 'Warming up — the first live snapshot lands within a minute.'
          : 'Live market data is starting up; this panel fills in on its own.';
        hero.style.color = '#94a3b8';
        stats.textContent = ''; net.textContent = ''; glob.textContent = ''; topBox.textContent = '';
        upd.textContent = (m && m.lastError) ? 'source error · retrying' : 'warming…';
        return;
      }

      var b = m.bitcoin || {};
      var g = m.global || {};
      var nw = m.network || {};

      // Hero: price + 24h change + rank + ATH distance.
      hero.textContent = '';
      var row = document.createElement('div');
      row.className = 'flex flex-wrap items-baseline gap-x-4 gap-y-1';
      var price = document.createElement('span');
      price.className = 'text-2xl sm:text-3xl font-bold font-mono text-[#e2e8f0]';
      price.textContent = bigUsd(b.priceUsd);
      var chg = document.createElement('span');
      chg.className = 'text-sm font-semibold';
      chg.style.color = pctColor(b.chg24Pct);
      chg.textContent = pct(b.chg24Pct) + ' 24h';
      var rank = document.createElement('span');
      rank.className = 'text-xs text-[#64748b]';
      rank.textContent = b.rank ? ('rank #' + b.rank) : '';
      row.appendChild(price); row.appendChild(chg); if (b.rank) row.appendChild(rank);
      hero.appendChild(row);

      // Bitcoin stat tiles.
      stats.textContent = '';
      var athSub = b.athChangePct == null ? null : { text: pct(b.athChangePct) + ' from ATH', color: pctColor(b.athChangePct) };
      var supplySub = b.maxSupply ? { text: compactNum(b.circulatingSupply) + ' of ' + compactNum(b.maxSupply) + ' max' } : null;
      [
        tile('Market cap', bigUsd(b.marketCapUsd)),
        tile('24h volume', bigUsd(b.volume24Usd)),
        tile('24h high', bigUsd(b.high24Usd)),
        tile('24h low', bigUsd(b.low24Usd)),
        tile('All-time high', bigUsd(b.athUsd), athSub),
        tile('Circulating supply', compactNum(b.circulatingSupply) + ' BTC', supplySub),
        tile('7d change', pct(b.chg7dPct), pct(b.chg7dPct) == null ? null : { text: '30d ' + pct(b.chg30dPct), color: pctColor(b.chg30dPct) }),
        tile('BTC dominance', g.btcDominancePct == null ? '—' : Number(g.btcDominancePct).toFixed(1) + '%', g.ethDominancePct == null ? null : { text: 'ETH ' + Number(g.ethDominancePct).toFixed(1) + '%' }),
      ].forEach(function (el) { stats.appendChild(el); });

      // Bitcoin network (mempool.space).
      net.textContent = '';
      if (!nw.unavailable || !nw.blockHeight) net.appendChild(mline('Block height', nw.blockHeight == null ? '—' : nw.blockHeight.toLocaleString('en-US')));
      else net.appendChild(mline('Block height', '—'));
      net.appendChild(mline('Hashrate', hashRate(nw.hashrateHs)));
      net.appendChild(mline('Difficulty', diffT(nw.difficulty)));
      if (nw.retarget) {
        net.appendChild(mline('Retarget', (nw.retarget.progressPct == null ? '—' : Number(nw.retarget.progressPct).toFixed(1) + '%') + ' · ' +
          (nw.retarget.difficultyChangePct == null ? '—' : pct(nw.retarget.difficultyChangePct)), pctColor(nw.retarget.difficultyChangePct)));
      } else net.appendChild(mline('Retarget', '—'));
      net.appendChild(mline('Fee · fastest', nw.feesSatVb && nw.feesSatVb.fastest != null ? nw.feesSatVb.fastest + ' sat/vB' : '—'));
      net.appendChild(mline('Fee · ~30 min', nw.feesSatVb && nw.feesSatVb.halfHour != null ? nw.feesSatVb.halfHour + ' sat/vB' : '—'));
      net.appendChild(mline('Mempool', nw.mempool && nw.mempool.txCount != null ? compactNum(nw.mempool.txCount) + ' tx' : '—'));

      // Global market.
      glob.textContent = '';
      glob.appendChild(mline('Total market cap', bigUsd(g.totalMarketCapUsd)));
      glob.appendChild(mline('24h volume', bigUsd(g.totalVolume24Usd)));
      glob.appendChild(mline('BTC dominance', g.btcDominancePct == null ? '—' : Number(g.btcDominancePct).toFixed(1) + '%'));
      glob.appendChild(mline('ETH dominance', g.ethDominancePct == null ? '—' : Number(g.ethDominancePct).toFixed(1) + '%'));
      glob.appendChild(mline('Active coins', compactNum(g.activeCryptocurrencies)));
      glob.appendChild(mline('24h market move', pct(g.marketCapChange24Pct), pctColor(g.marketCapChange24Pct)));

      // Top 10 list.
      topBox.textContent = '';
      if (!m.top || !m.top.length) {
        var none = document.createElement('div'); none.className = 'text-xs text-[#94a3b8]'; none.textContent = 'Top-coins list unavailable this cycle.'; topBox.appendChild(none);
      } else {
        m.top.forEach(function (c) {
          var r = document.createElement('div');
          r.className = 'flex items-center justify-between gap-2 border-t border-[#1e1e2e] first:border-t-0 py-1.5 text-xs';
          var left = document.createElement('span'); left.className = 'min-w-0 truncate text-[#e2e8f0]';
          left.textContent = (c.rank ? c.rank + '. ' : '') + (c.symbol ? c.symbol.toUpperCase() : (c.id || '—'));
          var mid = document.createElement('span'); mid.className = 'font-mono text-[#94a3b8] shrink-0'; mid.textContent = bigUsd(c.priceUsd);
          var right = document.createElement('span'); right.className = 'font-mono shrink-0 w-16 text-right'; right.style.color = pctColor(c.chg24Pct); right.textContent = pct(c.chg24Pct);
          r.appendChild(left); r.appendChild(mid); r.appendChild(right); topBox.appendChild(r);
        });
      }

      upd.textContent = (m.stale ? 'stale · last good ' : 'updated ') + ago(m.at) + (m.refreshMs ? ' · refresh ' + Math.round(m.refreshMs / 1000) + 's' : '');
      upd.style.color = m.stale ? '#f59e0b' : '#64748b';
    }

    function loadMarket() {
      fetch(API + '/api/tracker/market', { cache: 'no-store' })
        .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
        .then(renderMarket)
        .catch(function () { renderMarket(null); });
    }

    // ---- top-coin bots ------------------------------------------------
    function verdictColor2(v) {
      if (v === 'up-trend' || v === 'turning-up') return '#00ff41';
      if (v === 'down-trend' || v === 'turning-down') return '#ef4444';
      if (v === 'mixed') return '#f59e0b';
      return '#94a3b8';
    }

    function renderCoins(st) {
      var box = document.getElementById('coins-panel');
      var upd = document.getElementById('coins-updated');
      if (!box) return;
      var coins = (st && st.coins) || [];
      if (!coins.length) {
        box.textContent = '';
        var e = document.createElement('div');
        e.className = 'text-sm text-[#94a3b8] px-1';
        e.textContent = (st && st.lastError)
          ? 'Coin bots are starting up — first live read lands within a minute.'
          : 'Coin bots warming up — the top-coin board fills in on its own.';
        box.appendChild(e);
        if (upd) upd.textContent = (st && st.lastError) ? 'source error · retrying' : 'warming…';
        return;
      }

      box.textContent = '';
      var table = document.createElement('div');
      table.className = 'min-w-[520px]';

      // Header row
      var head = document.createElement('div');
      head.className = 'grid grid-cols-[2.2rem_1fr_5.5rem_4.5rem_4.5rem_5rem] gap-2 px-1 pb-1.5 text-[10px] uppercase tracking-wide text-[#64748b]';
      ['#', 'Coin', 'Price', '1h', '24h', 'Momentum'].forEach(function (h) {
        var c = document.createElement('div'); c.textContent = h;
        if (h === 'Price' || h === '1h' || h === '24h') c.className = 'text-right';
        if (h === 'Momentum') c.className = 'text-right';
        head.appendChild(c);
      });
      table.appendChild(head);

      coins.forEach(function (c) {
        var row = document.createElement('div');
        row.className = 'grid grid-cols-[2.2rem_1fr_5.5rem_4.5rem_4.5rem_5rem] gap-2 items-center border-t border-[#1e1e2e] py-1.5 px-1 text-xs';

        var rank = document.createElement('div'); rank.className = 'text-[#64748b] font-mono'; rank.textContent = c.rank == null ? '—' : c.rank;
        var name = document.createElement('div'); name.className = 'min-w-0 flex items-baseline gap-1.5';
        var sym = document.createElement('span'); sym.className = 'font-semibold text-[#e2e8f0]'; sym.textContent = c.symbol || c.id;
        var nm = document.createElement('span'); nm.className = 'text-[11px] text-[#64748b] truncate'; nm.textContent = c.name || '';
        name.appendChild(sym); name.appendChild(nm);

        var price = document.createElement('div'); price.className = 'text-right font-mono text-[#e2e8f0]'; price.textContent = bigUsd(c.priceUsd);
        var h1 = document.createElement('div'); h1.className = 'text-right font-mono'; h1.style.color = pctColor(c.chg1hPct); h1.textContent = pct(c.chg1hPct);
        var h24 = document.createElement('div'); h24.className = 'text-right font-mono'; h24.style.color = pctColor(c.chg24Pct); h24.textContent = pct(c.chg24Pct);
        var vd = document.createElement('div'); vd.className = 'text-right';
        var badge = document.createElement('span');
        badge.className = 'inline-block rounded-full px-1.5 py-0.5 text-[10px] font-semibold';
        badge.style.color = verdictColor2(c.verdict);
        badge.style.border = '1px solid ' + verdictColor2(c.verdict) + '55';
        badge.textContent = c.verdict || '—';
        vd.appendChild(badge);

        [rank, name, price, h1, h24, vd].forEach(function (el) { row.appendChild(el); });
        table.appendChild(row);
      });

      box.appendChild(table);

      if (upd) {
        upd.textContent = (st.stale ? 'stale · last good ' : 'updated ') + ago(st.lastRunAt) +
          (st.intervalMs ? ' · ' + Math.round(st.intervalMs / 1000) + 's cycle' : '') +
          (st.coinCount ? ' · ' + st.coinCount + ' coins' : '');
        upd.style.color = st.stale ? '#f59e0b' : '#64748b';
      }
    }

    function loadCoins() {
      fetch(API + '/api/tracker/coins', { cache: 'no-store' })
        .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
        .then(renderCoins)
        .catch(function () { renderCoins(null); });
    }

    // ---- bot roster + categories ---------------------------------------
    var BOT_CATS = [
      { id: 'all', label: 'All bots' },
      { id: 'tokens', label: 'Token sentinels' },
      { id: 'market', label: 'Market data' },
      { id: 'alerts', label: 'Alerts' },
    ];
    var CAT_LABEL = { tokens: 'Token sentinels', market: 'Market data', alerts: 'Alerts' };
    var PANEL_OF = { kimchi: '#cards', coins: '#coins-section', market: '#market-section' };
    var botRoster = null, botCat = 'all';

    function botStatusColor(s) {
      if (s === 'ok') return '#00ff41';
      if (s === 'warming' || s === 'idle' || s === 'stale') return '#f59e0b';
      return '#ef4444';
    }

    function renderBotChips(counts) {
      var box = document.getElementById('bot-cats');
      if (!box) return;
      box.textContent = '';
      BOT_CATS.forEach(function (c) {
        var n = c.id === 'all' ? (botRoster ? botRoster.bots.length : 0) : (counts && counts[c.id] != null ? counts[c.id] : 0);
        var b = document.createElement('button');
        b.type = 'button';
        var on = botCat === c.id;
        b.className = 'rounded-full border px-2.5 py-1 text-[11px] font-semibold transition-colors ' +
          (on ? 'border-[#00ff41]/50 bg-[#00ff41]/[0.10] text-[#00ff41]' : 'border-[#1e1e2e] bg-[#0d0d13] text-[#94a3b8] hover:text-[#e2e8f0]');
        b.textContent = c.label + ' · ' + n;
        b.addEventListener('click', function () { botCat = c.id; renderBots(); });
        box.appendChild(b);
      });
    }

    function botCard(b) {
      var card = document.createElement('div');
      card.className = 'rounded-xl border border-[#1e1e2e] bg-[#0d0d13] p-3 min-w-0';

      var head = document.createElement('div'); head.className = 'flex items-baseline justify-between gap-2';
      var nm = document.createElement('div'); nm.className = 'font-semibold text-[#e2e8f0] flex items-center gap-1.5 min-w-0';
      var dot = document.createElement('span'); dot.className = 'inline-block h-2 w-2 rounded-full shrink-0';
      dot.style.background = botStatusColor(b.status);
      var nmText = document.createElement('span'); nmText.className = 'truncate'; nmText.textContent = b.name;
      nm.appendChild(dot); nm.appendChild(nmText);
      var st = document.createElement('span'); st.className = 'shrink-0 text-[10px] font-semibold uppercase tracking-wide';
      st.style.color = botStatusColor(b.status); st.textContent = b.status || '—';
      head.appendChild(nm); head.appendChild(st); card.appendChild(head);

      var role = document.createElement('div'); role.className = 'text-[11px] text-[#64748b] mt-0.5'; role.textContent = b.role || ''; card.appendChild(role);

      if (b.metric) { var m = document.createElement('div'); m.className = 'mt-1.5 font-mono text-sm text-[#e2e8f0] break-words'; m.textContent = b.metric; card.appendChild(m); }

      var bits = [];
      if (b.cycles != null) bits.push(b.cycles + ' cycles');
      if (b.lastRunAt) bits.push('run ' + ago(b.lastRunAt));
      if (b.lastError) bits.push('error: ' + b.lastError);
      if (bits.length) { var meta = document.createElement('div'); meta.className = 'mt-1 text-[10px] text-[#64748b] break-words'; meta.textContent = bits.join(' · '); card.appendChild(meta); }

      var foot = document.createElement('div'); foot.className = 'mt-2 flex flex-wrap items-center gap-1.5';
      (b.cats || []).forEach(function (c) {
        var tag = document.createElement('span'); tag.className = 'rounded-full px-1.5 py-0.5 text-[10px] font-semibold text-[#c4b5fd]';
        tag.style.border = '1px solid #7c3aed55'; tag.textContent = CAT_LABEL[c] || c; foot.appendChild(tag);
      });
      var jump = PANEL_OF[b.id] || b.panel;
      if (jump) { var a = document.createElement('a'); a.href = jump; a.className = 'ml-auto text-[10px] font-semibold text-[#00ff41] hover:text-[#7c3aed]'; a.textContent = 'panel ↓'; foot.appendChild(a); }
      card.appendChild(foot);
      return card;
    }

    function renderBots() {
      var grid = document.getElementById('bot-grid');
      var upd = document.getElementById('bots-updated');
      if (!grid || !botRoster) return;
      renderBotChips(botRoster.counts);
      var list = (botRoster.bots || []).filter(function (b) { return botCat === 'all' || (b.cats || []).indexOf(botCat) >= 0; });
      grid.textContent = '';
      if (!list.length) {
        var e = document.createElement('div'); e.className = 'text-sm text-[#94a3b8]'; e.textContent = 'No bot filed in this category yet.'; grid.appendChild(e);
      } else {
        list.forEach(function (b) { grid.appendChild(botCard(b)); });
      }
      if (upd) upd.textContent = 'updated ' + ago(botRoster.at);
    }

    function loadBots() {
      fetch(API + '/api/tracker/bots', { cache: 'no-store' })
        .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
        .then(function (d) { botRoster = d; renderBots(); })
        .catch(function () {
          botRoster = null;
          var grid = document.getElementById('bot-grid');
          var upd = document.getElementById('bots-updated');
          if (grid) { grid.textContent = ''; var e = document.createElement('div'); e.className = 'text-sm text-[#94a3b8]'; e.textContent = 'Bot roster is starting up — it fills in on its own.'; grid.appendChild(e); }
          if (upd) upd.textContent = 'warming…';
        });
    }

    // ---- plans + value comparison ---------------------------------------
    var TIERS = [
      { id: 'watch',  name: 'Watch',  price: 0,   blurb: 'Daily digest, one token', feats: ['1 token', '15-min checks', 'Discord digest'] },
      { id: 'pro',    name: 'Pro',    price: 29,  blurb: 'Your watchlist, always on', feats: ['10 tokens', '15-s checks', 'Discord + Telegram + webhook', 'Wallet + cadence alerts'] },
      { id: 'desk',   name: 'Desk',   price: 79,  blurb: 'For traders who need 5 s', feats: ['50 tokens', '5-s checks', 'Custom thresholds', 'API access'] },
      { id: 'custom', name: 'Custom', price: 199, blurb: 'Dedicated instance', feats: ['Unlimited tokens', 'Multi-wallet', 'White-label feed', 'Priority delivery'] },
    ];
    var latestTokens = [];

    // ---- tracker checkout (owner 2026-11-30: "the trader plans dont have
    // stripe button on cards") ------------------------------------------
    function tierSay(text, tone) {
      var el = document.getElementById('tier-msg');
      if (!el) return;
      el.textContent = text;
      el.className = 'mt-2 rounded-lg border px-3 py-2 text-xs ' + (tone === 'bad'
        ? 'border-[#ef4444]/40 bg-[#ef4444]/10 text-[#fca5a5]'
        : 'border-[#7c3aed]/40 bg-[#7c3aed]/10 text-[#c084fc]');
    }
    function tierAuthToken() {
      try {
        return localStorage.getItem('hakster_google_token') || localStorage.getItem('hakster_api_key') || '';
      } catch (e) { return ''; }
    }

    // A tracker tier is bought through the same /api/stripe/checkout the plans
    // page uses; planId rides in metadata so the paid webhook grants the right
    // plan. Signed-out buyers go straight to Stripe and the webhook creates
    // the account from the email it collects — same path /plans uses.
    async function startCheckout(t, btn) {
      var token = tierAuthToken();
      btn.disabled = true;
      tierSay('Redirecting to Stripe...', 'ok');
      try {
        var res = await fetch(API + '/api/stripe/checkout', {
          method: 'POST',
          headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { 'x-api-key': token } : {}),
          body: JSON.stringify({ priceId: t.priceKey, planId: t.planId, seats: 1, returnTo: '/tracker' }),
        });
        var data = await res.json();
        if (data.url) { window.location.href = data.url; return; }
        tierSay(data.error || 'Checkout could not start.', 'bad');
      } catch (e) {
        tierSay('Network error — try again.', 'bad');
      }
      btn.disabled = false;
    }

    // Back from Stripe: claim the bought account the same way /plans does, so a
    // buyer lands signed in with an API key instead of a paid plan and no
    // session. The session id stays in the URL until the claim wins (the webhook
    // often lands a moment later), so a reload retries.
    async function claimTrackerCheckout() {
      var params = new URLSearchParams(location.search);
      var strip = function () {
        params.delete('checkout'); params.delete('plan'); params.delete('session_id');
        history.replaceState(null, '', location.pathname + (params.toString() ? '?' + params.toString() : ''));
      };
      if (params.get('checkout') === 'cancelled') {
        tierSay('Checkout cancelled — nothing was charged.', 'ok');
        strip();
        return;
      }
      if (params.get('checkout') !== 'success') return;
      var sessionId = params.get('session_id') || '';
      if (!sessionId) return;
      tierSay('Payment received — finishing your account...', 'ok');
      var data = {};
      var status = 0;
      for (var attempt = 0; attempt < 6; attempt++) {
        if (attempt) await new Promise(function (r) { setTimeout(r, attempt * 1500); });
        try {
          var res = await fetch(API + '/api/stripe/claim', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sessionId: sessionId }),
          });
          status = res.status;
          data = await res.json();
        } catch (e) { status = 0; data = { ok: false, error: 'network' }; }
        if (data.ok || (status && status !== 404)) break;
      }
      if (data.ok && data.apiKey) {
        try {
          localStorage.setItem('hakster_api_key', data.apiKey);
          localStorage.removeItem('hakster_signed_out_at');
          localStorage.setItem('hakster_user_data', JSON.stringify({
            id: (data.user && data.user.id) || '',
            name: (data.user && (data.user.username || data.user.email)) || 'User',
            email: (data.user && data.user.email) || '',
            picture: '',
          }));
        } catch (e) {}
        strip();
        tierSay('You are signed in on the ' + (data.plan || 'new') + ' plan. Your API key is saved in this browser.', 'ok');
        return;
      }
      tierSay(data.error || 'Payment received. Reload this page, or sign in with the email you paid with.', 'bad');
    }

    function renderTiers(plans) {
      var grid = document.getElementById('tier-grid');
      if (!grid) return;
      grid.textContent = '';
      // If the server publishes tracker-group plans with real prices, use them.
      var live = (plans || []).filter(function (p) { return p.group === 'tracker'; });
      var tiers = live.length ? live.map(function (p) {
        var pr = (p.prices || [])[0] || {};
        // A tier is buyable when the catalogue carries a price and the server
        // will accept it: a configured Stripe price id, or the inline price the
        // checkout route builds itself (inlineRecurring / oneTime / perSeat).
        var priceId = pr.priceId || pr.stripePriceId || null;
        return {
          // The catalogue publishes cents; the card prints dollars (a live tier
          // once showed "$2900/mo"). Static fallback tiers below are already dollars.
          id: p.id, planId: p.id, name: p.name, price: (pr.amount || 0) / 100,
          feats: p.features || [], blurb: p.description || '', planned: false,
          priceKey: priceId || pr.id,
          buyable: (pr.amount || 0) > 0 && !!(priceId || pr.inlineRecurring || pr.oneTime || pr.perSeat),
        };
      }) : TIERS.map(function (t) { return { id: t.id, planId: t.id, name: t.name, price: t.price, blurb: t.blurb, feats: t.feats, planned: true, buyable: false }; });

      tiers.forEach(function (t) {
        var card = document.createElement('div');
        card.className = 'rounded-2xl border p-4 flex flex-col';
        card.style.borderColor = t.price >= 79 ? 'rgba(0,255,65,0.35)' : '#1e1e2e';
        card.style.background = '#111118';
        var head = document.createElement('div'); head.className = 'flex items-baseline justify-between gap-2';
        var nm = document.createElement('div'); nm.className = 'font-semibold text-[#e2e8f0]'; nm.textContent = t.name;
        var pr = document.createElement('div'); pr.className = 'font-mono text-sm text-[#00ff41]';
        pr.textContent = t.price ? '$' + t.price + '/mo' : 'Free';
        head.appendChild(nm); head.appendChild(pr); card.appendChild(head);
        if (t.blurb) { var bl = document.createElement('div'); bl.className = 'mt-1 text-[11px] text-[#64748b]'; bl.textContent = t.blurb; card.appendChild(bl); }
        var ul = document.createElement('ul'); ul.className = 'mt-2 space-y-1 text-[11px] text-[#94a3b8]';
        (t.feats || []).forEach(function (f) { var li = document.createElement('li'); li.textContent = '• ' + f; ul.appendChild(li); });
        card.appendChild(ul);
        if (t.buyable) {
          var terms = document.createElement('div');
          terms.className = 'mt-2 text-[10px] text-[#64748b]';
          terms.textContent = 'Renews monthly · cancel anytime';
          card.appendChild(terms);
          var buy = document.createElement('button');
          buy.type = 'button';
          buy.className = 'mt-3 min-h-11 rounded-lg bg-[#7c3aed] px-3.5 py-2 text-xs font-semibold text-white hover:bg-[#6d28d9] transition-colors disabled:opacity-50';
          buy.textContent = 'Subscribe monthly';
          buy.addEventListener('click', function () { startCheckout(t, buy); });
          card.appendChild(buy);
        } else if (!t.planned) {
          var free = document.createElement('div');
          free.className = 'mt-3 text-[10px] font-semibold text-[#00ff41]';
          free.textContent = 'Free — no account needed';
          card.appendChild(free);
        }
        if (t.planned) { var tag = document.createElement('div'); tag.className = 'mt-3 text-[10px] font-semibold text-[#f59e0b]'; tag.textContent = 'planned pricing'; card.appendChild(tag); }
        grid.appendChild(card);
      });
    }

    function liveMove() {
      var t = latestTokens && latestTokens[0];
      return (t && t.chgH24 != null) ? Math.abs(Number(t.chgH24)) : null;
    }

    function calcValue() {
      var posEl = document.getElementById('pos-input');
      var mvEl = document.getElementById('mv-input');
      var out = document.getElementById('mv-out');
      if (!posEl || !mvEl || !out) return;
      var pos = Math.max(0, Number(posEl.value) || 0);
      var mv = Math.abs(Number(mvEl.value) || 0);
      var exposure = pos * mv / 100;
      var proCost = 29;
      out.textContent = '';
      var mult = exposure / proCost;
      [
        tile('Position', '$' + pos.toLocaleString('en-US', { maximumFractionDigits: 0 })),
        tile('Move protected', mv.toFixed(1) + '%'),
        tile('Exposure at risk', '$' + exposure.toLocaleString('en-US', { maximumFractionDigits: 0 }), { text: 'dollars a warning protects', color: '#94a3b8' }),
        tile('vs Pro ($29/mo)', mult >= 1 ? mult.toFixed(1) + '× the plan' : '$' + exposure.toFixed(2), { text: mult >= 1 ? 'one move vs one month' : 'below one month', color: '#7c3aed' }),
      ].forEach(function (el) { out.appendChild(el); });
    }

    function loadPlans() {
      fetch(API + '/api/stripe/plans', { cache: 'no-store' })
        .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
        .then(function (d) { renderTiers((d && d.plans) || []); })
        .catch(function () { renderTiers([]); });
    }

    function loadStatus() {
      fetch(API + '/api/tracker/status', { cache: 'no-store' })
        .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
        .then(renderStatus)
        .catch(renderPending);
    }
    function loadAlerts() {
      fetch(API + '/api/tracker/alerts?limit=25', { cache: 'no-store' })
        .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
        .then(function (d) { renderAlerts((d && d.alerts) || []); })
        .catch(function () { renderAlerts([]); });
    }

    // Wire the value calculator (inputs + live-move button).
    (function bindCalc() {
      var posEl = document.getElementById('pos-input');
      var mvEl = document.getElementById('mv-input');
      var auto = document.getElementById('mv-auto');
      if (posEl) posEl.addEventListener('input', calcValue);
      if (mvEl) mvEl.addEventListener('input', calcValue);
      if (auto) auto.addEventListener('click', function () {
        var m = liveMove();
        if (m != null && mvEl) { mvEl.value = m.toFixed(1); calcValue(); }
      });
    })();


    // ---- Tracker Desk (paid tools & insight; no free tier) ---------------
    function deskEsc(v){ return String(v==null?'':v).replace(/[&<>"']/g, function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]; }); }
    function deskLocked(status, data) {
      var body = document.getElementById('desk-body');
      var planEl = document.getElementById('desk-plan');
      if (planEl) planEl.textContent = '';
      var msg = (data && data.error) ? deskEsc(data.error) : 'Tracker Desk is included with a Tracker plan.';
      var reason = (data && data.reason) ? deskEsc(data.reason) : '';
      body.innerHTML =
        '<div class="flex flex-wrap items-center gap-3">' +
          '<span class="text-2xl">🔒</span>' +
          '<div class="min-w-0 flex-1"><div class="text-sm font-semibold text-[#e2e8f0]">Tracker Desk — paid plans only</div>' +
          '<div class="mt-0.5 text-[12px] text-[#94a3b8]">' + msg + (reason ? ' (' + reason + ')' : '') + '</div></div>' +
          '<a href="#plans-wrap" class="rounded-lg border border-[#00ff41]/40 bg-[#00ff41]/[0.06] px-3 py-1.5 text-xs font-semibold text-[#00ff41] hover:bg-[#00ff41]/[0.12] transition-colors">Choose a Tracker plan →</a>' +
        '</div>' +
        '<p class="mt-3 text-[11px] text-[#64748b]">There is no free tier for the bot tools. A Tracker plan unlocks the rule set, the trading notes and any current deal.</p>';
    }
    function deskList(title, icon, items, empty) {
      var head = '<div class="text-xs font-semibold text-[#e2e8f0] flex items-center gap-1.5 mb-2">' + icon + ' ' + title + '</div>';
      if (!items || !items.length) return '<div class="rounded-xl border border-[#1e1e2e] bg-[#0d0d13] p-3">' + head + '<div class="text-[12px] text-[#64748b]">' + empty + '</div></div>';
      var rows = items.map(function(it){
        return '<div class="rounded-lg border border-[#1e1e2e] bg-[#0d0d13] p-2.5">' +
          '<div class="text-[12px] font-semibold text-[#e2e8f0]">' + deskEsc(it.title || it.name || '') + '</div>' +
          (it.body || it.detail ? '<div class="mt-0.5 text-[12px] text-[#94a3b8] leading-relaxed">' + deskEsc(it.body || it.detail) + '</div>' : '') +
          (it.code ? '<div class="mt-1 inline-block rounded border border-[#00ff41]/40 bg-[#00ff41]/[0.06] px-2 py-0.5 font-mono text-[11px] text-[#00ff41]">' + deskEsc(it.code) + '</div>' : '') +
          (it.until ? '<span class="ml-2 text-[11px] text-[#64748b]">until ' + deskEsc(it.until) + '</span>' : '') +
        '</div>';
      }).join('');
      return '<div>' + head + '<div class="grid gap-2 sm:grid-cols-2">' + rows + '</div></div>';
    }
    function deskRender(d) {
      var body = document.getElementById('desk-body');
      var planEl = document.getElementById('desk-plan');
      if (planEl) planEl.textContent = d && d.plan ? ('your plan: ' + d.plan) : '';
      var method = (d && d.method) || [];
      var pub = (d && d.published) || { secrets: 0, deals: 0 };
      body.innerHTML =
        deskList('How the sentinel decides', '🧠', method.map(function(m){ return { title: (m.icon ? m.icon + ' ' : '') + m.title, body: m.detail }; }), 'No rules published.') +
        '<div class="mt-4">' + deskList('Trading notes', '🗝️', (d && d.secrets) || [], pub.secrets ? 'No notes published yet.' : 'No trading notes published yet — the owner adds these.') + '</div>' +
        '<div class="mt-4">' + deskList('Deals', '🎁', (d && d.deals) || [], pub.deals ? 'No deal published yet.' : 'No active deal right now — check back.') + '</div>' +
        '<p class="mt-3 text-[11px] text-[#64748b]">' + deskEsc((d && d.note) || '') + '</p>';
    }
    function loadDesk() {
      var body = document.getElementById('desk-body');
      if (!body) return;
      var t = tierAuthToken();
      if (!t) { deskLocked(401, { error: 'Sign in to open the Tracker Desk.', reason: 'no account' }); return; }
      fetch(API + '/api/tracker/desk', { headers: { 'x-api-key': t }, cache: 'no-store' })
        .then(function(r){ return r.json().then(function(d){ return { ok: r.ok, status: r.status, d: d }; }).catch(function(){ return { ok: r.ok, status: r.status, d: null }; }); })
        .then(function(res){ if (!res.ok) { deskLocked(res.status, res.d); return; } deskRender(res.d || {}); })
        .catch(function(){ body.innerHTML = '<p class="text-sm text-[#fca5a5]">Tracker Desk could not load. Reload in a moment.</p>'; });
    }

    loadStatus(); loadAlerts(); loadMarket(); loadCoins(); loadBots(); loadPlans(); loadDesk(); calcValue(); claimTrackerCheckout();
    setInterval(function () { loadStatus(); loadAlerts(); loadMarket(); loadCoins(); loadBots(); }, 60000);
