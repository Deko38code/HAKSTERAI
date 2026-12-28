/* Home pricing cards — extracted from src/components/PricingSection.astro on 2026-12-28.
 * Moved out of the page HTML so the served document stays small: this
 * block used to be inline on every page and made the HTML 40–130 KB
 * heavier than the copy it actually carried. Loaded with defer from the
 * same position, so execution order against the other page scripts is
 * unchanged. Do not edit here without also checking that page. */
(function () {
    'use strict';
    var API = location.port === '4321' ? 'http://localhost:3579' : '';
    // The headline tiers shown on the landing page, in order. Everything else
    // (call packs, team seats, yearly terms) lives on /plans.
    var CURATED = ['lite', 'pro', 'enterprise'];
    var FEATURED = 'pro';
    // Embedded Stripe Checkout reliably paints only on a wide screen, and
    // Stripe.js allows exactly ONE instance per page. Below this width the
    // featured card uses the same hosted Subscribe button as every other card,
    // so a phone never gets a blank box (§18, §56).
    var EMBED_WIDE = (function () {
      try { return window.matchMedia('(min-width: 1024px)').matches; } catch (e) { return true; }
    })();

    var grid = document.getElementById('home-plan-grid');
    if (!grid) return;

    function money(cents) { return '$' + (cents / 100).toFixed(2).replace(/\.00$/, ''); }
    function el(tag, cls) { var n = document.createElement(tag); if (cls) n.className = cls; return n; }
    function authToken() {
      try { return localStorage.getItem('hakster_google_token') || localStorage.getItem('hakster_api_key'); }
      catch (e) { return null; }
    }
    // The monthly price the card prints — the same price object the button
    // charges (§56.2). A yearly-only plan still renders its own term.
    function chosenPrice(plan) {
      var ps = (plan.prices || []).filter(function (p) { return p.amount > 0 && !p.perSeat; });
      if (!ps.length) return null;
      var monthly = ps.filter(function (p) { return p.billingCycle !== 'yearly'; });
      return monthly[0] || ps[0];
    }
    function cycleWord(price) { return price.billingCycle === 'yearly' ? 'yearly' : 'monthly'; }

    // ── Quick pay: the selected card flips to our embedded station ──────────
    // Owner 2026-12-05: flip each card to the embedded pay station as soon as it
    // is selected, switching fast. Additive only (§49, §56): the card's markup,
    // price and Subscribe button are untouched; the flip hides the front face and
    // shows the .hkpay shell inside the same card with a Back control.
    var _flipped = null;
    var _sessCache = {};

    async function getSession(plan, price) {
      var key = (price.priceId || price.id) + '|1';
      var hit = _sessCache[key];
      if (hit && (Date.now() - hit.at) < 20 * 60 * 1000) return hit;
      async function ask() {
        var token = authToken();
        var res = await fetch(API + '/api/stripe/checkout', {
          method: 'POST',
          headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { 'x-api-key': token } : {}),
          body: JSON.stringify({
            priceId: price.priceId || price.id, planId: plan.id,
            billingCycle: price.billingCycle, embedded: true, seats: 1, returnTo: '/',
          }),
        });
        var d = await res.json().catch(function () { return {}; });
        if (!res.ok || !d.clientSecret || !d.publishableKey) throw new Error(d.error || 'embedded checkout unavailable');
        return { clientSecret: d.clientSecret, publishableKey: d.publishableKey, sessionId: d.sessionId || '', at: Date.now() };
      }
      var out;
      try { out = await ask(); } catch (e) { delete _sessCache[key]; out = await ask(); }
      _sessCache[key] = out;
      return out;
    }

    function prefetchCard(plan, price) {
      try { loadStripeJs().catch(function () {}); } catch (e) {}
      try { getSession(plan, price).catch(function () {}); } catch (e) {}
    }

    function unflipCard() {
      if (!_flipped) return;
      var st = _flipped; _flipped = null;
      destroyEmbed(null);
      try {
        st.card.classList.remove('hk-flipped', 'hk-flipping');
        st.card.style.transition = ''; st.card.style.transform = '';
      } catch (e) {}
      if (st.panel && st.panel.parentNode) { try { st.panel.remove(); } catch (e) {} }
    }

    async function flipCardToPay(cardEl, plan, price) {
      if (!cardEl || !plan || !price) return;
      if (_flipped && _flipped.card === cardEl) return;
      if (_flipped) unflipCard();

      var panel = el('div', 'hk-flip-panel');
      var back = el('button', 'min-h-9 w-fit rounded-lg border border-[#1e1e2e] px-3 py-1.5 text-[11px] font-semibold text-[#94a3b8] hover:border-[#7c3aed]/60 transition-colors');
      back.type = 'button'; back.textContent = '← Back to plan';
      back.addEventListener('click', unflipCard);

      var shelf = el('div', 'mt-2 w-full hkpay');
      shelf.innerHTML = '<div class="hkpay-form"><span class="hkpay-loading">Preparing secure payment…</span></div>';

      var fb = el('button', 'mt-1 min-h-11 w-full rounded-lg border border-[#7c3aed]/60 px-3 py-2 text-xs font-semibold text-[#c084fc] hover:bg-[#7c3aed]/10 transition-colors');
      fb.type = 'button'; fb.textContent = 'Open secure checkout ↗';
      fb.addEventListener('click', function () { startCheckout(plan, price, fb); });

      panel.appendChild(back); panel.appendChild(shelf); panel.appendChild(fb);
      _flipped = { card: cardEl, panel: panel };

      var sessionP = getSession(plan, price).catch(function () { return null; });

      cardEl.appendChild(panel);
      var reduce = (function () { try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) { return false; } })();
      if (reduce) {
        cardEl.classList.add('hk-flipped');
      } else {
        cardEl.classList.add('hk-flipping');
        cardEl.style.transform = 'scaleX(0.05)';
        await new Promise(function (r) { setTimeout(r, 130); });
        if (!_flipped || _flipped.card !== cardEl) return;
        cardEl.classList.add('hk-flipped');
        cardEl.classList.remove('hk-flipping');
        cardEl.style.transition = 'transform .14s ease-out';
        cardEl.style.transform = 'scaleX(1)';
        setTimeout(function () {
          if (_flipped && _flipped.card === cardEl) { cardEl.style.transition = ''; cardEl.style.transform = ''; }
        }, 170);
      }

      var preset = await sessionP;
      if (!_flipped || _flipped.card !== cardEl) return;
      var ok = await mountEmbedded(plan, price, shelf, fb, preset);
      if (!ok && _flipped && _flipped.card === cardEl) {
        // Stay in the station: it shows the failure notice and the hosted button,
        // so the buyer picks the next step instead of being auto-redirected.
        void 0;
      }
    }

    function card(plan) {
      var price = chosenPrice(plan);
      var featured = plan.id === FEATURED;
      var c = el('div', 'flex flex-col rounded-2xl border bg-[#111118] p-5 ' + (featured
        ? 'border-[#7c3aed] shadow-[0_0_55px_rgba(124,58,237,0.30)]'
        : 'border-[#1e1e2e]'));

      var h = el('h3', 'text-lg font-semibold text-[#f8fafc]');
      h.textContent = plan.name || plan.id;
      c.appendChild(h);

      if (featured) {
        var badge = el('div', 'mt-1 inline-block w-fit rounded-full bg-[#7c3aed]/25 px-2 py-0.5 text-[11px] font-semibold text-[#c084fc]');
        badge.textContent = '💳 Pay right here · secure checkout';
        c.appendChild(badge);
      } else if (/^team_/.test(plan.id || '')) {
        var teamBadge = el('div', 'mt-1 inline-block w-fit rounded-full bg-[#00ff41]/15 px-2 py-0.5 text-[11px] font-semibold text-[#00ff41]');
        teamBadge.textContent = 'TEAM';
        c.appendChild(teamBadge);
      }

      if (price) {
        var pr = el('div', 'mt-3 text-2xl font-bold text-[#f8fafc]');
        pr.textContent = money(price.amount) + (price.billingCycle === 'yearly' ? '/yr' : '/mo');
        c.appendChild(pr);
        var terms = el('div', 'mt-1 text-[11px] text-[#94a3b8]');
        terms.textContent = price.oneTime
          ? 'one-time charge · never renews'
          : 'billed ' + cycleWord(price) + ' · renews automatically · cancel any time';
        c.appendChild(terms);
      }

      if (plan.description) {
        var d = el('p', 'mt-3 text-xs text-[#94a3b8]');
        d.textContent = String(plan.description);
        c.appendChild(d);
      }

      var feats = (plan.features || []).slice(0, 4);
      if (feats.length) {
        var ul = el('ul', 'mt-3 space-y-1 text-[12px] text-[#cbd5e1]');
        feats.forEach(function (f) {
          var li = el('li', 'flex gap-2');
          var tick = el('span', 'text-[#00ff41]'); tick.textContent = '✓';
          var txt = el('span'); txt.textContent = String(f);
          li.appendChild(tick); li.appendChild(txt); ul.appendChild(li);
        });
        c.appendChild(ul);
      }

      // A flex spacer pins the button to the card's foot so the three cards line
      // up even when the featured card is taller (its embedded form sits below).
      c.appendChild(el('div', 'flex-1'));

      // The standard hosted-Stripe button — the proven path, kept visible under
      // the embedded form too, so a blocked iframe never leaves a buttonless card.
      var btn = el('button', 'mt-4 min-h-11 w-full rounded-lg bg-[#7c3aed] px-3.5 py-2 text-sm font-semibold text-white transition-colors hover:bg-[#6d28d9] disabled:opacity-50');
      btn.type = 'button';
      btn.textContent = price && price.oneTime ? 'Buy now' : 'Subscribe monthly';
      btn.addEventListener('click', function () {
        if (!price) return;
        if (featured && EMBED_WIDE) {
          // The featured card already pays in place — take the buyer to its form.
          var shell = c.querySelector('.hkpay');
          if (shell) { try { shell.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (e) {} return; }
        }
        // Flip this card in place to our embedded station (owner 2026-12-05).
        flipCardToPay(c, plan, price);
      });
      // Warm Stripe.js + the session on hover/focus so the form mounts instantly.
      if (!(featured && EMBED_WIDE)) {
        btn.addEventListener('pointerenter', function () { prefetchCard(plan, price); }, { passive: true });
        btn.addEventListener('focus', function () { prefetchCard(plan, price); });
      }
      c.appendChild(btn);

      if (featured && price && EMBED_WIDE) {
        var shelf = el('div', 'mt-3 w-full');
        c.appendChild(shelf);
        mountEmbedded(plan, price, shelf, btn);
      }

      return c;
    }

    async function startCheckout(plan, price, btn) {
      if (!price) return;
      var token = authToken();
      btn.disabled = true;
      var prev = btn.textContent;
      btn.textContent = 'Redirecting to Stripe…';
      try {
        var res = await fetch(API + '/api/stripe/checkout', {
          method: 'POST',
          headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { 'x-api-key': token } : {}),
          body: JSON.stringify({
            priceId: price.priceId || price.id,
            planId: plan.id,
            billingCycle: price.billingCycle,
            seats: 1,
            returnTo: '/',
          }),
        });
        var data = await res.json().catch(function () { return {}; });
        if (data.url) { window.location.href = data.url; return; }
        throw new Error(data.error || 'Checkout could not start.');
      } catch (e) {
        btn.disabled = false;
        btn.textContent = prev;
      }
    }

    function loadStripeJs() {
      if (!window.__haksterStripeJs) {
        window.__haksterStripeJs = new Promise(function (resolve, reject) {
          if (window.Stripe) return resolve(window.Stripe);
          var s = document.createElement('script');
          s.src = 'https://js.stripe.com/v3/';
          s.async = true;
          s.onload = function () { window.Stripe ? resolve(window.Stripe) : reject(new Error('Stripe.js unavailable')); };
          s.onerror = function () { reject(new Error('Stripe.js blocked')); };
          document.head.appendChild(s);
        });
      }
      return window.__haksterStripeJs;
    }

    var _checkout = null;
    var _checkoutShelf = null;
    var _checkoutBtn = null;
    var _checkoutBtnClass = null;

    // Release the one embedded instance Stripe allows per page. The shell being
    // replaced (keepShelf) is left in place; any other stale shell is removed and
    // its fallback button's original classes restored, so that card is untouched.
    function destroyEmbed(keepShelf) {
      if (_checkout) { try { _checkout.destroy(); } catch (e) {} _checkout = null; }
      if (_checkoutShelf && _checkoutShelf !== keepShelf && _checkoutShelf.parentNode) {
        try { _checkoutShelf.remove(); } catch (e) {}
        if (_checkoutBtn && _checkoutBtnClass != null) {
          try { _checkoutBtn.className = _checkoutBtnClass; } catch (e) {}
        }
      }
      _checkoutShelf = null;
      _checkoutBtn = null;
      _checkoutBtnClass = null;
    }

    async function mountEmbedded(plan, price, shelf, fallbackBtn, preset) {
      var btnOriginalClass = fallbackBtn ? fallbackBtn.className : null;
      var amount = money(price.amount) + (price.billingCycle === 'yearly' ? '/yr' : '/mo');
      shelf.className = 'mt-3 w-full hkpay';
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

      var nameEl = shelf.querySelector('.hkpay-sum-name');
      var priceEl = shelf.querySelector('.hkpay-sum-price');
      var termsEl = shelf.querySelector('.hkpay-sum-terms');
      var formEl = shelf.querySelector('.hkpay-form');
      if (nameEl) nameEl.textContent = plan.name || plan.id;
      if (priceEl) priceEl.textContent = amount;
      if (termsEl) termsEl.textContent = 'renews ' + cycleWord(price) + ' · cancel anytime';

      try {
        var data = preset;
        if (!data) {
          var token = authToken();
          var res = await fetch(API + '/api/stripe/checkout', {
            method: 'POST',
            headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { 'x-api-key': token } : {}),
            body: JSON.stringify({
              priceId: price.priceId || price.id,
              planId: plan.id,
              billingCycle: price.billingCycle,
              embedded: true,
              seats: 1,
              returnTo: '/',
            }),
          });
          data = await res.json().catch(function () { return {}; });
          if (!res.ok || !data.clientSecret || !data.publishableKey) {
            throw new Error(data.error || 'embedded checkout unavailable');
          }
        }
        var Stripe = await loadStripeJs();
        // Exactly one embedded instance per page — destroy any prior one first,
        // including one mounted by the marketplace grid on this same page (a
        // different module with its own bookkeeping, so the handover is global).
        if (window.__hkEmbedTakeover) { try { window.__hkEmbedTakeover(); } catch (e) {} }
        destroyEmbed(shelf);
        // An embedded session does not redirect on its own, so finish the exact
        // handshake every hosted card uses. The real session id comes from the
        // event (else the one this page already holds) — never a template
        // placeholder. /plans owns the claim/cancel leg, so hand off there.
        var checkout = await Stripe(data.publishableKey).initEmbeddedCheckout({
          clientSecret: data.clientSecret,
          onComplete: function (event) {
            var sid = String((event && event.sessionId) || data.sessionId || '');
            var q = 'checkout=success&plan=' + encodeURIComponent(plan.id || '') +
              (sid ? '&session_id=' + encodeURIComponent(sid) : '');
            window.location.href = '/plans/?' + q;
          },
        });
        _checkout = checkout;
        _checkoutShelf = shelf;
        _checkoutBtn = fallbackBtn || null;
        _checkoutBtnClass = btnOriginalClass;
        // Back clicked while Stripe was booting: never mount into a detached shell.
        if (!shelf.isConnected) { try { checkout.destroy(); } catch (e) {} _checkout = null; _checkoutShelf = null; return true; }
        formEl.textContent = '';
        formEl.classList.add('hkpay-form-ready');
        checkout.mount(formEl);
        // Publish the single live instance so another grid on this page can take
        // it over instead of colliding with Stripe's one-instance rule.
        window.__hkEmbedTakeover = function () {
          try { checkout.destroy(); } catch (e) {}
          try { if (shelf.parentNode) shelf.remove(); } catch (e) {}
        };
        // While the form is mounted, the fallback reads as the secondary path.
        if (fallbackBtn) {
          fallbackBtn.classList.remove('bg-[#7c3aed]', 'hover:bg-[#6d28d9]', 'text-white');
          fallbackBtn.classList.add('border', 'border-[#7c3aed]/60', 'bg-transparent', 'text-[#c084fc]', 'hover:bg-[#7c3aed]/10');
        }
        return true;
      } catch (e) {
        // Fallback-first: with no embed the card behaves exactly like the others.
        if (shelf.closest && shelf.closest('.hk-flip-panel')) {
          // Inside the flip station: keep the buyer there with the hosted button.
          shelf.className = 'mt-2 w-full hkpay';
          shelf.innerHTML = '<div class="hkpay-fail">Secure payment could not load here. Use “Open secure checkout” below.</div>';
        } else if (shelf.parentNode) {
          shelf.remove();
        }
        if (fallbackBtn) fallbackBtn.textContent = 'Subscribe monthly';
        return false;
      }
    }

    function renderFallback() {
      grid.innerHTML = '';
      var box = el('div', 'rounded-2xl border border-[#1e1e2e] bg-[#111118] p-6 text-sm text-[#94a3b8] sm:col-span-2 lg:col-span-3');
      box.textContent = 'Live prices are temporarily unavailable. ';
      var a = el('a', 'text-[#a855f7] hover:underline');
      a.href = '/plans/'; a.textContent = 'See the full plan list →';
      box.appendChild(a);
      grid.appendChild(box);
    }

    fetch(API + '/api/stripe/plans', { headers: { accept: 'application/json' }, cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) {
        var plans = (j && j.plans) || [];
        var byId = {};
        plans.forEach(function (p) { byId[p.id] = p; });
        var picked = CURATED.map(function (id) { return byId[id]; }).filter(Boolean);
        if (!picked.length) { renderFallback(); return; }
        grid.innerHTML = '';
        picked.forEach(function (p) { grid.appendChild(card(p)); });
      })
      .catch(function () { renderFallback(); });
  })();
