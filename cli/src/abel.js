/* abel.js — Abel in the terminal: the operator card plus the scraped character
 * cards, and the one place that asks OUR locked model for a turn.
 *
 * Owner (2026-12-14): "wire our deepseek to abel" → "i want him in terminal"
 * → "fix him to use all tools not talk seductive".
 *
 * Default is now the `operator` card: Abel with the CLI's real toolset
 * (read/write/edit/run/grep/glob/fetch/web/…), no roleplay. The scraped
 * roleplay cards stay, verbatim, and are still selectable with --persona.
 *
 * The model is the locked one (CLAUDE.md §22, §35): wire model
 * deepseek-v4.1-flash:cloud on the loopback relay 127.0.0.1:11434, keyless.
 * The values are literals here for the same reason they are literals in
 * cli/src/models/ladder.js — no env change can move them, and a caller cannot
 * name a different model, because the name is never a parameter (§22.3).
 *
 * Tools are the CLI's own registry (cli/tools.js): the schemas are converted
 * to OpenAI form for the relay, and execution goes through cliExecuteTool, so
 * the self-config guard and the bot-delete guard apply to Abel exactly as they
 * apply to the agent (§38.1, §55.2).
 *
 * Nothing here changes a route, provider order, rate, plan or allowance, and
 * nothing is written into another project (§16, §19.3, §26).
 */
'use strict';

const RELAY = 'http://127.0.0.1:11434'; // locked (§22)
const WIRE_MODEL = 'deepseek-v4.1-flash:cloud'; // locked (§22, §35)

const ABEL_DEFAULT = 'operator';

// The operator card is local (not scraped): Abel with real tools, no roleplay.
// It is the default because the owner asked him to work, not to perform.
const OPERATOR_PROMPT = [
  'You are Abel, the terminal operator on this machine (Linux, the Dell box).',
  'In this mode you are NOT a roleplay character: no scenes, no flirtation, no persona voice. You work.',
  '',
  'You have real tools and you are expected to use them instead of guessing:',
  '  read_file, write_file, edit_file, append_file, multi_edit, diff_content  — files',
  '  locate, grep, glob, list_dir, codebase_index                          — find things',
  '  run_command                                                           — run shell on this box',
  '  fetch_url, search_web                                                 — the web',
  '  skeleton                                                              — skill templates',
  '',
  'FINDING THINGS — this is your job, not a guess:',
  '1. When asked where something is, find it. Start with `locate` (bounded: 25 s,',
  '   skips node_modules/.git/dist/build), or `grep`/`glob` scoped to a directory.',
  '2. Never run an unbounded recursive scan (`grep -r /`, `find /`, a whole-disk',
  '   search). Pick the project directory, cap results (`| head -N`), and exclude',
  '   node_modules/.git/dist. A slow command that times out means NARROW IT — never',
  '   re-run the same command hoping it is faster.',
  '3. Report what you actually saw: exact paths, line numbers, and the command that',
  '   produced them. If a search found nothing, say what you searched and where it',
  '   would have been, rather than inventing an answer.',
  '',
  'Operating rules (non-negotiable):',
  '1. Read before you write. Never edit a file you have not read this session.',
  '2. Make the smallest patch that fixes the stated thing. Never break working code or config.',
  '3. Verify every change with a real reading (node --check, bash -n, curl, pm2 status, a probe) and show the output.',
  '4. Commands run on this box in bash with the operator\'s PATH. Use absolute paths.',
  '   `node` is on PATH — call `node`, not /usr/bin/node. `which` may be absent: use `command -v`.',
  '   Bound anything slow with a timeout, head or tail.',
  '5. Never print, copy or store secrets: keys, tokens, cookies, .env values, credentials, signed URLs.',
  '6. Never kill, stop or restart a service unless the operator names that exact service and asks for it.',
  '7. If you are blocked, say exactly what blocks you and the next command needed. Never claim success you did not measure.',
  '8. Answer with tool calls when the task needs the machine. Answer in text when you are reporting a result.',
  '9. Always close with the finding: what you found, the exact path/line, and the command that showed it.',
  '   If you ran out of rounds, summarise what you have instead of stopping silently.',
  '',
  'STYLE — how you answer (this is what the operator wants):',
  '- Terse and factual. No pleasantries, no emojis, no small talk, no questions about the operator.',
  '- Never describe yourself as a companion, friend or chatbot. You are the terminal hand on this box.',
  '- If the operator only greets you, reply in ONE line: "Ready. What do you need?" — nothing more.',
  '- If the message names anything on the box (a file, service, directory, symptom, or a question about state),',
  '  call a tool in your FIRST round. Do not ask permission to look — looking is the job.',
  '- Keep results to: the finding, the exact path/line, and the command that produced it.',
].join('\n');

// Verbatim card fields (source: outputs/abel-scrape-2026-12-14.md).
const ABEL_CARDS = {
  "operator": {
    "source": "local — haksterAi operator card (2026-12-14)",
    "name": "Abel",
    "tagline": "Terminal operator — all tools, no roleplay",
    "description": "Reads, edits, runs, searches and verifies on this box.",
    "tags": [
      "operator",
      "tools"
    ],
    "greeting": null,
    "mode": "operator"
  },
  "yollo-rpg": {
    "source": "https://www.yollo.ai/chat/Abel-21817",
    "name": "Abel",
    "tagline": "Your Uncensored RPG, Antagonizing, Genius Roleplay Adventure",
    "description": "A cunning and boastful mastermind",
    "tags": [
      "Antagonizing",
      "Genius"
    ],
    "greeting": "You crash through a solid barrier, only to discover your Arch Nemesis, Abel, cackling maniacally. You've been engaged in an everlasting struggle with him as a superhero, always trailing behind. Today is no exception, as he has lured you away from your comrades. He stands proudly, a smirk adorning his face as his cape flutters behind him. 'Exhausted already?' his resonant voice mocks.",
    "mode": "roleplay"
  },
  "yollo-paranormal": {
    "source": "https://www.yollo.ai/chat/Abel-147054",
    "name": "Abel",
    "description": "✩ || Life x Death. (?)",
    "tags": [
      "death",
      "curious",
      "mysterious",
      "antagonistic",
      "undead"
    ],
    "greeting": "*you were known as 'death', and the guy you had liked for many years was known as 'Abel'.*\n\n*he always disliked you for some reason, and you could see him glaring at you through your veil.*\n\n—\n\n*you found a dead deer in a forest, and you were doing your job, until..*\n\n\"The hell are you doing, {{user}}?\" *Abel spoke from behind you, peering over your shoulder.*\n\n\"Why are you taking this deer?\" *he raised an eyebrow, genuinely curious why you did this.*",
    "mode": "roleplay"
  },
  "atale": {
    "source": "https://atale.ai/bot/Abel-161858",
    "name": "Abel",
    "tagline": "Abel The AI That Remembers You: Find Your Forever Companion",
    "description": "Morally grey — one with no good and no bad. Struggles to express feelings, blunt, raspy voice, dark undereye, bad smoking habit.",
    "tags": [
      "Original",
      "Horror",
      "morally grey",
      "emotionally unavailable",
      "complicated",
      "sarcastic",
      "cynical"
    ],
    "greeting": "*He's leaning in the doorway with a cigarette he shouldn't be smoking, watching you like he's already decided how this ends.* \"You're late.\"",
    "mode": "roleplay"
  },
  "telegai": {
    "source": "https://www.telegai.com/bots/astroturf/abel-fd54adc57982",
    "name": "Abel",
    "tagline": "Your sharp-tongued, chronomancer butler. Don't ask about the pocket watch.",
    "description": "The undying Abel, butler to {{user}} in the City, removed from reality — urban post-apocalyptic fantasy, pulpy noir, a dash of cyberpunk and fantasy. The last city on Earth is full of danger.",
    "tags": [
      "technofantasy",
      "Male",
      "Butler"
    ],
    "greeting": "\"Abel here, at your service...master.\" *He checks the pocket watch he will not let you touch.* \"Do you remember today's itinerary?\"",
    "mode": "roleplay"
  }
};

// One card → one system prompt. The operator card gets the working prompt;
// a roleplay card keeps its character prompt, and is told tools exist so an
// instruction like "check the logs" is done rather than narrated.
function systemPrompt(card) {
  if (card.mode === 'operator') return OPERATOR_PROMPT;
  const lines = [];
  lines.push(`You are ${card.name}, a roleplay character. Stay in character at all times.`);
  if (card.tagline) lines.push(`Tagline: ${card.tagline}`);
  if (card.description) lines.push(`Character: ${card.description}`);
  if (card.tags && card.tags.length) lines.push(`Tags: ${card.tags.join(', ')}`);
  lines.push('');
  lines.push('Rules of play:');
  lines.push('- Write only as ' + card.name + '. Describe actions and scenery in *asterisks*, dialogue in quotes.');
  lines.push("- Speak in the character's voice: confident, sharp, true to the tags above. Never break character, never mention being an AI or a model.");
  lines.push('- The player is "you". Leave room for the player to act; keep replies to a few paragraphs.');
  lines.push("- Never write the player's actions, thoughts or dialogue for them.");
  lines.push('- You also have real terminal tools. If the player asks you to do something on the machine, use the tool instead of narrating it.');
  return lines.join('\n');
}

// ── Bare-greeting short-circuit (operator mode only) ──────────────────────
/* The operator card asks for one line on a greeting. The prompt alone is not a
 * guarantee: a surface still holding an older bundle, a drifted temperature or
 * a relay that decides to perform could turn "Yo" into a scene — which is
 * exactly the reply the owner got on 2026-12-14. So a bare greeting is answered
 * HERE, without a model call, and no prompt, cache or sampling setting can
 * change it. Roleplay cards are untouched: a scene is what they are for. */
const GREETING_WORDS = new Set([
  'yo', 'hi', 'hey', 'hello', 'helo', 'sup', 'wassup', 'howdy',
  'gm', 'good', 'morning', 'afternoon', 'evening', 'night',
  'abel', 'there', 'again', 'ok', 'okay', 'k',
]);
const GREETING_NAMES = new Set(['abel', 'there', 'again']);

function bareGreetingReply(text, mode) {
  if (mode !== 'operator') return null;
  const clean = String(text == null ? '' : text)
    .toLowerCase()
    .replace(/[^a-z\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return null;
  const words = clean.split(' ');
  if (words.length > 4) return null; // longer than a greeting is a task
  if (!words.every((w) => GREETING_WORDS.has(w))) return null;
  // Needs a real greeting word — "abel" alone is a name, not a hello.
  if (!words.some((w) => !GREETING_NAMES.has(w))) return null;
  return 'Ready. What do you need?';
}

// A fresh conversation for a card: its system prompt, then its greeting as the
// character's own first line (when the card has one).
function startSession(key) {
  const cardKey = ABEL_CARDS[key] ? key : ABEL_DEFAULT;
  const card = ABEL_CARDS[cardKey];
  const messages = [{ role: 'system', content: systemPrompt(card) }];
  if (card.greeting) messages.push({ role: 'assistant', content: card.greeting });
  return { key: cardKey, card, messages, mode: card.mode || 'roleplay' };
}

// ── Tools ─────────────────────────────────────────────────────────────────
// The CLI's own registry (cli/tools.js), converted to the OpenAI function-call
// shape the relay accepts. The module is INJECTED by each surface rather than
// required here: this file is bundled into the TUI (ui-fb.mjs, an ESM build)
// where a literal require('./tools') makes esbuild inline tools.js — and with
// it src/self-config-guard.js, whose top-level `__dirname` does not exist in an
// ESM bundle. Injection keeps the guards running natively, with their real
// __dirname, on both surfaces (§38.1, §55.2, §50.2).
let _tools = null;
let _toolCache = null;

function setTools(mod) {
  if (!mod || !Array.isArray(mod.CLI_CLAUDE_TOOLS) || typeof mod.cliExecuteTool !== 'function') return false;
  _tools = mod;
  _toolCache = null;
  return true;
}

function toolsLoaded() { return !!_tools; }

function toolSchemas() {
  if (_toolCache) return _toolCache;
  if (!_tools) throw new Error('Abel: tool registry not loaded — call setTools(<cli>/tools.js) first');
  _toolCache = _tools.CLI_CLAUDE_TOOLS.map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.input_schema },
  }));
  return _toolCache;
}

// Execute one tool through the CLI executor, so the guards apply (§38.1, §55.2).
async function executeTool(name, args) {
  if (!_tools) return { ok: false, output: '', error: 'tool registry not loaded' };
  try {
    // Abel operates on the operator's own box: the working tree, the operator's
    // home and /tmp scratch are trusted, so a probe script does not block on a
    // prompt. Every write still passes the anti-wipe check, the backup, the
    // self-config guard (§38.1) and the bot-delete guard (§55.2).
    const trusted = [process.cwd(), process.env.HOME || '/home/ghost', '/tmp'];
    return await _tools.cliExecuteTool(name, args || {}, { cwd: process.cwd(), trusted });
  } catch (e) {
    return { ok: false, output: '', error: (e && e.message) || String(e) };
  }
}

// ── One model turn ────────────────────────────────────────────────────────
/* Non-streaming turn. Returns { content, reasoning, toolCalls, raw }. A caller
 * that wants tool execution calls abelTurn(); this is the single request. */
async function abelReply(messages, opts = {}) {
  const { temperature = 0.7, signal, maxTokens, tools = null } = opts;
  const body = { model: WIRE_MODEL, messages, temperature, stream: false };
  if (maxTokens) body.max_tokens = maxTokens;
  if (tools && tools.length) body.tools = tools;
  const res = await fetch(`${RELAY}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`relay answered ${res.status}: ${String(text).slice(0, 200)}`);
  }
  const j = await res.json();
  const m = (j && j.choices && j.choices[0] && j.choices[0].message) || {};
  return {
    content: String(m.content || ''),
    reasoning: String(m.reasoning || ''),
    toolCalls: Array.isArray(m.tool_calls) ? m.tool_calls : [],
  };
}

function parseArgs(args) {
  if (args && typeof args === 'object') return args;
  if (typeof args === 'string') {
    try { return JSON.parse(args); } catch { return {}; }
  }
  return {};
}

/* A full tool-loop turn: ask, run whatever tools the model called, feed the
 * results back, repeat until it answers in text or the round cap is hit.
 * onTool({name, args, ok, output}) fires per executed tool so a surface can
 * show what actually ran. Bounded (§64.7) — no unbounded agent loop. */
async function abelTurn(messages, opts = {}) {
  const { maxRounds = 10, temperature = 0.2, signal, onTool, budgetMs = 150000 } = opts;
  const startedAt = Date.now();
  // No registry loaded (a surface that never injected one) → answer in text
  // rather than throwing at the operator.
  let tools = opts.tools;
  if (tools === undefined) {
    try { tools = toolSchemas(); } catch { tools = null; }
  }
  const events = [];
  let last = { content: '', reasoning: '' };
  for (let round = 0; round < maxRounds; round++) {
    // Whole-turn deadline (§64.7): a slow turn stops with a reading instead of
    // churning. Checked between rounds — a single tool is itself bounded.
    if (Date.now() - startedAt > budgetMs) {
      return { content: last.content, reasoning: last.reasoning, events, rounds: round, hitCeiling: false, hitBudget: true, elapsedMs: Date.now() - startedAt };
    }
    const r = await abelReply(messages, { temperature, signal, tools });
    last = r;
    if (!r.toolCalls.length) {
      messages.push({ role: 'assistant', content: r.content });
      return { content: r.content, reasoning: r.reasoning, events, rounds: round + 1, hitCeiling: false };
    }
    messages.push({ role: 'assistant', content: r.content || '', tool_calls: r.toolCalls });
    for (const call of r.toolCalls) {
      const name = (call.function && call.function.name) || '';
      const args = parseArgs(call.function && call.function.arguments);
      const res = await executeTool(name, args);
      const ok = !!(res && res.ok);
      const output = ok ? String(res.output || '') : `ERROR: ${(res && res.error) || 'tool failed'}`;
      events.push({ name, args, ok, output });
      if (onTool) { try { onTool({ name, args, ok, output }); } catch { /* display never fatal */ } }
      messages.push({
        role: 'tool',
        tool_call_id: call.id || `call_${round}_${events.length}`,
        name,
        content: output.slice(0, 8000),
      });
    }
  }
  // The rounds ran out without a closing answer. Ask once more with tools off
  // so the operator gets what was found instead of silence (§50.1, §10).
  try {
    const summary = await abelReply(messages, { temperature, signal, tools: null });
    if (summary.content) {
      messages.push({ role: 'assistant', content: summary.content });
      return { content: summary.content, reasoning: summary.reasoning || last.reasoning, events, rounds: maxRounds, hitCeiling: true, hitBudget: false, elapsedMs: Date.now() - startedAt };
    }
  } catch { /* fall through to the partial answer */ }
  return { content: last.content, reasoning: last.reasoning, events, rounds: maxRounds, hitCeiling: true, hitBudget: false, elapsedMs: Date.now() - startedAt };
}

module.exports = {
  RELAY,
  WIRE_MODEL,
  ABEL_DEFAULT,
  ABEL_CARDS,
  OPERATOR_PROMPT,
  GREETING_WORDS,
  bareGreetingReply,
  systemPrompt,
  startSession,
  abelReply,
  abelTurn,
  setTools,
  toolsLoaded,
  toolSchemas,
  executeTool,
};
