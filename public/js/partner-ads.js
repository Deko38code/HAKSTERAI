/* HaksterAI sponsored-ad card — extracted from src/components/PartnerAds.astro so the
   HTML stays small and the script is cached. Runs after parse (defer), same as the
   bundler-emitted module script it replaces. */
  const adsAside = document.querySelector('.network-ads');
  const collapseButton = adsAside?.querySelector('[data-ad-collapse]');
  const telegramWebApp = Boolean((/** @type {any} */ (window)).Telegram?.WebApp || /Telegram/i.test(navigator.userAgent));
  // Same query as the stylesheet: the card is hidden on phones, so a phone must
  // not fetch the external ad feed or spin rotation timers either. Telegram's
  // mini-app chip is a deliberate exception and stays live.
  const phoneAds = !telegramWebApp && window.matchMedia('(max-width:720px), (hover:none) and (pointer:coarse) and (max-width:1024px)').matches;
  const renderCollapsed = (collapsed) => {
    adsAside?.classList.toggle('is-collapsed', collapsed);
    collapseButton?.setAttribute('aria-expanded', String(!collapsed));
    collapseButton?.setAttribute('aria-label', collapsed ? 'Expand sponsored ad' : 'Minimize sponsored ad');
    if (collapseButton) collapseButton.textContent = collapsed ? '+' : '−';
  };
  if (telegramWebApp && adsAside) {
    adsAside.classList.add('telegram-miniapp');
    renderCollapsed(true);
  }

  const FEED_URL = 'https://rmt.haksterai.com/api/public/cards';
  const FALLBACK_AD = {
    id: 'network-fallback-junkalot', title: 'Junkalot · Pool Cleanup', kind: 'JUNKALOT',
    headline: 'Before & after: pool cleanup', support: 'A real completed job in Contra Costa County. See more Junkalot work.',
    image: '/ad-fallback-pool-cleanup.png',
    href: 'https://junkalot.co/portfolio', cta: 'SEE REAL JOBS'
  };
  const root = document.querySelector('[data-network-ad-card]');
  if (root) {
    const link = root.querySelector('[data-ad-link]');
    const image = root.querySelector('[data-ad-image]');
    const kind = root.querySelector('[data-ad-kind]');
    const title = root.querySelector('[data-ad-title]');
    const support = root.querySelector('[data-ad-support]');
    const domain = root.querySelector('[data-ad-domain]');
    const cta = root.querySelector('[data-ad-cta]');
    const dots = root.querySelector('[data-ad-dots]');
    const facebook = root.querySelector('[data-facebook]');
    const instagram = root.querySelector('[data-instagram]');
    let ads = [FALLBACK_AD];
    let index = 0;
    let rotationMs = 8000;

    // Show the card on arrival, then tuck it away — after 20 seconds, or as soon
    // as every ad has been shown once, whichever comes first. The hide always
    // lands on an ad boundary, so a sponsor is never cut off mid-display. Once it
    // is away it waits on its compact pill and opens again on a click; opening or
    // closing it by hand turns the auto-hide off for the rest of this page view.
    const AUTO_HIDE_MS = 20000;
    let autoHideTimer = 0;
    let autoHideOff = false;
    let hidePending = false;
    let hidden = false;
    let shown = 0;
    // Where an expanded card would cover the hero's sign-in row there is no
    // honest place for it, so it arrives as its pill and opens only when asked.
    const compactStart = !telegramWebApp
      && window.matchMedia('(min-width:721px) and (max-width:1479px)').matches;
    if (compactStart) { renderCollapsed(true); hidden = true; }
    const hideCard = () => {
      if (hidden || autoHideOff || !adsAside) return;
      hidden = true;
      hidePending = false;
      if (autoHideTimer) { clearTimeout(autoHideTimer); autoHideTimer = 0; }
      renderCollapsed(true);
    };
    const armAutoHide = () => {
      if (autoHideTimer || hidden || autoHideOff || telegramWebApp) return;
      autoHideTimer = window.setTimeout(() => {
        autoHideTimer = 0;
        // One ad (or a feed that never rotates): there is no boundary to wait for.
        if (ads.length <= 1) hideCard();
        else hidePending = true;
      }, AUTO_HIDE_MS);
    };
    collapseButton?.addEventListener('click', () => {
      autoHideOff = true;
      if (autoHideTimer) { clearTimeout(autoHideTimer); autoHideTimer = 0; }
      hidePending = false;
      const wasCollapsed = adsAside?.classList.contains('is-collapsed') || false;
      renderCollapsed(!wasCollapsed);
      if (wasCollapsed) {
        // Opening: spinner covers the card until this ad's artwork is ready, held
        // for a beat so the feedback is visible even when the image is cached.
        hidden = false;
        showSpinner();
        render(index, Date.now() + 320);
      } else {
        hidden = true;
      }
    });
    armAutoHide();

    let spinnerTimer = 0;
    const clearSpinner = () => {
      if (spinnerTimer) { clearTimeout(spinnerTimer); spinnerTimer = 0; }
      adsAside?.classList.remove('is-loading');
    };
    // Shown when the card is opened from its pill. A hard 4 s fallback guarantees
    // a slow or broken image can never leave the card spinning.
    const showSpinner = () => {
      adsAside?.classList.add('is-loading');
      if (spinnerTimer) clearTimeout(spinnerTimer);
      spinnerTimer = window.setTimeout(clearSpinner, 4000);
    };
    const safeUrl = (value) => {
      try {
        const parsed = new URL(value);
        return /^https?:$/.test(parsed.protocol) ? parsed.href : '';
      } catch { return ''; }
    };
    const render = (nextIndex, spinnerUntil = 0) => {
      if (!ads.length) return;
      const ad = ads[nextIndex % ads.length];
      // Only the render that owns the spinner may clear it, so a background
      // rotation preload can't wipe the overlay while the card is opening.
      const doneSpinner = () => {
        if (!spinnerUntil) return;
        const wait = Math.max(0, spinnerUntil - Date.now());
        if (wait) window.setTimeout(clearSpinner, wait);
        else clearSpinner();
      };
      const href = safeUrl(ad.href) || safeUrl(FALLBACK_AD.href);
      const imageUrl = ad.image === FALLBACK_AD.image ? FALLBACK_AD.image : safeUrl(ad.image) || FALLBACK_AD.image;
      const preloaded = new Image();
      preloaded.onload = () => {
        doneSpinner();
        index = nextIndex % ads.length;
        link.href = href;
        image.src = imageUrl;
        image.alt = ad.title || 'Sponsored campaign';
        kind.textContent = ad.kind || 'SPONSORED';
        title.textContent = ad.headline || ad.title || 'Explore';
        support.textContent = ad.support || '';
        try { domain.textContent = ad.host || new URL(href).hostname.replace(/^www\./i, ''); }
        catch { domain.textContent = ''; }
        cta.textContent = `${ad.cta || 'LEARN MORE'} →`;
        facebook.href = `https://www.facebook.com/sharer/sharer.php?u=${encodeURIComponent(href)}`;
        dots.replaceChildren(...ads.map((_, dotIndex) => {
          const dot = document.createElement('i');
          dot.className = `dot${dotIndex === index ? ' on' : ''}`;
          return dot;
        }));
        instagram.onclick = async () => {
          try {
            if (navigator.share) await navigator.share({ title: ad.title || 'Sponsored offer', text: ad.headline || '', url: href });
            else if (navigator.clipboard?.writeText) {
              await navigator.clipboard.writeText(href);
              instagram.textContent = 'Link copied';
              setTimeout(() => { instagram.textContent = '◎ Instagram'; }, 1800);
            }
          } catch {}
        };
      };
      preloaded.onerror = () => {
        doneSpinner();
        if (ad.id !== FALLBACK_AD.id) renderFallback();
      };
      preloaded.src = imageUrl;
    };
    const renderFallback = () => {
      ads = [FALLBACK_AD];
      render(0);
    };

    const loadAds = async () => {
      if (hidden) return;
      try {
        const response = await fetch(FEED_URL, { cache: 'no-store', mode: 'cors' });
        if (!response.ok) throw new Error(`Ad feed returned ${response.status}`);
        const feed = await response.json();
        const activeAds = (feed.templates || []).filter(ad => ad.status === 'active' && safeUrl(ad.href));
        if (activeAds.length) {
          ads = activeAds;
          shown = 0;
          rotationMs = Math.max(4000, Number(feed.rotation_seconds || 8) * 1000);
          render(0);
        }
      } catch (error) {
        console.warn('[sponsored-ads] live feed unavailable; showing the built-in ad', error);
      }
    };

    if (!phoneAds) {
      setInterval(() => {
        if (hidden) return;
        render((index + 1) % ads.length);
        shown += 1;
        if (hidePending) hideCard();
        // shown counts rotations; the arrival ad is the first of the set, so every
        // ad has had its turn once shown reaches length - 1.
        else if (shown >= ads.length - 1) hideCard();
      }, rotationMs);
      setInterval(loadAds, 30000);
      loadAds();
    }
  }
