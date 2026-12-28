# SEO layout contract — haksterai.com

Added 2026-12-28. Owner: *"always keep seo layout we fixed for easy navigation to users etc"*.

This is the checklist the standing rule in `AGENTS.md` ("SEO layout is kept") points at. It exists so the
layout fixed on 2026-12-27/28 survives every future edit instead of being re-invented or quietly trimmed
away for byte count.

The pattern is already live on `/miniforge/`, `/bots/`, `/vs-cursor-aider/`, `/mcp-servers/` and
`/tracker/`. Copy from those files; do not invent a new skeleton.

---

## 1. The page skeleton (server-rendered HTML)

Order matters — a crawler and a first-time visitor both read top to bottom.

1. **Breadcrumb nav**, first element inside `<main>`:
   ```astro
   <nav class="mb-6 flex items-center gap-2 text-xs text-[#64748b]">
     <a href="/" class="transition-colors hover:text-[#00ff41]">🏠 Home</a>
     <span>›</span>
     <span class="font-medium text-[#00ff41]">Current page</span>
   </nav>
   ```
   (`src/pages/vs-cursor-aider.astro:88`, `src/pages/mcp-servers.astro:142`, `src/pages/bots.astro:34`)

2. **Eyebrow** — short uppercase kicker naming the product or section
   (`text-xs uppercase tracking-[.22em]`).

3. **Exactly one `<h1>`** carrying the search intent in plain words. No second `h1` anywhere on the page,
   including in cards and FAQ.

4. **Lead paragraph** stating what the product is, who it is for, and what it costs.

5. **Primary CTA above the fold** — `/miniforge/app/` for the console pages, `/plans/` for pricing.

6. **One `<h2>` per section**, `<h3>` inside cards and FAQ items. Sections that a buyer or a scan expects:
   what you get → what is in it → what it costs → how to start in three steps → FAQ.

7. **FAQ as `<details>`/`<summary>`**, matching the `FAQPage` JSON-LD answer-for-answer.

8. **Closing CTA card** with the primary action repeated.

9. **Footer nav** (Layout) reaches the content pages; owner surfaces stay behind `data-owner-only`.

## 2. The head

- `<title>` — product name + intent, ~60 chars before the `| HaksterAI` suffix.
- `<meta name="description">` — **120–160 characters**. Shorter truncates thin, longer gets cut mid-sentence
  in results (`src/pages/miniforge.astro:35` documents the 187-char failure).
- `<link rel="canonical" href={absoluteUrl} />` — absolute, `https://haksterai.com/...`, with the trailing
  slash the route actually serves.
- OG: `og:title`, `og:description`, `og:url` at minimum; `og:image` when the page has one.
- **At most two** `<script type="application/ld+json">` blocks, each a single `@graph`:
  1. the site graph every page inherits from `src/layouts/Layout.astro` — `Organization` + `WebSite` +
     `SoftwareApplication`;
  2. **optionally** one page-scoped graph — `BreadcrumbList` + `Article` (or `Product`/`SoftwareApplication`)
     + `FAQPage` when the page shows a visible FAQ.
  The page graph never repeats a top-level `Organization` or `WebSite` node — referencing `Organization`
  as an `author`/`publisher` inside `Article` is fine. Three blocks, or two site graphs, fail
  `npm run seo:check`.
- **Nothing asserted that the site cannot back up.** No price, rating, review count or company
  registration that is not printed elsewhere on the site. Live prices come from the plans catalog.

## 3. The sitemap registry

`src/pages/sitemap.xml.ts` is the single list of indexable URLs. Rules:

- Public **and** indexable → an entry in `PAGES`, in the same change that makes the page public.
- `noindex`, an owner surface (`/admin`, `/dashboard`, `/hakterm`, `/terminal`, `/hack`), or the `/api`
  tree → never an entry. A sitemap URL carrying `noindex` is a Search Console error.
- `/miniforge/` is indexable because the URL now serves the landing; the app itself is `/miniforge/app/`
  and is not listed.

Current entries: `/`, `/plans/`, `/miniforge/`, `/bots/`, `/build-notes/`, `/marketplace/`, `/tracker/`,
`/vs-cursor-aider/`, `/mcp-servers/`.

## 4. Reachability

- Every public page is reachable in **two clicks** from `/` — header, footer nav, or an in-page link.
- A new content page adds its footer link in `src/layouts/Layout.astro` in the same change as the page.
- Owner-only links keep `data-admin-only` / `data-owner-only`; never promote one into public navigation.

## 5. The app mount

`/miniforge/` is two views of one URL:

- **landing** — server-rendered, always what a crawler reads (H1, copy, FAQ, links);
- **app** — the old full-screen mount, chosen client-side on `?app=1`, an SSO ticket, a bot deep link or a
  signed-in visitor.

Never put `noindex` back over the landing and never let the app view become the static HTML: that was the
2026-12-27 state, and it could not rank and failed every on-page check.

## 6. The PhantomIDE line

Part of the navigation, not decoration:

- header: `a part of PhantomIDE 👻` (`src/layouts/Layout.astro:267`);
- the page's own header on `/miniforge/` (`src/pages/miniforge.astro:373-378`);
- footer credit → `https://phantomide.com/` (`src/layouts/Layout.astro:480-487`);
- a real **"This page is a part of PhantomIDE"** section on a page that describes the stack, naming what
  the panel actually does (`src/pages/miniforge.astro:470`).

Do not delete these to make a layout look tidier.

## 7. Publish check (run it, then report the output)

`npm run seo:check` enforces everything above against `dist/` — it reads the page list from
`src/pages/sitemap.xml.ts` and fails on a missing/duplicate `h1`, canonical, JSON-LD, a bad description
length, a missing breadcrumb, a page not linked from `/`, or a sitemap entry that is not built. Run it
after every build; a green run is the machine-checkable half of this contract.

```bash
npm run build
npm run seo:check
grep -c '<h1' dist/<route>/index.html                    # exactly 1
grep -c 'rel="canonical"' dist/<route>/index.html        # 1
grep -c 'application/ld+json' dist/<route>/index.html    # 1
curl -sS --compressed --connect-timeout 5 --max-time 20 \
     -w '\n%{http_code}\n' https://haksterai.com/<route>/ | grep -F '<the page h1 text>'
curl -sS --compressed https://haksterai.com/sitemap.xml | grep -F '<route>/'
```

A 200 is not a pass on its own — an unknown path returns the SPA fallback with HTTP 200. The page's own
`h1` text must be in the body, and the response must carry the page's own `title`.

## 8. Do not

- Do not split the head into a partial that drops canonical/JSON-LD "for speed".
- Do not replace the breadcrumb with a bare back-link.
- Do not add a second `h1`, or style a `div` as the headline instead of using `h1`.
- Do not ship a page whose only copy is an iframe.
- Do not add analytics or third-party scripts to a page without checking the CSP (`lib/csp.js` on the
  CineVault stack, the Astro build's own headers here).

## 9. Tab and nav clicks (owner rule, 2026-12-28)

Owner: *"make sure all tabs are smooth clicks etc."* Every navigation affordance on the site —
header tabs, the collapsed mobile menu, the admin dropdown, footer links, and in-page tab strips —
has to answer a click instantly, and the tab you are already on has to say so.

- **Prefetch is on and must stay on.** `astro.config.mjs` sets
  `prefetch: { prefetchAll: true, defaultStrategy: 'hover' }`. Astro tags every internal link, so a
  hover or touch-intent warms the next page. Removing it makes every tab a cold request again.
- **`aria-current="page"` marks the current tab.** `Layout.astro` matches the current
  `location.pathname` (trailing slash and query ignored, same-origin only) and marks the matching
  header, mobile-menu, admin-menu and footer link. Do not "fix" a tab by hard-coding the attribute —
  it is path-derived and must stay that way.
- **The mobile menu closes on any link inside it, and on Escape.** Previously only
  `.mobile-nav-link` closed it, so admin-menu and HakTerm links left it open across a fast
  prefetched navigation.
- **Touch:** `touch-action: manipulation` and `-webkit-tap-highlight-color: transparent` on nav/tab
  controls (no 300ms tap delay), `:active` scale for press feedback, `:focus-visible` ring for
  keyboard, and 44px targets in the collapsed mobile menu.
- **Anchors:** `html { scroll-behavior: smooth; scroll-padding-top: 84px; }` so `/#pricing` and other
  in-page targets land below the fixed navbar; disabled under `prefers-reduced-motion`.
- **In-page tab strips** (`/labs` lab views, `/dashboard` Skills·Tools·Models) carry
  `role="tab"` / `role="tabpanel"` and flip `aria-selected` and `aria-hidden` on every switch. Add
  the same pair if another strip is introduced; do not add `tabindex="-1"` without arrow-key
  handling, or the other tabs become unreachable by keyboard.
