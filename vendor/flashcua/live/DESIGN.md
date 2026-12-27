# Live computer use design notes, December 2026

> Historical notes from the initial Qwen prototype. They mix plans, observations
> and early measurements. The [current guide](README.md) describes the shipped
> profiles, controls, and data handling. The numbers below apply to the recorded
> experiments only.

Two programs and one connection. The Mac app sees, hears and acts. The server on the Modal B300 decides. All waiting logic lives on the server,
next to the model, so nothing in the loop ever needs an extra trip over the network.

    Mac app                                             Modal, one container, one B300
    screen, every 100 ms -> changed tiles  ==frame==>   V (own lane, every frame)
    microphone                             ==audio==>   speech to text, pause detector       (or on the Mac, then ==sentence==>)
                                                            |
                                                        session loop: P -> A, sentence after A or right after P
    online RIL parser -> mouse, keyboard   <==tokens==      |
                                                        vLLM (v2, starts as a copy of v1)

## Original design goals, 2026-12-16
1. A frame every 100 ms. V runs on each one, whatever else the GPU is doing.
2. P starts when its V, the previous A and any sentence are done. It takes the newest encoded frame.
3. A is streamed. The Mac runs each piece as soon as it is complete.
4. The microphone never stops. A short silence ends a sentence; it goes in whole, once, after an A or right after P.

## Session loop (one function, in vLLM's API process, working on token ids: no HTTP, no chat template, no tokenizer pass over the history)

    context = system prompt + task
    repeat:
        frame = newest encoded frame not used yet            (wait if there is none)
        reply = generate(context + frame + tail)             P, then A
        if a sentence arrived during P, before the first token went out:
            reply = generate(context + frame + sentence + tail)
        send reply to the Mac token by token
        context += frame + sentence + reply
        if a sentence arrived during A: context += sentence  (prefilled together with the next frame)

- `tail` opens the assistant's turn and ends with `«`, so the first token is already part of the action (recorded replies spend 76 % of their
  text before it).
- The context is append-only, so vLLM's prefix cache carries it from turn to turn, as in v1. No new request type is needed.
- When there is nothing to do the model answers `noop!` (exists in RIL).

## Context
- The recorded sessions hold 8-16 screenshots; older ones are replaced, 8 at a time, by "This screenshot has been collapsed." We do the same.
- Dropping 8 changes the prefix, which would cost ~170 ms at once. So the next context is built ahead, one old frame a tick in the idle part
  of the GPU (~21 ms; GPU busy 52 % -> ~73 %), and then switched to. Vision is not run again. AoT compaction replaces this later.

## Network (`live/net`, Rust: one library for the Mac app and the server; UDP only)
The relay is used once, for a moment at the start, to exchange addresses. Everything after that goes directly to the container.

1. Where the B300 is matters most. Round trips from this cluster, direct: us-east 7-28 ms, us-central 28-32, us-west 60-70 (where an unpinned
   container may land). The good hosts cannot be requested, so we draw: 5 at a time, keep the closest, before any model is loaded (4 s).
   First real draw: 7.3, 7.4, 12.4, 12.5, 19.9 ms. The draw has to be judged from the Mac, not from here. A pinned region costs 1.75x.
2. Opening the direct path: our side first sends packets that die on the way (TTL 2-4), then the container sends first. If ours arrive first, its
   NAT moves it to another port and the path stays shut (10 of 12 tries failed that way; 27 of 27 worked after the change).
3. QUIC, as datagrams, without its brakes. 208 KB up and an answer back, two hosts: stock QUIC stream 43 / 50 ms, ours 24.5 / 20.3, plain UDP
   24.3 / 20.2. QUIC itself costs ~0.1 ms, its encryption included.
4. Loss is repaired without asking: 6 % spare packets per message (Reed-Solomon), small messages sent twice, and every token packet carries the
   action's whole text so far. Asking again is the last resort.
5. Pace just under what the link carries, measured on every large frame, so that no queue builds up in the router. Tokens, audio and sentences
   overtake frames. A frame is skipped while the one before is still leaving; the next one carries its changes.

| link, one way up and the answer back | frame median / p90 | audio p99 | token one way p99 |
|---|---|---|---|
| real, this cluster to the 7.3 ms host | 7.9 / 11.1 ms | 10.0 | (not measurable, two clocks) |
| simulated 12 ms, 100 Mbit/s, 1 % loss in bursts | 13.9 / 33.7 | 26.1 | 6.1 |
| simulated 12 ms, 50 Mbit/s, 1 % loss in bursts | 16.2 / 55.0 | 23.2 | 6.1 |
| simulated 12 ms, 20 Mbit/s, 1 % loss | 19.6 / 105 | 19.4 | 6.1 |

What is left on a slow uplink is the size of large changes (recorded: median 16 KB, p90 208 KB). JPEG 80 at full resolution halves the p90 (101 KB),
zstd takes a quarter off everything without loss; the Mac's video encoder is to be tried. Decide with the Mac's real uplink.

## Mac app (Swift)
- ScreenCaptureKit at 10 Hz, scaled to the model's size (a MacBook screen is ~1.54:1: e.g. 1664 x 1088, 1,768 tokens, against 2,040 at 1080p).
  The system reports which areas changed, so finding tiles is nearly free. RIL coordinates are 0-999, so any size works.
- RIL online parser: today it releases a program only at its closing `»`, so it runs nothing early inside one. Extension: release each event at
  `>` and typed text as it arrives. An event already run cannot be taken back if a later part is invalid.
- Mouse and keyboard through CGEvent. A hotkey, or the user touching the mouse, drops everything in flight on the spot, without the server.

## Voice: two places, one interface (words, and "sentence done")
- The trip is the same either way: the audio or the finished sentence crosses the network once. What differs is who computes.
- Modal: our fast model (`asr/`): 3-7 ms of every 10 ms on a B300, so it cannot share the B300 with the vision-language model: a second GPU.
- Mac: no second GPU, but one copy of a 0.6B model instead of 8, so words come later.
- What counts is whether the text is complete when the silence limit is reached, not the delay of each word. Compare on that.

## Engine work (v2; v1 stays frozen)
1. Frames come in without a request and their V results are kept by frame id (today one is kept, matched by its pixel tensor).
2. P keeps the linear-attention state at the end of the frame. Without it, a sentence right after P repeats the frame's prefill (21 ms, not ~12).
3. V in its own GPU queue. The decode kernel now holds all 148 cores, so decode then has to leave some to V. Gain: 16 ms, long actions only.

## Measured on the Mac (2026-12-17, home Wi-Fi, B300 in us-east 19-25 ms away there and back)
- Pause detected -> first event carried out: 62-107 ms over the last two spoken tests of three sentences each; the 200 ms of silence come before that.
- Frame at the server -> first token 39-41 ms (V 16, P 21.5); a sentence on a frame read ahead: 20-23 ms. A 10-token action: ~9 ms.
- Frame taken -> whole action back, from the cluster (24 ms): median 73 ms, p90 77, at 10 actions a second.
- Capture, compare, compress: median 0.2 ms, worst 14. Event complete on the Mac -> carried out: 6 ms.
- A 100-token text: the first characters appear 155 ms before the model has finished writing; the last one 9 ms after.
- Speech beside the model on one GPU: no cost while silent; V 16 -> up to 31 ms and P 21 -> up to 36 when both run at once.

## Changed from the plan
- Opening the path: the server sends first, the Mac 200 ms later. The packets that die on the way opened it only in 12 of 18 tries from the Mac; this one in 18 of 18.
- V waits while P or A runs, then runs at once: in one GPU queue this costs the next P nothing and gives the action up to 16 ms. Goes away with V next to A.
- A sentence always follows a frame in the context, so "after an action" and "right after P" are the same tokens. No engine change was needed for it.

- Full-screen changes as H.265 (4:4:4, quality 0.75): 27 KB median, 127 at most; taken -> all of it at the server 26.8 ms (p90 29.3), 11 of them the trip.
  Encoding 4.7 ms with the encoder's "real time" setting OFF (11.7 with it on). As exact tiles the same changes took 42-48 ms, 162 at worst (1.6 MB).
- The real mouse and keyboard, system-wide: a form of three fields filled and saved in 44 ms; Esc stops, our own Esc does not.

## V next to A, measured (V_STREAM=1 and the option v_along)
V in its own GPU queue runs beside A: a decode step takes 8.4 instead of 4.4 ms while V runs, V 25.7 instead of 17. So A is slowed by ~12 ms instead of
stopped for ~16. Worse for the action than what is used (V right after A: A is not touched, the next P starts 16 ms later), so it is off. The cause: the
decode kernel puts one block on each of the 148 cores, and they wait for each other. The cure: a version of it on ~100 cores, the rest for V. It
would save the 16 ms after long actions.

## Why it repeated itself (2026-12-17), and what fixed it
The user's first try, "can you open chrome": cmd+space twice (the second closed Spotlight again), then hundreds of Returns. Causes, all in what the model was given:
- Not told when a screenshot was taken. At 10 a second the effect of an action is not visible yet in the next one; it took that for a failure and tried again.
- The prompt was in the format of the RIL-trained Qwen3.8-27B. Qwen4 has its own (`tokenizer-compat/chat_template.jinja`): effort in a system message, `<think></think>`, role `tool`.
- No thinking and a forced `«`: no chance to compare the screenshot with what it had just done.
- Errors in a program were not reported back.
- An answer written without the marks « » was dropped without a word (on real apps this was the largest cause: the model waited for clicks that never happened).
- The context could pass 65,536 tokens, which ended the session. It is now shortened by length.
The prompt holds facts about the interface and one general sentence that things take time; no app names, no timings. An earlier version had both, taken from a
pretend desktop of ours, and its 28 of 31 there meant nothing: on real apps (`real/`, a Linux desktop) the same evening it was 4 of 13. After the causes above were
fixed, with the general prompt: 17 of 17 and 10 of 10 tasks written afterwards (one more run lost to a connection that did not open). Temperature 0 and the model card's
1.0 / 0.95 / 20 scored the same there; 0 can repeat one thought word for word when stuck, so the card's values are used.

## Wrong pictures (2026-12-17), the cause of "glitches" in long sessions
Only changed rows of a picture go to the GPU, by a hint "this buffer equals that one except for these rows", kept under memory addresses. After ~32 real actions the
buffer pool was used up by the conversation, new buffers came up at recycled addresses, and an H.265 picture could find the old hint of another one: new text on an old
background. `synctest.py` reproduces it with the real code. Now a hint holds on to its two buffers, and the conversation lets go of pixels the engine has.
H.265 pictures are numbered; a missing or damaged one makes the server ask for a fresh one (there 200 ms after the loss) and act on nothing in between.
Checked: 6,000 pictures on the CPU and 700 on the GPU (`CHECK=1 serve.sh`: every rebuilt picture compared), 288 actions in one conversation, none wrong. `truth.sh`: what
the server has against what was on the Mac's screen, pixel by pixel.

## Coordinates, and the held command key (2026-12-17)
- Aim test, 1,175 ms a target: 388 tokens of thought a click, all of it converting coordinates. Qwen4 reads a screen in 1280x736 pixels (1280x720 rounded up to its blocks of
  32), whatever it is told. Told 1920x1080 it is off by exactly 2/3 on both axes; told 1000x1000 it reads right and then spoils it by converting, a quarter of the first clicks
  wrong, and goes on as it began. So it is told 1280x720, the size it knows, and the app converts, with 736 for the height (the user's idea: drop 1000x1000). Told 736 itself, or 1088, the confusion comes back. 16 of 16 first clicks; 163 hits and 14 misses in five aim tests at ~200 ms a target, 1-2 of 999 off on average, ~23 tokens a turn.
  The RIL-trained 27B is another matter: it was trained on 0..999 (option `"units": [1000, 1000]`).
- The rest of the prompt is the RIL prompt of the recordings, word for word, and what live use adds.
- Checked on everything else, one thing switched back at a time, 27 everyday tasks on real Linux desktops, one run each (`real/compare.sh`): as it is now 27 right, 171 actions,
  104 s; with 1000x1000 24 right, 285 actions, 148 s; with the old "no thinking" line 23 right, 266 actions, 198 s. Runs of one task differ a lot (9 or 19 actions): only totals count.
- `pause!` is gone from the prompt: the model put a fixed pause after nearly every action (591 ms a target on the user's website, ~500 of it pause), and the hands never waited
  inside a program, so text typed "after a pause" was typed before the window was there. New pictures come anyway. The prompt says instead that a program rests on the screen
  already seen: when something has to open first, end the program and go on once it is visible. Not checked with Spotlight on the Mac.
- Pausing the app now stops the capture and lets the microphone go (before, both ran on until the app was quit).
- Is the app what makes the Mac slow? `Live feel` switches its parts on one at a time: key events 3.5-4.5 ms with and without, window server 38-42 % without and up to 50 % with
  capture. Not measured: a whole live session.
### Lost answers, and "it failed" said too early (2026-12-17, afternoon)
Measured on 27 everyday tasks on real Linux desktops, versions alternating task by task (`real/bench.py --variants f.json --rounds n`, totals with `real/score.py`). Early leads
vanished every time: judge on two rounds or more. The retries hardly differ between versions.
- About 1 in 20 answers had no program the app could read, and the action was lost: `<tool_call>` (that token is now ruled out, at no cost in speed), other brackets, no brackets,
  a stray `!`. `program()` reads them all; `progtest.py` checks it on every answer on file, whole and in pieces. Now about 1 in 270.
- A plain sentence without a program: one reminder, the second in a row means finished (once it repeated itself about 65 times).
- A program ends where the model wants to wait or look (`noop!`, `pause!`, `wait!`), and after an event that cannot be carried out. Before, the rest was done at once (3.6 % of programs).
- "It failed" on the first look after an action, ~0.1 s: 6 % after a click, 16 % after typing. Not cured by: saying that unchanged means too early, temperature 0.6 or 0.3 (0.3 waited
  443 times in a row), saying whether the screen has changed, keeping the first wait in the history (looked worse), "nothing beyond the request". A first look 0.3 s later (diagnosis
  only, the user rules out waiting) did not lower it either in 21 tasks. `real/lag.py`: typed text is not lost but late, its last letter shows 106 ms after it was sent (1 in 10: over
  180 ms), on a desktop without a graphics card; how it is on the Mac is not measured.
- From the user's own session (15:42): `<type!"x">` in plain < > was not read (any mark in front of an event counts now), and 11 % of all typing answers on file never closed their
  quote: never typed, and nobody was told (the text now ends where the next event or the program ends; nothing is left open). A wrong form breeds itself: after one, the next is wrong
  in 96 %, after a right one in 0.04 %; so the history keeps every answer as it was understood. Rare is not a reason to skip a form.
  Quotation marks that belong to the text (« so », »so«) stay in it; the first version of that rule cut such text off, and no test of mine was in another language than English.
- One answer, one program: what follows the first is for the next screenshot (1.5 % had several, fired back to back, 48 times the same click twice).
- With all that in, of 34 "my typing did not register" at least 22 had arrived after all, only later than the picture. That is what is left.
- A covered window is captured with gaps (9 pictures for about 40 changes), so test sessions behind other windows judge old pictures. Measured with a visible window (`.run/lag_on_mac.sh`):
  on the Mac typed text is on the screen 26 ms after the last key (9 in 10 under 34), on the Linux desktops about 106; in a simple window of mine, a browser may take longer.
- Displays that change while it runs (lid, monitor, resolution), or a capture that ends: pending actions are dropped and it looks afresh; without a live picture nothing is sent, so nothing
  is clicked. Before, clicks went to the old place, or were made on the last picture. Tested with a made-up signal in a test window, not with a real lid.
- Microphone: opened directly (Core Audio), not through AVAudioEngine, which ties it to the sound output and hung 10 s. Lid closed = macOS switches the built-in one off: only zeros.
- Also dropped: one more look before acting when the screen has changed while the model was thinking. After 44 tasks it looked clearly better (1.3 actions fewer), after 71 it was not
  (0.2 fewer, 95 %: 1.4 fewer to 1.0 more; "it failed" 0.62 against 0.86 a task). As it is now: 71 of 71 tasks right, 7.1 actions and 4.0 s a task (evening of 2026-12-17).
- Is it fitted to the 27 tasks? Sixteen new ones of other kinds (`desk.py`, third set: a question about a page, switches, a menu, dragging, correcting text, from one program into
  another, a download, a date, a change of mind), never looked at before: 31 of 32 right in two rounds, median about 1.5 s. (The first round said 14 of 16; both were faults of my checks.)
- Where the time goes, 74 sessions: 47 % waiting for programs and pages, 45 % useful steps, 8 % repeating because "it failed".
- `modal run --detach` for the server and the test: a heartbeat of this machine that timed out had stopped both, twice.
- The pretend desktop (`deskbench.py`) is no fair test without a Dock: menus and undo do nothing there, the model sees that it is fake.
- Temperature 0 was either perfect or stuck on one wrong thought (2 of 4 runs); the model card's 1.0 worked in 4 of 4.
- Shortcuts: modifiers are pressed and released as keys of their own. With flags on the other key alone macOS went on believing that cmd was held, for whatever the user did next.

## Connection
Each incoming connection has its own thread (a silent one used to block all others for up to 8 s), and the newest session takes over from the one before.

## Left
1. A decode kernel on fewer cores, so that V runs next to A for free: 16 ms after long actions.
2. A model trained for this: 10 turns a second, no words before the action. The base model sometimes repeats a click once before it sees the effect.
3. AoT compaction instead of dropping screenshots.
