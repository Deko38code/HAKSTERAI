// @ts-check
import { defineConfig } from 'astro/config';

import tailwindcss from '@tailwindcss/vite';

// One build id per `astro build`, evaluated once here and injected into every
// page. The layout used to call `new Date()` while rendering each page, which
// stamped every page with a slightly different id (milliseconds apart) — that
// made the "update ready" toast fire falsely after a deploy. Live testing on
// 2026-11-16 caught it: /plans/ loaded ...05:25:31.320Z while /api/version
// reported ...05:25:31.345Z from the same build.
const BUILD_ID = new Date().toISOString();

// https://astro.build/config
export default defineConfig({
  // Canonical site origin. Every page derives its <link rel="canonical"> and
  // absolute og:image / twitter:image from this, so all three agree with the
  // URL Google actually indexes. Without it Astro.url is path-relative and a
  // canonical tag would have to repeat the hostname per page.
  site: 'https://haksterai.com',
  // Tab clicks (owner, 2026-12-28: "make sure all tabs are smooth clicks etc"):
  // every internal nav/tab link is prefetched on hover and on touch intent, so a
  // click renders the next page from cache instead of waiting on a cold request.
  // `prefetchAll` covers the header, mobile menu, footer and admin menus without
  // tagging each link; Astro skips external, mailto and same-page links itself.
  prefetch: {
    prefetchAll: true,
    defaultStrategy: 'hover',
  },
  vite: {
    plugins: [tailwindcss()],
    define: {
      __HAKSTER_BUILD_ID__: JSON.stringify(BUILD_ID),
    },
  },
});
