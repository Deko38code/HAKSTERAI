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
- **One** `<script type="application/ld+json">` with a single `@graph`:
  `Organization` + `WebSite` (always), plus `SoftwareApplication` or `Article`, plus `BreadcrumbList`,
  plus `FAQPage` when the page shows a visible FAQ.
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

```bash
npm run build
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
