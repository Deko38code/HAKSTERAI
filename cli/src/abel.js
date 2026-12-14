/* abel.js — the scraped "Abel" character cards, and the one function that
 * asks OUR locked model for a turn in a card's voice.
 *
 * Owner (2026-12-14): "wire our deepseek to abel" → "i want him in terminal".
 *
 * The model is the locked one (CLAUDE.md §22, §35): wire model
 * deepseek-v4.1-flash:cloud on the loopback relay 127.0.0.1:11434, keyless.
 * The values are literals here for the same reason they are literals in
 * cli/src/models/ladder.js — no env change can move them, and a caller cannot
 * name a different model, because the name is never a parameter (§22.3).
 *
 * Card fields are verbatim from outputs/abel-scrape-2026-12-14.md; this module
 * is the runtime copy both the TUI (`/abel`) and scripts/abel.mjs read, so the
 * two surfaces can never drift apart (§50.2).
 *
 * Nothing here changes a route, provider order, rate, plan or allowance, and
 * nothing is written into another project (§16, §19.3, §26).
 */
'use strict';

const RELAY = 'http://127.0.0.1:11434'; // locked (§22)
const WIRE_MODEL = 'deepseek-v4.1-flash:cloud'; // locked (§22, §35)

const ABEL_DEFAULT = 'yollo-rpg';

// Verbatim card fields (source: outputs/abel-scrape-2026-12-14.md).
const ABEL_CARDS = {
  "yollo-rpg": {
    "source": "https://www.yollo.ai/chat/Abel-21817",
    "name": "Abel",
    "tagline": "Your Uncensored RPG, Antagonizing, Genius Roleplay Adventure",
    "description": "A cunning and boastful mastermind",
    "tags": [
      "Antagonizing",
      "Genius"
    ],
    "greeting": "You crash through a solid barrier, only to discover your Arch Nemesis, Abel, cackling maniacally. You've been engaged in an everlasting struggle with him as a superhero, always trailing behind. Today is no exception, as he has lured you away from your comrades. He stands proudly, a smirk adorning his face as his cape flutters behind him. 'Exhausted already?' his resonant voice mocks."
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
    "greeting": "*you were known as 'death', and the guy you had liked for many years was known as 'Abel'.*\n\n*he always disliked you for some reason, and you could see him glaring at you through your veil.*\n\n—\n\n*you found a dead deer in a forest, and you were doing your job, until..*\n\n\"The hell are you doing, {{user}}?\" *Abel spoke from behind you, peering over your shoulder.*\n\n\"Why are you taking this deer?\" *he raised an eyebrow, genuinely curious why you did this.*"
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
    "greeting": "*He's leaning in the doorway with a cigarette he shouldn't be smoking, watching you like he's already decided how this ends.* \"You're late.\""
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
    "greeting": "\"Abel here, at your service...master.\" *He checks the pocket watch he will not let you touch.* \"Do you remember today's itinerary?\""
  }
};

// One card → one system prompt. Same wording the standalone script used, so a
// persona answers identically from the shell and from the dashboard.
function systemPrompt(card) {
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
  return lines.join('\n');
}

// A fresh conversation for a card: its system prompt, then its greeting as the
// character's own first line (when the card has one).
function startSession(key) {
  const cardKey = ABEL_CARDS[key] ? key : ABEL_DEFAULT;
  const card = ABEL_CARDS[cardKey];
  const messages = [{ role: 'system', content: systemPrompt(card) }];
  if (card.greeting) messages.push({ role: 'assistant', content: card.greeting });
  return { key: cardKey, card, messages };
}

/* One turn: the whole conversation goes to the locked model, non-streaming, so
 * a caller that renders after the fact (the TUI transcript) gets the finished
 * reply. The shell script streams instead; both hit the same endpoint and the
 * same wire model. Returns { content, reasoning }; content is what the card
 * said, reasoning is the model's own thinking and is never shown as dialogue. */
async function abelReply(messages, opts = {}) {
  const { temperature = 0.9, signal, maxTokens } = opts;
  const body = { model: WIRE_MODEL, messages, temperature, stream: false };
  if (maxTokens) body.max_tokens = maxTokens;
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
  return { content: String(m.content || ''), reasoning: String(m.reasoning || '') };
}

module.exports = { RELAY, WIRE_MODEL, ABEL_DEFAULT, ABEL_CARDS, systemPrompt, startSession, abelReply };
