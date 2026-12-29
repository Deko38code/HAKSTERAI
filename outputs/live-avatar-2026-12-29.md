# HaksterAI agent avatar — owner's Muse avatar frames (2026-12-29)

Requested: "i want my same advatar its dope goes to my haksterai" — the owner's existing Muse avatar
(15 frames in `/home/ghost/muse-browser/avatar/frames/`) now drives HaksterAI's agent avatar, in place of
the still logo.

## What changed

- `public/hakster-avatar/frames/frame-01.webp` … `frame-15.webp` (476 KB total, 256×256, transparent
  corners) — the exact frames copied byte-for-byte from the Muse browser build.
- `src/pages/build.astro` — the three existing `<img>` agent avatars (76 px chat, footer chip, mobile bar)
  keep their layout and gain `data-live-avatar`; a small inline script preloads the frames and swaps them
  on a per-state tick (`idle` 240 ms, `listening` 130, `typing` 90, `working` 90, `speaking` 150),
  pauses when the tab is hidden, and falls back to the existing still logo for `prefers-reduced-motion`
  or before frame 1 has loaded.

## Verification (measured)

- Build: `npm run build` clean; `dist/hakster-avatar/frames/` holds all 15 frames and `dist/build/index.html`
  carries the frame path + animation script.
- Live asset: `https://haksterai.com/hakster-avatar/frames/frame-01.webp` → **200 `image/webp` 31190 B**.
- Live page: `https://haksterai.com/build/` (after its 301 to the trailing slash) serves the script and
  **3** `img[data-live-avatar]` elements.
- Render proof (local, real frames at real sizes 76/48/34 px): all six sampled frames report
  `naturalWidth 256` and `complete: true`; circle-crop audit — corner alpha 0 on frames 01/05/09/13,
  art stays inside the inscribed circle (≤ ~0.3 % of sampled pixels in the outer ring), so the round
  crop does not cut the character.
- Commit **2c50a20** pushed, `git status --porcelain` clean afterwards.
- Built-script runtime proof (2026-12-29 12:21Z): the exact `<script>` from `dist/build/index.html` served with the
  real frames and three `img[data-live-avatar]` swapped all three from `/haksterai-logo.png` to
  `/hakster-avatar/frames/frame-06.webp` (naturalWidth 256), recorded `data-still-src`, and kept advancing
  frame-03 → frame-06 → frame-09, including while a `[data-hakster-agent data-state="working"]` element was
  present — so the per-state tick is driven by the page's own `haksterAgent()` state, not a decorative loop.

## Open item

`/build/` is behind Google sign-in, so a screenshot of the **live** page needs the owner's own session.
Everything the door serves (markup, script, frames) was verified over HTTPS; the rendered pixels were
verified locally against the same frames.

## Time

**18 minutes**, basis: first frame copied 20:48:11 → final verification reading 21:05:53 local (+0845).
