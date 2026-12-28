/* /plans/ checkout + price grid — extracted from src/pages/plans.astro on 2026-12-28.
 * Moved out of the page HTML so the served document stays small: this
 * block used to be inline on every page and made the HTML 40–130 KB
 * heavier than the copy it actually carried. Loaded with defer from the
 * same position, so execution order against the other page scripts is
 * unchanged. Do not edit here without also checking that page. */
const API = location.port === '4321' ? 'http://localhost:3579' : '';
    const msg = document.getElementById('msg');
    const grid = document.getElementById('plan-grid');
    // The card that takes payment in place, through Stripe's embedded Checkout.
    // The grid is three across on lg, so index 1 is the top-middle card.
    const FEATURED_INDEX = 1;
    // Only mount the embedded Stripe form on a wide screen, where it reliably
    // paints. On phones it can render blank, so the featured card falls back to
    // the same standard Subscribe button every other card uses (owner 2026-11-30).
    const featureEmbedWide = (function () {
      try { return window.matchMedia('(min-width: 640px)').matches; } catch (_) { return true; }
    })();
    // The live catalog as loaded, kept so the floating checkout panel can offer
    // a plan chooser without refetching. Nothing here is invented — it is the
    // same rows the grid renders.
    let _catalog = [];
    // The single active Stripe EmbeddedCheckout instance on the page (Stripe.js
    // permits only one). The featured card and the floating panel share it via
    // destroyHkCheckout(); see mountEmbedded().
    let _hkCheckout = null;
    let _hkCheckoutShelf = null;
    // The button whose secondary/fallback styling mountEmbedded() applied, plus
    // its original class string, so tearing that shell down puts the card back
    // exactly as it looked before (owner: never change the cards' looks).
    let _hkCheckoutBtn = null;
    let _hkCheckoutBtnClass = null;
    // Whether Bitcoin is payable is decided by the server's own provider config,
    // so the ₿ buttons appear only when a payment can actually be created.
    const btcReady = fetch(API + '/api/btc/status', { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (s) { return (s && s.configured) ? s : null; })
      .catch(function () { return null; });
    // Multi-chain crypto (SOL / USDC / ETH …) — same rule: the server decides
    // whether an asset can actually be paid, and the buttons appear only for
    // assets it says are enabled. Nothing is claimed that cannot be paid.
    const cryptoReady = fetch(API + '/api/crypto/status', { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (s) { return (s && s.configured && s.assets && s.assets.length) ? s : null; })
      .catch(function () { return null; });
    // The MCP belt is advertised first, so it loads first and never blocks the
    // price grid. Names come from the server's own config; nothing is invented.
    (function loadMcpBelt() {
      const list = document.getElementById('mcp-list');
      const count = document.getElementById('mcp-count');
      const copy = document.getElementById('copy-install');
      if (copy) copy.addEventListener('click', async function () {
        const cmd = 'curl -fsSL https://haksterai.com/install.sh | sh';
        try { await navigator.clipboard.writeText(cmd); copy.textContent = 'Copied'; }
        catch (_) { copy.textContent = 'Select it'; }
        setTimeout(function () { copy.textContent = 'Copy'; }, 1800);
      });
      const copyWin = document.getElementById('copy-install-win');
      if (copyWin) copyWin.addEventListener('click', async function () {
        const cmd = 'irm https://haksterai.com/install.ps1 | iex';
        try { await navigator.clipboard.writeText(cmd); copyWin.textContent = 'Copied'; }
        catch (_) { copyWin.textContent = 'Select it'; }
        setTimeout(function () { copyWin.textContent = 'Copy'; }, 1800);
      });
      if (!list) return;
      // Skills come from the same skills_paths Crush is configured with, so the
      // advertised count is the real catalogue, not a marketing round number.
      fetch(API + '/api/skills/catalog', { cache: 'no-store' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (data) {
          const skills = data && Array.isArray(data.skills) ? data.skills : [];
          if (!skills.length) return;
          const skillCount = document.getElementById('skill-count');
          const cat = document.getElementById('skill-cat');
          const skillList = document.getElementById('skill-list');
          if (skillCount) skillCount.textContent = String(data.count || skills.length);
          if (cat) cat.hidden = false;
          if (skillList) {
            skillList.textContent = '';
            skills.forEach(function (name) {
              const li = document.createElement('li');
              li.className = 'rounded-full border border-[#1e1e2e] px-2 py-0.5';
              li.textContent = name;
              skillList.appendChild(li);
            });
          }
        })
        .catch(function () { /* no count, nothing invented */ });
      fetch(API + '/api/mcp/servers', { cache: 'no-store' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (data) {
          const servers = data && Array.isArray(data.servers) ? data.servers : [];
          if (!servers.length) throw new Error('empty');
          if (count) count.textContent = String(data.count || servers.length);
          list.textContent = '';
          servers.forEach(function (srv) {
            const chip = document.createElement('span');
            chip.className = 'rounded-full border border-[#00ff41]/30 bg-[#0f1a12] px-2.5 py-1 text-[11px] font-mono text-[#c9f7d6]';
            chip.textContent = srv.name;
            list.appendChild(chip);
          });
        })
        .catch(function () {
          // Honest fallback: no count, no invented names.
          if (count) count.textContent = '';
          list.textContent = 'Server list unavailable right now.';
          list.className = 'mt-3 text-xs text-[#64748b]';
        });
    })();

    // The catalog used to say "nothing renews" for a one-time pack. The server
    // now sends the neutral wording below; this mapping keeps every card
    // correct on a server still running the earlier copy, and becomes a no-op
    // once that server restarts with the new strings.
    const LEGACY_COPY = [
      ['One payment — nothing renews', 'One-time payment'],
      ['One payment, nothing renews.', 'One-time payment.'],
      ['They never expire and nothing renews.', 'They never expire.'],
      ['without a subscription', 'on its own'],
    ];
    function cardCopy(text) {
      let out = String(text || '');
      for (const pair of LEGACY_COPY) out = out.split(pair[0]).join(pair[1]);
      return out;
    }

    // The page header must never promise a term the live catalog is not
    // selling. Read the same array the cards render from: if anything payable
    // is one-time, say so plainly; otherwise every plan renews. This keeps
    // the copy true whether the server is serving the monthly catalog or an
    // older build that still lists one-time packs.
    // The Christmas banner reads the catalog, never a hardcoded promise. A price
    // with trialDays is a real Stripe trial (card collected at checkout, $0 first
    // invoice), so the banner states exactly that and nothing more.
    function showTrialDeal(plans) {
      const box = document.getElementById('xmas-deal');
      if (!box) return;
      let plan = null;
      let price = null;
      (plans || []).forEach(function (p) {
        if (plan) return;
        const trial = (p.prices || []).find(function (pr) { return Number(pr.trialDays) > 0; });
        if (trial) { plan = p; price = trial; }
      });
      if (!plan) { box.hidden = true; return; }
      const days = Number(price.trialDays);
      const headline = document.getElementById('xmas-deal-headline');
      const copy = document.getElementById('xmas-deal-copy');
      const cta = document.getElementById('xmas-deal-cta');
      if (headline) headline.textContent = 'Christmas deal — your first month is free';
      if (copy) {
        copy.textContent = plan.name + ': $0 today and for your first ' + days + ' days. A card is required at '
          + 'checkout to hold the account, then $' + (Number(price.amount) / 100).toFixed(2) + '/'
          + (price.billingCycle === 'yearly' ? 'yr' : 'mo') + ' starts when the free month ends. Cancel any time.';
      }
      if (cta) cta.textContent = 'Claim the free month — ' + plan.name;
      box.hidden = false;
    }

    function setRenewClaim(plans) {
      const head = document.getElementById('renew-claim');
      const foot = document.getElementById('renew-claim-foot');
      const payable = [];
      (plans || []).forEach(function (plan) {
        (plan.prices || []).forEach(function (p) { if (p.amount > 0) payable.push(p); });
      });
      const hasOneTime = payable.some(function (p) { return p.oneTime; });
      const hasRenewing = payable.some(function (p) { return !p.oneTime; });
      // Constant strings only — no catalog value is interpolated into markup.
      const portal = '<a href="https://billing.stripe.com/p/login/fZu3cv4lqaqncMIauIbMQ00" target="_blank" rel="noopener" class="text-[#a855f7] hover:underline">billing portal</a>';
      let headHtml;
      let footText;
      if (hasRenewing && hasOneTime) {
        headHtml = 'Monthly plans renew automatically, and you can upgrade, downgrade or cancel any time from the ' + portal + '; one-time packs charge once and never renew.';
        footText = 'Monthly plans renew automatically and cancel any time from the billing portal; one-time packs charge once and never renew.';
      } else if (hasOneTime) {
        headHtml = 'One-time packs charge once and never renew.';
        footText = 'One-time packs charge once and never renew.';
      } else {
        headHtml = 'Every plan renews automatically, monthly or yearly, and you can upgrade, downgrade or cancel any time from the ' + portal + '.';
        footText = 'Every plan renews automatically — monthly or yearly — and cancels any time from the billing portal.';
      }
      if (head) {
        head.innerHTML = headHtml;
        head.dataset.state = hasOneTime ? (hasRenewing ? 'mixed' : 'onetime') : 'renewing';
      }
      if (foot) foot.textContent = footText;
    }

    // The "prices for every range" sentence is derived from the same catalog the
    // cards render from, so it can never advertise a rung or a term the catalog
    // is not selling (owner 2026-11-30: "dont want false advertising"). With no
    // priced row to describe it keeps the neutral static wording rather than
    // inventing one.
    function setPriceRangeClaim(plans) {
      const el = document.getElementById('price-range-claim');
      if (!el) return;
      const payable = [];
      (plans || []).forEach(function (plan) {
        (plan.prices || []).forEach(function (p) { if (p.amount > 0) payable.push(p); });
      });
      const once = payable.filter(function (p) { return p.oneTime; });
      // Seats are their own clause: a per-seat price is not a plan price, and
      // rolling it into the plan range would overstate what a single plan costs.
      const monthly = payable.filter(function (p) { return !p.oneTime && !p.perSeat && p.billingCycle !== 'yearly'; });
      const yearly = payable.filter(function (p) { return !p.oneTime && !p.perSeat && p.billingCycle === 'yearly'; });
      const seats = payable.some(function (p) { return p.perSeat; });
      const lo = function (list) { return Math.min.apply(null, list.map(function (p) { return p.amount; })); };
      const hi = function (list) { return Math.max.apply(null, list.map(function (p) { return p.amount; })); };
      const parts = [];
      if (once.length) {
        parts.push(once.length === 1
          ? 'a one-off pack at ' + money(lo(once)) + ' that charges once and never renews'
          : 'one-off packs from ' + money(lo(once)) + ' to ' + money(hi(once)) + ' that charge once and never renew');
      }
      // Only the entry price is quoted: the top of the plan range is a team
      // card, and naming it as "the most expensive plan" would read like a
      // different product. Every card still prints its exact price.
      if (monthly.length) {
        parts.push(monthly.length === 1
          ? 'a monthly plan at ' + money(lo(monthly)) + ' a month'
          : 'monthly plans from ' + money(lo(monthly)) + ' a month');
      }
      if (yearly.length) parts.push('yearly options');
      if (seats) parts.push('team seats sold per member');
      if (!parts.length) return;
      el.textContent = 'Prices for every range and every user: ' + parts.join(', ')
        + '. Pick the rung that fits — no account needed to buy.';
    }

    function money(cents) {
      return '$' + (cents / 100).toFixed(2).replace(/\.00$/, '');
    }
    function perCycle(cycle) {
      return cycle === 'yearly' ? '/yr' : '/mo';
    }
    function say(text, tone) {
      msg.textContent = text;
      msg.className = 'mb-6 rounded-xl border px-4 py-3 text-sm ' + (tone === 'bad'
        ? 'block border-[#ef4444]/40 bg-[#ef4444]/10 text-[#fca5a5]'
        : 'block border-[#7c3aed]/40 bg-[#7c3aed]/10 text-[#c084fc]');
    }
    function authToken() {
      return localStorage.getItem('hakster_google_token') || localStorage.getItem('hakster_api_key');
    }

    // Paying no longer requires an account. Signed-in buyers send their key;
    // signed-out buyers go straight to Stripe, which collects the email, and the
    // paid webhook creates the account. claimCheckout() hands that account back
    // on the return trip so they land signed in.
    async function startCheckout(priceId, planId, btn, seats) {
      const token = authToken();
      btn.disabled = true;
      say('Redirecting to Stripe...', 'ok');
      try {
        const res = await fetch(API + '/api/stripe/checkout', {
          method: 'POST',
          headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { 'x-api-key': token } : {}),
          body: JSON.stringify({ priceId: priceId, planId: planId, seats: seats || 1, returnTo: '/plans' }),
        });
        const data = await res.json();
        if (data.url) { window.location.href = data.url; return; }
        say(data.error || 'Checkout could not start.', 'bad');
      } catch (e) {
        say('Network error — try again.', 'bad');
      }
      btn.disabled = false;
    }

    // ── Bitcoin checkout ────────────────────────────────────────────────────
    // A BTC purchase applies through the same account/plan path the card uses
    // (server: applyBtcPlanPaid), so the CLI and tracker gates read it the same
    // way. When no provider key is configured the server answers 503 and we show
    // nothing rather than a button that cannot work — no reading, no claim.
    async function startBtcCheckout(planId, priceId, planName, btn) {
      const token = authToken();
      let email = '';
      if (!token) {
        email = (window.prompt('Email for your receipt and account (same as you would sign in with):') || '').trim();
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { say('Enter a valid email, or sign in first.', 'bad'); return; }
      }
      btn.disabled = true;
      say('Creating a Bitcoin invoice…', 'ok');
      try {
        const res = await fetch(API + '/api/btc/checkout', {
          method: 'POST',
          headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { 'x-api-key': token } : {}),
          body: JSON.stringify({ planId: planId, priceId: priceId, email: email }),
        });
        const data = await res.json();
        if (!res.ok) { say(data.error || 'Could not start Bitcoin checkout.', 'bad'); btn.disabled = false; return; }
        showBtcPanel(data, planName, !token);
      } catch (e) {
        say('Network error — try again.', 'bad');
        btn.disabled = false;
      }
    }

    function showBtcPanel(data, planName, guest) {
      const old = document.getElementById('btc-panel');
      if (old) old.remove();
      const panel = document.createElement('div');
      panel.id = 'btc-panel';
      panel.className = 'mb-6 rounded-2xl border border-[#f7931a]/50 bg-[#111118] p-5 shadow-[0_0_40px_rgba(247,147,26,0.14)]';

      const h = document.createElement('h2');
      h.className = 'text-base font-semibold text-[#f7931a]';
      h.textContent = '₿ Pay with Bitcoin — ' + (planName || 'your plan');
      panel.appendChild(h);

      if (data.payUrl) {
        const a = document.createElement('a');
        a.href = data.payUrl;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.className = 'mt-3 inline-flex min-h-11 items-center justify-center rounded-lg bg-[#f7931a] px-4 py-2.5 text-sm font-semibold text-black hover:bg-[#e08313] transition-colors';
        a.textContent = 'Open Bitcoin checkout →';
        panel.appendChild(a);
      }

      if (data.address) {
        const addrBox = document.createElement('div');
        addrBox.className = 'mt-3 rounded-lg border border-[#1e1e2e] bg-[#0a0a0f] p-3';
        const lbl = document.createElement('div');
        lbl.className = 'text-[11px] uppercase tracking-wide text-[#94a3b8]';
        lbl.textContent = 'Send exactly ' + (data.amountBtc || '') + ' BTC' + (data.network ? ' · ' + data.network : '') + ' to:';
        addrBox.appendChild(lbl);
        const addr = document.createElement('code');
        addr.className = 'mt-1 block break-all text-[13px] text-[#a7f3d0]';
        addr.textContent = data.address;
        addrBox.appendChild(addr);
        const copy = document.createElement('button');
        copy.type = 'button';
        copy.className = 'mt-2 min-h-9 rounded-lg border border-[#f7931a]/40 px-2.5 py-1 text-[11px] font-semibold text-[#f7931a] hover:bg-[#f7931a]/10';
        copy.textContent = 'Copy address';
        copy.addEventListener('click', async function () {
          try { await navigator.clipboard.writeText(data.address); copy.textContent = 'Copied'; }
          catch (_) { copy.textContent = 'Select it'; }
          setTimeout(function () { copy.textContent = 'Copy address'; }, 1800);
        });
        addrBox.appendChild(copy);
        panel.appendChild(addrBox);
      }

      const status = document.createElement('div');
      status.id = 'btc-status';
      status.className = 'mt-3 text-xs text-[#94a3b8]';
      status.textContent = 'Waiting for payment… this page updates itself.';
      panel.appendChild(status);

      if (data.expiresAt) {
        const exp = document.createElement('div');
        exp.className = 'mt-1 text-[11px] text-[#64748b]';
        exp.textContent = 'Invoice expires ' + new Date(data.expiresAt).toLocaleString() + '.';
        panel.appendChild(exp);
      }

      const planGrid = document.getElementById('plan-grid');
      planGrid.parentNode.insertBefore(panel, planGrid);
      panel.scrollIntoView({ behavior: 'smooth', block: 'center' });
      pollBtc(data.invoiceId, planName, guest);
    }

    function pollBtc(invoiceId, planName, guest) {
      let tries = 0;
      const tick = async function () {
        tries++;
        const el = document.getElementById('btc-status');
        if (!el) return; // panel was dismissed
        try {
          const r = await fetch(API + '/api/btc/invoice/' + encodeURIComponent(invoiceId), { cache: 'no-store' });
          const d = await r.json();
          if (d.applied || d.status === 'paid') {
            el.className = 'mt-3 text-sm font-semibold text-[#00ff41]';
            el.textContent = '✅ Payment received — your ' + (planName || '') + ' plan is active.'
              + (guest ? ' Sign in with the email you paid with to get your API key.' : ' Reload your dashboard to see it.');
            return;
          }
          if (d.status === 'expired') {
            el.className = 'mt-3 text-sm text-[#fca5a5]';
            el.textContent = 'This invoice expired. Start a new one above.';
            return;
          }
          el.textContent = 'Waiting for payment… ' + ((d.confirmations || 0) > 0 ? '(' + d.confirmations + ' confirmation' + (d.confirmations === 1 ? '' : 's') + ')' : 'not seen on-chain yet');
        } catch (_) { /* network blip — keep polling */ }
        if (tries < 240) setTimeout(tick, 8000); // ~30 min
      };
      setTimeout(tick, 4000);
    }

    // ── Crypto checkout (SOL / USDC / ETH …) ────────────────────────────────
    // Same account/plan path as the BTC rail and the card rail: the server
    // applies a paid invoice through applyBtcPlanPaid, so the plan, the token
    // credits, the receipt and the Telegram alert all land in the same place.
    // The asset list is the server's own reading — a coin is only ever offered
    // when the server can actually watch its chain, never as a promise it
    // cannot keep (§10, §13).
    function startCryptoCheckout(planId, priceId, planName, btn, crypto) {
      const token = authToken();
      let email = '';
      if (!token) {
        email = (window.prompt('Email for your receipt and account (same as you would sign in with):') || '').trim();
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { say('Enter a valid email, or sign in first.', 'bad'); return; }
      }
      showCryptoAssetPanel(crypto, planId, priceId, planName, email, token);
    }

    function showCryptoAssetPanel(crypto, planId, priceId, planName, email, token) {
      const old = document.getElementById('crypto-panel');
      if (old) old.remove();
      const panel = document.createElement('div');
      panel.id = 'crypto-panel';
      panel.className = 'mb-6 rounded-2xl border border-[#14f195]/45 bg-[#111118] p-5 shadow-[0_0_40px_rgba(20,241,149,0.12)]';

      const h = document.createElement('h2');
      h.className = 'text-base font-semibold text-[#14f195]';
      h.textContent = '◎ Pay with crypto — ' + (planName || 'your plan');
      panel.appendChild(h);

      const sub = document.createElement('p');
      sub.className = 'mt-1 text-xs text-[#94a3b8]';
      sub.textContent = 'Choose what you will pay with. Send exactly the amount shown on the network shown — the page watches the chain and activates your plan when it lands.';
      panel.appendChild(sub);

      const list = document.createElement('div');
      list.className = 'mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2';
      panel.appendChild(list);

      (crypto.assets || []).forEach(function (a) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'min-h-11 w-full rounded-lg border px-3 py-2 text-left text-sm font-semibold transition-colors hover:bg-white/5 disabled:opacity-40';
        b.style.borderColor = (a.color || '#14f195') + '88';
        b.style.color = a.color || '#e2e8f0';
        b.textContent = a.label;
        b.setAttribute('aria-label', 'Pay ' + (planName || 'this plan') + ' with ' + a.label);
        b.addEventListener('click', function () {
          list.querySelectorAll('button').forEach(function (x) { x.disabled = true; });
          createCryptoInvoice(planId, priceId, planName, a, email, token, panel);
        });
        list.appendChild(b);
      });

      const status = document.createElement('div');
      status.id = 'crypto-status';
      status.className = 'mt-3 text-xs text-[#94a3b8]';
      panel.appendChild(status);

      const result = document.createElement('div');
      result.id = 'crypto-result';
      panel.appendChild(result);

      const planGrid = document.getElementById('plan-grid');
      planGrid.parentNode.insertBefore(panel, planGrid);
      panel.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }

    async function createCryptoInvoice(planId, priceId, planName, asset, email, token, panel) {
      const status = document.getElementById('crypto-status');
      const reenable = function () {
        panel.querySelectorAll('button').forEach(function (x) { x.disabled = false; });
      };
      if (status) { status.className = 'mt-3 text-xs text-[#94a3b8]'; status.textContent = 'Creating the ' + asset.label + ' invoice…'; }
      try {
        const res = await fetch(API + '/api/crypto/checkout', {
          method: 'POST',
          headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { 'x-api-key': token } : {}),
          body: JSON.stringify({ planId: planId, priceId: priceId, assetId: asset.id, email: email }),
        });
        const data = await res.json();
        if (!res.ok) {
          if (status) { status.className = 'mt-3 text-xs text-[#fca5a5]'; status.textContent = data.error || 'Could not start crypto checkout.'; }
          reenable();
          return;
        }
        if (status) status.textContent = '';
        renderCryptoInvoice(data, planName, !token);
        reenable();
      } catch (e) {
        if (status) { status.className = 'mt-3 text-xs text-[#fca5a5]'; status.textContent = 'Network error — try again.'; }
        reenable();
      }
    }

    function renderCryptoInvoice(data, planName, guest) {
      const result = document.getElementById('crypto-result');
      if (!result) return;
      result.textContent = '';

      const box = document.createElement('div');
      box.className = 'mt-3 rounded-lg border border-[#1e1e2e] bg-[#0a0a0f] p-3';

      const lbl = document.createElement('div');
      lbl.className = 'text-[11px] uppercase tracking-wide text-[#94a3b8]';
      lbl.textContent = 'Send exactly ' + String(data.amountCrypto) + ' ' + data.coin
        + ' on ' + data.network + ' to:';
      box.appendChild(lbl);

      const addr = document.createElement('code');
      addr.className = 'mt-1 block break-all text-[13px] text-[#a7f3d0]';
      addr.textContent = data.address;
      box.appendChild(addr);

      const copy = document.createElement('button');
      copy.type = 'button';
      copy.className = 'mt-2 min-h-9 rounded-lg border border-[#14f195]/40 px-2.5 py-1 text-[11px] font-semibold text-[#14f195] hover:bg-[#14f195]/10';
      copy.textContent = 'Copy address';
      copy.addEventListener('click', async function () {
        try { await navigator.clipboard.writeText(data.address); copy.textContent = 'Copied'; }
        catch (_) { copy.textContent = 'Select it'; }
        setTimeout(function () { copy.textContent = 'Copy address'; }, 1800);
      });
      box.appendChild(copy);

      const warn = document.createElement('div');
      warn.className = 'mt-2 text-[11px] text-[#64748b]';
      warn.textContent = 'Only send ' + data.coin + ' on ' + data.network + ' — a different network cannot be credited.';
      box.appendChild(warn);
      result.appendChild(box);

      if (data.payUri) {
        const a = document.createElement('a');
        a.href = data.payUri;
        a.className = 'mt-3 inline-flex min-h-11 items-center justify-center rounded-lg bg-[#14f195] px-4 py-2.5 text-sm font-semibold text-black hover:bg-[#0fd885] transition-colors';
        a.textContent = 'Open in wallet →';
        result.appendChild(a);
      }

      if (data.expiresAt) {
        const exp = document.createElement('div');
        exp.className = 'mt-1 text-[11px] text-[#64748b]';
        exp.textContent = 'Invoice expires ' + new Date(data.expiresAt).toLocaleString() + '.';
        result.appendChild(exp);
      }

      const note = document.createElement('div');
      note.className = 'mt-1 text-[11px] text-[#64748b]';
      note.textContent = 'USD ' + Number(data.amountUsdDue || data.amountUsd || 0).toFixed(2) + ' due.';
      result.appendChild(note);

      const status = document.getElementById('crypto-status');
      if (status) status.textContent = '';
      pollCrypto(data.invoiceId, planName, guest);
    }

    function pollCrypto(invoiceId, planName, guest) {
      let tries = 0;
      const tick = async function () {
        tries++;
        const el = document.getElementById('crypto-status');
        if (!el) return; // panel was dismissed
        try {
          const r = await fetch(API + '/api/crypto/invoice/' + encodeURIComponent(invoiceId), { cache: 'no-store' });
          const d = await r.json();
          if (d.applied || d.status === 'paid') {
            el.className = 'mt-3 text-sm font-semibold text-[#00ff41]';
            el.textContent = '✅ Payment received — your ' + (planName || '') + ' plan is active.'
              + (guest ? ' Sign in with the email you paid with to get your API key.' : ' Reload your dashboard to see it.');
            return;
          }
          if (d.status === 'expired') {
            el.className = 'mt-3 text-sm text-[#fca5a5]';
            el.textContent = 'This invoice expired. Start a new one above.';
            return;
          }
          el.className = 'mt-3 text-xs text-[#94a3b8]';
          el.textContent = 'Waiting for payment… ' + ((d.confirmations || 0) > 0 ? '(' + d.confirmations + ' confirmation' + (d.confirmations === 1 ? '' : 's') + ')' : 'not seen on-chain yet');
        } catch (_) { /* network blip — keep polling */ }
        if (tries < 240) setTimeout(tick, 8000); // ~30 min
      };
      setTimeout(tick, 4000);
    }

    function clearCheckoutParams() {
      const params = new URLSearchParams(location.search);
      params.delete('checkout');
      params.delete('plan');
      params.delete('session_id');
      history.replaceState(null, '', location.pathname + (params.toString() ? '?' + params.toString() : ''));
    }

    async function claimCheckout() {
      const params = new URLSearchParams(location.search);
      const checkoutState = params.get('checkout');

      // A cancelled payment used to land back here in complete silence: the
      // page looked exactly as it did before, so a buyer could not tell
      // whether they had been charged. Say it plainly.
      if (checkoutState === 'cancelled') {
        say('Checkout cancelled — nothing was charged. Pick a plan again any time.', 'ok');
        clearCheckoutParams();
        return;
      }
      if (checkoutState !== 'success') return;

      const wantedPlan = String(params.get('plan') || '').toLowerCase();

      // A buyer who is already signed in has no claim to collect. The claim
      // hand-off exists only for a guest whose account the webhook just
      // created; for an existing account the plan is applied to their own
      // account and no claim row is ever written. Waiting for one left a
      // paying, signed-in buyer staring at "payment received, reload" — the
      // redirect looked broken even though the plan had activated. Confirm the
      // plan on their own account instead, then continue into the app.
      if (authToken()) {
        say('Payment received — activating your plan...', 'ok');
        // A team card stores its allowance on the enterprise account plan and a
        // one-time pack changes credits, not the plan, so `usage.plan` never
        // equals the plan id the buyer clicked. Waiting for an exact match used
        // to spin ~33 s ("activating your plan") after a payment that had
        // already landed. Poll quickly, then say the truth and open the app.
        for (let attempt = 0; attempt < 4; attempt++) {
          if (attempt) await new Promise(function (r) { setTimeout(r, 1200); });
          try {
            const res = await fetch(API + '/api/usage', { headers: { 'x-api-key': authToken() }, cache: 'no-store' });
            if (!res.ok) continue;
            const usage = await res.json();
            const now = String(usage.plan || '').toLowerCase();
            if (wantedPlan && now !== wantedPlan) continue;
            clearCheckoutParams();
            try { sessionStorage.setItem('hakster_show_cli_card', '1'); } catch (e) {}
            say('You are signed in on the ' + (now || wantedPlan || 'new') + ' plan.', 'ok');
            setTimeout(function () { location.href = '/build'; }, 1200);
            return;
          } catch (e) { /* retry */ }
        }
        // Paid, but the plan has not shown up on the account yet. Never tell a
        // paying buyer it failed — tell them the truth and let them continue.
        clearCheckoutParams();
        say('Payment received — opening your dashboard. If your plan still shows the old one there, reload in a few seconds.', 'ok');
        setTimeout(function () { location.href = '/build'; }, 1800);
        return;
      }

      // A session id we cannot use — absent, or a literal {CHECKOUT_SESSION_ID}
      // template that a redirect-based payment method returned unsubstituted —
      // used to clear the URL and say NOTHING, so a guest who really paid got a
      // plain pricing page and no key. Say the one true thing instead.
      const sessionId = params.get('session_id') || '';
      if (!/^cs_(live|test)_[A-Za-z0-9]+$/.test(sessionId)) {
        clearCheckoutParams();
        say('Payment received — sign in with the email you paid with to open your account and get your API key.', 'ok');
        return;
      }
      say('Payment received — finishing your account...', 'ok');
      // The browser usually gets back here before the paid webhook has landed,
      // so a 404 means "not yet" — retry rather than telling a paying buyer
      // their account does not exist. The session id stays in the URL until we
      // win, so a manual reload retries too.
      let data = {};
      let status = 0;
      for (let attempt = 0; attempt < 6; attempt++) {
        if (attempt) await new Promise(function (r) { setTimeout(r, attempt * 1500); });
        try {
          const res = await fetch(API + '/api/stripe/claim', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sessionId: sessionId }),
          });
          status = res.status;
          data = await res.json();
        } catch (e) {
          status = 0;
          data = { ok: false, error: 'network' };
        }
        if (data.ok || (status && status !== 404)) break;
      }
      if (data.ok && data.apiKey) {
        localStorage.setItem('hakster_api_key', data.apiKey);
        localStorage.removeItem('hakster_signed_out_at');
        localStorage.setItem('hakster_user_data', JSON.stringify({
          id: (data.user && data.user.id) || '',
          name: (data.user && (data.user.username || data.user.email)) || 'User',
          email: (data.user && data.user.email) || '',
          picture: '',
        }));
        clearCheckoutParams();
        // The chat page shows the "Connect the CLI" card (key + `hakster init`)
        // right after a purchase, so flag it before the redirect — the payment
        // flow ends with a signed-in CLI, not just a saved browser session.
        try { sessionStorage.setItem('hakster_show_cli_card', '1'); } catch (e) {}
        say('You are signed in on the ' + (data.plan || 'new') + ' plan. Your API key is saved in this browser.', 'ok');
        setTimeout(function () { location.href = '/build'; }, 1400);
        return;
      }
      say(data.error || 'Payment received. Reload this page, or sign in with the email you paid with.', 'bad');
    }
    claimCheckout();

    // ── Embedded Stripe checkout on the featured card ───────────────────────
    // Stripe.js is loaded once, on demand, and only by the featured card.
    // Every other card keeps the hosted-redirect flow untouched.
    function loadStripeJs() {
      if (!window.__haksterStripeJs) {
        window.__haksterStripeJs = new Promise(function (resolve, reject) {
          if (window.Stripe) return resolve(window.Stripe);
          const s = document.createElement('script');
          s.src = 'https://js.stripe.com/v3/';
          s.async = true;
          s.onload = function () { window.Stripe ? resolve(window.Stripe) : reject(new Error('Stripe.js unavailable')); };
          s.onerror = function () { reject(new Error('Stripe.js blocked')); };
          document.head.appendChild(s);
        });
      }
      return window.__haksterStripeJs;
    }

    // Tear down the previous embedded checkout before mounting a new one. The
    // shelf being replaced (keepShelf) is left in place so the caller can reuse
    // the element; every other stale shell is removed from the page.
    function destroyHkCheckout(keepShelf) {
      if (_hkCheckout) { try { _hkCheckout.destroy(); } catch (_) {} _hkCheckout = null; }
      if (_hkCheckoutShelf && _hkCheckoutShelf !== keepShelf && _hkCheckoutShelf.parentNode) {
        try { _hkCheckoutShelf.remove(); } catch (_) {}
        // The shell being removed took this card's pay button with it — put the
        // button's original classes back so the card looks untouched.
        if (_hkCheckoutBtn && _hkCheckoutBtnClass != null) {
          try { _hkCheckoutBtn.className = _hkCheckoutBtnClass; } catch (_) {}
        }
      }
      _hkCheckoutShelf = null;
      _hkCheckoutBtn = null;
      _hkCheckoutBtnClass = null;
    }

    async function mountEmbedded(plan, price, shelf, fallbackBtn, seats, preset) {
      const priceKey = price.priceId || price.id;
      // Remember the button's classes before the fallback styling below touches
      // them, so destroying this shell can restore the card exactly.
      const btnOriginalClass = fallbackBtn ? fallbackBtn.className : null;

      // ── Our checkout shell ─────────────────────────────────────────────────
      // Owner 2026-11-30: "make the embedded system ours but run our stripe".
      // The chrome — brand, order summary read from our own catalogue, the
      // terms line — is ours. Stripe's embedded form mounts in the middle and
      // does the card work. The footer names Stripe because it is true and
      // because a page that implied otherwise would be false advertising.
      // When we build our own processor, only the fetch below changes: the
      // shell, the summary and the mount target stay exactly as they are.
      // Seats are per member: when the buyer picked more than one, the summary
      // shows what is actually charged (seats x unit price) and names the count.
      const seatCount = Math.max(1, Math.round(Number(seats) || 1));
      const shownAmount = (price.perSeat && seatCount > 1) ? price.amount * seatCount : price.amount;
      const amount = price.oneTime
        ? money(shownAmount)
        : money(shownAmount) + perCycle(price.billingCycle);
      const seatTerms = (price.perSeat && seatCount > 1) ? ' · ' + seatCount + ' seats' : '';
      const terms = price.oneTime
        ? 'one-time charge · never renews' + seatTerms
        : 'renews ' + (price.billingCycle === 'yearly' ? 'yearly' : 'monthly') + ' · cancel anytime' + seatTerms;

      shelf.className = 'mt-2 w-full hkpay';
      shelf.innerHTML =
        '<div class="hkpay-head">' +
          '<span class="hkpay-brand"><img class="hkpay-logo" src="/haksterai-logo-icon.png" alt="" width="18" height="18" loading="lazy" decoding="async" /> HaksterAI</span>' +
          '<span class="hkpay-end"><span class="hkpay-ghost" aria-hidden="true">👻</span><span class="hkpay-lock">🔒 Secure checkout</span></span>' +
        '</div>' +
        '<div class="hkpay-sum">' +
          '<div class="hkpay-sum-row">' +
            '<span class="hkpay-sum-name"></span>' +
            '<span class="hkpay-sum-price"></span>' +
          '</div>' +
          '<div class="hkpay-sum-terms"></div>' +
        '</div>' +
        '<div class="hkpay-form"><span class="hkpay-loading">Preparing secure payment…</span></div>' +
        '<div class="hkpay-foot">Card details are entered on, and processed by, Stripe — HaksterAI never sees your card number. Receipt by email.</div>';

      // Every catalogue string is set with textContent so a plan name can
      // never inject markup into the page.
      const nameEl = shelf.querySelector('.hkpay-sum-name');
      const priceEl = shelf.querySelector('.hkpay-sum-price');
      const termsEl = shelf.querySelector('.hkpay-sum-terms');
      const formEl = shelf.querySelector('.hkpay-form');
      if (nameEl) nameEl.textContent = plan.name || plan.id;
      if (priceEl) priceEl.textContent = amount;
      if (termsEl) termsEl.textContent = terms;

      try {
        // A prefetched/cached session skips the round trip, so a card that was
        // hovered mounts its form the instant it is selected (owner 2026-12-05:
        // "switch fast for quick checkout"). A cache miss makes the exact
        // request this function has always made — nothing else changes.
        let data = preset;
        if (!data) {
          const res = await fetch(API + '/api/stripe/checkout', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              priceId: priceKey,
              planId: plan.id,
              billingCycle: price.billingCycle,
              seats: seatCount,
              embedded: true,
              returnTo: '/plans',
            }),
          });
          data = await res.json().catch(function () { return {}; });
          if (!res.ok || !data.clientSecret || !data.publishableKey) {
            throw new Error(data.error || 'embedded checkout unavailable');
          }
        }
        const Stripe = await loadStripeJs();
        // Stripe.js allows exactly ONE embedded Checkout instance per page, and
        // it throws "You cannot have multiple Embedded Checkout objects"
        // otherwise. The featured card mounts one inline and the floating panel
        // mounts another, so we keep a single active instance: mounting a new
        // one destroys the old one and removes its now-empty shell. The old
        // card's Subscribe button is never hidden (§56), so the card stays
        // usable — it simply reads like every other card again.
        destroyHkCheckout(shelf);
        // Owner 2026-11-30: "the stripe redirects for plans aint working". An
        // embedded session does NOT redirect on its own — `redirect_on_completion`
        // defaults to `if_required`, so a card paid in this panel completed
        // inside the iframe and nothing else happened: no claim, no key for a
        // guest, no confirmation, no dashboard. `onComplete` fires the moment
        // Stripe confirms the payment, and we finish the exact handshake every
        // hosted card uses — the REAL session id (from the event, else the one
        // this page already holds), on /plans. No template placeholder is
        // trusted here, so an unsubstituted {CHECKOUT_SESSION_ID} can never be
        // mistaken for a session.
        const checkout = await Stripe(data.publishableKey).initEmbeddedCheckout({
          clientSecret: data.clientSecret,
          onComplete: function (event) {
            const sid = String((event && event.sessionId) || data.sessionId || '');
            const q = 'checkout=success&plan=' + encodeURIComponent(plan.id || '')
              + (sid ? '&session_id=' + encodeURIComponent(sid) : '');
            try { window.location.href = '/plans/?' + q; } catch (_) { location.href = '/plans/?' + q; }
          },
        });
        _hkCheckout = checkout;
        _hkCheckoutShelf = shelf;
        _hkCheckoutBtn = fallbackBtn || null;
        _hkCheckoutBtnClass = btnOriginalClass;
        // The buyer may have clicked Back while Stripe was still booting; never
        // mount into a detached shell, and never leave a live instance behind.
        if (!shelf.isConnected) { try { checkout.destroy(); } catch (_) {} _hkCheckout = null; _hkCheckoutShelf = null; return true; }
        formEl.textContent = '';
        formEl.classList.add('hkpay-form-ready');
        checkout.mount(formEl);
        // Owner 2026-11-30 (§56): the embedded form is a bonus, never the only
        // way to pay. "Mounted" only means Stripe created its iframe — it does
        // NOT mean a usable form painted. On mobile Firefox, behind an
        // ad-blocker, or across a third-party cookie wall that iframe sits
        // blank, and hiding the fallback here left this card with NO button at
        // all (the "top card is missing its button" bug). So the standard
        // Subscribe button stays visible and working on the featured card too,
        // styled as the secondary path so the two options read clearly together.
        if (fallbackBtn) {
          fallbackBtn.classList.remove('hidden');
          fallbackBtn.classList.remove('bg-[#7c3aed]', 'hover:bg-[#6d28d9]', 'text-white');
          fallbackBtn.classList.add('border', 'border-[#7c3aed]/60', 'bg-transparent', 'text-[#c084fc]', 'hover:bg-[#7c3aed]/10');
        }
        return true;
      } catch (err) {
        // Fallback-first: the card behaves exactly like every other card.
        if (shelf.closest && shelf.closest('.hk-flip-panel')) {
          // Inside the flip station: keep the buyer where they are and point at
          // the hosted button below — never unflip or redirect on their behalf.
          shelf.className = 'mt-2 w-full hkpay';
          shelf.innerHTML = '<div class="hkpay-fail">Secure payment could not load here. Use “Open secure checkout” below.</div>';
        } else {
          shelf.remove();
        }
        if (fallbackBtn) fallbackBtn.classList.remove('hidden');
        return false;
      }
    }

    // ── Quick pay: the selected card flips to our embedded station ──────────
    // Owner 2026-12-05: "all price cards and embedded pay cards switch fast for
    // quick checkout as soon as plans are selected … each card flip when
    // selected to pay with our embedded pay station". Additive only (§49, §56):
    // the card's markup, price, rings and Subscribe button are untouched — the
    // flip hides the front face and shows our own .hkpay shell inside the same
    // card, with a Back control that restores it exactly. The floating panel and
    // the featured card's inline form keep working as before; this only adds a
    // faster in-card path.
    let _flipped = null;
    const _sessCache = Object.create(null);

    function sessKey(priceKey, seats) { return String(priceKey) + '|' + String(seats); }

    // Fetch, or reuse, an embedded session. Cached per price+seats so flipping
    // back to a card is instant; a hit older than 20 min is refreshed so an
    // expired secret can never dead-end a buyer.
    async function getSession(plan, price, seats) {
      const key = sessKey(price.priceId || price.id, seats);
      const hit = _sessCache[key];
      if (hit && (Date.now() - hit.at) < 20 * 60 * 1000) return hit;
      async function ask() {
        const res = await fetch(API + '/api/stripe/checkout', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            priceId: price.priceId || price.id,
            planId: plan.id,
            billingCycle: price.billingCycle,
            seats: seats,
            embedded: true,
            returnTo: '/plans',
          }),
        });
        const d = await res.json().catch(function () { return {}; });
        if (!res.ok || !d.clientSecret || !d.publishableKey) throw new Error(d.error || 'embedded checkout unavailable');
        return { clientSecret: d.clientSecret, publishableKey: d.publishableKey, sessionId: d.sessionId || '', at: Date.now() };
      }
      let out;
      try { out = await ask(); } catch (_) { delete _sessCache[key]; out = await ask(); }
      _sessCache[key] = out;
      return out;
    }

    // Warm Stripe.js + the session before the click so the form mounts at once.
    // Bounded: the promise and the session are cached, so hovering the grid
    // cannot hammer the server with repeat requests.
    function prefetchCard(plan, price, seats) {
      const n = Math.max(1, Math.round(Number(seats) || 1));
      try { loadStripeJs().catch(function () {}); } catch (_) {}
      try { getSession(plan, price, n).catch(function () {}); } catch (_) {}
    }

    function unflipCard() {
      const st = _flipped;
      if (!st) return;
      _flipped = null;
      // Release the embedded instance this card held; the panel (and its shelf)
      // are removed below, so nothing is left mounted behind the card.
      destroyHkCheckout(null);
      try {
        st.card.classList.remove('hk-flipped', 'hk-flipping');
        st.card.style.transition = '';
        st.card.style.transform = '';
      } catch (_) {}
      if (st.panel && st.panel.parentNode) { try { st.panel.remove(); } catch (_) {} }
    }

    async function flipCardToPay(card, plan, price, seatsIn) {
      if (!card || !plan || !price) return;
      const seats = Math.max(1, Math.round(Number(seatsIn) || 1));
      if (_flipped && _flipped.card === card) return; // already open
      if (_flipped) unflipCard();                     // one flip at a time

      const panel = document.createElement('div');
      panel.className = 'hk-flip-panel';

      const back = document.createElement('button');
      back.type = 'button';
      back.className = 'min-h-9 w-fit rounded-lg border border-[#1e1e2e] px-3 py-1.5 text-[11px] font-semibold text-[#94a3b8] hover:border-[#7c3aed]/60 transition-colors';
      back.textContent = '← Back to plan';
      back.addEventListener('click', unflipCard);

      // The shell is populated with the same "Preparing…" state mountEmbedded()
      // uses, so the flipped face looks right from the first frame — then
      // mountEmbedded() fills in the live Stripe form.
      const shelf = document.createElement('div');
      shelf.className = 'mt-2 w-full hkpay';
      shelf.innerHTML = '<div class="hkpay-form"><span class="hkpay-loading">Preparing secure payment…</span></div>';

      // Visible fallback: the same hosted Subscribe the card already offers, so
      // a blocked iframe never leaves the flipped card without a way to pay (§56).
      const fb = document.createElement('button');
      fb.type = 'button';
      fb.className = 'mt-1 min-h-11 w-full rounded-lg border border-[#7c3aed]/60 px-3 py-2 text-xs font-semibold text-[#c084fc] hover:bg-[#7c3aed]/10 transition-colors';
      fb.textContent = 'Open secure checkout ↗';
      fb.addEventListener('click', function () {
        startCheckout(price.priceId || price.id, plan.id, fb, seats);
      });

      panel.appendChild(back);
      panel.appendChild(shelf);
      panel.appendChild(fb);
      _flipped = { card: card, panel: panel };

      // Start the session fetch and the flip together, so the network wait
      // overlaps the ~130 ms animation instead of following it.
      const sessionP = getSession(plan, price, seats).catch(function () { return null; });

      card.appendChild(panel);
      const reduce = (function () { try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (_) { return false; } })();
      if (reduce) {
        card.classList.add('hk-flipped');
      } else {
        card.classList.add('hk-flipping');
        card.style.transform = 'scaleX(0.05)';
        await new Promise(function (r) { setTimeout(r, 130); });
        if (!_flipped || _flipped.card !== card) return; // superseded mid-flip
        card.classList.add('hk-flipped');
        card.classList.remove('hk-flipping');
        card.style.transition = 'transform .14s ease-out';
        card.style.transform = 'scaleX(1)';
        setTimeout(function () {
          if (_flipped && _flipped.card === card) { card.style.transition = ''; card.style.transform = ''; }
        }, 170);
      }

      const preset = await sessionP;
      if (!_flipped || _flipped.card !== card) return;
      const ok = await mountEmbedded(plan, price, shelf, fb, seats, preset);
      if (!ok && _flipped && _flipped.card === card) {
        // The embedded form could not build. Stay in the station: it already
        // shows the failure notice and the hosted "Open secure checkout" button,
        // so the buyer chooses the next step instead of being redirected.
        void 0;
      }
    }

    function planCard(plan, btc, featured, crypto) {
      const card = document.createElement('div');
      card.className = 'rounded-2xl border border-[#1e1e2e] bg-[#111118] p-5 flex flex-col';
      // Team cards get the site's green accent so the team range stands out
      // from the individual cards (owner 2026-11-21: "make our stand out").
      const isTeam = /^team_/.test(plan.id || '');
      const isTrial = (plan.prices || []).some(function (p) { return p.trialDays; });
      const isOffer = (plan.prices || []).some(function (p) { return p.introAmount || p.trialDays; });
      if (isTeam) card.className = 'rounded-2xl border border-[#00ff41]/50 bg-[#111118] p-5 flex flex-col shadow-[0_0_40px_rgba(0,255,65,0.16)]';
      else if (isOffer) card.className = 'rounded-2xl border border-[#7c3aed]/60 bg-[#111118] p-5 flex flex-col shadow-[0_0_40px_rgba(124,58,237,0.18)]';
      // The featured card is the one that takes payment right on the page.
      if (featured) card.className = 'rounded-2xl border border-[#7c3aed] bg-[#111118] p-5 flex flex-col shadow-[0_0_55px_rgba(124,58,237,0.30)]';

      const h = document.createElement('h2');
      h.className = 'text-lg font-semibold';
      h.textContent = plan.name || plan.id;
      card.appendChild(h);

      if (featured) {
        const badge = document.createElement('div');
        badge.className = 'mt-1 inline-block w-fit rounded-full bg-[#7c3aed]/25 px-2 py-0.5 text-[11px] font-semibold text-[#c084fc]';
        badge.textContent = '💳 Pay right here · secure checkout';
        card.appendChild(badge);
      }

      if (isTeam) {
        const badge = document.createElement('div');
        badge.className = 'mt-1 inline-block rounded-full bg-[#00ff41]/15 px-2 py-0.5 text-[11px] font-semibold text-[#00ff41] w-fit';
        badge.textContent = 'TEAM';
        card.appendChild(badge);
      } else if (isOffer) {
        const badge = document.createElement('div');
        badge.className = 'mt-1 inline-block rounded-full bg-[#7c3aed]/20 px-2 py-0.5 text-[11px] font-semibold text-[#c084fc] w-fit';
        badge.textContent = isTrial ? 'First month free' : 'Intro offer';
        card.appendChild(badge);
      }

      if (plan.description) {
        const d = document.createElement('p');
        d.className = 'mt-2 text-xs text-[#94a3b8]';
        d.textContent = cardCopy(plan.description);
        card.appendChild(d);
      }

      // Included perks come from the server's catalog, never from this page.
      (plan.perks || []).forEach(function (perk) {
        const perkEl = document.createElement('div');
        perkEl.className = 'mt-1 text-[11px] font-semibold text-[#00ff41]';
        perkEl.textContent = '🎁 ' + perk;
        card.appendChild(perkEl);
      });

      const prices = (plan.prices || []).filter(function (p) { return p.amount === 0 || p.priceId || p.oneTime || p.perSeat || p.inlineRecurring; });
      const priceBox = document.createElement('div');
      priceBox.className = 'mt-4 space-y-2';
      prices.forEach(function (p) {
        const row = document.createElement('div');
        row.className = 'flex flex-wrap items-center justify-between gap-2 sm:gap-3';

        const amount = document.createElement('div');
        amount.className = 'text-xl font-bold whitespace-nowrap hkprice';
        amount.textContent = p.amount === 0 ? 'Free'
          : p.oneTime ? money(p.amount) + ' once'
          : p.perSeat ? money(p.amount) + '/seat/mo'
          : money(p.amount) + perCycle(p.billingCycle);
        row.appendChild(amount);

        // Seats are per member and the team is optional, so the buyer picks the
        // count here instead of paying for a team they do not have.
        let seatInput = null;
        if (p.amount > 0 && p.perSeat) {
          seatInput = document.createElement('input');
          seatInput.type = 'number';
          seatInput.min = '1';
          seatInput.max = '100';
          seatInput.value = '1';
          seatInput.setAttribute('aria-label', 'Number of seats (members)');
          seatInput.className = 'h-11 w-16 rounded-lg border border-[#1e1e2e] bg-[#0a0a0f] px-2 text-center text-sm text-[#e2e8f0]';
          row.appendChild(seatInput);
        }

        let subscribeBtn = null;
        if (p.amount > 0) {
          const btn = document.createElement('button');
          subscribeBtn = btn;
          btn.className = 'min-h-11 rounded-lg bg-[#7c3aed] px-3.5 py-2 text-xs font-semibold text-white hover:bg-[#6d28d9] transition-colors disabled:opacity-50';
          const cycleLabel = p.billingCycle === 'yearly' ? 'Subscribe yearly' : 'Subscribe monthly';
          btn.textContent = p.oneTime ? 'Buy now' : p.perSeat ? 'Add seats' : cycleLabel;
          const priceKey = p.priceId || p.id;
          // Every payable card pays on the page (owner 2026-12-04: "all cards …
          // embedded pay cards … without redirecting to stripe"). A click opens
          // our own embedded Stripe checkout in the floating panel — the same
          // .hkpay shell the featured card mounts — so no card sends the buyer
          // to the hosted Stripe page. The featured card on a wide screen keeps
          // its inline form and this button stays its hosted fallback; every
          // other card, phones included, uses the panel. If Stripe.js is blocked
          // the panel's own fallback still offers the hosted page, so nothing
          // dead-ends. The cards' markup and styling are untouched.
          const inlineEmbedded = featured && featureEmbedWide;
          btn.addEventListener('click', function () {
            const seats = seatInput ? Math.max(1, Math.min(100, Math.round(Number(seatInput.value) || 1))) : 1;
            if (inlineEmbedded) {
              // The featured card already has the embedded form mounted in the
              // card, so this button takes the buyer to it instead of sending
              // anyone to the hosted Stripe page. If it never mounted (Stripe.js
              // blocked), fall through to the panel, whose own fallback is the
              // only last-resort hosted link on the page.
              const shell = card.querySelector('.hkpay');
              if (shell) { try { shell.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (_) {} return; }
            }
            // Flip this card in place to our embedded station (owner 2026-12-05).
            // Falls back to the floating panel only if the form cannot build.
            flipCardToPay(card, plan, p, seats);
          });
          // Warm Stripe.js + the checkout session on hover/focus so the form
          // mounts instantly on click. The featured card already has its inline
          // form, so it needs no prefetch.
          if (!(featured && featureEmbedWide)) {
            const warm = function () { prefetchCard(plan, p, seatInput ? Number(seatInput.value) : 1); };
            btn.addEventListener('pointerenter', warm, { passive: true });
            btn.addEventListener('focus', warm);
          }
          row.appendChild(btn);
          // Floating live-checkout panel opener (owner 2026-11-30). Additive:
          // the Subscribe button above is untouched and still redirects to the
          // hosted Stripe page exactly as before. This just offers the same
          // price in our own floating Stripe panel, where the embedded form can
          // render on any screen. Seat-priced rows are skipped — they need the
          // seat input, which the panel does not carry.
          if (p.amount > 0 && !p.perSeat) {
            const expand = document.createElement('button');
            expand.type = 'button';
            expand.className = 'min-h-11 w-11 shrink-0 rounded-lg border border-[#7c3aed]/50 px-2 text-base font-semibold text-[#c084fc] hover:bg-[#7c3aed]/10 transition-colors';
            expand.title = 'Open in the live checkout panel';
            expand.setAttribute('aria-label', 'Open ' + (plan.name || plan.id) + ' in the live checkout panel');
            expand.textContent = '⤢';
            expand.addEventListener('click', function () { openLivePanel(plan, p); });
            row.appendChild(expand);
          }
        }
        priceBox.appendChild(row);

        // The featured card (top-middle of the grid) pays in place: Stripe's
        // embedded Checkout is mounted inside this card. The Subscribe button
        // above stays as the fallback, so blocked Stripe.js or a server that
        // cannot build an embedded session leaves the card exactly like the
        // others — never a dead box.
        //
        // Owner 2026-11-30 (§56): the embedded iframe only reliably paints on a
        // wider screen. On a phone it can sit blank (third-party/hCaptcha
        // blocked in mobile Firefox), which is what left the top card looking
        // buttonless. So on small screens we skip the embed entirely and this
        // card uses the same proven standard Subscribe button as every other
        // card; wide screens keep the pay-in-place form.
        if (featured && p.amount > 0 && !p.perSeat && featureEmbedWide) {
          const shelf = document.createElement('div');
          priceBox.appendChild(shelf);
          mountEmbedded(plan, p, shelf, subscribeBtn);
        }

        // Bitcoin option — only when a provider is configured (server-decided),
        // so the button never appears on a page where it could not work.
        if (p.amount > 0 && btc) {
          const btcBtn = document.createElement('button');
          btcBtn.type = 'button';
          btcBtn.className = 'min-h-9 w-full rounded-lg border border-[#f7931a]/50 px-3 py-1.5 text-[11px] font-semibold text-[#f7931a] hover:bg-[#f7931a]/10 transition-colors disabled:opacity-50';
          btcBtn.textContent = p.oneTime ? '₿ Pay once with Bitcoin' : '₿ Pay with Bitcoin (prepaid term)';
          const btcPriceKey = p.priceId || p.id;
          btcBtn.addEventListener('click', function () {
            startBtcCheckout(plan.id, btcPriceKey, plan.name || plan.id, btcBtn);
          });
          priceBox.appendChild(btcBtn);
        }

        // Multi-chain crypto option (SOL / USDC / ETH …) — server-decided
        // exactly like the Bitcoin button above: it appears only for assets
        // the server can actually watch, so no card offers a coin it cannot
        // credit. The card's existing markup and prices are untouched (§56).
        if (p.amount > 0 && crypto && crypto.assets && crypto.assets.length) {
          const coinBtn = document.createElement('button');
          coinBtn.type = 'button';
          coinBtn.className = 'min-h-9 w-full rounded-lg border border-[#14f195]/45 px-3 py-1.5 text-[11px] font-semibold text-[#14f195] hover:bg-[#14f195]/10 transition-colors disabled:opacity-50';
          coinBtn.textContent = '◎ Pay with crypto (SOL · USDC · ETH)';
          const coinPriceKey = p.priceId || p.id;
          coinBtn.addEventListener('click', function () {
            startCryptoCheckout(plan.id, coinPriceKey, plan.name || plan.id, coinBtn, crypto);
          });
          priceBox.appendChild(coinBtn);
        }

        // Every card states its own terms from the price it renders: a
        // subscription renews (monthly or yearly) and cancels any time, a
        // one-time pack is a single payment. Owner 2026-11-30: the cards said
        // "nothing renews" where every plan actually renews.
        if (p.oneTime) {
          if (p.tokens) {
            const note = document.createElement('div');
            note.className = 'text-[11px] text-[#94a3b8]';
            note.textContent = p.tokens + ' AI calls · one-time pack';
            priceBox.appendChild(note);
          }
        } else if (!p.amount) {
          const freeNote = document.createElement('div');
          freeNote.className = 'text-[11px] text-[#94a3b8]';
          freeNote.textContent = 'Free · no card, no charge, no renewal';
          priceBox.appendChild(freeNote);
        } else if (p.amount > 0 && !p.perSeat) {
          const note = document.createElement('div');
          note.className = 'text-[11px] text-[#94a3b8]';
          const terms = [];
          if (p.tokens) terms.push(p.tokens + ' AI calls a month');
          terms.push('renews ' + (p.billingCycle === 'yearly' ? 'yearly' : 'monthly'));
          terms.push('cancel anytime');
          note.textContent = terms.join(' · ');
          priceBox.appendChild(note);
        }
        // Over $20/month includes the CLI and its API (server decides this from
        // the catalog price, so the card can never promise what it does not grant).
        if (p.cliIncluded) {
          const cliNote = document.createElement('div');
          cliNote.className = 'text-[11px] font-semibold text-[#00ff41]';
          cliNote.textContent = '+ HaksterAI CLI + API access';
          priceBox.appendChild(cliNote);
        }
        if (p.perSeat) {
          const note = document.createElement('div');
          note.className = 'text-[11px] text-[#94a3b8]';
          note.textContent = (p.seatsIncluded || 1000).toLocaleString('en-US') + ' AI calls a month per member · per member, team optional · renews monthly · cancel anytime';
          priceBox.appendChild(note);
        }

        if (p.introLabel) {
          const intro = document.createElement('div');
          intro.className = 'text-[11px] text-[#c084fc]';
          intro.textContent = p.introLabel;
          priceBox.appendChild(intro);
        }
      });
      card.appendChild(priceBox);

      const features = plan.features || [];
      if (features.length) {
        const ul = document.createElement('ul');
        ul.className = 'mt-4 space-y-1 text-xs text-[#94a3b8]';
        features.forEach(function (f) {
          const li = document.createElement('li');
          li.textContent = '✓ ' + cardCopy(f);
          ul.appendChild(li);
        });
        card.appendChild(ul);
      }

      // Every card that offers something must carry a way in (owner 2026-11-30,
      // §56). A paid card already got its Subscribe button from the price rows
      // above; this appends a CTA only where the card would otherwise have NONE,
      // so a card with a working pay button is never touched.
      const hasPayablePrice = prices.some(function (p) { return p.amount > 0; });
      if (!hasPayablePrice) {
        // A free product card points at the thing it offers; anything else falls
        // back to the free build page.
        const FREE_CTA = {
          free: { href: '/build', label: 'Start free' },
          tracker_watch: { href: '/tracker', label: 'Open the tracker' },
        };
        const cta = FREE_CTA[plan.id] || { href: '/build', label: 'Get started free' };
        const a = document.createElement('a');
        a.href = cta.href;
        a.className = 'mt-4 inline-flex min-h-11 items-center justify-center rounded-lg border border-[#1e1e2e] px-3 py-2 text-center text-xs font-semibold text-[#e2e8f0] hover:border-[#7c3aed]/60 transition-colors';
        a.textContent = cta.label;
        card.appendChild(a);
      }

      // Three dotted rings outside the card edge (owner 2026-11-30) — the rings
      // and their colours live in src/styles/global.css (.plan-dotted), so the
      // card border itself stays whatever its type set (team/offer/featured).
      card.classList.add('plan-dotted');

      return card;
    }

    // ── Floating live checkout panel ────────────────────────────────────────
    // Owner 2026-11-30: "make our own stripe panel on our page that floats …
    // like cinevault has an adjustable panel". This is our own panel on our own
    // page. It renders the real embedded Stripe Checkout inside the .hkpay
    // shell, shows the live URL it is serving from, offers a plan chooser, and
    // is draggable + resizable on desktop and a docked sheet on a phone. Every
    // state keeps a visible hosted-checkout fallback, so a blocked iframe can
    // never leave a buyer with no way to pay (§56). Nothing here changes any
    // existing card's Subscribe flow — those still redirect to Stripe as before.
    let _hkfloat = null;

    function liveUrl() {
      try { return location.origin + '/plans'; } catch (_) { return 'https://haksterai.com/plans'; }
    }

    function buildFloat() {
      const root = document.createElement('div');
      root.className = 'hkfloat';
      root.hidden = true;
      root.setAttribute('role', 'dialog');
      root.setAttribute('aria-modal', 'false');
      root.setAttribute('aria-label', 'Live checkout panel');

      // Header — drag handle, live dot, title, copy-url, close.
      const head = document.createElement('div');
      head.className = 'hkfloat-head';
      // Our own logo in the panel header, beside the plan title. Additive only:
      // the title, live dot, copy and close controls are untouched (§49, §56).
      const logo = document.createElement('img');
      logo.className = 'hkfloat-logo';
      logo.src = '/haksterai-logo-icon.png';
      logo.alt = 'HaksterAI';
      logo.width = 20;
      logo.height = 20;
      logo.draggable = false;
      const title = document.createElement('span');
      title.className = 'hkfloat-title';
      title.textContent = '👻 Live checkout';
      const live = document.createElement('span');
      live.className = 'hkfloat-live';
      live.appendChild(document.createElement('i'));
      live.appendChild(document.createTextNode('LIVE'));
      const spacer = document.createElement('span');
      spacer.className = 'hkfloat-spacer';
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'hkfloat-btn';
      copyBtn.title = 'Copy the live URL';
      copyBtn.setAttribute('aria-label', 'Copy the live URL');
      copyBtn.textContent = '🔗';
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'hkfloat-btn hkfloat-close';
      closeBtn.title = 'Close (Esc)';
      closeBtn.setAttribute('aria-label', 'Close the live checkout panel');
      closeBtn.textContent = '✕';
      head.appendChild(logo);
      head.appendChild(title);
      head.appendChild(live);
      head.appendChild(spacer);
      head.appendChild(copyBtn);
      head.appendChild(closeBtn);

      // Live URL readout + plan chooser.
      const bar = document.createElement('div');
      bar.className = 'hkfloat-bar';
      const urlEl = document.createElement('span');
      urlEl.className = 'hkfloat-url';
      urlEl.textContent = liveUrl();
      bar.appendChild(urlEl);

      const chooser = document.createElement('div');
      chooser.style.padding = '8px 12px 0';
      const select = document.createElement('select');
      select.className = 'hkfloat-select';
      select.setAttribute('aria-label', 'Choose the plan this panel checks out');
      chooser.appendChild(select);

      // Body: the .hkpay shell mounts here, then the fallback + snap readout.
      const body = document.createElement('div');
      body.className = 'hkfloat-body';
      const shelf = document.createElement('div');
      const fallback = document.createElement('button');
      fallback.type = 'button';
      fallback.className = 'hkfloat-fallback min-h-11 rounded-lg border border-[#7c3aed]/60 px-4 py-2 text-sm font-semibold text-[#c084fc] hover:bg-[#7c3aed]/10 transition-colors';
      fallback.textContent = 'Open secure checkout ↗';
      const snapBtn = document.createElement('button');
      snapBtn.type = 'button';
      snapBtn.className = 'hkfloat-btn';
      snapBtn.style.width = '100%';
      snapBtn.style.minHeight = '36px';
      snapBtn.textContent = '📸 Live snap';
      const snapOut = document.createElement('pre');
      snapOut.className = 'hkfloat-snap';
      snapOut.hidden = true;
      body.appendChild(shelf);
      body.appendChild(fallback);
      body.appendChild(snapBtn);
      body.appendChild(snapOut);

      const resize = document.createElement('div');
      resize.className = 'hkfloat-resize';
      resize.setAttribute('aria-hidden', 'true');

      root.appendChild(head);
      root.appendChild(bar);
      root.appendChild(chooser);
      root.appendChild(body);
      root.appendChild(resize);

      const f = { root: root, head: head, titleEl: title, urlEl: urlEl, select: select,
        shelf: shelf, fallback: fallback, body: body, snapBtn: snapBtn, snapOut: snapOut,
        plan: null, price: null, seats: 1 };

      closeBtn.addEventListener('click', function () { closeLivePanel(); });
      copyBtn.addEventListener('click', function () {
        const u = liveUrl();
        try {
          navigator.clipboard.writeText(u).then(function () { copyBtn.textContent = '✓'; },
            function () { copyBtn.textContent = '🔗'; });
        } catch (_) {}
        copyBtn.title = u;
        setTimeout(function () { copyBtn.textContent = '🔗'; }, 1500);
      });
      select.addEventListener('change', function () {
        const parts = String(select.value).split('|');
        const pl = _catalog.find(function (x) { return x.id === parts[0]; });
        if (!pl) return;
        const pr = (pl.prices || []).find(function (x) { return (x.priceId || x.id) === parts[1]; });
        if (pr) openLivePanel(pl, pr);
      });
      snapBtn.addEventListener('click', function () { snapLivePanel(f); });
      fallback.addEventListener('click', function () {
        if (!f.plan || !f.price) return;
        startCheckout(f.price.priceId || f.price.id, f.plan.id, fallback, f.seats || 1);
      });
      makeDraggable(root, head);
      makeResizable(root, resize);

      document.body.appendChild(root);
      return f;
    }

    function fillChooser(f, plan, price) {
      if (!f.select) return;
      f.select.textContent = '';
      (_catalog || []).forEach(function (pl) {
        (pl.prices || []).forEach(function (pr) {
          if (!(pr.amount > 0) || pr.perSeat) return;
          const o = document.createElement('option');
          o.value = (pl.id || '') + '|' + (pr.priceId || pr.id || '');
          o.textContent = (pl.name || pl.id) + ' · ' + money(pr.amount) + (pr.oneTime ? ' once' : perCycle(pr.billingCycle));
          if (pl === plan && (pr === price || (pr.priceId && pr.priceId === price.priceId))) o.selected = true;
          f.select.appendChild(o);
        });
      });
    }

    function openLivePanel(plan, price, seats) {
      if (!plan || !price) return;
      if (!_hkfloat) _hkfloat = buildFloat();
      const f = _hkfloat;
      f.plan = plan;
      f.price = price;
      f.seats = Math.max(1, Math.round(Number(seats) || 1));
      f.titleEl.textContent = '👻 ' + ((plan && plan.name) || 'Live checkout');
      f.urlEl.textContent = liveUrl();
      f.urlEl.title = liveUrl();
      fillChooser(f, plan, price);
      f.snapOut.hidden = true;
      f.snapOut.textContent = '';
      f.fallback.classList.remove('hidden');
      // Release any instance the panel (or the featured card) was holding before
      // we reuse this shelf — keeps the "one instance" rule true on every open.
      destroyHkCheckout(f.shelf);
      f.shelf.textContent = '';
      f.root.hidden = false;
      f.root.setAttribute('aria-hidden', 'false');
      mountEmbedded(plan, price, f.shelf, f.fallback, f.seats);
      try { f.body.scrollTop = 0; } catch (_) {}
    }

    function closeLivePanel() {
      if (_hkfloat) {
        _hkfloat.root.hidden = true;
        _hkfloat.root.setAttribute('aria-hidden', 'true');
      }
    }

    function snapLivePanel(f) {
      const name = (f.plan && f.plan.name) || '';
      const amt = f.price ? (f.price.oneTime ? money(f.price.amount) + ' once'
        : money(f.price.amount) + perCycle(f.price.billingCycle)) : '';
      const when = new Date().toISOString();
      const text = 'HaksterAI live checkout snap\n'
        + 'plan : ' + name + '\n'
        + 'price: ' + amt + '\n'
        + 'url  : ' + liveUrl() + '\n'
        + 'at   : ' + when;
      f.snapOut.textContent = text;
      f.snapOut.hidden = false;
      try { navigator.clipboard.writeText(text); } catch (_) {}
    }

    function makeDraggable(root, handle) {
      let sx = 0, sy = 0, ox = 0, oy = 0, dragging = false;
      handle.addEventListener('pointerdown', function (e) {
        if (e.target.closest('button, select, a, input')) return;
        try { if (window.matchMedia('(max-width: 640px)').matches) return; } catch (_) {}
        const r = root.getBoundingClientRect();
        sx = e.clientX; sy = e.clientY; ox = r.left; oy = r.top;
        root.style.left = r.left + 'px';
        root.style.top = r.top + 'px';
        root.style.right = 'auto';
        root.style.bottom = 'auto';
        dragging = true;
        handle.classList.add('dragging');
        try { handle.setPointerCapture(e.pointerId); } catch (_) {}
        e.preventDefault();
      });
      handle.addEventListener('pointermove', function (e) {
        if (!dragging) return;
        const nx = Math.max(8, Math.min(window.innerWidth - root.offsetWidth - 8, ox + (e.clientX - sx)));
        const ny = Math.max(8, Math.min(window.innerHeight - 48, oy + (e.clientY - sy)));
        root.style.left = nx + 'px';
        root.style.top = ny + 'px';
      });
      function end() { dragging = false; handle.classList.remove('dragging'); }
      handle.addEventListener('pointerup', end);
      handle.addEventListener('pointercancel', end);
    }

    function makeResizable(root, handle) {
      handle.addEventListener('pointerdown', function (e) {
        try { if (window.matchMedia('(max-width: 640px)').matches) return; } catch (_) {}
        const r = root.getBoundingClientRect();
        const sx = e.clientX, sy = e.clientY, ow = r.width, oh = r.height;
        root.style.width = ow + 'px';
        root.style.height = oh + 'px';
        root.style.left = r.left + 'px';
        root.style.top = r.top + 'px';
        root.style.right = 'auto';
        root.style.bottom = 'auto';
        try { handle.setPointerCapture(e.pointerId); } catch (_) {}
        e.preventDefault();
        function mv(ev) {
          const nw = Math.max(300, Math.min(window.innerWidth - 16, ow + (ev.clientX - sx)));
          const nh = Math.max(320, Math.min(window.innerHeight - 24, oh + (ev.clientY - sy)));
          root.style.width = nw + 'px';
          root.style.height = nh + 'px';
        }
        function up() {
          window.removeEventListener('pointermove', mv);
          window.removeEventListener('pointerup', up);
        }
        window.addEventListener('pointermove', mv);
        window.addEventListener('pointerup', up);
      });
    }

    // Esc closes the panel from anywhere. The panel has no backdrop — it is a
    // floating side panel, so an outside click must NOT close it mid-checkout.
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && _hkfloat && !_hkfloat.root.hidden) closeLivePanel();
    });

    // Floating launcher, bottom-left, so the panel is reachable without hunting
    // for the ⤢ on a card. It opens the featured plan by default.
    (function launchFloat() {
      const b = document.createElement('button');
      b.id = 'hkfloat-launch';
      b.type = 'button';
      b.title = 'Open the live checkout panel';
      b.innerHTML = '🛒 <span>Live checkout</span>';
      b.addEventListener('click', function () {
        const source = _catalog.length ? _catalog : [];
        let plan = source[FEATURED_INDEX] || source[0];
        if (!plan) { say('Prices are still loading…', 'bad'); return; }
        let price = (plan.prices || []).find(function (p) { return p.amount > 0 && !p.perSeat; });
        if (!price) {
          for (let i = 0; i < source.length && !price; i++) {
            const cand = (source[i].prices || []).find(function (p) { return p.amount > 0 && !p.perSeat; });
            if (cand) { plan = source[i]; price = cand; }
          }
        }
        if (!price) { say('No payable plan is available right now.', 'bad'); return; }
        openLivePanel(plan, price);
      });
      document.body.appendChild(b);
    })();

    // The first call after a server restart can take ~20 s while prices refresh
    // from Stripe. One slow first attempt must not leave the page buttonless, so
    // retry a few times before showing an error.
    function loadPlans(attempt) {
      return Promise.all([
        fetch(API + '/api/stripe/plans', { headers: { accept: 'application/json' } })
          .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); }),
        btcReady,
        cryptoReady,
      ])
        .then(function (out) {
          const data = out[0];
          const btc = out[1];
          const crypto = out[2];
          const plans = (data && data.plans) || [];
          if (!plans.length) throw new Error('empty catalog');
          setRenewClaim(plans);
          setPriceRangeClaim(plans);
          showTrialDeal(plans);
          _catalog = plans;
          grid.textContent = '';
          plans.forEach(function (plan, i) { grid.appendChild(planCard(plan, btc, i === FEATURED_INDEX, crypto)); });
        })
        .catch(function (err) {
          if (attempt < 4) {
            grid.textContent = '';
            const wait = document.createElement('div');
            wait.className = 'rounded-2xl border border-[#1e1e2e] bg-[#111118] p-5 text-sm text-[#94a3b8]';
            wait.textContent = 'Loading live prices... (retry ' + attempt + ')';
            grid.appendChild(wait);
            return new Promise(function (res) { setTimeout(res, 2500); }).then(function () { return loadPlans(attempt + 1); });
          }
          grid.innerHTML = '';
          say('Live prices could not be loaded (' + String(err.message || 'network').replace(/[<>&]/g, '') + '). Please refresh in a moment.', 'bad');
        });
    }
    loadPlans(1);
