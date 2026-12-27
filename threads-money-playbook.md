# Threads → Money: what's actually on that page, and the real mechanics

Source checked: `https://thevictorlima.com/threads/` (HTTP 200, 695 KB, 21 images, 0 sitemap).
Author: Victor Lima, IG `@digitalwealthmate`. Checkout: `stan.store/victorlima/p/threads8`.

## Verdict on the URL

It is a **sales page**, not the guide. There is no hidden payload — 185 KB is inline CSS,
~800 bytes of JS, and the rest is images. The text is 130 lines of marketing copy. The
"secrets" are named but not disclosed. Price: **$27** (reg. $47), plus 6 bonuses.

The bonus structure is the tell: bonus #6 is a **Skool community + Affiliate Lab at 70%**.
That means a large share of the money in this funnel is made by *other people selling the
course*, not by the course teaching them to sell their own thing. Worth knowing before buying.

## What the page actually discloses (the skeleton)

Six modules, in the order he says to do them:

1. **The Profile That Sells** — bio, pinned thread, one link. Visitor → follower → buyer.
2. **Viral Posts on Repeat** — 5 post types, hook anatomy, 15 hook formulas.
3. **The Reply Engine** — grow from zero via the "20-reply rule" in the right conversations.
4. **Story Selling & Sell Threads** — the 5-part story framework, sales from one post.
5. **DMs That Close** — warm replies → buyers, scripts, store + pricing behind the link.
6. **Your First 30 Days** — day-by-day plan, 30 Claude prompts, 100 ready-to-post threads.

Claimed proof points: one post 585K views, 130M cumulative, "107K views + 1K followers in
2 weeks", "$396 from 21 sales". Screenshots on the page are unverifiable. The niche he grew
in is faith / money / freedom — a high-emotion, high-share niche. That matters, see caveats.

## The real mechanics (what the named frameworks mean in practice)

### 1. Profile as a landing page
- Bio formula: **who you help + the result + a reason to click**. Not a job title.
- **One link only.** Link in posts suppresses reach on Threads — always link in bio.
- Pinned post = your best proof: a story post that ends with a result, not a sales pitch.

### 2. Hook engineering (the single biggest lever)
Only the first ~10 words are visible before "more". Formulas that carry most viral posts:
- Number + result + timeframe — "I made $2,400 in 30 days posting 3 times a day."
- Contrarian — "Posting more is why your Threads account is dead."
- Curiosity gap — "I almost deleted this account. Then one post changed everything."
- Direct callout — "If you're posting daily and getting 40 views, read this."
- Specific-loss — "I wasted 6 months on Threads doing this one thing wrong."

Rules: one idea per post, no hashtags, no external links, short line breaks, and the hook
must survive being read with zero context.

### 3. Post types that actually distribute
Story (lesson in it), list ("5 things I'd do differently"), contrarian take, proof
(numbers/screenshots), and open question. Story and contrarian do the heavy lifting; lists
get saved; proof converts.

### 4. The reply engine (how you grow from zero)
The 20-reply rule in practice: **20 substantive replies/day** on posts in your niche that are
**5–60 minutes old** (early replies get seen, late ones don't). A reply that adds a real
point, a number, or a counter-example — not "great post 🔥". This is the only reliable
cold-start mechanism on the platform. Budget ~20–30 min/day.

### 5. Story selling (5-part framework)
Hook → context (who you were) → struggle (the specific pain) → turning point (what changed)
→ lesson + soft CTA. **No link, no "buy now"** — the CTA is "comment X" or "DM me X", which
moves the sale into DMs where it converts.

### 6. DM close
Warm lead from a reply/comment → ask a qualifying question → mirror their problem back →
offer the thing → handle the one real objection → follow up once after 48h. Selling in DMs
beats selling in posts because there's no public "no".

### 7. The funnel
Post → profile → link in bio → store page (Stan/Gumroad/Beacons) → product. Email list is
the asset; a freebie behind the link captures it so a platform ban or algorithm shift
doesn't zero you out.

### 8. Cadence
3–5 posts/day, batched. His stated routine is <1 hour split morning/midday/evening. Batch
writes in blocks; the reply block is separate and non-negotiable.

## Honest caveats

- **Distribution is real.** Threads is currently one of the few places a zero-follower
  account can hit 100K+ views. That part of the pitch is true.
- **The niche is doing a lot of work.** Faith/money/freedom content shares far better than
  B2B or technical content. Transplant the method to a dry niche and expect a fraction of
  the numbers.
- **Views ≠ money.** His own conversion evidence is small-n ($396 / 21 sales). The 130M is
  cumulative across a long period, not a monthly rate.
- **The affiliate layer is the business model.** 70% commission on a $27 product = ~$19/sale.
  Many buyers earn by reselling the course. That's a real path but it's selling a
  make-money course, which has a short half-life and a reputation cost.
- **Nothing here is secret.** Every mechanic above is standard text-funnel practice. What
  you're buying for $27 is the packaging, the 15 hook formulas, the 100 pre-written posts,
  and the Claude prompts — i.e. execution speed, not information.
- If you want to test it cheaply: run modules 1–4 yourself for 30 days with the mechanics
  above before paying anyone. If replies + hooks don't move your numbers in 30 days, the
  paid version won't either.

## If the goal is your own money, not his

Your strongest asset is that you already ship real products (CineVault, haksterAi,
Junk-A-Lot). "I built X, here's what it cost me" story posts outperform generic advice
posts, and you have genuine proof screenshots. That's a better funnel than reselling a $27
course at 70%.

---

# The rebuild: `server/src/threadsEngine.js`

Modules 1–6 above are implemented as code in this repo, so the loop runs here instead of in
someone's Skool community. Nothing is resold and nothing is copied from the course — the
mechanics are public practice; the engine is ours.

## What it does

```
brief  →  30-day plan  →  approve  →  publish (real Threads API)  →  record metrics  →  hook report
                                                                                       ↓
                                                              next plan re-weights winners
```

- **Brief** — product, audience, pain points, and at least one real number or proof. Copy is
  built only from those fields. No proof and no number in the brief = planning refuses.
- **Plan** — 3 posts/day (1–5 configurable) × 30 days = 90 posts, cycled across the five post
  types so no day is one shape and no two posts read the same. Each post carries a local
  calendar date, its slot time, its type, and its text.
- **Approve → publish** — two gates. The post must be marked `approved`, *and* the caller must
  send `approved: true`. Publish goes through `socialPlatforms`' existing Threads adapter
  (`graph.threads.net`, container then publish) and records the platform's own post id.
- **Metrics** — views/likes/replies/follows/clicks per post, entered by hand. Every group in
  the report states its sample size; under 5 measured posts it is labelled `insufficient`.
- **Reply engine** — a dated 20-reply quota with search terms derived from the brief and the
  5–60 minute freshness window. Count it daily; the report shows the last 14 days.
- **DM flow** — the five steps (qualify → mirror → offer → objection → follow-up), written from
  the brief's own pain point and keyword.

## Rules the engine enforces (why it can be trusted)

- Never invents a result, a number, or a before/after.
- Never puts a link or a hashtag in post text — link lives in bio, both are rejected at build.
- Never posts without both gates, and never reports a post it did not make.
- A missing `THREADS_*` credential is reported as `configured:false` with the exact env names
  and **leaves the post approved**, so adding the key later publishes it instead of losing it.
- Never logs, returns, or stores a token.

## API (owner-gated, `requireOwner`)

| Route | What it does |
|---|---|
| `GET /api/threads/status` | configured?, counts, today's schedule, replies today |
| `POST /api/threads/brief/check` | dry-run: what the brief is missing |
| `POST /api/threads/brief` | save a validated brief |
| `GET /api/threads/brief` | read it back |
| `POST /api/threads/plan` | generate/replace the plan (`days`, `startDate`, `replacePending`, `adapt`) |
| `GET /api/threads/queue?status=&limit=` | the queue |
| `POST /api/threads/approve` | `{id, approved}` |
| `POST /api/threads/publish` | `{id, approved:true}` |
| `POST /api/threads/metrics` | `{id, views, likes, replies, follows, clicks}` |
| `GET /api/threads/report` | by type / by slot / by hook, with sample sizes |
| `GET|POST /api/threads/replies` | the 20-reply quota, dated |
| `GET /api/threads/scripts` | post types, hook counts, DM flow, reply plan |

State: `server/data/threads-engine.json`, ledger `server/data/threads-engine-log.jsonl`.
Probe: `node server/__smoke__/threads-engine-probe.mjs` (41 checks, offline).

## Using it on your own products

Your proof is real, which is the part a $27 course cannot give you: CineVault runs, haksterAi
runs, Junk-A-Lot has actual jobs. A brief built from measured numbers ("same-day pickup on 9 of
10 morning bookings") beats a generic advice post every time.

```bash
curl -sS -X POST localhost:3579/api/threads/brief \
  -H "x-api-key: $HAKSTER_KEY" -H 'content-type: application/json' \
  -d '{"product":"Junk-A-Lot","audience":"homeowners in Contra Costa County",
       "painPoints":["a garage nobody can walk through"],
       "numbers":[{"value":"9 of 10","label":"morning bookings picked up same day"}],
       "proofs":[{"claim":"same-day pickup on 9 of 10 morning bookings","change":"one truck held for same-day calls"}],
       "beliefs":["the cheapest quote is the one to take"],"dmKeyword":"estimate"}'
```

Then `plan` → `approve` → `publish`. Without `THREADS_ACCESS_TOKEN` + `THREADS_USER_ID` set,
publish refuses and names them; it does not pretend.

## Still needed before a real post goes out

1. `THREADS_ACCESS_TOKEN` + `THREADS_USER_ID` in `server/.env` (Threads API app, long-lived token).
2. A brief with real numbers — the engine will not write a single post without one.
3. 30 days of running the reply block. The plan is worthless unread; the reply block is the
   growth mechanism, and it is the part that costs time rather than money.
