#!/usr/bin/env node
/**
 * meta-agent-probe.mjs — pins the meta agent's real behaviour without needing
 * a single live credential.
 *
 * Every adapter is pointed at a local stub HTTP server (`base`), so the probe
 * asserts the *actual request each platform would receive*: method, path, the
 * id-bearing body fields and the auth header. That is what proves the call is
 * real; a missing credential must refuse by env-var name, and no refusal or
 * success may ever carry the token back out (§9, §13, §23, §31, §50.1).
 *
 * Paid ads are pinned too: `plan()` builds the four objects PAUSED, `launch()`
 * without confirm makes zero network calls, and `activate()` refuses without
 * an explicit confirm — the only path that can start spend.
 *
 * Run: node server/__smoke__/meta-agent-probe.mjs
 */
import { createRequire } from 'node:module';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);

// Throwaway data dir — set BEFORE requiring the module (it resolves at load).
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'meta-agent-'));
process.env.HAKSTER_META_DATA_DIR = TMP;

const social = require('../src/socialPlatforms.js');
const metaAds = require('../src/metaAds.js');
const metaAgent = require('../src/metaAgent.js');

let pass = 0;
const fails = [];
function check(name, fn) {
  return Promise.resolve().then(fn).then(
    () => { pass++; console.log('  ✓ ' + name); },
    (e) => { fails.push(name + ' — ' + e.message); console.log('  ✗ ' + name + ' — ' + e.message); },
  );
}
function eq(a, b, msg) { if (a !== b) throw new Error(`${msg || 'mismatch'}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`); }
function ok(v, msg) { if (!v) throw new Error(msg || 'expected truthy'); }

/* ── Stub platform API ──────────────────────────────────────────────────── */
const seen = [];
const stub = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    let parsed = null;
    try { parsed = JSON.parse(body); } catch (_) { parsed = body; }
    seen.push({ method: req.method, url: req.url, headers: req.headers, body: parsed });
    const u = req.url.split('?')[0];
    const send = (code, obj, headers) => { res.writeHead(code, { 'content-type': 'application/json', ...(headers || {}) }); res.end(JSON.stringify(obj)); };

    if (req.method === 'HEAD') { res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': '1024' }); return res.end(); }
    if (u === '/video.mp4' && req.method === 'GET') { res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': '1024' }); return res.end(Buffer.alloc(1024)); }
    if (u === '/v21.0/act_999/campaigns' && req.method === 'POST') return send(200, { id: 'camp-1' });
    if (u === '/v21.0/act_999/adsets' && req.method === 'POST') return send(200, { id: 'set-1' });
    if (u === '/v21.0/act_999/adcreatives' && req.method === 'POST') return send(200, { id: 'cre-1' });
    if (u === '/v21.0/act_999/ads' && req.method === 'POST') return send(200, { id: 'ad-1' });
    if (u === '/2/tweets' && req.method === 'POST') return send(200, { data: { id: 'x-1', text: 'ok' } });
    if (u === '/rest/posts' && req.method === 'POST') return send(201, {}, { 'x-restli-id': 'urn:li:share:li-1' });
    if (u === '/v1.0/u123/threads' && req.method === 'POST') return send(200, { id: 'th-container' });
    if (u === '/v1.0/u123/threads_publish' && req.method === 'POST') return send(200, { id: 'th-1' });
    if (u === '/api/v1/statuses' && req.method === 'POST') return send(200, { id: 'm-1', url: 'https://m.example/@me/m-1' });
    if (u === '/api/v1/access_token' && req.method === 'POST') return send(200, { access_token: 'reddit-tok' });
    if (u === '/api/submit' && req.method === 'POST') return send(200, { json: { errors: [], data: { id: 'r-1', url: 'https://reddit.example/r-1' } } });
    if (u === '/v5/pins' && req.method === 'POST') return send(201, { id: 'pin-1' });
    if (u === '/v2/post/publish/content/init/' && req.method === 'POST') return send(200, { data: { publish_id: 'tt-1' } });
    if (u.startsWith('/upload/youtube/v3/videos') && req.method === 'POST') return send(200, {}, { location: `http://127.0.0.1:${PORT}/upload-session` });
    if (u === '/upload-session' && req.method === 'PUT') return send(200, { id: 'yt-1' });
    if (u === '/hook' && req.method === 'POST') return send(200, { id: 'dc-1', channel_id: 'chan-1' });
    return send(404, { error: 'stub: no route ' + req.method + ' ' + req.url });
  });
});
await new Promise((r) => stub.listen(0, '127.0.0.1', r));
const PORT = stub.address().port;
const BASE = `http://127.0.0.1:${PORT}`;

/* Fake envs carrying fake tokens we can search for afterwards. */
const SECRETS = {
  X_USER_ACCESS_TOKEN: 'tok-x-SECRET-0001',
  LINKEDIN_ACCESS_TOKEN: 'tok-li-SECRET-0002',
  LINKEDIN_AUTHOR_URN: 'urn:li:organization:42',
  THREADS_ACCESS_TOKEN: 'tok-th-SECRET-0003',
  THREADS_USER_ID: 'u123',
  MASTODON_INSTANCE: BASE,
  MASTODON_TOKEN: 'tok-ma-SECRET-0004',
  DISCORD_WEBHOOK_URL: `${BASE}/hook`,
  REDDIT_CLIENT_ID: 'cid',
  REDDIT_CLIENT_SECRET: 'tok-rd-SECRET-0005',
  REDDIT_USERNAME: 'someone',
  REDDIT_PASSWORD: 'pw',
  REDDIT_SUBREDDIT: 'test',
  PINTEREST_ACCESS_TOKEN: 'tok-pin-SECRET-0006',
  PINTEREST_BOARD_ID: 'board-1',
  TIKTOK_ACCESS_TOKEN: 'tok-tt-SECRET-0007',
  YOUTUBE_ACCESS_TOKEN: 'tok-yt-SECRET-0008',
  META_MARKETING_TOKEN: 'tok-meta-SECRET-0009',
  META_AD_ACCOUNT_ID: 'act_999',
  META_PAGE_ID: 'page-77',
};
const TOKENS = Object.values(SECRETS).filter((v) => String(v).includes('SECRET'));
const TEXT = 'Your own AI agent harness — agent team, tools and a live terminal.';
const URL_ = 'https://haksterai.com';

console.log('\nmeta-agent probe\n');

/* 1 — no credential refuses by name, never pretends */
await check('every platform refuses by env-var name when uncredentialed', async () => {
  const rows = social.describe({});
  eq(rows.length, 9, 'adapter count');
  for (const r of rows) {
    ok(r.configured === false, r.key + ' should be unconfigured');
    ok(r.needs.length > 0, r.key + ' must name what it needs');
    const res = await social.post(r.key, { text: TEXT, url: URL_, env: {} });
    eq(res.ok, false, r.key + ' ok');
    ok(res.needs && res.needs.length, r.key + ' refusal must list needs');
    ok(!JSON.stringify(res).includes('tok-'), r.key + ' leaked a token');
  }
});

/* 2 — each adapter sends the real request shape */
const expect = {
  x: { path: '/2/tweets', body: (b) => ok(typeof b.text === 'string', 'x body.text') },
  linkedin: { path: '/rest/posts', body: (b) => { eq(b.lifecycleState, 'PUBLISHED'); eq(b.visibility, 'PUBLIC'); } },
  // imageUrl is supplied below, so the adapter must take the IMAGE path.
  threads: { path: '/v1.0/u123/threads', body: (b) => { eq(b.media_type, 'IMAGE'); ok(b.image_url); ok(b.text); } },
  mastodon: { path: '/api/v1/statuses', body: (b) => { eq(b.visibility, 'public'); ok(b.status); } },
  discord: { path: '/hook', body: (b) => ok(b.embeds && b.embeds.length === 1, 'discord embeds') },
  reddit: { path: '/api/submit', body: null },
  pinterest: { path: '/v5/pins', body: (b) => { eq(b.board_id, 'board-1'); eq(b.media_source.source_type, 'image_url'); } },
  tiktok: { path: '/v2/post/publish/content/init/', body: (b) => { eq(b.source_info.source, 'PULL_FROM_URL'); } },
  youtube: { path: '/upload/youtube/v3/videos', body: (b) => { eq(b.status.privacyStatus, 'public'); } },
};

for (const key of Object.keys(expect)) {
  await check(`${key} posts and returns the platform id`, async () => {
    seen.length = 0;
    const res = await social.post(key, {
      text: TEXT, url: URL_, env: SECRETS, base: BASE,
      imageUrl: 'https://img.example/a.png',
      videoUrl: `${BASE}/video.mp4`,
    });
    ok(res.ok, `${key} failed: ${res.error}`);
    ok(res.id, key + ' returned no id');

    const want = expect[key];
    const hit = seen.find((s) => s.url.split('?')[0] === want.path && s.method !== 'HEAD');
    ok(hit, `${key} never called ${want.path}`);
    if (want.body) want.body(hit.body);

    // auth actually travelled, as a header (never in a URL for these)
    if (key !== 'discord' && key !== 'youtube' && key !== 'reddit' && key !== 'threads') {
      ok(String(hit.headers.authorization || '').startsWith('Bearer '), key + ' sent no bearer header');
    }
    if (key === 'youtube') {
      const put = seen.find((s) => s.method === 'PUT');
      ok(put && String(put.headers['content-length']) === '1024', 'youtube resumable PUT missing');
    }
    ok(!JSON.stringify(res).includes('tok-'), key + ' leaked a token in its result');
  });
}

/* 3 — long copy clips the message but keeps the link whole */
await check('a long caption is clipped and the link survives intact', () => {
  const long = 'word '.repeat(400);
  const out = social.compose(long, URL_, 280);
  ok(out.length <= 280, `compose produced ${out.length} chars`);
  ok(out.includes(URL_), 'link was not kept whole');
  ok(out.endsWith(URL_) || out.includes(URL_ + '\n'), 'link should sit at the end');
});

/* 4 — Meta paid ads: plan is PAUSED, launch without confirm is offline */
await check('ads plan builds campaign→adset→creative→ad, all PAUSED', () => {
  const p = metaAds.plan({ product: 'haksterai', name: 'test', dailyBudgetCents: 750, creative: { message: 'm', link: URL_, pageId: 'page-77' } });
  eq(p.campaign.status, 'PAUSED'); eq(p.adset.status, 'PAUSED'); eq(p.ad.status, 'PAUSED');
  eq(p.adset.daily_budget, 750, 'budget must pass through as cents');
  eq(p.creative.object_story_spec.page_id, 'page-77');
});

await check('ads launch without confirm makes zero network calls', async () => {
  seen.length = 0;
  const r = await metaAds.launch({ product: 'haksterai', creative: { message: 'm', link: URL_, pageId: 'page-77' } }, { env: SECRETS, base: BASE });
  eq(r.confirmed, false);
  eq(r.ok, false);
  eq(seen.length, 0, 'a dry plan must not call Meta');
  ok(r.plan && r.plan.adset, 'plan missing');
});

await check('ads launch with confirm creates four PAUSED objects', async () => {
  seen.length = 0;
  const r = await metaAds.launch({ product: 'haksterai', name: 'probe', dailyBudgetCents: 500, creative: { message: 'm', link: URL_, pageId: 'page-77' }, confirm: true }, { env: SECRETS, base: BASE });
  ok(r.ok, 'launch failed: ' + r.error);
  eq(r.status, 'PAUSED');
  ok(r.ids.campaign_id && r.ids.adset_id && r.ids.creative_id && r.ids.ad_id, 'all four ids required');
  eq(seen.length, 4, 'expected exactly four Graph calls');
  const adPost = seen.find((s) => s.url.endsWith('/ads'));
  eq(adPost.body.status, 'PAUSED', 'ad must be created PAUSED');
  ok(!JSON.stringify(r).includes('tok-'), 'launch leaked a token');
});

await check('ads activate refuses without an explicit confirm', async () => {
  const r = await metaAds.activate('123', {});
  eq(r.ok, false);
  eq(r.confirmed, false);
});

await check('ads launch refuses by name with no credential', async () => {
  const r = await metaAds.launch({ product: 'haksterai', creative: { message: 'm', link: URL_, pageId: 'p' }, confirm: true }, { env: {} });
  eq(r.ok, false);
  eq(r.configured, false);
  ok(r.needs.includes('META_MARKETING_TOKEN') && r.needs.includes('META_AD_ACCOUNT_ID'));
});

/* 5 — the agent: plan without approval, real run with it */
await check('runCampaign without approved posts nothing', async () => {
  seen.length = 0;
  const r = await metaAgent.runCampaign({ product: 'haksterai', platforms: ['x', 'linkedin'] }, { env: SECRETS, base: BASE });
  eq(r.approved, false);
  eq(seen.length, 0, 'a plan must not post');
  ok(Array.isArray(r.wouldPost) && r.wouldPost.length === 2, 'wouldPost missing');
});

await check('runCampaign with approved posts to every requested platform', async () => {
  seen.length = 0;
  const r = await metaAgent.runCampaign({ product: 'haksterai', platforms: ['x', 'linkedin', 'mastodon'], approved: true, force: true }, { env: SECRETS, base: BASE });
  ok(r.ok, 'campaign failed');
  ok(r.runId && r.runId.startsWith('#'), 'run id missing');
  eq(r.posted.length, 3, 'posted count');
  const ids = r.posted.map((p) => p.id);
  ok(ids.includes('x-1') && ids.includes('urn:li:share:li-1') && ids.includes('m-1'), 'real ids not carried: ' + ids.join(','));
  ok(!JSON.stringify(r).includes('tok-'), 'campaign leaked a token');
});

await check('the campaign was written to the append-only ledger under its run id', () => {
  const rows = metaAgent.log(10);
  ok(rows.length >= 1, 'ledger empty');
  const row = rows[0];
  ok(row.runId && row.runId.startsWith('#'), 'ledger row has no run id');
  ok(Array.isArray(row.posted) && row.posted.length === 3, 'ledger posted list');
});

await check('an unconfigured platform is reported by name inside a campaign', async () => {
  const r = await metaAgent.runCampaign({ product: 'haksterai', platforms: ['reddit'], approved: true }, { env: {}, base: BASE });
  eq(r.ok, false);
  const f = r.failed[0];
  eq(f.platform, 'reddit');
  ok(f.needs && f.needs.includes('REDDIT_CLIENT_ID'), 'needs not named');
});

await check('status lists all twelve platforms and the ads gate', () => {
  const s = metaAgent.status({});
  eq(s.platforms.length, 12, 'expected 3 adBots + 9 social');
  eq(s.ads.configured, false);
  ok(s.ads.needs.includes('META_MARKETING_TOKEN'));
});

/* ── Done ───────────────────────────────────────────────────────────────── */
stub.close();
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) { for (const f of fails) console.log('  ✗ ' + f); process.exit(1); }
console.log('meta-agent probe: ALL CHECKS PASS\n');
