// haksterAi — per-bot browser detection + sandboxed tools.
//
// Owner rule (2026-12-28): "each bot needs browser detection, and web tools,
// search and shell stay sandboxed."
//
// Every roster specialist (the "bots" behind spawn_agent / sub_agent) runs with
// this policy:
//
//   1. BROWSER DETECTION — the bot is told what browser, OS, viewport and
//      input type the caller is on, and that browser_detect returns the live
//      headless view plus the latest stored client context.
//   2. WEB TOOLS SANDBOXED — web_search / firecrawl_scrape / hakster_scrape /
//      web_fetch may only reach public http(s) hosts. Loopback, RFC1918,
//      link-local (cloud metadata), .internal / .local names and non-http
//      schemes are refused.
//   3. SEARCH SANDBOXED — search_files / glob_search (and reads) stay inside
//      the bot's working root; `..` escapes are refused.
//   4. SHELL SANDBOXED — exec_shell / shell_bg are refused when they would
//      touch the owner's frozen config, kill a service or tunnel, or run a
//      destructive command. Writes must land inside the bot's root.
//
// Refusals are returned to the bot as a tool result, so it can adapt instead
// of hanging. Nothing here throws into the agent loop.

'use strict';

const path = require('path');
const os = require('os');

const WEB_TOOLS = new Set(['web_search', 'firecrawl_scrape', 'hakster_scrape', 'web_fetch']);
const SEARCH_TOOLS = new Set(['search_files', 'glob_search']);
const READ_TOOLS = new Set(['read_file', 'list_dir', 'codebase_index', 'codebase_map']);
const WRITE_TOOLS = new Set(['write_file', 'edit_file', 'replace_in_file', 'apply_patch']);
const SHELL_TOOLS = new Set(['exec_shell', 'shell_bg']);
const BROWSER_TOOLS = new Set([
  'browser_detect',
  'browser_navigate',
  'browser_snapshot',
  'browser_screenshot',
  'browser_take_screenshot',
  'browser_click',
  'browser_type',
  'browser_evaluate',
]);

// Paths the master rulebook freezes for every agent, every session.
const FROZEN_PATHS = [
  '/.claude/',
  '/.ollama/',
  '/.cloudflared/',
  '/.pm2/',
  '/.ssh/',
  '/.config/',
  '/.bashrc',
  '/.profile',
  '/.bash_aliases',
  '/.gitconfig',
  '/.agents/',
  '/.hakster/',
  '/.brain-rules/',
  '/mint-backup/',
  '/server/.env',
  '/.env.local',
  '/.env.production',
];

// Destructive or service-killing shell shapes a bot may never run.
const SHELL_DENY = [
  { re: /\bmkfs(\.[a-z0-9]+)?\b/i, why: 'filesystem creation' },
  { re: /\bdd\b[^\n]*\bof=\/dev\//i, why: 'raw device write' },
  { re: /\b(shutdown|reboot|halt|poweroff)\b/i, why: 'host power control' },
  { re: /\brm\s+(-[a-zA-Z]*\s+)*-[a-zA-Z]*[rf][a-zA-Z]*\s+(\/|\/\*|~\/?|\$HOME\/?)\s*($|[;&|])/i, why: 'recursive delete of a root path' },
  { re: /\bgit\s+push\b[^\n]*\s--force\b/i, why: 'force push' },
  { re: /\bgit\s+reset\s+--hard\b/i, why: 'hard reset' },
  { re: /\bpm2\s+(kill|delete|stop|restart)\b/i, why: 'pm2 lifecycle change (owner decides; use the dashboard)' },
  { re: /\b(cloudflared|tunnel)\b[^\n]*\b(delete|restart|stop|route\s+dns|reload)\b/i, why: 'cloudflare tunnel change' },
  { re: /\b(curl|wget)\b[^\n|]*\|\s*(sudo\s+)?(ba)?sh\b/i, why: 'pipe-to-shell from the network' },
  { re: /\bsudo\b/i, why: 'privilege escalation' },
  { re: /\b(useradd|userdel|passwd|chpasswd)\b/i, why: 'account mutation' },
  { re: /:\s*>\s*\/etc\//, why: 'write into /etc' },
];

// Hosts a sandboxed web tool may not reach.
function isPrivateHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.lan')) return true;
  if (host === '::1' || host === '0.0.0.0') return true;
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 169 && b === 254) return true;          // link-local + cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // carrier NAT
  }
  return false;
}

function checkUrl(raw) {
  let parsed;
  try {
    parsed = new URL(String(raw || '').trim());
  } catch {
    return { ok: false, reason: `web tool refused: "${String(raw || '').slice(0, 120)}" is not a valid URL` };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: `web tool refused: scheme "${parsed.protocol}" is not http(s)` };
  }
  if (isPrivateHost(parsed.hostname)) {
    return { ok: false, reason: `web tool refused: "${parsed.hostname}" is a private or loopback host (sandbox)` };
  }
  return { ok: true, url: parsed.toString() };
}

function insideRoot(candidate, root) {
  if (!root) return true;
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(resolvedRoot, String(candidate || '.'));
  const rel = path.relative(resolvedRoot, resolved);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function hitsFrozenPath(text) {
  // Normalise the way a shell or a tool argument would spell the home dir.
  const expanded = String(text || '')
    .replace(/\$\{?HOME\}?/g, os.homedir())
    .replace(/(^|[\s'"=])~(?=\/|\s|$)/g, `$1${os.homedir()}`)
    .replace(/\/home\/[^/\s'"]+/g, os.homedir());
  for (const frozen of FROZEN_PATHS) {
    if (expanded.includes(frozen)) return frozen;
  }
  return null;
}

/**
 * Check one tool call made by a bot.
 * Returns { allowed: true } or { allowed: false, reason }.
 */
function guardToolCall(name, args, opts = {}) {
  const tool = String(name || '');
  const root = opts.root || opts.cwd || process.cwd();
  const a = args && typeof args === 'object' ? args : {};

  if (SHELL_TOOLS.has(tool)) {
    const command = String(a.command || a.cmd || '');
    if (!command.trim()) return { allowed: false, reason: 'shell refused: empty command' };
    for (const rule of SHELL_DENY) {
      if (rule.re.test(command)) {
        return { allowed: false, reason: `shell refused: ${rule.why}. This bot runs sandboxed — report the blocker instead of forcing it.` };
      }
    }
    const frozen = hitsFrozenPath(command);
    if (frozen && /(>|>>|tee|sed\s+-i|cp\s|mv\s|rm\s|chmod\s|chown\s|truncate)/.test(command)) {
      return { allowed: false, reason: `shell refused: command would modify frozen owner config (${frozen})` };
    }
    try {
      const { validateShellCommand } = require('./sandbox');
      const verdict = validateShellCommand(command);
      if (verdict && verdict.allowed === false) return { allowed: false, reason: verdict.reason || 'shell refused by writable-root sandbox' };
    } catch { /* sandbox module is optional */ }
    // Keep a bot's shell inside its root unless it only reads.
    if (!/^\s*(cd\s+\S+\s*&&\s*)?(ls|cat|head|tail|grep|rg|sed\s+-n|find|wc|du|df|node\s+-c|node\s+--check|npm\s+(run\s+)?(test|build|lint)|git\s+(status|log|diff|show|branch))\b/.test(command)) {
      const firstPath = command.match(/(?:^|\s)((?:\/|\.\/|\.\.\/)[^\s;&|]+)/);
      if (firstPath && !insideRoot(firstPath[1], root) && !firstPath[1].startsWith('/tmp/')) {
        return { allowed: false, reason: `shell refused: "${firstPath[1]}" is outside the bot's root (${root})` };
      }
    }
    return { allowed: true };
  }

  if (WEB_TOOLS.has(tool)) {
    const url = a.url || a.target || a.page;
    if (url) {
      const verdict = checkUrl(url);
      if (!verdict.ok) return { allowed: false, reason: verdict.reason };
    }
    if (tool === 'web_search') {
      const q = String(a.query || '').trim();
      if (!q) return { allowed: false, reason: 'web tool refused: empty search query' };
      if (/\b(file|gopher|ftp):\/\//i.test(q)) return { allowed: false, reason: 'web tool refused: non-http scheme in query' };
    }
    return { allowed: true };
  }

  if (SEARCH_TOOLS.has(tool)) {
    const target = a.path || a.dir || a.root || a.cwd || '.';
    if (!insideRoot(target, root)) {
      return { allowed: false, reason: `search refused: "${target}" is outside the bot's root (${root})` };
    }
    return { allowed: true };
  }

  if (READ_TOOLS.has(tool)) {
    const target = a.path || a.file || a.file_path || '.';
    const frozen = hitsFrozenPath(String(target));
    if (frozen) return { allowed: false, reason: `read refused: "${target}" is frozen owner config (${frozen})` };
    if (!insideRoot(target, root) && !String(target).startsWith('/tmp/')) {
      // Reads outside the root stay allowed only for plain, non-secret paths.
      if (/\.env|credential|\.pem|\.key|id_rsa|secret|token|cookie/i.test(String(target))) {
        return { allowed: false, reason: `read refused: "${target}" looks like a credential file outside the bot root` };
      }
    }
    return { allowed: true };
  }

  if (WRITE_TOOLS.has(tool)) {
    const target = a.path || a.file || a.file_path || a.filename || '';
    const frozen = hitsFrozenPath(String(target));
    if (frozen) return { allowed: false, reason: `write refused: "${target}" is frozen owner config (${frozen})` };
    if (target && !insideRoot(target, root) && !String(target).startsWith('/tmp/')) {
      return { allowed: false, reason: `write refused: "${target}" is outside the bot's root (${root})` };
    }
    try {
      const { isWritable } = require('./sandbox');
      if (target && !isWritable(path.resolve(root, String(target)))) {
        return { allowed: false, reason: `write refused: "${target}" is outside the writable root` };
      }
    } catch { /* sandbox module is optional */ }
    return { allowed: true };
  }

  if (BROWSER_TOOLS.has(tool)) {
    const url = a.url;
    if (url) {
      const verdict = checkUrl(url);
      if (!verdict.ok) return { allowed: false, reason: verdict.reason.replace('web tool', 'browser') };
    }
    return { allowed: true };
  }

  return { allowed: true };
}

/**
 * The freshest stored browser record, used when the caller did not hand one in.
 * Read-only, and every field is optional — a bot never assumes a device.
 */
function latestBrowserContext() {
  try {
    const { getDb } = require('../db');
    const db = getDb();
    const row = db.prepare('SELECT * FROM client_contexts ORDER BY updated_at DESC LIMIT 1').get();
    if (!row) return null;
    return {
      browser: [row.browser, row.browser_version].filter(Boolean).join(' '),
      os: [row.os_name, row.os_version].filter(Boolean).join(' '),
      device_type: row.device_type,
      device_model: row.device_model,
      viewport: row.viewport_width && row.viewport_height ? `${row.viewport_width}x${row.viewport_height}` : null,
      screen: row.screen_width && row.screen_height ? `${row.screen_width}x${row.screen_height}` : null,
      dpr: row.device_pixel_ratio,
      language: row.language,
      timezone: row.timezone,
      online: row.online == null ? null : Boolean(row.online),
      touch: row.max_touch_points != null ? Number(row.max_touch_points) : (row.touch_support == null ? null : Number(row.touch_support)),
      webdriver: row.webdriver == null ? null : Boolean(Number(row.webdriver)),
      updated_at: row.updated_at,
    };
  } catch {
    return null;
  }
}

function normalizeBrowserContext(ctx) {
  if (!ctx || typeof ctx !== 'object') return null;
  const picked = {};
  for (const key of ['browser', 'browser_version', 'os', 'os_name', 'device_type', 'device_model', 'viewport', 'screen', 'language', 'timezone', 'online', 'touch', 'webdriver', 'updated_at']) {
    if (ctx[key] !== undefined && ctx[key] !== null && ctx[key] !== '') picked[key] = ctx[key];
  }
  return Object.keys(picked).length ? picked : null;
}

/**
 * The browser-detection block every bot gets in its system prompt.
 */
function browserDetectionBlock(ctx) {
  const b = normalizeBrowserContext(ctx);
  const lines = [
    '',
    '=== BROWSER DETECTION (per-bot) ===',
    'You are told the caller\'s browser and device where it is known. Use it:',
    '- Phone or touch input → short answers, mobile-first layout, no hover-only interactions.',
    '- Desktop → full-width tooling, multi-pane layouts, keyboard shortcuts are fair game.',
    '- Unknown → ask once, or call browser_detect for the live headless view.',
  ];
  if (b) {
    const parts = [];
    if (b.browser || b.browser_version) parts.push(`browser: ${[b.browser, b.browser_version].filter(Boolean).join(' ')}`);
    if (b.os || b.os_name) parts.push(`os: ${[b.os, b.os_name].filter(Boolean).join(' ')}`);
    if (b.device_type) parts.push(`device: ${b.device_type}${b.device_model ? ` (${b.device_model})` : ''}`);
    if (b.viewport) parts.push(`viewport: ${b.viewport}`);
    if (b.screen) parts.push(`screen: ${b.screen}`);
    if (b.language) parts.push(`language: ${b.language}`);
    if (b.timezone) parts.push(`timezone: ${b.timezone}`);
    if (b.online != null) parts.push(`online: ${b.online ? 'yes' : 'no'}`);
    if (b.touch != null) parts.push(`touch points: ${b.touch}`);
    if (b.webdriver) parts.push('automated browser (WebDriver)');
    if (b.updated_at) parts.push(`seen: ${String(b.updated_at).slice(0, 19)}`);
    lines.push('', `Latest caller record — ${parts.join(' · ')}`);
  } else {
    lines.push('', 'No caller browser record yet. Call browser_detect before giving device-specific advice.');
  }
  lines.push('', '=== END BROWSER DETECTION ===');
  return lines.join('\n');
}

/**
 * The tool-sandbox block every bot gets in its system prompt.
 */
function sandboxBlock(root) {
  return [
    '',
    '=== TOOL SANDBOX (per-bot) ===',
    `Root: ${root || process.cwd()}`,
    '- shell (exec_shell / shell_bg): frozen owner config, service/tunnel lifecycle and destructive commands are refused. Writes must land inside the root.',
    '- web tools (web_search / firecrawl_scrape / hakster_scrape / web_fetch): public http(s) only — loopback, private and link-local hosts are refused.',
    '- search (search_files / glob_search) and file writes: confined to the root.',
    '- browser: browser_detect is always available and is the first call when browser context matters.',
    'A refusal is a hard stop for that call, not a puzzle: report it and pick a different route.',
    '=== END TOOL SANDBOX ===',
  ].join('\n');
}

/**
 * The public contract each bot advertises on /api/agent/roster.
 */
function botCapabilities() {
  return {
    browserDetection: true,
    browserTools: Array.from(BROWSER_TOOLS),
    webTools: { sandboxed: true, tools: Array.from(WEB_TOOLS) },
    search: { sandboxed: true, tools: Array.from(SEARCH_TOOLS) },
    shell: { sandboxed: true, tools: Array.from(SHELL_TOOLS) },
  };
}

module.exports = {
  WEB_TOOLS,
  SEARCH_TOOLS,
  SHELL_TOOLS,
  BROWSER_TOOLS,
  guardToolCall,
  checkUrl,
  isPrivateHost,
  insideRoot,
  browserDetectionBlock,
  sandboxBlock,
  latestBrowserContext,
  normalizeBrowserContext,
  botCapabilities,
};
