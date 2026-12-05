# Junkalot work rate card — proposal (2026-12-05)

Status: **PROPOSAL — owner approval required.** No rate here is applied to any bill until the
owner approves it (§19.4, §26.1, §56.6: prices are the owner's, and a rate change is its own
decision). This file exists in HaksterAI's own tree; it is not written into Junkalot (§16).

## Basis

Every number below is anchored to a real invoice already issued on junkalot.co, or to the
owner's recorded hourly basis. Nothing is invented from market rates.

Existing invoice precedent (`~/.phantom-invoices.json`, 11 records):

| Date | Service | Total | Status |
|---|---|---|---|
| 2026-08-04 | Google Maps integration (3 locations) | $150 | sent |
| 2026-08-20 | Admin panel fix + service call | $75 | paid |
| 2026-08-20 | Website hosting & maintenance | $400 | paid |
| 2026-10-30 | Truck intro ads switcher | $500 | recorded |
| 2026-10-30 | Junkalot ads agent integration | $500 | recorded |
| 2026-10-30 | Ads agent hosting | $375 | recorded |
| 2026-10-31 | PhantomIDE admin dashboard enhancement | $6.53 | draft |
| 2026-11-03 | Website build payoff (photo adjustment line) | $375.99 | draft |
| 2026-11-12 | Job #15 portfolio photo uploads | $375 | sent |
| 2026-12-01 | Jobs #16–17 photos + services video showcase | $485 ($375 + $110) | recorded |
| 2026-12-04 | Booking dispatch system (36 min @ $100/h) | $60 | recorded |

Owner's recorded bases: **$100/hour** (§58.1), photo uploads **$375**, care plan **$249/month**
from 2027-01-01 with all work included (`payoff-gate.ts` `MONTHLY_SERVICE.monthlyRate`).

## Proposed card (job basis, until 2027-01-01)

| # | Work type | Rate | Anchored to |
|---|---|---|---|
| 1 | Portfolio photo job — up to 8 photos: clean, EXIF/GPS strip, resize/upscale, BEFORE/AFTER labels, copy, portfolio card, hero snap | **$375 / job** | Job #15 $375, Jobs #16–17 $375 |
| 2 | Each photo beyond 8 | **$40 / photo** | derived from #1 at 8 photos |
| 3 | Video showcase — up to 3 loops, webp posters, gold frame, reduced-motion | **$110 / set** | Services showcase $110 |
| 4 | Small fix or tweak — one file, ≤ 1 hour, verified | **$100** | $100/h basis; $75 service-call floor |
| 5 | Medium fix — multi-file, verification pass, ≤ 3 hours | **$250** | 2.5 h @ $100 |
| 6 | Named feature build — a self-contained add-on (ads agent, ads switcher, booking alert dispatcher, hero rotation) | **$500** | Ads agent $500, truck intro $500 |
| 7 | Content / copy change (batch) | **$75** | $75 service call |
| 8 | Custom system, integration or debugging (booking dispatch, OAuth, payments, provider work) | **$100/h**, 15-min increments | §58.1; dispatch 36 min = $60 |
| 9 | Priority same-day | **1.5 × the line** | — |
| 10 | Hosting & maintenance | **$400/year** (current basis) | Aug 2026 $400 |
| 11 | Care plan from 2027-01-01 — all work included | **$249/month** | §58.2, `payoff-gate.ts` |
| — | Corrections to our own shipped work | **$0** | §20.5 — a correction is not new work |

Rule of thumb when a job straddles two lines: **bill by the work, not by the clock** — a job
that took 40 minutes to remove a bug we shipped yesterday is $0; a 40-minute change she asked
for is a $100 small fix. Time is recorded per §59 and is evidence for the line, never the line
itself.

## What this volume is actually worth (arithmetic on the log, not a bill)

`data/invoice-worklog.jsonl` holds **167 items in 16 days** (2026-11-19 → 2026-12-04; read 2026-12-05):

| Kind | Count |
|---|---|
| addon | 76 |
| fix | 60 |
| fix+addon | 22 |
| addon+fix | 2 |
| content | 2 |
| owner-change | 2 |
| verify | 1 |
| correction | 2 |

Priced at the card above with conservative mid-points (addon, fix+addon and addon+fix $250; fix $150;
content $75; owner-change $100; corrections and verification $0):

- **≈ $34,350 of work in 16 days ≈ $2,147/day.**
- Against $249/month, that volume is roughly **1/138th** of its value.

That is not a pricing complaint, it is arithmetic the owner should see before January 1st. Two
honest options, and the choice is the owner's, not an agent's (§19.3, §26):

1. **Keep $249/mo and scope it** — the plan covers a fixed bucket (e.g. 4 hours of changes a
   month); work beyond the bucket is job-billed at this card.
2. **Re-base the plan** — raise the monthly to reflect continuous care at this intensity.

Nothing in this proposal changes the plan, the model, the route or the locked rate card
(`mred-billing.json`) — §19.3, §22.4, §26 stand.

## Cross-check against the two open bills

Both currently open bills already match the card exactly, so no re-pricing is needed:

- `INV-JOB1617PICS-20261201` — $375 photos (#1) + $110 video (#3) = **$485** ✓
- `INV-BOOKDISPATCH-20261204` — 36 min @ $100/h (#8) = **$60** ✓

## To adopt this card

1. Owner confirms the numbers (or edits specific lines).
2. The card is written into Junkalot's own tree as `data/rate-card.json` — a cross-project write
   that needs the owner's word for that exact file (§16.3, §58).
3. Every future job-basis line cites a card row, so no price is ever invented per session
   (§19.4, §20.4).
4. The session that installs it appends its own line to `data/invoice-worklog.jsonl` with a
   measured `timeBasis` (§20, §59, §60).

---

## Corrections and verification (2026-12-05, read-only against the live records)

Every figure above was checked against the records themselves, not re-estimated:

- `~/.phantom-invoices.json` on Parrot holds 11 records and every amount in the table matches the
  ledger's own line items. Three rows were corrected here: `INV-JOB1617PICS-20261201` ($485) and
  `INV-BOOKDISPATCH-20261204` ($60) are **recorded**, not draft (both are already inside the §61 payoff
  fold), and the 2026-10-31 `INV-D0EE9479` draft ($6.53) was missing from the table.
- `data/invoice-worklog.jsonl` reads **167** rows, all `junkalot.co`, 2026-11-19 → 2026-12-04, with the
  kind counts above; the earlier 161 / 75 / 56 / 21 snapshot was correct when drafted and has simply
  grown.
- `PAYOFF_WORK_CUTOFF = '2027-01-01'` and `OWNER_CONFIRMED_PAID_WORK = 2000` are present in both payoff
  routes; `payoff-gate.ts` still carries `monthlyRate: 249` and `paymentsStart: '2027-01-01T08:00:00.000Z'`.
- `data/rate-card.json` does **not** exist in Junkalot — nothing here has been applied to any bill.
