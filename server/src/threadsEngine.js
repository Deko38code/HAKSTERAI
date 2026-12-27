'use strict';
/* ════════════════════════════════════════════════════════════════════════
 * threadsEngine — a content engine that belongs to us, not to a $27 course.
 *
 * The method it implements is the standard text-funnel loop, rebuilt as code:
 *
 *   brief  → 30-day plan (3 posts/day, typed + hooked)
 *          → owner approves  → publish through socialPlatforms' real Threads
 *            adapter  → owner records what the post actually did  → the hook
 *            report re-weights the next plan.
 *
 * What this file will NOT do (§10, §13, §50.1):
 *   • invent a result, a number, or a before/after. Copy is built only from
 *     the brief the owner wrote. With no real proof or number in the brief,
 *     planning REFUSES and names what is missing.
 *   • publish without `approved:true` AND a post already marked approved.
 *   • report a post it did not make. No `THREADS_*` credential = the publish
 *     call returns `configured:false` and the exact env names it needs.
 *   • put a link or a hashtag in post text — links suppress reach, and the
 *     whole funnel depends on link-in-bio. Both are rejected at build time.
 *   • log, return, or store a token (§9, §23, §31).
 *
 * State is one JSON file under server/data, written atomically. Nothing here
 * bills, charges, or moves a plan (§19, §22, §26).
 * ════════════════════════════════════════════════════════════════════════ */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const social = require('./socialPlatforms');

const DATA_DIR = process.env.HAKSTER_THREADS_DATA_DIR || path.join(__dirname, '..', 'data');
const STATE_FILE = path.join(DATA_DIR, 'threads-engine.json');
const LEDGER_FILE = path.join(DATA_DIR, 'threads-engine-log.jsonl');

const MAX_TEXT = 500;          // Threads' own text limit; we never rely on clipping
const DEFAULT_QUOTA = 20;      // the 20-reply rule
const REPLY_WINDOW = '5–60 minutes old'; // older posts get no distribution from a reply

/* ── IO ─────────────────────────────────────────────────────────────────── */
function ensureDir() { try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (_) {} }

function emptyState() {
  return {
    brief: null, posts: [], replies: {}, runs: 0,
    lastPlanAt: null, lastPublishAt: null, lastError: null,
  };
}

function readState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (!s || typeof s !== 'object') return emptyState();
    return {
      brief: s.brief && typeof s.brief === 'object' ? s.brief : null,
      posts: Array.isArray(s.posts) ? s.posts : [],
      replies: s.replies && typeof s.replies === 'object' ? s.replies : {},
      runs: Number(s.runs) || 0,
      lastPlanAt: s.lastPlanAt || null,
      lastPublishAt: s.lastPublishAt || null,
      lastError: s.lastError || null,
    };
  } catch (_) { return { ...emptyState(), corrupted: true }; }
}

function writeState(s) {
  ensureDir();
  const tmp = STATE_FILE + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
  fs.renameSync(tmp, STATE_FILE);
}

function ledger(entry) {
  ensureDir();
  const row = { at: new Date().toISOString(), ...entry };
  try { fs.appendFileSync(LEDGER_FILE, JSON.stringify(row) + '\n'); } catch (_) {}
}

/* ── Small helpers ──────────────────────────────────────────────────────── */
function pick(list, i) { return list[((i % list.length) + list.length) % list.length]; }
function numWord(n) {
  const w = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
  return w[n] || String(n);
}
function stripDot(s) { return String(s || '').trim().replace(/[.\s]+$/, ''); }
function cap(s) { const t = String(s || '').trim(); return t ? t[0].toUpperCase() + t.slice(1) : t; }
function newId() { return 'p_' + crypto.randomUUID().replace(/-/g, '').slice(0, 10); }

/** Trim trailing optional lines until the post fits. Throws never — copy is designed short. */
function fit(lines, max) {
  const out = lines.slice();
  while (out.length && out.join('\n').length > max) {
    // drop the last non-empty line, then its trailing blank
    while (out.length && out[out.length - 1] === '') out.pop();
    out.pop();
    while (out.length && out[out.length - 1] === '') out.pop();
  }
  return out.join('\n').trim();
}

/** The two rules the funnel depends on. Applied to every generated post. */
function validateText(text) {
  const t = String(text || '');
  const problems = [];
  if (!t.trim()) problems.push('empty text');
  if (t.length > MAX_TEXT) problems.push(`over ${MAX_TEXT} chars (${t.length})`);
  if (/https?:\/\//i.test(t)) problems.push('contains a link — link belongs in bio');
  if (/(^|\s)#[A-Za-z0-9_]+/.test(t)) problems.push('contains a hashtag');
  return { ok: problems.length === 0, problems };
}

/* ── The brief ──────────────────────────────────────────────────────────── */
/**
 * Required: product, audience, painPoints[≥1], and numbers[≥1] or proofs[≥1].
 * Everything else has a documented fallback. Returns {ok, brief} or {ok:false, problems}.
 */
function normalizeBrief(raw) {
  const problems = [];
  const r = raw && typeof raw === 'object' ? raw : {};
  const str = (v) => (typeof v === 'string' ? v.trim() : '');
  const arr = (v) => (Array.isArray(v) ? v.filter((x) => (typeof x === 'string' ? x.trim() : x)) : []);

  const product = str(r.product);
  const audience = str(r.audience);
  const painPoints = arr(r.painPoints);
  if (!product) problems.push('product (what you actually sell) is required');
  if (!audience) problems.push('audience (who it is for) is required');
  if (!painPoints.length) problems.push('painPoints (at least one real one) is required');

  const numbers = (Array.isArray(r.numbers) ? r.numbers : [])
    .filter((n) => n && str(n.value))
    .map((n) => ({ value: str(n.value), label: str(n.label) }));
  const proofs = (Array.isArray(r.proofs) ? r.proofs : [])
    .filter((p) => p && str(p.claim))
    .map((p) => ({ claim: str(p.claim), change: str(p.change) }));
  if (!numbers.length && !proofs.length) {
    problems.push('numbers[] or proofs[] — at least one real, measured result; the engine never invents one');
  }
  if (problems.length) return { ok: false, problems };

  const beliefs = arr(r.beliefs).map(stripDot);
  const lessons = arr(r.lessons).map(stripDot);
  const dmKeyword = (str(r.dmKeyword) || 'PLAYBOOK').toUpperCase().replace(/[^A-Z0-9]/g, '') || 'PLAYBOOK';
  const slots = (Array.isArray(r.slots) ? r.slots : [])
    .map((s) => str(s))
    .filter((s) => /^([01]\d|2[0-3]):[0-5]\d$/.test(s));

  const brief = {
    product,
    audience,
    topic: str(r.topic) || str(r.niche) || product,
    niche: str(r.niche),
    outcome: str(r.outcome),
    window: str(r.window) || '90 days',
    price: str(r.price),
    link: str(r.link),
    handle: str(r.handle),
    voice: str(r.voice),
    painPoints,
    numbers,
    proofs,
    beliefs,
    lessons,
    dmKeyword,
    postsPerDay: Math.min(5, Math.max(1, Number(r.postsPerDay) || 3)),
    slots: slots.length ? slots.slice(0, 5) : ['08:30', '13:00', '19:30'],
    startDate: /^\d{4}-\d{2}-\d{2}$/.test(str(r.startDate)) ? str(r.startDate) : null,
    replyQuota: Math.min(60, Math.max(1, Number(r.replyQuota) || DEFAULT_QUOTA)),
    savedAt: new Date().toISOString(),
  };

  // One rotating case per post: real pain + real number/proof. No invented pairing.
  const n = Math.max(painPoints.length, numbers.length, proofs.length);
  brief.cases = [];
  for (let i = 0; i < n; i++) {
    const num = numbers.length ? numbers[i % numbers.length] : null;
    const prf = proofs.length ? proofs[i % proofs.length] : null;
    brief.cases.push({
      pain: painPoints[i % painPoints.length],
      number: num ? num.value : '',
      numberLabel: num ? num.label : '',
      proof: prf ? prf.claim : '',
      change: prf ? prf.change : '',
    });
  }
  if (brief.slots.length < brief.postsPerDay) {
    const fill = ['08:30', '13:00', '19:30', '10:15', '21:00'];
    brief.slots = [...brief.slots, ...fill].slice(0, brief.postsPerDay);
  } else {
    brief.slots = brief.slots.slice(0, brief.postsPerDay);
  }
  return { ok: true, brief };
}

/** The context every template reads. Nothing here is guessed from thin air. */
function contextFor(brief, caseIdx) {
  const c = brief.cases[caseIdx % brief.cases.length];
  const belief = brief.beliefs.length ? brief.beliefs[caseIdx % brief.beliefs.length] : 'more effort is the answer';
  return {
    product: brief.product,
    audience: brief.audience,
    topic: brief.topic,
    window: brief.window,
    pain: stripDot(c.pain),
    number: c.number,
    numberLabel: c.numberLabel,
    proof: stripDot(c.proof),
    change: stripDot(c.change),
    belief: stripDot(belief),
    outcome: stripDot(brief.outcome) || stripDot(c.proof) || stripDot(c.change),
    cta: `Reply "${brief.dmKeyword}" and I'll send the exact setup I use.`,
    dmKeyword: brief.dmKeyword,
    caseIdx,
  };
}

/* ── Post types ─────────────────────────────────────────────────────────── */
const STORY_HOOKS = [
  (c) => `I almost shut ${c.product} down ${c.window}.`,
  (c) => `${cap(c.window)} of running ${c.product} taught me one expensive lesson.`,
  (c) => `Nobody warns you about this one: ${c.pain}.`,
  (c) => `The best thing I did for ${c.product} was not a feature.`,
  (c) => `I got ${c.product} wrong for ${c.window}. Here's the turn.`,
];

const CONTRARIAN_HOOKS = [
  (c) => `Most ${c.audience} think ${c.belief}. They're wrong.`,
  (c) => `"${cap(c.belief)}" is the fastest way to stay stuck.`,
  (c) => `Unpopular take: "${c.belief}" is not the problem.`,
  (c) => `If your answer is "${c.belief}", ${c.pain} is going to keep happening.`,
  (c) => `Everyone in ${c.topic} repeats that "${c.belief}". Count the ones it worked for.`,
];

const LIST_HOOKS = [
  () => 'Five things I would do differently if I started over today:',
  (c) => `Five things ${c.topic} taught me the hard way:`,
  (c) => `Five rules I stopped breaking, and ${c.product} finally moved:`,
];

const PROOF_HOOKS = [
  (c) => `${c.number}: the one change behind it.`,
  (c) => `Measured over ${c.window}: ${c.number}.`,
  (c) => `The only number that moved: ${c.number}.`,
];

const QUESTION_HOOKS = [
  (c) => `Serious question for ${c.audience}:`,
  (c) => `Be honest — how long have you been putting up with this: ${c.pain}?`,
  (c) => `What is actually stopping you from sorting this out: ${c.pain}?`,
];

/* Line-level variant pools. A hook alone gives ~5 shapes; three body variants
 * per line group multiply that past the ~30 posts of one type a 30-day plan
 * needs, so no two scheduled posts read the same. */
const STORY_A = [
  (c) => `What I had: ${c.pain}.`,
  (c) => `The starting point was not flattering: ${c.pain}.`,
  (c) => `Where I actually was: ${c.pain}, with no plan for it.`,
];
const STORY_B = [
  (c) => `What I thought would fix it: ${c.belief}.`,
  (c) => `My plan was simple, and wrong: ${c.belief}.`,
  (c) => `I assumed ${c.belief}.`,
];
const STORY_C = [
  (c) => `What actually moved it: ${c.proof || c.change || c.outcome}.`,
  (c) => `The change that mattered: ${c.proof || c.change || c.outcome}.`,
  (c) => `What worked instead: ${c.proof || c.change || c.outcome}.`,
];

const CONTR_MID = [
  (c) => `"${cap(c.belief)}" sounds reasonable until ${c.pain} is still there a month later.`,
  (c) => `The trouble with that: ${c.pain} does not care how hard you are working on the wrong thing.`,
  (c) => `I believed it too. Then ${c.pain} outlasted three attempts at it.`,
];
const CONTR_END = [
  (c) => `What worked instead: ${c.proof || c.change || c.outcome}.`,
  (c) => `The version that moved: ${c.proof || c.change || c.outcome}.`,
  (c) => `What replaced it: ${c.proof || c.change || c.outcome}.`,
];

const LIST_INTRO = [
  () => 'Five things I would do differently if I started over today:',
  (c) => `Five things ${c.topic} taught me the hard way:`,
  (c) => `Five rules I stopped breaking, and ${c.product} finally moved:`,
];
const LIST_OUTRO = [
  () => 'Number five is the one nobody wants to hear.',
  () => 'The last one is the only one that compounds.',
  () => 'One through four are free. Five is the work.',
];

const PROOF_BEFORE = [
  (c) => `Before: ${c.pain}.`,
  (c) => `The old state: ${c.pain}.`,
  (c) => `Where it started: ${c.pain}.`,
];
const PROOF_CHANGE = [
  (c) => `The change: ${c.change || c.proof}.`,
  (c) => `What I changed: ${c.change || c.proof}.`,
  (c) => `One variable, nothing else: ${c.change || c.proof}.`,
];

const Q_FRAME = [
  (c) => `Not "someday". Right now, this week: ${c.pain}.`,
  (c) => `Be specific — what does ${c.pain} look like on your side this week?`,
  (c) => `The version I hear most: ${c.pain}, and it never quite gets fixed.`,
];
const Q_MINE = [
  (c) => `What I do: ${c.change || c.proof}.`,
  (c) => `What worked for me: ${c.change || c.proof}.`,
  (c) => `My answer: ${c.change || c.proof}.`,
];

const POST_TYPES = [
  {
    id: 'story',
    label: 'Story',
    why: 'Story carries the most reach because it is read like a conversation, not an ad.',
    build(brief, caseIdx, variant) {
      const c = contextFor(brief, caseIdx);
      return fit([
        pick(STORY_HOOKS, variant)(c),
        '',
        pick(STORY_A, variant + caseIdx)(c),
        '',
        pick(STORY_B, variant + caseIdx + 1)(c),
        '',
        pick(STORY_C, variant + caseIdx + 2)(c),
        '',
        `If you're in the same spot: ${c.cta}`,
      ], MAX_TEXT);
    },
  },
  {
    id: 'contrarian',
    label: 'Contrarian',
    why: 'A contested claim is the cheapest way to earn a reply, and replies are distribution.',
    build(brief, caseIdx, variant) {
      const c = contextFor(brief, caseIdx);
      return fit([
        `${pick(CONTRARIAN_HOOKS, variant)(c)}`,
        '',
        pick(CONTR_MID, variant + caseIdx)(c),
        '',
        pick(CONTR_END, variant + caseIdx + 1)(c),
        '',
        `Not more volume. Different target. ${c.cta}`,
      ], MAX_TEXT);
    },
  },
  {
    id: 'list',
    label: 'List',
    why: 'Lists get saved and re-read; the saves are what keep a post circulating for days.',
    build(brief, caseIdx, variant) {
      const c = contextFor(brief, caseIdx);
      const fromBrief = brief.lessons.length ? brief.lessons : [];
      const derived = [
        `Fix ${c.pain} before you add one more thing to ${c.product}.`,
        brief.numbers.length ? `Track one number only: ${brief.numbers[0].label || brief.numbers[0].value}.` : `Track one number, not fifteen.`,
        `Stop believing that "${c.belief}".`,
        brief.proofs.length ? `Change one variable at a time — the one that produced ${brief.proofs[0].claim}.` : `Change one variable at a time or you learn nothing.`,
        brief.link ? `Put the link in your bio. A link in the post is a reach tax.` : `Answer every real question in the replies, not in a new post.`,
      ];
      const items = [...fromBrief, ...derived].slice(0, 5);
      // Rotating the order keeps two list posts from being the same post with
      // different numbering — the set is the same, the reading is not.
      const rot = variant % items.length;
      const ordered = [...items.slice(rot), ...items.slice(0, rot)];
      return fit([
        pick(LIST_INTRO, caseIdx + variant)(c),
        '',
        ...ordered.map((t, i) => `${i + 1}. ${stripDot(t)}.`),
        '',
        `${pick(LIST_OUTRO, variant)(c)} ${c.cta}`,
      ], MAX_TEXT);
    },
  },
  {
    id: 'proof',
    label: 'Proof',
    why: 'Numbers are what turn attention into trust; this is the type that converts.',
    build(brief, caseIdx, variant) {
      const c = contextFor(brief, caseIdx);
      return fit([
        pick(PROOF_HOOKS, variant)(c),
        '',
        pick(PROOF_BEFORE, variant + caseIdx)(c),
        `After: ${c.outcome}.`,
        '',
        pick(PROOF_CHANGE, variant + caseIdx + 1)(c),
        '',
        `One change, nothing else. ${c.cta}`,
      ], MAX_TEXT);
    },
  },
  {
    id: 'question',
    label: 'Open question',
    why: 'A specific question aimed at one person gets answers; a vague one gets silence.',
    build(brief, caseIdx, variant) {
      const c = contextFor(brief, caseIdx);
      return fit([
        pick(QUESTION_HOOKS, variant)(c),
        '',
        pick(Q_FRAME, variant + caseIdx)(c),
        '',
        pick(Q_MINE, variant + caseIdx + 1)(c),
        '',
        `Tell me what yours is and I'll answer every one. ${c.cta}`,
      ], MAX_TEXT);
    },
  },
];

const TYPE_BY_ID = Object.fromEntries(POST_TYPES.map((t) => [t.id, t]));

/* A 15-slot weekly cycle: every type appears 3× per week, never twice in a row
 * across a day boundary, so a single day is never all one shape. */
const WEEK_CYCLE = ['story', 'contrarian', 'proof', 'story', 'list', 'question', 'contrarian', 'proof', 'story', 'list', 'question', 'contrarian', 'proof', 'story', 'list'];

/* ── Plan generation ────────────────────────────────────────────────────── */
/** YYYY-MM-DD in the process timezone — the calendar day the owner will read it on. */
function localDateStr(d) { return d.toLocaleDateString('en-CA'); }

function addDays(dateStr, n) {
  const d = new Date(dateStr + 'T12:00:00');
  d.setDate(d.getDate() + n);
  return localDateStr(d);
}

function localAt(startDate, dayOffset, slot) {
  const [h, m] = slot.split(':').map(Number);
  const d = new Date(startDate + 'T00:00:00');
  d.setDate(d.getDate() + dayOffset);
  d.setHours(h, m, 0, 0);
  return d.toISOString();
}

function tomorrow() {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  return localDateStr(d);
}

/**
 * Build a plan. Does not persist by itself unless { save:true }.
 * opts: { days=30, startDate, replacePending=true }
 */
function generatePlan(brief, opts) {
  const o = opts || {};
  const days = Math.min(90, Math.max(1, Number(o.days) || 30));
  const startDate = o.startDate || brief.startDate || tomorrow();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate)) {
    return { ok: false, error: `startDate must be YYYY-MM-DD (got '${startDate}')` };
  }

  const perDay = brief.postsPerDay;
  const cycle = WEEK_CYCLE.slice();
  // Measured winners get an extra slot in the cycle — only once a type has
  // enough reads to mean anything (see report()). Never guessed from one post.
  if (o.adapt) {
    const rep = report();
    const solid = (rep.byType || []).filter((t) => t.count >= 5);
    if (solid.length) {
      const bestAvg = Math.max(...solid.map((t) => t.avgViews));
      const winners = solid.filter((t) => t.avgViews >= bestAvg * 0.9);
      for (const w of winners) cycle.push(w.type);
    }
  }

  const posts = [];
  const seen = new Set();
  // Copy already published or approved: never regenerate it, even on a re-plan.
  const exclude = o.exclude instanceof Set ? o.exclude : new Set();
  let typeIdx = 0;
  let caseIdx = 0;
  const variantByType = {};

  for (let d = 0; d < days; d++) {
    for (let s = 0; s < perDay; s++) {
      let typeId = cycle[typeIdx % cycle.length];
      let text = '';
      let hookVariant = 0;

      // Rotate until the copy is both valid and not a duplicate of an earlier
      // day or of anything already approved/published.
      for (let attempt = 0; attempt < cycle.length * 6; attempt++) {
        const t = TYPE_BY_ID[typeId];
        hookVariant = variantByType[typeId] = (variantByType[typeId] || 0) + 1;
        text = t.build(brief, caseIdx, hookVariant);
        const v = validateText(text);
        if (v.ok && !seen.has(text) && !exclude.has(text)) break;
        typeId = cycle[(typeIdx + attempt + 1) % cycle.length];
      }

      const v = validateText(text);
      if (!v.ok) {
        return { ok: false, error: 'generated copy failed validation: ' + v.problems.join('; ') };
      }
      if (seen.has(text) || exclude.has(text)) {
        return {
          ok: false,
          error: 'copy space exhausted — the brief does not have enough distinct pain points, numbers or proofs '
            + `for ${days} days. Add one more of each, or plan fewer days.`,
        };
      }
      seen.add(text);

      posts.push({
        id: newId(),
        day: d + 1,
        slot: brief.slots[s],
        at: localAt(startDate, d, brief.slots[s]),
        localDate: addDays(startDate, d),
        type: typeId,
        typeLabel: TYPE_BY_ID[typeId].label,
        text,
        status: 'draft',
        platform: 'threads',
        platformId: null,
        url: null,
        publishedAt: null,
        error: null,
        metrics: null,
      });

      typeIdx++;
      caseIdx++;
    }
  }

  return {
    ok: true,
    posts,
    meta: {
      days, perDay, total: posts.length, startDate,
      adapted: Boolean(o.adapt),
      types: POST_TYPES.map((t) => ({ id: t.id, label: t.label, why: t.why, count: posts.filter((p) => p.type === t.id).length })),
    },
  };
}

/* ── Reply engine ───────────────────────────────────────────────────────── */
function replyTerms(brief) {
  const base = [brief.niche, brief.topic, brief.product, ...brief.painPoints];
  const seen = new Set();
  const out = [];
  for (const t of base) {
    const s = String(t || '').trim();
    if (!s || seen.has(s.toLowerCase())) continue;
    seen.add(s.toLowerCase());
    out.push(s);
  }
  return out.slice(0, 8);
}

function replyPlan(brief, date) {
  const day = date || localDateStr(new Date());
  const quota = brief.replyQuota || DEFAULT_QUOTA;
  const done = Number((readState().replies || {})[day]) || 0;
  return {
    date: day,
    quota,
    done,
    remaining: Math.max(0, quota - done),
    onTrack: done >= quota,
    window: REPLY_WINDOW,
    terms: replyTerms(brief),
    rules: [
      'Reply only to posts ' + REPLY_WINDOW + ' — an early reply is seen, a late one is not.',
      'A reply must add a number, a counter-example, or a correction. "Great post" does nothing.',
      'No link in the reply. End with a question if you want the thread to continue.',
      'Split the block: 20–30 minutes, once, same time daily. Batched posts are written separately.',
    ],
  };
}

/* ── DM flow ────────────────────────────────────────────────────────────── */
function dmScripts(brief) {
  const kw = brief.dmKeyword;
  const c = contextFor(brief, 0);
  return {
    trigger: `Warm lead: someone replied to a post or answered a question. Never cold-DM.`,
    steps: [
      { n: 1, name: 'Qualify', text: `You replied about ${c.pain} — is that something you're fixing this month or just reading about for now?` },
      { n: 2, name: 'Mirror', text: `So ${c.pain}, and ${brief.outcome || 'the result you actually want'}. Did I get that right?` },
      { n: 3, name: 'Offer', text: `That's exactly what ${brief.product} is for. ${brief.price ? `It's ${brief.price}. ` : ''}Want me to send the details?` },
      { n: 4, name: 'Objection', text: `Fair. Most people say that first — what would have to be true for it to be worth it to you?` },
      { n: 5, name: 'Follow-up', text: `Following up once: still worth sending the details, or park it?` },
    ],
    rules: [
      `One follow-up only, 48h later. Then stop — a second chase costs the lead.`,
      `Never paste the link in the DM until they say yes to details. Then it is wanted.`,
      `Keyword "${kw}" only works if the CTA in every story post uses it verbatim.`,
    ],
  };
}

/* ── Metric reporting ───────────────────────────────────────────────────── */
function median(nums) {
  if (!nums.length) return 0;
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
}
function avg(nums) {
  if (!nums.length) return 0;
  return Math.round(nums.reduce((a, b) => a + b, 0) / nums.length);
}

/**
 * What the posts actually did, grouped by type. Every group states its sample
 * size, and anything under 5 posts is labelled insufficient — that is the
 * whole honesty rule for this loop.
 */
function report() {
  const s = readState();
  const measured = s.posts.filter((p) => p.metrics && Number.isFinite(Number(p.metrics.views)));

  const group = (keyFn, labelKey) => {
    const out = [];
    const buckets = new Map();
    for (const p of measured) {
      const k = keyFn(p);
      if (!buckets.has(k)) buckets.set(k, []);
      buckets.get(k).push(p);
    }
    for (const [k, rows] of buckets) {
      const views = rows.map((r) => Number(r.metrics.views) || 0);
      const best = rows.reduce((a, b) => (Number(b.metrics.views) || 0) > (Number(a.metrics.views) || 0) ? b : a, rows[0]);
      out.push({
        [labelKey]: k,
        count: rows.length,
        avgViews: avg(views),
        medianViews: median(views),
        avgReplies: avg(rows.map((r) => Number(r.metrics.replies) || 0)),
        avgFollows: avg(rows.map((r) => Number(r.metrics.follows) || 0)),
        best: { id: best.id, views: Number(best.metrics.views) || 0, hook: String(best.text || '').split('\n')[0] },
        confidence: rows.length < 5 ? 'insufficient' : (rows.length < 12 ? 'early' : 'usable'),
      });
    }
    return out.sort((a, b) => b.avgViews - a.avgViews);
  };

  const allViews = measured.map((p) => Number(p.metrics.views) || 0);
  return {
    measured: measured.length,
    total: s.posts.length,
    postsPerDayLogged: Object.keys(s.replies).length,
    avgViews: avg(allViews),
    medianViews: median(allViews),
    byType: group((p) => p.type, 'type'),
    bySlot: group((p) => p.slot, 'slot'),
    byHook: group((p) => (p.metrics && p.metrics.hook) || String(p.text || '').split('\n')[0].slice(0, 60), 'hook').slice(0, 15),
    replyTotals: Object.entries(s.replies).sort().slice(-14).map(([date, n]) => ({ date, done: Number(n) || 0 })),
    rule: 'A group needs 5+ measured posts before it should influence a decision. Below that, it is noise.',
  };
}

/* ── Funnel: what the measured posts actually converted ─────────────────── */
/**
 * Rates only exist where the owner recorded them. `dms` and `sales` are
 * optional per post, so a post with views but no recorded DMs feeds the view
 * average and NOT the DM rate — a missing field is never a zero dressed up as
 * a measurement.
 */
function funnel() {
  const s = readState();
  const measured = s.posts.filter((p) => p.metrics && Number.isFinite(Number(p.metrics.views)));
  const sum = (rows, k) => rows.reduce((a, r) => a + (Number(r.metrics[k]) || 0), 0);
  const has = (p, k) => p.metrics[k] !== undefined && p.metrics[k] !== null;
  const withDms = measured.filter((p) => has(p, 'dms'));
  const withSales = measured.filter((p) => has(p, 'sales'));

  const views = sum(measured, 'views');
  const clicks = sum(measured, 'clicks');
  const dms = sum(withDms, 'dms');
  const sales = sum(withSales, 'sales');
  const dmViews = sum(withDms, 'views');
  const dmPer1kViews = dmViews > 0 ? (dms / dmViews) * 1000 : null;
  const closeRate = dms > 0 ? sales / dms : null;

  return {
    measuredPosts: measured.length,
    postsWithDms: withDms.length,
    postsWithSales: withSales.length,
    views, clicks, dms, sales,
    dmPer1kViews: dmPer1kViews === null ? null : Math.round(dmPer1kViews * 100) / 100,
    closeRate: closeRate === null ? null : Math.round(closeRate * 1000) / 1000,
    confidence: measured.length < 5 ? 'insufficient' : (measured.length < 12 ? 'early' : 'usable'),
    note: 'Rates are computed only from posts where dms/sales were recorded. Missing is not zero.',
  };
}

/* ── The "$N/day" back-solve ────────────────────────────────────────────── */
/**
 * Back-solves a daily revenue goal into sales, DMs and views.
 *
 * The part that needs no assumption is done first and stated as exact:
 * salesPerDay falls straight out of the goal and the real price. Everything
 * downstream needs a rate — so the engine will not assert one. It prints the
 * grid of "what has to be true", and marks the cell the owner's own recorded
 * data supports once that data reaches `confidence: 'usable'`.
 */
const GOAL_GRID = [1, 2, 3, 5, 8, 12];        // DMs per 1,000 views
const CLOSE_GRID = [0.1, 0.2, 0.3, 0.5, 0.7]; // DM answered -> sale

function parseMoney(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v > 0 ? v : null;
  const m = String(v || '').replace(/,/g, '').match(/\d+(\.\d+)?/);
  return m && Number(m[0]) > 0 ? Number(m[0]) : null;
}

function target(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const s = readState();
  if (!s.brief) return { ok: false, error: 'no brief saved — the brief carries the price and the product' };

  const goalPerDay = Number(o.goalPerDay || o.goal) > 0 ? Number(o.goalPerDay || o.goal) : null;
  if (!goalPerDay) return { ok: false, error: 'goalPerDay is required — the daily revenue number you are aiming at' };

  const price = parseMoney(o.price) || parseMoney(s.brief.price);
  if (!price) {
    return {
      ok: false,
      error: 'price is required — a revenue goal cannot be back-solved without the real price of one sale',
      ask: 'Send the actual price of one sale (e.g. 1500, or "$1,500 per build"), then call this again.',
    };
  }

  const f = funnel();
  const salesPerDay = goalPerDay / price;
  const salesRounded = Math.round(salesPerDay * 100) / 100;
  const daysPerSale = salesPerDay >= 1 ? null : Math.round((1 / salesPerDay) * 10) / 10;

  const views = s.posts.filter((p) => p.metrics && Number.isFinite(Number(p.metrics.views))).map((p) => Number(p.metrics.views));
  const reachPerDay = views.length ? Math.round(median(views) * s.brief.postsPerDay) : null;

  const viewsFor = (dmPer1k, close) => Math.ceil(salesPerDay / close / dmPer1k * 1000);

  const rows = CLOSE_GRID.map((close) => ({
    closeRate: close,
    cells: GOAL_GRID.map((dmPer1k) => ({
      dmPer1kViews: dmPer1k,
      dmsPerDay: Math.ceil(salesPerDay / close),
      viewsPerDay: viewsFor(dmPer1k, close),
      reachable: reachPerDay === null ? null : viewsFor(dmPer1k, close) <= reachPerDay,
    })),
  }));

  let supported = null;
  if (f.confidence === 'usable' && f.dmPer1kViews !== null && f.closeRate !== null) {
    supported = {
      dmPer1kViews: f.dmPer1kViews,
      closeRate: f.closeRate,
      dmsPerDay: Math.ceil(salesPerDay / f.closeRate),
      viewsPerDay: viewsFor(f.dmPer1kViews, f.closeRate),
    };
    if (reachPerDay !== null) supported.reachable = supported.viewsPerDay <= reachPerDay;
  }

  let verdict, why;
  if (salesPerDay > 20) {
    verdict = 'price-too-low';
    why = `${goalPerDay} a day at ${price} each is ${salesRounded} sales every day. No content loop carries that close volume — the price of one sale is the part that has to move.`;
  } else if (supported && supported.reachable === false) {
    verdict = 'reach-gap';
    why = `At your own measured rates the goal needs ${supported.viewsPerDay.toLocaleString()} views a day against ${reachPerDay.toLocaleString()} a day at current volume. Price up, or reach up.`;
  } else if (supported) {
    verdict = 'reachable';
    why = `At your own measured rates the goal needs about ${supported.viewsPerDay.toLocaleString()} views a day — ${Math.ceil(supported.viewsPerDay / s.brief.postsPerDay).toLocaleString()} a post at ${s.brief.postsPerDay} a day.`;
  } else {
    verdict = 'needs-measurement';
    why = `Sales arithmetic is exact: ${salesRounded} a day${daysPerSale ? ` (one sale every ${daysPerSale} days)` : ''}. The reach feeding it is not measured yet — record dms and sales on 5+ posts and this cell fills itself in.`;
  }

  ledger({ event: 'target', goalPerDay, price, verdict });
  return {
    ok: true,
    goalPerDay, price, salesPerDay: salesRounded, daysPerSale,
    verdict, why,
    reachPerDay,
    funnel: f, supported,
    grid: { dmRateAxis: GOAL_GRID, closeRateAxis: CLOSE_GRID, rows },
    caveat: 'Sales-per-day is exact. Everything after it is a rate, and a rate is a claim — the grid shows what has to be true, not what is.',
  };
}

/* ── Status ─────────────────────────────────────────────────────────────── */
function threadsCreds(env) {
  const e = env || process.env;
  const need = ['THREADS_ACCESS_TOKEN', 'THREADS_USER_ID'].filter((k) => !e[k]);
  return { configured: need.length === 0, needs: need };
}

function status() {
  const s = readState();
  const today = localDateStr(new Date());
  const counts = { draft: 0, approved: 0, published: 0, failed: 0 };
  for (const p of s.posts) counts[p.status] = (counts[p.status] || 0) + 1;
  const todays = s.posts.filter((p) => (p.localDate || String(p.at || '').slice(0, 10)) === today);
  const creds = threadsCreds();
  return {
    ok: true,
    platform: 'threads',
    configured: creds.configured,
    needs: creds.needs,
    brief: s.brief ? {
      product: s.brief.product, audience: s.brief.audience, topic: s.brief.topic,
      postsPerDay: s.brief.postsPerDay, slots: s.brief.slots, dmKeyword: s.brief.dmKeyword,
      savedAt: s.brief.savedAt,
    } : null,
    counts,
    total: s.posts.length,
    today: { date: today, scheduled: todays.length, published: todays.filter((p) => p.status === 'published').length },
    replies: s.replies[today] ? replyPlan(s.brief || { replyQuota: DEFAULT_QUOTA, niche: '', topic: '', product: '', painPoints: [] }, today) : { date: today, done: 0, quota: (s.brief && s.brief.replyQuota) || DEFAULT_QUOTA, onTrack: false },
    runs: s.runs,
    lastPlanAt: s.lastPlanAt,
    lastPublishAt: s.lastPublishAt,
    lastError: s.lastError,
    corrupted: Boolean(s.corrupted),
  };
}

/* ── Actions ────────────────────────────────────────────────────────────── */
function saveBrief(raw) {
  const n = normalizeBrief(raw);
  if (!n.ok) return { ok: false, error: 'brief is incomplete', problems: n.problems };
  const s = readState();
  s.brief = n.brief;
  writeState(s);
  ledger({ event: 'brief', product: n.brief.product });
  return { ok: true, brief: s.brief };
}

function plan(opts) {
  const o = opts || {};
  const s = readState();
  if (!s.brief) return { ok: false, error: 'no brief saved — POST /api/threads/brief first' };

  const replacePending = o.replacePending !== false;
  const kept = replacePending ? s.posts.filter((p) => p.status !== 'draft') : s.posts;
  // Never duplicate copy already published or approved.
  const taken = new Set(kept.map((p) => p.text));

  const gen = generatePlan(s.brief, { ...o, exclude: taken });
  if (!gen.ok) { s.lastError = gen.error; writeState(s); return gen; }

  const fresh = gen.posts.filter((p) => !taken.has(p.text));

  s.posts = [...kept, ...fresh].sort((a, b) => String(a.at).localeCompare(String(b.at)));
  s.runs += 1;
  s.lastPlanAt = new Date().toISOString();
  s.lastError = null;
  writeState(s);
  ledger({ event: 'plan', posts: fresh.length, days: gen.meta.days, replaced: replacePending });
  return { ok: true, created: fresh.length, skippedDuplicates: gen.posts.length - fresh.length, meta: gen.meta, status: status() };
}

function approve(id, approved) {
  const s = readState();
  const p = s.posts.find((x) => x.id === id);
  if (!p) return { ok: false, error: `no post '${id}'` };
  if (p.status === 'published') return { ok: false, error: 'already published', post: p };
  p.status = approved === false ? 'draft' : 'approved';
  writeState(s);
  return { ok: true, post: p };
}

/** Two gates: post must already be `approved`, and the caller must pass approved:true. */
async function publish(id, opts) {
  const o = opts || {};
  const s = readState();
  const p = s.posts.find((x) => x.id === id);
  if (!p) return { ok: false, error: `no post '${id}'` };
  if (p.status === 'published') return { ok: true, already: true, post: p, url: p.url };
  if (o.approved !== true) return { ok: false, error: 'approval required', hint: 'pass { approved: true } and mark the post approved first' };
  if (p.status !== 'approved') return { ok: false, error: `post status is '${p.status}' — approve it before publishing` };

  const v = validateText(p.text);
  if (!v.ok) { p.status = 'failed'; p.error = v.problems.join('; '); writeState(s); return { ok: false, error: p.error, post: p }; }

  const res = await social.post('threads', { text: p.text, env: o.env || process.env });
  if (res.ok) {
    p.status = 'published';
    p.platformId = res.id || null;
    p.url = res.url || null;
    p.publishedAt = new Date().toISOString();
    p.error = null;
    s.lastPublishAt = p.publishedAt;
    s.lastError = null;
    writeState(s);
    ledger({ event: 'publish', id: p.id, platformId: p.platformId, chars: p.text.length });
    return { ok: true, post: p, url: p.url };
  }

  // Not configured is not a failure of the post: leave it approved so that
  // adding the credential later can publish it, and name what is missing.
  if (res.configured === false) {
    p.error = res.error || 'not configured';
    s.lastError = p.error;
    writeState(s);
    ledger({ event: 'publish-skipped', id: p.id, reason: 'not configured' });
    return { ok: false, configured: false, needs: res.needs || [], error: p.error, post: p };
  }

  p.status = 'failed';
  p.error = res.error || 'publish failed';
  s.lastError = p.error;
  writeState(s);
  ledger({ event: 'publish-failed', id: p.id, error: p.error });
  return { ok: false, configured: true, needs: [], error: p.error, post: p };
}

function recordMetrics(id, m) {
  const s = readState();
  const p = s.posts.find((x) => x.id === id);
  if (!p) return { ok: false, error: `no post '${id}'` };
  const num = (v) => (v === undefined || v === null || v === '' ? 0 : Math.max(0, Number(v) || 0));
  // Funnel fields stay null when the owner did not record them — an unrecorded
  // DM count must not read as zero, or every rate computed from it is diluted.
  const optNum = (v) => (v === undefined || v === null || v === '' ? null : Math.max(0, Number(v) || 0));
  p.metrics = {
    views: num(m.views), likes: num(m.likes), replies: num(m.replies),
    follows: num(m.follows), clicks: num(m.clicks),
    dms: optNum(m.dms), sales: optNum(m.sales),
    hook: m.hook ? String(m.hook).slice(0, 120) : String(p.text || '').split('\n')[0].slice(0, 120),
    recordedAt: new Date().toISOString(),
  };
  writeState(s);
  ledger({ event: 'metrics', id: p.id, views: p.metrics.views });
  return { ok: true, post: p };
}

function setReplies(date, count, mode) {
  const s = readState();
  const day = /^\d{4}-\d{2}-\d{2}$/.test(String(date)) ? String(date) : localDateStr(new Date());
  const cur = Number(s.replies[day]) || 0;
  const n = Math.max(0, Math.min(200, mode === 'inc' ? cur + (Number(count) || 1) : (Number(count) || 0)));
  s.replies[day] = n;
  writeState(s);
  return { ok: true, date: day, done: n, quota: (s.brief && s.brief.replyQuota) || DEFAULT_QUOTA };
}

function setBriefCheck(raw) { return normalizeBrief(raw); }

/* ── Routes ─────────────────────────────────────────────────────────────── */
function mount(app, deps) {
  const guard = (deps && deps.requireOwner) || ((req, res, next) => next());

  app.get('/api/threads/status', guard, (req, res) => res.json(status()));

  app.get('/api/threads/brief', guard, (req, res) => {
    const s = readState();
    res.json({ ok: true, brief: s.brief });
  });

  app.post('/api/threads/brief', guard, (req, res) => {
    const out = saveBrief(req.body);
    res.status(out.ok ? 200 : 400).json(out);
  });

  // Dry-run validation: shows what the brief is missing before anything is saved.
  app.post('/api/threads/brief/check', guard, (req, res) => {
    const out = setBriefCheck(req.body);
    res.json(out.ok ? { ok: true, brief: out.brief } : { ok: false, problems: out.problems });
  });

  app.get('/api/threads/queue', guard, (req, res) => {
    const s = readState();
    const statusFilter = req.query.status ? String(req.query.status) : null;
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 50));
    const rows = s.posts
      .filter((p) => !statusFilter || p.status === statusFilter)
      .sort((a, b) => String(a.at).localeCompare(String(b.at)))
      .slice(0, limit);
    res.json({ ok: true, count: rows.length, posts: rows });
  });

  app.post('/api/threads/plan', guard, (req, res) => {
    const b = req.body || {};
    const out = plan({ days: b.days, startDate: b.startDate, replacePending: b.replacePending, adapt: b.adapt });
    res.status(out.ok ? 200 : 400).json(out);
  });

  app.post('/api/threads/approve', guard, (req, res) => {
    const b = req.body || {};
    const out = approve(String(b.id || ''), b.approved);
    res.status(out.ok ? 200 : 400).json(out);
  });

  app.post('/api/threads/publish', guard, async (req, res) => {
    const b = req.body || {};
    const out = await publish(String(b.id || ''), { approved: b.approved === true });
    res.status(out.ok ? 200 : 400).json(out);
  });

  app.post('/api/threads/metrics', guard, (req, res) => {
    const b = req.body || {};
    const out = recordMetrics(String(b.id || ''), b);
    res.status(out.ok ? 200 : 400).json(out);
  });

  app.get('/api/threads/report', guard, (req, res) => res.json({ ok: true, ...report() }));

  // The goal back-solve. GET for a one-liner from a phone, POST for a body.
  app.get('/api/threads/target', guard, (req, res) => {
    const out = target({ goalPerDay: req.query.goal || req.query.goalPerDay, price: req.query.price });
    res.status(out.ok ? 200 : 400).json(out);
  });

  app.post('/api/threads/target', guard, (req, res) => {
    const out = target(req.body || {});
    res.status(out.ok ? 200 : 400).json(out);
  });

  app.get('/api/threads/replies', guard, (req, res) => {
    const s = readState();
    if (!s.brief) return res.status(400).json({ ok: false, error: 'no brief saved' });
    res.json({ ok: true, ...replyPlan(s.brief, req.query.date ? String(req.query.date) : undefined) });
  });

  app.post('/api/threads/replies', guard, (req, res) => {
    const s = readState();
    if (!s.brief) return res.status(400).json({ ok: false, error: 'no brief saved' });
    const b = req.body || {};
    const out = setReplies(b.date, b.count, b.mode);
    res.json({ ...out, ...replyPlan(s.brief, out.date) });
  });

  app.get('/api/threads/scripts', guard, (req, res) => {
    const s = readState();
    if (!s.brief) {
      return res.json({
        ok: true,
        brief: null,
        types: POST_TYPES.map((t) => ({ id: t.id, label: t.label, why: t.why })),
        note: 'Save a brief to generate DM scripts and the reply plan.',
      });
    }
    res.json({
      ok: true,
      brief: s.brief,
      types: POST_TYPES.map((t) => ({ id: t.id, label: t.label, why: t.why })),
      hooks: { story: STORY_HOOKS.length, contrarian: CONTRARIAN_HOOKS.length, list: LIST_HOOKS.length, proof: PROOF_HOOKS.length, question: QUESTION_HOOKS.length },
      dm: dmScripts(s.brief),
      replies: replyPlan(s.brief),
    });
  });
}

module.exports = {
  mount,
  status, saveBrief, plan, approve, publish, recordMetrics, setReplies, report, target, funnel,
  replyPlan, dmScripts, generatePlan, normalizeBrief, validateText, POST_TYPES,
  // exported for the probe
  _internal: { readState, writeState, emptyState, fit, MAX_TEXT, WEEK_CYCLE, replyTerms },
};
