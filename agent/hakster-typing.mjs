// HaksterAI live typing module
// Added 2026-12-12 for Deke. HaksterAI only (HaksterAI, no other name).
//
// What this renders while the agent answers:
//   1. The avatar goes typing/working and the status line says what it is doing
//   2. Three bouncing dots in the bubble before the first word
//   3. Words stream in live with a blinking caret and natural pauses
//   4. Dots/caret stop, the full reply stays, the avatar returns to idle/speaking
//
// Usage (browser):
//   import { createTyper } from "./hakster-typing.mjs";
//   const typer = createTyper({ bubble: document.querySelector("#reply"), avatar });
//   typer.start("Working…");
//   stream.on("token", (t) => typer.push(t));
//   stream.on("done",  () => typer.done());
//
// The /build page does not import this module: its live chat already streams
// server tokens straight into the bubble and uses the same dots + caret look via
// `.msg-body.is-streaming` (see src/pages/build.astro). This module is the
// reusable one-shot/stream typer for any page or panel that needs it.
//
// Standing rules: nothing deleted, patch/add/fix only, no keys in code, do not
// touch another project, dated notes.

export const TYPING_CSS = `
.hakster-typing-bubble{line-height:1.55;white-space:pre-wrap;word-break:break-word}
.hakster-typing-dots{display:inline-flex;gap:4px;align-items:center;padding:4px 2px}
.hakster-typing-dots i{width:7px;height:7px;border-radius:50%;background:#22c55e;
  animation:hakster-typing-dot 1s infinite ease-in-out}
.hakster-typing-dots i:nth-child(2){animation-delay:.15s}
.hakster-typing-dots i:nth-child(3){animation-delay:.3s}
@keyframes hakster-typing-dot{0%,80%,100%{transform:translateY(0);opacity:.35}
  40%{transform:translateY(-5px);opacity:1}}
.hakster-typing-cursor{display:inline-block;width:8px;height:1.05em;margin-left:2px;
  vertical-align:text-bottom;background:#22c55e;animation:hakster-blink 1s steps(1) infinite}
@keyframes hakster-blink{0%,49%{opacity:1}50%,100%{opacity:0}}
@media (prefers-reduced-motion: reduce){
  .hakster-typing-dots i,.hakster-typing-cursor{animation:none !important}}`;

function injectCSS() {
  if (typeof document === "undefined" ||
      document.querySelector("style[data-hakster-typing]")) return;
  const style = document.createElement("style");
  style.setAttribute("data-hakster-typing", "2026-12-12");
  style.textContent = TYPING_CSS;
  document.head.appendChild(style);
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/**
 * createTyper — feed it tokens/chunks as the agent generates them.
 * `avatar` is optional and only needs any of: typing(status), working(status),
 * idle(), speaking(), speak(text). The /build page's avatar controller matches.
 */
export function createTyper({ bubble, avatar = null, charsPerSecond = 55 } = {}) {
  if (!bubble) throw new Error("createTyper: bubble element is required");
  injectCSS();
  bubble.classList.add("hakster-typing-bubble");
  let queue = "", shown = "", running = false, finished = false, cancelled = false;

  function render(withCursor = true) {
    bubble.textContent = shown;
    if (withCursor && !finished) {
      const cursor = document.createElement("span");
      cursor.className = "hakster-typing-cursor";
      cursor.setAttribute("aria-hidden", "true");
      bubble.appendChild(cursor);
    }
  }
  function showDots(status) {
    avatar?.typing?.(status || "Typing…");
    bubble.innerHTML = `<span class="hakster-typing-dots" aria-label="HaksterAI is typing"><i></i><i></i><i></i></span>`;
  }
  async function pump() {
    if (running) return;
    running = true;
    const baseDelay = 1000 / Math.max(10, charsPerSecond);
    while (!cancelled && (queue.length || !finished)) {
      if (!queue.length) { await sleep(30); continue; }
      // Type word-chunks, not slow letter-only output.
      const chunk = queue.match(/^\S+\s?/)?.[0] || queue[0];
      queue = queue.slice(chunk.length);
      for (const ch of chunk) {
        if (cancelled) break;
        shown += ch; render(true);
        let delay = baseDelay * (0.6 + Math.random() * 0.7);
        if (/[.!?]/.test(ch)) delay += 180;      // pause at sentence end
        else if (/[,;:]/.test(ch)) delay += 90;  // pause at comma
        else if (ch === "\n") delay += 120;
        await sleep(delay);
      }
    }
    running = false;
    if (!cancelled) { render(false); avatar?.idle?.(); }
  }
  return {
    start(status = "Typing…") {
      cancelled = false; finished = false; queue = ""; shown = "";
      showDots(status);
      return this;
    },
    // Feed tokens/chunks as the agent generates them.
    push(text) {
      if (!text) return this;
      if (!shown && !queue) { bubble.textContent = ""; avatar?.typing?.("Typing…"); }
      queue += text; pump();
      return this;
    },
    async done() {
      finished = true;
      while (running || queue.length) await sleep(30);
      render(false); avatar?.idle?.();
      return shown;
    },
    cancel() { cancelled = true; queue = ""; render(false); avatar?.idle?.(); },
    get text() { return shown; },
  };
}

/** One-shot: dots first, then type the whole reply in. */
export async function typeLikeHakster({
  bubble, avatar = null, text, status = "Working…",
  dotsMs = 900, charsPerSecond = 55, speak = false, speakFn = null,
} = {}) {
  const typer = createTyper({ bubble, avatar, charsPerSecond });
  typer.start(status);
  avatar?.working?.(status);
  await sleep(dotsMs);
  typer.push(text);
  const reply = await typer.done();
  if (speak) {
    if (typeof speakFn === "function") speakFn(reply);
    else avatar?.speak?.(reply);
    avatar?.speaking?.();
  }
  return reply;
}

export default typeLikeHakster;
