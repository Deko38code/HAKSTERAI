# Live computer use

Live has a small Swift panel on macOS and a command-line client for Linux. A Rust link transports frames, microphone samples or text, and streamed actions. The [server](server.py) runs a shared [session loop](session.py) with the selected [inference backend](backends/). Live handles one active session. A new connection can replace an older connection.

## Profiles

| `LIVE_MODEL` | Hardware for each candidate | Default warm-up frames | Action coordinates | Speculative decoding |
| --- | --- | --- | --- | --- |
| `qwen4` (default) | One B300 or B200 | 1280×736 and 1920×1088 | 0–1279, 0–735 | MTP, 5 draft tokens, 6-token verify kernel |
| `inkling` | Two B300s | 1280×736 | Pixels of the first configured size | DSpark, 7 draft tokens |
| `deepseek` | Four B300s by default, two with `DS_TP=2` | 1600×896 | Pixels of the first configured size | DSpark |
| `glimmer` | One B300 | 1344×896 | 0–999 on each axis | DFlash, 15 draft tokens |

`SIZES` is a JSON list of `[width, height]` pairs, for example `SIZES='[[1280,736]]'`. It does not change the capture size on a client. Set the client's size separately, using multiples of 32. For Inkling and DeepSeek, keep its size equal to the first configured pair. For Qwen4, the historical system prompt names 1280×720 and the client maps to a 1280×736 frame. The mapping is retained for compatibility. Changing the prompt or coordinate system is a separate experiment.

### DeepSeek on a Mac

`LIVE_MODEL=deepseek` runs [the same Live session loop](session.py) as Qwen4. The four-GPU profile uses latency-specialized decode and FP8 KV. The two-GPU profile uses the standard decode backend. The [DSML adapter](../deepseek/compact_dsml.py) uses the [Mac prompt and tools](../deepseek/mac_policy.py) with low reasoning effort. Live defaults to temperature 1.0 and `top_p` 1.0 for DeepSeek. It keeps the tokenizer's native compact DSML tool format and screenshot pixels. On a 1600×896 capture, the bottom right pixel is (1599, 895).

The [DeepSeek session](../deepseek/live_session.py) inherits the Live scheduler and screenshot history. Its [vLLM patch](../deepseek/live_vllm.patch) is applied on top of the shared Live patch only for this profile.

The system and conversation prefix can be prefetched while the Mac is idle. The vision encoder can process a new frame independently. DeepSeek requests the first screenshot, then chooses one action per observation. Live streams typed text to the Mac while the model writes it. Clicks and key chords are sent when the first complete invocation has been validated. Live translates these calls into the same wire commands the Mac already executes for Qwen4.

The server waits for a frame captured at least 100 ms after input by default. Live checks both the acknowledged action ID and the elapsed time on the Mac's clock. A poll can still show the old screen. The prompt asks DeepSeek to call `wait` for at least a second if an expected change is missing. Waiting preserves the input timestamp. A visible result can be acted on immediately. There is no repeat-click filter.

`press_key` taps a key or shortcut. `key_down` holds keys across screenshots, and `key_up` releases the named keys or `all`. The screenshot message lists the keys currently held. Stopping Live releases them. `point` draws a ring for five seconds without moving the cursor or clicking.

The [processor comparison](../tools/check_vllm.py) checks patch values against the pinned vLLM processor. Live uses bicubic padding on the same grid. On a black menu bar, it masks an isolated purple recording dot on the model copy only. The original pixels stay available to decode the next frame delta.

## Set up the server

Follow the [local build instructions](../README.md#build-and-check-the-source) on Linux. Use a Modal account with access to the requested GPUs. The launcher uses the active environment or `UFV_VENV`, falling back to the checkout's `.modal_venv` if it exists. Set `MODAL_PROFILE` and `MODAL_ENVIRONMENT` as needed. The optional files `.local/MODAL_PROFILE` and `.local/MODAL_ENVIRONMENT` provide per-checkout defaults for the Bash launchers.

Live expects an existing Modal volume named `rt-vllm-models` mounted at `/models`. Place these assets in it for the profile you use.

| Profile | Path relative to the volume root |
| --- | --- |
| Qwen4 | `hf/RadixArk__Qwen4-35B-A3B-NVFP4` and compatible tokenizer and processor files from `ril/q38_27b_ril_nothink_s260_nvfp4` |
| Inkling | `hf/thinkingmachines__Inkling-2-Small` |
| DeepSeek | `hf/deepseek-ai__DeepSeek-V4.1-Flash-1214` |
| Glimmer | `hf/meta-models__Muse-Glimmer-1.5-30B-NVFP4` and `hf/meta-models__Muse-Glimmer-1.5-30B-NVFP4-assistant` |

The Qwen4 profile loads the NVFP4 weights and uses a different processor directory for the prompt and tokenizer conventions. Set `LIVE_QWEN_PROCESSOR=/models/path/to/processor` to supply compatible files. Only the processor and tokenizer subset is linked from that directory. Check token IDs before substituting another processor.

The image build installs PyAV and checks that it can create the HEVC decoder for Mac frames. Voice input on the server is enabled by default. It requires `X2Streaming-ASR-4B-1009` in a second volume named `rt-asr` mounted at `/v`. Set `LIVE_ASR=0` for typed input without this volume. The Mac client also supports local speech recognition.

## Run

Preparing the sources and Linux transport is local. It can download Rust dependencies and pinned upstream files.

```bash
live/serve.sh prepare
```

For DeepSeek, use `LIVE_MODEL=deepseek live/serve.sh prepare` to include the extra vision worker patch.

**The following command allocates cloud GPUs.** This example requests a single B300 for Qwen4 with server speech disabled. Use the same value of `LIVE_RUN` in all shells when running multiple servers.

```bash
N=1 HOURS=1 IDLE=20 GPU=B300 LIVE_ASR=0 LIVE_MODEL=qwen4 live/serve.sh
```

To run DeepSeek and probe the network from the Mac, use the Mac's registered host name and set Live to 1600×896.

```bash
N=1 MAC=my-mac LIVE_MODEL=deepseek live/serve.sh
```

With `N` omitted, the launcher probes four candidates for Qwen4 or Glimmer and two for Inkling or DeepSeek. Each candidate requests the GPU count in the table. Only the worker with the lowest measured round trip proceeds to model loading. Probing can itself incur charges. `WHICH` selects comma-separated Modal regions and defaults to `us-east`. The default duration is three hours. The function timeout is four hours including startup. `IDLE` is in minutes and zero disables the idle limit.

The controller runs with Modal's detach flag. Keep the local process attached to receive session files. Use another shell for these commands.

```bash
live/serve.sh log
live/serve.sh push '{"dump":false}'
live/serve.sh stop
```

`push` reloads the session, wire, speech and prompt files for the next session. For a DeepSeek worker, it also reloads the DeepSeek session, DSML adapter and Mac policy. A supplied JSON object replaces the prior override object. A code-only push keeps the overrides. A new launch is needed for engine flags, models and kernels.

The default run directory is `live/.run`. Set `LIVE_RUN` to an absolute path for a separate run ID, endpoint and logs. The key is shared from `live/.run/key`. The optional `MAC` setting names a machine registered with the external `ut` tool. It probes from that Mac and copies the endpoint to `~/live/endpoint.json`. Without `MAC`, probing runs on the launcher host.

## Run locally with ninfer

[local.sh](local.sh) runs the live server on a Linux machine with its own GPU. The model runs in a [ninfer](https://github.com/Neroued/ninfer) server that you start yourself. The script never starts, stops or reconfigures it. Input is typed text, without speech recognition.

Build ninfer from the branch `flashcua-live` of a fork (`git clone -b flashcua-live https://github.com/enie123/ninfer.git`). The branch adds the route `/v1/chat/serialized`, which upstream ninfer does not have. Run ninfer on the same machine and as the same user as `local.sh`, and not in a container, because screenshots reach it through shared memory.

Serve Qwen4-35B-A3B with vision, for example with `--vision --spec dflash2 --draft-tokens 7 --max-context 131072 --kv-dtype k8v4`. A context below 16,384 tokens is refused. The build needs the tools that the [quickstart](../README.md#build-and-check-the-source) lists. Then run:

```bash
live/local.sh setup      # once: installs packages into .venv and builds the Rust link
live/local.sh
.venv/bin/python live/cli.py run "Open the settings" --xvfb 1280x736      # in another shell
```

`live/local.sh help` lists the environment variables, for example for another ninfer address or session options. Clients can only connect from this machine unless you set `LIVE_BIND`. The Linux client finds the server through `live/.run/endpoint`, which is removed when the server stops. The logs of each start are in their own `live/.run/local-*` folder.

The [ninfer backend](backends/ninfer.py) uses the same [Qwen chat template](models/qwen.py) as the Modal server. The local profile has these defaults.

- **ninfer tokenizes the prompt.** A request is a list of text, tokens of earlier answers, and screenshots by name. The pixels of a screenshot go to ninfer once, through a file in `/dev/shm` that only your user can read.
- **A grammar limits each answer to one valid RIL event.** It replaces the ban on `<tool_call>`.
- **The history is shorter.** ninfer takes at most 32,768 image tokens in a prompt. Screenshots become small in batches of 8. The oldest are collapsed near that limit, or earlier while the session is idle.
- **The next screenshot is taken 40 ms after an action** (`settle_ms`), so that the program can draw what the action did. Without a network in between, the model otherwise often sees the old screen and repeats a click or a text.
- **Nothing is prepared ahead.** ninfer keeps its state at marks in the prompt. While idle, a changing screen is read at most twice a second.

## Clients

### macOS

Use macOS 26, Xcode with Swift 6.2, and Rust. From the repository root on the Mac, build the Rust static library first. SwiftPM expects the default Cargo target directory shown below.

```bash
(cd live/net && CARGO_TARGET_DIR=target cargo build --release --locked)
cd live/mac
swift build -c release
swift test -c release
LIVE_SIGN_IDENTITY=- bash bundle.sh
```

The example creates a local ad hoc signed `Live.app`. Set `LIVE_SIGN_IDENTITY` to a signing identity for a stable local identity across rebuilds. Without the variable, the script looks for an Apple Development or Developer ID Application identity, then falls back to ad hoc signing. The optional `MAC=my-mac live/push_mac.sh` helper transfers the client sources and builds them in `~/live` using `ut`.

The panel reads `~/live/endpoint.json`, a private JSON object with string fields `relay`, `key` and optionally `asr` (`"0"` or `"1"`). If configuring manually, copy the printed relay and the key from `live/.run/key` over a trusted channel and restrict the file to its owner. Saved preferences can override the defaults when flags are omitted. The `--tick` value sets the screen sampling period in milliseconds.

Launch the app with the capture size for your server. For the default DeepSeek profile, run this from `live/mac` with Live closed.

```bash
open Live.app --args app --size 1600x896 --tick 100
```

For the default Qwen4 profile, use `--size 1280x736`.

- Allow Screen Recording and Accessibility for the client. Start by typing a request and pressing Return. From pause this starts with the microphone off.
- The microphone button starts voice input. Server recognition sends audio to the configured server. Setting the `voice` preference to `mac` uses the system recognizer and sends text. Voice modes may require Microphone and Speech Recognition permissions.
- Escape stops the current action and cancels a queued request. Hover over the panel and use × to pause. Using × again while paused quits.

### Linux

`python live/cli.py --help` lists the X11 client commands. It reads the endpoint from `LIVE_RUN` or `live/.run` and accepts `--relay`. Set `LIVE_KEY` or use the launcher's key file. For an isolated test with no cloud model or existing desktop, use `python tools/check_desktop.py` from the repository root.

## Context and timing

Each screenshot includes its UTC capture time to the millisecond when the client supplies its clock. Elapsed time since the last input uses the client's monotonic clock. Live keeps up to 1,000 completion times, including the last input even during longer waits.

The Live engine uses a 131,072-token limit by default. Qwen4 can prefill a frame while waiting for a request. Its default loop allows a frame after 1.5 seconds without an acknowledgment. The DeepSeek Mac profile requires an acknowledgment for input and stops with a visible error if it cannot get a fresh observation within eight seconds.

- Each captured turn can prepare a smaller image during generation. By default the session switches the previous batch to small images after 16 eligible screenshots. Waits are retained unless `keep_waits` is disabled.
- `shrink_ahead` prepares the future small-image prefix in groups of four turns and handles any final remainder. It waits for at least three gap samples and compares recent gaps against measured prefill time. It skips preparation when a fresh frame or instruction is queued. The foreground turn commits the change. This predicts idle time and cannot guarantee a latency reduction.
- `keep` defaults to `[120,240]`. The normal history path collapses older screenshots in batches. The `full` threshold of 115,000 estimated tokens can force earlier shortening. DeepSeek keeps the conversation across follow-ups on the same connection. It uses 714×420 thumbnails (182 tokens) after each group of 16 full screens, instead of 882 tokens per 1600×896 image. Its history is bounded by image and token budgets. There is no fixed number of calls per request.
- For a controlled comparison, use `{"shrink_ahead":false}`. This leaves the older prefix prefill (`ahead`) and history collapse preparation (`prepare` in the code) separate. Inspect the `shrunk` and `prepared` records in session logs to see what actually ran.

DeepSeek logs `tool`, `effort`, `system_sha256`, `since_input_ms`, `sends`, `images`, `full_images`, `cut` and `cached` for each turn. The `v` timestamp records an early vision submission. Only a matching worker event (`worker.preencode_hit` with profiling enabled) proves reuse. `first` measures the first generated token, which may precede a usable action. `first_send` records the first command bytes sent to the client. Use the Mac's own frame and action completion times for end-to-end measurements.

## Privacy and deployment

Treat this as a research system for trusted environments. The rendezvous sends the shared key over an unencrypted TCP relay. The direct QUIC implementation does not authenticate a public server certificate. Restrict network access to trusted peers. Do not expose the controller, reload interface, or development servers to untrusted clients.

The server saves instructions, actions, and timings in session JSON. By default, it also saves screenshots, rendered prompts, and each compact DeepSeek turn's reasoning. Set `{"dump":false}` to omit those three items from subsequent sessions. The Linux client writes its own screenshots and reports. Generated HTML can contain sensitive content. Keep these files private. Only run trusted replay data, shell setup and check commands, and serialized Python inputs.

For local review, run `python live/viewer.py PATH_TO_SESSION OUTPUT.html`. The viewer shows the reasoning effort and image count for compact DeepSeek sessions. Expand a turn to see the raw tool call and any saved message history. The [design notes](DESIGN.md) document historical experiments.
