'use strict';

/**
 * tempMail — disposable inbound mailboxes for passwordless signups.
 *
 * Owner (2026-11-30): "we suppose to be able to sign up for anything we have
 * captcha all the above" / "i have gureuillamail".
 *
 * WHY THIS EXISTS: a magic-link / email-code signup is only completable if a
 * human can read the message. Our own `mail.js` monitor reads *our* IMAP and
 * Gmail accounts — it cannot mint a throwaway address for a third-party signup.
 * This module does exactly that against Guerrilla Mail's public JSON API: it
 * creates an inbox, lists it, fetches a message body, extracts links/codes and
 * can wait for a message matching a pattern. No dependencies, no key, no
 * credential of ours is involved.
 *
 * HONEST LIMITS — read these before promising a signup will work:
 *   - This solves the RECEIVING half only. A service that gates signup behind a
 *     Cloudflare *managed challenge* (a risk score, not an image) still cannot
 *     be completed from this box; that is their bot management, not a mail
 *     problem. We do not script around it.
 *   - Many services block known disposable domains (guerrillamail*, etc). If a
 *     service silently rejects the address, that is theirs to enforce; use a
 *     real mailbox via `mail.js` for those.
 *   - A session expires (~1 h after creation). Keep the sidToken; it, not the
 *     address, is the handle. Nothing here is written to disk; a sidToken is a
 *     disposable session handle, never one of our secrets (§9, §23, §31).
 *
 * NETWORK IS UNTRUSTED: every value returned is parsed defensively; a failed or
 * non-JSON response throws a labelled error rather than returning a made-up
 * mailbox (§10, §13).
 */

const BASE = 'https://api.guerrillamail.com/ajax.php';
const SITE = 'guerrillamail.com';
const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/131.0.0.0 Safari/537.36';
const DEFAULT_TIMEOUT_MS = 20000;

function slugAlias(input) {
  const s = String(input || '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, '')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 24);
  return s || 'haksterai';
}

async function api(params, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const qs = new URLSearchParams({ ...params, lang: 'en', site: SITE });
  const res = await fetch(`${BASE}?${qs.toString()}`, {
    headers: { 'user-agent': UA, accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`guerrilla http ${res.status}`);
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('guerrilla non-json response');
  }
  return data;
}

/** Create a disposable inbox. Returns { address, sidToken, expiresAt }. */
async function createInbox({ alias, timeoutMs } = {}) {
  const d = await api(
    { f: 'get_email_address', ip: '127.0.0.1', agent: 'haksterAI' },
    timeoutMs
  );
  if (!d || !d.email_addr || !d.sid_token) {
    throw new Error('guerrilla did not return an address');
  }
  let address = d.email_addr;
  const sidToken = d.sid_token;
  if (alias) {
    const s = await api(
      { f: 'set_email_user', email_user: slugAlias(alias), sid_token: sidToken },
      timeoutMs
    );
    if (s && s.email_addr) address = s.email_addr;
  }
  const born = Number(d.email_timestamp) || Math.floor(Date.now() / 1000);
  return { address, sidToken, expiresAt: born + 3600 };
}

function normalizeList(payload) {
  const list = (payload && Array.isArray(payload.list)) ? payload.list : [];
  return list
    .filter((m) => m && typeof m === 'object')
    .map((m) => ({
      id: m.mail_id ?? m.id ?? null,
      from: m.mail_from || '',
      subject: m.mail_subject || '',
      excerpt: m.mail_excerpt || '',
      date: m.mail_date || '',
      read: !!m.mail_read,
    }))
    .filter((m) => m.id !== null);
}

/** List the inbox. Returns an array of { id, from, subject, excerpt, date, read }. */
async function listMessages(sidToken, { timeoutMs } = {}) {
  const d = await api(
    { f: 'get_email_list', offset: '0', sid_token: sidToken },
    timeoutMs
  );
  return normalizeList(d);
}

/** Fetch one message. Returns { id, from, subject, text, html, links }. */
async function fetchMessage(sidToken, id, { timeoutMs } = {}) {
  const d = await api(
    { f: 'fetch_email', email_id: String(id), sid_token: sidToken },
    timeoutMs
  );
  const html = typeof d.mail_body === 'string' ? d.mail_body : '';
  const text = stripHtml(html);
  return {
    id: d.mail_id ?? id,
    from: d.mail_from || '',
    subject: d.mail_subject || '',
    text,
    html,
    links: extractLinks(text + '\n' + html),
  };
}

/** All http(s) URLs in a blob, de-duplicated, in first-seen order. */
function extractLinks(blob) {
  const out = [];
  const seen = new Set();
  const re = /https?:\/\/[^\s"'<>)\]]+/gi;
  let m;
  const s = String(blob || '');
  while ((m = re.exec(s)) !== null) {
    const url = m[0].replace(/[.,;:]+$/, '');
    if (!seen.has(url)) {
      seen.add(url);
      out.push(url);
    }
  }
  return out;
}

/** First link whose URL matches `pattern` (string or RegExp), else null. */
function firstLink(links, pattern) {
  const re = pattern instanceof RegExp ? pattern : new RegExp(pattern, 'i');
  for (const url of links || []) {
    if (re.test(url)) return url;
  }
  return null;
}

function stripHtml(html) {
  return String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Wait for a message whose subject+body matches `pattern`.
 * `skipIds` are inbox ids already seen (so a second call waits for something new).
 * Returns the matching message (as from fetchMessage) or null on timeout.
 */
async function waitForMessage(
  sidToken,
  { pattern, skipIds = [], timeoutMs = 60000, intervalMs = 5000, fetchTimeoutMs } = {}
) {
  const src = pattern instanceof RegExp ? pattern.source : String(pattern || '.');
  const flags = pattern instanceof RegExp ? pattern.flags.replace(/[gy]/g, '') : 'i';
  const re = new RegExp(src, flags);
  const skip = new Set(skipIds.map((v) => String(v)));
  const deadline = Date.now() + Math.max(1000, timeoutMs);
  while (Date.now() < deadline) {
    let list = [];
    try {
      list = await listMessages(sidToken, { timeoutMs: fetchTimeoutMs });
    } catch {
      list = [];
    }
    for (const item of list) {
      if (skip.has(String(item.id))) continue;
      if (!re.test(item.subject + ' ' + item.excerpt)) continue;
      try {
        const msg = await fetchMessage(sidToken, item.id, { timeoutMs: fetchTimeoutMs });
        if (re.test(msg.subject + ' ' + msg.text)) return msg;
      } catch {
        // try the next message; a transient fetch failure is not a match
      }
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise((r) => setTimeout(r, Math.min(intervalMs, remaining)));
  }
  return null;
}

module.exports = {
  createInbox,
  listMessages,
  fetchMessage,
  waitForMessage,
  extractLinks,
  firstLink,
  stripHtml,
  slugAlias,
};
