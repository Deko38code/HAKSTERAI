// @ts-check
import { defineConfig } from 'astro/config';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import tailwindcss from '@tailwindcss/vite';

// One build id per `astro build`, injected into every page. The layout used to
// call `new Date()` while rendering each page, which stamped every page with a
// slightly different id (milliseconds apart) — that made the "update ready"
// toast fire falsely after a deploy. Live testing on 2026-11-16 caught it:
// /plans/ loaded ...05:25:31.320Z while /api/version reported ...05:25:31.345Z
// from the same build.
//
// 2026-12-30: a module-level `new Date()` is still not enough, because Astro
// renders pages in more than one process and each process evaluates this config
// again. The 2026-12-29 build came out with two ids two milliseconds apart: 21
// pages (every /admin/* page, /dashboard, /build, /hack, /hakterm, /bots) on
// ...19.032Z, 9 pages on ...19.030Z. /api/version publishes the id baked into
// dist/index.html, so each page holding the other id read as "an update is
// available" for good, and the applet's auto-apply reloaded it in a loop — the
// admin dashboard never stopped "updating". The id is now fetched from a single
// source: HAKSTER_BUILD_ID from the build pipeline
// (scripts/build-update.cjs), or a marker file that a parallel worker of the
// same run reuses. The reuse window is 60 s — long enough to cover one build's
// workers, short enough that a later build always gets its own id.
const ID_MARKER = path.join(
  os.tmpdir(),
  'hakster-astro-build-id-' + crypto.createHash('sha1').update(process.cwd()).digest('hex').slice(0, 12),
);
const ID_REUSE_MS = 60 * 1000;
function oneBuildId() {
  const fromEnv = String(process.env.HAKSTER_BUILD_ID || '').trim();
  if (fromEnv) return fromEnv;
  const now = Date.now();
  try {
    const age = now - fs.statSync(ID_MARKER).mtimeMs;
    const prev = fs.readFileSync(ID_MARKER, 'utf8').trim();
    if (prev && age >= 0 && age < ID_REUSE_MS) return prev;
  } catch {}
  const id = new Date(now).toISOString();
  try { fs.writeFileSync(ID_MARKER, id); } catch {}
  return id;
}
const BUILD_ID = oneBuildId();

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
