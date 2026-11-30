'use strict';
/* ════════════════════════════════════════════════════════════════════════
 * socialPlatforms — real posting adapters for the non-Meta platforms.
 *
 * Every `post()` here performs the platform's real API request and returns the
 * platform's own id. A platform with no credential REFUSES and names the exact
 * env var it needs — it never reports a post it did not make (§10, §13).
 *
 * This module is additive to `adBots.js`: adBots keeps its own three platforms
 * (telegram, meta-page, instagram) untouched (§49.1, §56.1). The meta agent
 * (`metaAgent.js`) is what merges both sets into one campaign.
 *
 * A token is read from the environment and used in a request header. It is
 * never returned, logged, written to state or echoed in an error (§9, §23, §31).
 *
 * `base` is an optional per-call API-host override used only by the probe to
 * point an adapter at a local stub; production callers never pass it.
 * ════════════════════════════════════════════════════════════════════════ */

/* ── Text helpers ───────────────────────────────────────────────────────── */
/**
 * Compose a caption that always keeps the link whole. If the message would
 * exceed `max`, the message is clipped at a word boundary and the link is
 * appended intact — a post is never sent with a half-url.
 */
function compose(text, url, max) {
  const body = String(text || '').trim();
  const hasUrl = url ? body.includes(url) : false;
  const withUrl = hasUrl || !url ? body : body + '\n\n' + url;
  if (withUrl.length <= max) return withUrl;
  const keep = hasUrl || url ? (hasUrl ? url : url) : '';
  const room = Math.max(24, max - (keep ? keep.length + 3 : 1));
  const cut = body.slice(0, room).replace(/\s+\S*$/, '').trim();
  return cut + '…' + (keep ? '\n\n' + keep : '');
}

function missing(env, keys) {
  return keys.filter((k) => !(env && env[k]));
}

const DEFAULT_TIMEOUT = 25000;
function signal() { return AbortSignal.timeout(DEFAULT_TIMEOUT); }

async function json(res) {
  const text = await res.text();
  try { return JSON.parse(text); } catch (_) { return { _raw: text }; }
}

/* ── Adapters ───────────────────────────────────────────────────────────── */
/* Each: { key, label, media, env, public, verify(env, base), post(opts) }    */

const x = {
  key: 'x',
  label: 'X (Twitter)',
  media: 'text',
  public: true,
  env: ['X_USER_ACCESS_TOKEN'],
  configured: (env) => missing(env, ['X_USER_ACCESS_TOKEN']).length === 0,
  async verify(env, base) {
    const host = base || 'https://api.x.com';
    const r = await fetch(`${host}/2/users/me`, { headers: { authorization: `Bearer ${env.X_USER_ACCESS_TOKEN}` }, signal: signal() });
    const j = await json(r);
    if (j.errors || !(j.data && j.data.id)) return { ok: false, error: (j.errors && j.errors[0] && j.errors[0].message) || 'users/me failed' };
    return { ok: true, account: '@' + (j.data.username || j.data.id) };
  },
  async post({ text, url, env, base }) {
    const host = base || 'https://api.x.com';
    const body = compose(text, url, 280);
    const r = await fetch(`${host}/2/tweets`, {
      method: 'POST',
      headers: { authorization: `Bearer ${env.X_USER_ACCESS_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text: body }),
      signal: signal(),
    });
    const j = await json(r);
    if (j.errors || !(j.data && j.data.id)) return { ok: false, error: (j.errors && j.errors[0] && j.errors[0].message) || `HTTP ${r.status}` };
    return { ok: true, id: j.data.id, url: `https://x.com/i/web/status/${j.data.id}`, text: body };
  },
};

const linkedin = {
  key: 'linkedin',
  label: 'LinkedIn',
  media: 'text',
  public: true,
  env: ['LINKEDIN_ACCESS_TOKEN', 'LINKEDIN_AUTHOR_URN'],
  configured: (env) => missing(env, ['LINKEDIN_ACCESS_TOKEN', 'LINKEDIN_AUTHOR_URN']).length === 0,
  async verify(env, base) {
    const host = base || 'https://api.linkedin.com';
    const r = await fetch(`${host}/v2/userinfo`, { headers: { authorization: `Bearer ${env.LINKEDIN_ACCESS_TOKEN}` }, signal: signal() });
    const j = await json(r);
    if (!r.ok || !(j.sub || j.name)) return { ok: false, error: j.message || `HTTP ${r.status}` };
    return { ok: true, account: j.name || j.sub };
  },
  async post({ text, url, env, base }) {
    const host = base || 'https://api.linkedin.com';
    const body = compose(text, url, 3000);
    const r = await fetch(`${host}/rest/posts`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.LINKEDIN_ACCESS_TOKEN}`,
        'content-type': 'application/json',
        'linkedin-version': '202509',
        'x-restli-protocol-version': '2.0.0',
      },
      body: JSON.stringify({
        author: env.LINKEDIN_AUTHOR_URN,
        commentary: body,
        visibility: 'PUBLIC',
        distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] },
        lifecycleState: 'PUBLISHED',
        isReshareDisabledByAuthor: false,
      }),
      signal: signal(),
    });
    const id = r.headers.get('x-restli-id');
    if (!r.ok || !id) {
      const j = await json(r);
      return { ok: false, error: (j && (j.message || j.error)) || `HTTP ${r.status}` };
    }
    return { ok: true, id, url: `https://www.linkedin.com/feed/update/${id}`, text: body };
  },
};

const threads = {
  key: 'threads',
  label: 'Threads',
  media: 'text|image',
  public: true,
  env: ['THREADS_ACCESS_TOKEN', 'THREADS_USER_ID'],
  configured: (env) => missing(env, ['THREADS_ACCESS_TOKEN', 'THREADS_USER_ID']).length === 0,
  async verify(env, base) {
    const host = base || 'https://graph.threads.net';
    const u = `${host}/v1.0/${encodeURIComponent(env.THREADS_USER_ID)}?fields=username,id&access_token=${encodeURIComponent(env.THREADS_ACCESS_TOKEN)}`;
    const r = await fetch(u, { signal: signal() });
    const j = await json(r);
    if (j.error || !j.id) return { ok: false, error: (j.error && j.error.message) || `HTTP ${r.status}` };
    return { ok: true, account: '@' + (j.username || j.id) };
  },
  async post({ text, url, imageUrl, env, base }) {
    const host = base || 'https://graph.threads.net';
    const body = compose(text, url, 500);
    const uid = encodeURIComponent(env.THREADS_USER_ID);
    const step1 = await fetch(`${host}/v1.0/${uid}/threads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        media_type: imageUrl ? 'IMAGE' : 'TEXT',
        ...(imageUrl ? { image_url: imageUrl } : {}),
        text: body,
        access_token: env.THREADS_ACCESS_TOKEN,
      }),
      signal: signal(),
    });
    const j1 = await json(step1);
    if (j1.error || !j1.id) return { ok: false, step: 'container', error: (j1.error && j1.error.message) || `HTTP ${step1.status}` };
    const step2 = await fetch(`${host}/v1.0/${uid}/threads_publish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ creation_id: j1.id, access_token: env.THREADS_ACCESS_TOKEN }),
      signal: signal(),
    });
    const j2 = await json(step2);
    if (j2.error || !j2.id) return { ok: false, step: 'publish', container: j1.id, error: (j2.error && j2.error.message) || `HTTP ${step2.status}` };
    return { ok: true, id: j2.id, container: j1.id, url: `https://www.threads.net/@me/post/${j2.id}`, text: body };
  },
};

const mastodon = {
  key: 'mastodon',
  label: 'Mastodon',
  media: 'text|image',
  public: true,
  env: ['MASTODON_INSTANCE', 'MASTODON_TOKEN'],
  configured: (env) => missing(env, ['MASTODON_INSTANCE', 'MASTODON_TOKEN']).length === 0,
  host(env, base) { return base || String(env.MASTODON_INSTANCE || '').replace(/\/+$/, ''); },
  async verify(env, base) {
    const r = await fetch(`${this.host(env, base)}/api/v1/accounts/verify_credentials`, { headers: { authorization: `Bearer ${env.MASTODON_TOKEN}` }, signal: signal() });
    const j = await json(r);
    if (!r.ok || !j.username) return { ok: false, error: j.error || `HTTP ${r.status}` };
    return { ok: true, account: '@' + j.username + '@' + (j.url ? j.url.split('/')[2] : '') };
  },
  async post({ text, url, env, base }) {
    const body = compose(text, url, 500);
    const r = await fetch(`${this.host(env, base)}/api/v1/statuses`, {
      method: 'POST',
      headers: { authorization: `Bearer ${env.MASTODON_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ status: body, visibility: 'public' }),
      signal: signal(),
    });
    const j = await json(r);
    if (!r.ok || !j.id) return { ok: false, error: j.error || `HTTP ${r.status}` };
    return { ok: true, id: j.id, url: j.url, text: body };
  },
};

const discord = {
  key: 'discord',
  label: 'Discord',
  media: 'text|image',
  public: true,
  env: ['DISCORD_WEBHOOK_URL'],
  configured: (env) => missing(env, ['DISCORD_WEBHOOK_URL']).length === 0,
  async verify(env, base) {
    const r = await fetch(env.DISCORD_WEBHOOK_URL || base, { signal: signal() });
    const j = await json(r);
    if (!r.ok || !(j.channel_id || j.id)) return { ok: false, error: j.message || `HTTP ${r.status}` };
    return { ok: true, account: j.name || j.channel_id };
  },
  async post({ text, url, imageUrl, env, base }) {
    const body = compose(text, url, 2000);
    const embed = { title: text ? String(text).split('\n')[0].slice(0, 250) : undefined, url: url || undefined, description: body, image: imageUrl ? { url: imageUrl } : undefined };
    // A Discord webhook IS the endpoint, so the configured webhook wins over a
    // generic host override.
    const target = env.DISCORD_WEBHOOK_URL || base;
    const r = await fetch(target + (target.includes('?') ? '&' : '?') + 'wait=true', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: url || body, embeds: [embed] }),
      signal: signal(),
    });
    const j = await json(r);
    if (!r.ok || !j.id) return { ok: false, error: j.message || `HTTP ${r.status}` };
    return { ok: true, id: j.id, url: url || null, text: body };
  },
};

const reddit = {
  key: 'reddit',
  label: 'Reddit',
  media: 'text',
  public: true,
  env: ['REDDIT_CLIENT_ID', 'REDDIT_CLIENT_SECRET', 'REDDIT_USERNAME', 'REDDIT_PASSWORD', 'REDDIT_SUBREDDIT'],
  configured: (env) => missing(env, ['REDDIT_CLIENT_ID', 'REDDIT_CLIENT_SECRET', 'REDDIT_USERNAME', 'REDDIT_PASSWORD', 'REDDIT_SUBREDDIT']).length === 0,
  async token(env, base) {
    const host = base || 'https://www.reddit.com';
    const basic = Buffer.from(`${env.REDDIT_CLIENT_ID}:${env.REDDIT_CLIENT_SECRET}`).toString('base64');
    const r = await fetch(`${host}/api/v1/access_token`, {
      method: 'POST',
      headers: { authorization: `Basic ${basic}`, 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'haksterai-meta-agent/1.0' },
      body: new URLSearchParams({ grant_type: 'password', username: env.REDDIT_USERNAME, password: env.REDDIT_PASSWORD }).toString(),
      signal: signal(),
    });
    const j = await json(r);
    if (!j.access_token) throw new Error(j.error || 'reddit token failed');
    return j.access_token;
  },
  async verify(env, base) {
    const token = await this.token(env, base);
    const r = await fetch(`${base || 'https://oauth.reddit.com'}/api/v1/me`, { headers: { authorization: `Bearer ${token}`, 'user-agent': 'haksterai-meta-agent/1.0' }, signal: signal() });
    const j = await json(r);
    if (!r.ok || !j.name) return { ok: false, error: j.message || `HTTP ${r.status}` };
    return { ok: true, account: 'u/' + j.name };
  },
  async post({ text, url, env, base }) {
    const token = await this.token(env, base);
    const title = String(text || '').split('\n')[0].slice(0, 300) || (url || 'Update');
    const r = await fetch(`${base || 'https://oauth.reddit.com'}/api/submit`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'haksterai-meta-agent/1.0' },
      body: new URLSearchParams({ api_type: 'json', sr: env.REDDIT_SUBREDDIT, kind: url ? 'link' : 'selftext', title, ...(url ? { url } : { text }) }).toString(),
      signal: signal(),
    });
    const j = await json(r);
    const errs = (j.json && j.json.errors) || [];
    const data = (j.json && j.json.data) || {};
    if (errs.length) return { ok: false, error: errs.map((e) => e.join(': ')).join('; ') };
    if (!data.url && !data.id) return { ok: false, error: `HTTP ${r.status}` };
    return { ok: true, id: data.id || data.name, url: data.url, text: text };
  },
};

const pinterest = {
  key: 'pinterest',
  label: 'Pinterest',
  media: 'image',
  public: true,
  env: ['PINTEREST_ACCESS_TOKEN', 'PINTEREST_BOARD_ID'],
  configured: (env) => missing(env, ['PINTEREST_ACCESS_TOKEN', 'PINTEREST_BOARD_ID']).length === 0,
  async verify(env, base) {
    const r = await fetch(`${base || 'https://api.pinterest.com'}/v5/user_account`, { headers: { authorization: `Bearer ${env.PINTEREST_ACCESS_TOKEN}` }, signal: signal() });
    const j = await json(r);
    if (!r.ok || !j.username) return { ok: false, error: j.message || `HTTP ${r.status}` };
    return { ok: true, account: '@' + j.username };
  },
  async post({ text, url, imageUrl, env, base }) {
    if (!imageUrl) return { ok: false, error: 'pinterest requires imageUrl (a public pin image)', needs: ['imageUrl'] };
    const body = compose(text, url, 500);
    const r = await fetch(`${base || 'https://api.pinterest.com'}/v5/pins`, {
      method: 'POST',
      headers: { authorization: `Bearer ${env.PINTEREST_ACCESS_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        board_id: env.PINTEREST_BOARD_ID,
        title: String(text || '').split('\n')[0].slice(0, 100) || 'Update',
        description: body,
        link: url || undefined,
        media_source: { source_type: 'image_url', url: imageUrl },
      }),
      signal: signal(),
    });
    const j = await json(r);
    if (!r.ok || !j.id) return { ok: false, error: j.message || `HTTP ${r.status}` };
    return { ok: true, id: j.id, url: `https://www.pinterest.com/pin/${j.id}/`, text: body };
  },
};

const tiktok = {
  key: 'tiktok',
  label: 'TikTok',
  media: 'video',
  public: true,
  env: ['TIKTOK_ACCESS_TOKEN'],
  configured: (env) => missing(env, ['TIKTOK_ACCESS_TOKEN']).length === 0,
  unproven: true,
  async verify(env, base) {
    const r = await fetch(`${base || 'https://open.tiktokapis.com'}/v2/user/info/?fields=display_name`, { headers: { authorization: `Bearer ${env.TIKTOK_ACCESS_TOKEN}` }, signal: signal() });
    const j = await json(r);
    const d = j.data && j.data.user;
    if (!r.ok || !d) return { ok: false, error: (j.error && j.error.message) || `HTTP ${r.status}` };
    return { ok: true, account: d.display_name };
  },
  async post({ text, url, videoUrl, env, base }) {
    if (!videoUrl) return { ok: false, error: 'tiktok requires videoUrl (a hosted video the API can pull)', needs: ['videoUrl'] };
    const body = compose(text, url, 2200);
    const r = await fetch(`${base || 'https://open.tiktokapis.com'}/v2/post/publish/content/init/`, {
      method: 'POST',
      headers: { authorization: `Bearer ${env.TIKTOK_ACCESS_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        post_info: { title: body, privacy_level: 'PUBLIC_TO_EVERYONE', disable_comment: false },
        source_info: { source: 'PULL_FROM_URL', video_url: videoUrl },
      }),
      signal: signal(),
    });
    const j = await json(r);
    const id = j.data && j.data.publish_id;
    if (!r.ok || !id) return { ok: false, error: (j.error && j.error.message) || `HTTP ${r.status}` };
    return { ok: true, id, text: body };
  },
};

const youtube = {
  key: 'youtube',
  label: 'YouTube',
  media: 'video',
  public: true,
  env: ['YOUTUBE_ACCESS_TOKEN'],
  configured: (env) => missing(env, ['YOUTUBE_ACCESS_TOKEN']).length === 0,
  unproven: true,
  async verify(env, base) {
    const r = await fetch(`${base || 'https://www.googleapis.com'}/youtube/v3/channels?part=snippet&mine=true`, { headers: { authorization: `Bearer ${env.YOUTUBE_ACCESS_TOKEN}` }, signal: signal() });
    const j = await json(r);
    const ch = j.items && j.items[0];
    if (!r.ok || !ch) return { ok: false, error: (j.error && j.error.message) || `HTTP ${r.status}` };
    return { ok: true, account: ch.snippet.title };
  },
  /* Resumable upload: HEAD the hosted video, init a session, then PUT the
   * bytes through. Refuses over 200 MB rather than buffering a large file. */
  async post({ text, url, videoUrl, env, base }) {
    if (!videoUrl) return { ok: false, error: 'youtube requires videoUrl (a hosted video file)', needs: ['videoUrl'] };
    const head = await fetch(videoUrl, { method: 'HEAD', signal: signal() });
    const len = Number(head.headers.get('content-length') || 0);
    if (!head.ok || !len) return { ok: false, error: 'videoUrl did not return a Content-Length; cannot start a resumable upload' };
    if (len > 200 * 1024 * 1024) return { ok: false, error: `video is ${Math.round(len / 1048576)} MB; over the 200 MB upload cap` };
    const title = (String(text || '').split('\n')[0] || 'Update').slice(0, 100);
    const init = await fetch(`${base || 'https://www.googleapis.com'}/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status`, {
      method: 'POST',
      headers: { authorization: `Bearer ${env.YOUTUBE_ACCESS_TOKEN}`, 'content-type': 'application/json', 'x-upload-content-length': String(len), 'x-upload-content-type': head.headers.get('content-type') || 'video/mp4' },
      body: JSON.stringify({ snippet: { title, description: compose(text, url, 5000) }, status: { privacyStatus: 'public' } }),
      signal: signal(),
    });
    const session = init.headers.get('location');
    if (!init.ok || !session) { const j = await json(init); return { ok: false, step: 'init', error: (j.error && j.error.message) || `HTTP ${init.status}` }; }
    const video = await fetch(videoUrl, { signal: signal() });
    if (!video.ok || !video.body) return { ok: false, step: 'download', error: `HTTP ${video.status}` };
    const put = await fetch(session, { method: 'PUT', headers: { 'content-length': String(len), 'content-type': head.headers.get('content-type') || 'video/mp4' }, body: video.body, duplex: 'half', signal: AbortSignal.timeout(600000) });
    const j = await json(put);
    if (!put.ok || !j.id) return { ok: false, step: 'upload', error: (j.error && j.error.message) || `HTTP ${put.status}` };
    return { ok: true, id: j.id, url: `https://youtu.be/${j.id}`, text: text };
  },
};

const ADAPTERS = [x, linkedin, threads, mastodon, discord, reddit, pinterest, tiktok, youtube];
const BY_KEY = Object.fromEntries(ADAPTERS.map((a) => [a.key, a]));

function keys() { return ADAPTERS.map((a) => a.key); }
function get(key) { return BY_KEY[key] || null; }

/** Configured / not, by name only — never a value. */
function describe(env) {
  const e = env || process.env;
  return ADAPTERS.map((a) => {
    const need = missing(e, a.env);
    return { key: a.key, label: a.label, media: a.media, public: a.public, configured: need.length === 0, needs: need, unproven: Boolean(a.unproven) };
  });
}

async function verifyAll(env, base) {
  const e = env || process.env;
  const out = [];
  for (const a of ADAPTERS) {
    const need = missing(e, a.env);
    if (need.length) { out.push({ key: a.key, label: a.label, configured: false, ok: false, needs: need }); continue; }
    try { out.push({ key: a.key, label: a.label, configured: true, ...(await a.verify(e, base)) }); }
    catch (err) { out.push({ key: a.key, label: a.label, configured: true, ok: false, error: err.message }); }
  }
  return out;
}

async function post(key, opts) {
  const a = get(key);
  if (!a) return { ok: false, platform: key, error: `unknown platform '${key}' (expected ${keys().join(', ')})` };
  const o = opts || {};
  const env = o.env || process.env;
  const need = missing(env, a.env);
  if (need.length) return { ok: false, platform: key, configured: false, error: `not configured — set ${need.join(' + ')}`, needs: need };
  try { return { platform: key, ...(await a.post({ ...o, env })) }; }
  catch (err) { return { ok: false, platform: key, error: err.message }; }
}

module.exports = { ADAPTERS, keys, get, describe, verifyAll, post, compose, missing };
