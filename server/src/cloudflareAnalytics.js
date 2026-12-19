'use strict';

// Cloudflare GraphQL Analytics API adapter. Credentials are read in-process only
// — never returned to callers, logged or put in a command line (§9, §23).
//
// Best-effort source order (owner, 2026-11-22: "need traffic working at all
// times"): the real numbers come from first-party counters in siteAnalytics.js,
// always. This adapter only enriches the dashboard when a working token exists.
// The owner's silent secret store ~/.secrets.env (export KEY=value, mode 600) is
// authoritative for the token, because it is re-read on every call: pm2 freezes
// the environment a process was started with, so a token rotated in the store
// would otherwise be shadowed by a dead value captured at boot (measured
// 2026-12-06). The process environment stays the fallback for a box with no store.
const fs = require('fs');
const os = require('os');
const path = require('path');

// The Cloudflare API sits behind an IP allowlist that blocked IPv6 before
// (error 9109); prefer IPv4 for this process's lookups.
try { require('node:dns').setDefaultResultOrder('ipv4first'); } catch {}

const ENDPOINT = 'https://api.cloudflare.com/client/v4/graphql';
const SECRETS_FILE = path.join(os.homedir(), '.secrets.env');
// The zone this dashboard reports on. A zone tag is not a secret and it is
// fixed per project, so it is the default here — otherwise the admin card
// reads "token found but no zone ID configured" and never asks Cloudflare at
// all. CLOUDFLARE_ZONE_ID in the environment or the silent secret store still
// wins, so a renamed zone or a second box needs no code edit.
const DEFAULT_ZONE = '32d75d5e2fa86cacc4917077e9a10942';
const QUERY = `query HaksterTraffic($zoneTag: string, $start: Time, $end: Time) {
  viewer { zones(filter: { zoneTag: $zoneTag }) {
    totals: httpRequestsAdaptiveGroups(limit: 1, filter: { datetime_geq: $start, datetime_lt: $end, requestSource: "eyeball" }) {
      count sum { visits edgeResponseBytes }
    }
    pages: httpRequestsAdaptiveGroups(limit: 8, orderBy: [count_DESC], filter: { datetime_geq: $start, datetime_lt: $end, requestSource: "eyeball" }) {
      count sum { visits } dimensions { clientRequestPath }
    }
  } }
}`;

let cached = null;
let cachedAt = 0;
let inflight = null;

// Parse `export NAME=value` lines without ever echoing a value.
function readSecretsFile() {
  const out = {};
  let raw = '';
  try { raw = fs.readFileSync(SECRETS_FILE, 'utf8'); } catch { return out; }
  for (const line of raw.split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[m[1]] = value;
  }
  return out;
}

function config() {
  const envToken = String(process.env.CLOUDFLARE_API_TOKEN || '').trim();
  const envZone = String(process.env.CLOUDFLARE_ZONE_ID || '').trim();
  const envAccount = String(process.env.CLOUDFLARE_ACCOUNT_ID || '').trim();
  const fallback = readSecretsFile();
  // Store first, environment second: see the header note — a frozen pm2 env
  // must not shadow a token the owner has already rotated.
  const token = String(fallback.CLOUDFLARE_API_TOKEN || '').trim() || envToken;
  const zone = envZone || String(fallback.CLOUDFLARE_ZONE_ID || fallback.CF_ZONE_ID || DEFAULT_ZONE).trim();
  const account = envAccount || String(fallback.CLOUDFLARE_ACCOUNT_ID || '').trim();
  return { token, zone, account };
}

async function getSummary() {
  const { token, zone } = config();
  if (!token) {
    return { connected: false, configured: false, message: 'No Cloudflare API token on the server; first-party traffic is shown instead.' };
  }
  if (!zone) {
    return { connected: false, configured: false, message: 'Cloudflare token found but no zone ID configured; first-party traffic is shown instead.' };
  }
  if (cached && Date.now() - cachedAt < 60000) return cached;
  if (inflight) return inflight;
  inflight = (async () => {
    const end = new Date();
    const start = new Date(end.getTime() - 15 * 60 * 1000);
    const res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: QUERY, variables: { zoneTag: zone, start: start.toISOString(), end: end.toISOString() } }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      // A 401 carries Cloudflare's own code in the body (10000 authentication
      // error, 9109 IP not allowed); keep it, because "HTTP 401" alone does not
      // tell the owner whether to fix the token or its IP allowlist.
      let detail = '';
      try {
        const body = await res.json();
        detail = (body?.errors || []).map((e) => `${e.code != null ? e.code + ' ' : ''}${String(e.message || '').trim()}`).filter(Boolean).join('; ').slice(0, 240);
      } catch {}
      throw new Error(`Cloudflare Analytics returned HTTP ${res.status}${detail ? ' (' + detail + ')' : ''}`);
    }
    const json = await res.json();
    if (json.errors?.length) {
      // Cloudflare answers HTTP 200 with an errors[] on a refusal, and the code
      // is the whole diagnosis: 10000/1000 = token not accepted, 9109 = token
      // valid but this server's IP is not on its allowlist. Naming them makes
      // the admin card actionable instead of "check permissions and zone ID".
      const detail = json.errors
        .map((e) => `${e.code != null ? e.code + ' ' : ''}${String(e.message || '').trim()}`.trim())
        .filter(Boolean).join('; ').slice(0, 240);
      throw new Error(`Cloudflare rejected the query${detail ? ' (' + detail + ')' : ''}. A token must allow this server's IP and read Analytics for the zone.`);
    }
    const zoneData = json.data?.viewer?.zones?.[0];
    if (!zoneData) throw new Error('Cloudflare Analytics returned no zone data.');
    const total = zoneData.totals?.[0] || {};
    const result = {
      connected: true,
      configured: true,
      generatedAt: new Date().toISOString(),
      window: 'rolling 15m; eyeball traffic only',
      requests15m: Number(total.count || 0),
      visits15m: Number(total.sum?.visits || 0),
      edgeBytes15m: Number(total.sum?.edgeResponseBytes || 0),
      topPages: (zoneData.pages || []).map((row) => ({
        path: String(row.dimensions?.clientRequestPath || '/').split(/[?#]/, 1)[0].slice(0, 120),
        requests: Number(row.count || 0), visits: Number(row.sum?.visits || 0),
      })),
    };
    cached = result;
    cachedAt = Date.now();
    return result;
  })().catch((error) => ({ connected: false, configured: true, message: error.message }))
    .finally(() => { inflight = null; });
  return inflight;
}

/** The last summary already in hand, without awaiting anything.
 *  `fresh` marks a reading inside the 60 s window; `null` means no reading was
 *  ever taken. A missing token/zone is answered here without a network call, so
 *  an unconfigured box still explains itself instantly. The admin route uses
 *  this so its response never sits on Cloudflare: a request held open for
 *  seconds is what the failover router reads as a dead server, and that is what
 *  made the traffic card time out and then reconnect. */
function peek() {
  const { token, zone } = config();
  if (!token) return { connected: false, configured: false, fresh: true, message: 'No Cloudflare API token on the server; first-party traffic is shown instead.' };
  if (!zone) return { connected: false, configured: false, fresh: true, message: 'Cloudflare token found but no zone ID configured; first-party traffic is shown instead.' };
  if (!cached) return null;
  const ageMs = Date.now() - cachedAt;
  return { ...cached, ageMs, fresh: ageMs < 60000 };
}

module.exports = { getSummary, peek };
