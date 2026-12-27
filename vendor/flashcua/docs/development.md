# Developing FlashCUA

Follow the [Linux quickstart](../README.md#build-and-check-the-source) first. Run the commands below from the repository root with the same virtual environment active.

## Run the checks

These checks run on CPU without model weights or a Modal account. The first build downloads dependencies and pinned vLLM sources. The launcher checks construct the Modal apps locally without deploying them.

```bash
python tools/check.py
python -m unittest discover -s tests -v
python live/progtest.py
CARGO_TARGET_DIR="$PWD/.target" cargo test --manifest-path live/net/Cargo.toml --release --locked
python tools/prepare.py all
python tools/check_launchers.py
```

The unit tests compare the Python and Swift action parsers when `swiftc` is available. To repeat the [virtual desktop check](../tools/check_desktop.py) without saving reports, run `python tools/check_desktop.py`. It creates a private X11 display and exercises the Rust transport, session loop, streaming parser and Linux client with scripted model replies.

## Live backends and models

The [server](../live/server.py) opens one engine and binds a new session for each connection. The [session](../live/session.py) handles frame order, action receipts, streaming, history and timing. The [macOS](../live/mac/) and [Linux](../live/cli.py) clients use the same [wire protocol](../live/wire.py).

| Change | Start here |
| --- | --- |
| Chat template, sampling defaults or reply history | [Model profiles](../live/models/) |
| Native compact DSML | [DeepSeek session](../deepseek/live_session.py) |
| Engine requests and image encoding | [vLLM](../live/backends/vllm.py) or [ninfer](../live/backends/ninfer.py) |
| Local RGB frames and deltas | [RGBFrames](../live/backends/rgb.py) |
| Files sent to Modal or updated by `live/serve.sh push` | [Runtime files](../live/runtime_files.py) |

### Add an inference backend

1. Add a module under `live/backends/` and register its name in [`load`](../live/backends/__init__.py). Only the selected adapter should import its engine dependencies. The default is `vllm`. [`live/local.sh`](../live/local.sh) selects `ninfer` with `LIVE_ENGINE`.
2. Implement `client(argv)` as an async context manager that yields the engine and releases it on exit. Set `retry_warmup` to `True` only for a server that can receive code updates while the engine stays loaded.
3. Implement `bind(engine, options, previous=None)` to return the session class and a frame adapter. The adapter supplies the model name, tokenizer, image tokens and pixels. Reuse warmed templates from `previous` if needed. Keep each connection's actions and history on its own session.
4. Subclass `session.Session` and implement `_request(ids, at, max_tokens)`. Each entry in `at` pairs a prompt offset with a frame. Yield a [`Delta`](../live/backends/__init__.py) for each new piece of the answer. Live closes the iterator when an action completes, so release the underlying request in `finally`.

The [Inkling comparison servers](../inkling/tinker/) bind their adapters directly. Both accept RGB images. [Tinker](../inkling/tinker/engine.py) sends a PNG at each image offset and [stock vLLM](../inkling/tinker/engine_vllm.py) passes images to its own processor.

## Check the local ninfer profile

The unit tests and the virtual desktop check cover [ninfer backend](../live/backends/ninfer.py) without a GPU. With a ninfer server running, this script checks typing speed, click accuracy and latency with the real model:

```bash
.venv/bin/python tools/check_ninfer.py
```

After a change to the history, also run it with `--turns 230`. The oldest screenshots are only collapsed in a session of that length.

## Reconstruct the vLLM changes

Each profile combines a pinned upstream revision with committed patches. [The manifest](../tools/overlays.json) records the input and output hashes. `python tools/prepare.py live` prepares the Live sources. `all` also builds `glimmer`, `v1`, `kit`, `reference`, and `v0`. Install the resulting replacement files over the specified vLLM build.

- By default, preparation reads objects from a local `vllm/` repository if available. Otherwise it downloads the required source files at the pinned upstream commit. It never checks out a branch there.
- Set `VLLM_SOURCE` to an existing Git repository with the required commits or a matching source directory. Set `UFV_OFFLINE=1` to require local sources or a verified cache. `UFV_BUILD_DIR` changes the default `.build/` cache location.
- The Live and Glimmer base is `ba1a4f28d5e46f10b253fa0ab5e3c7db346d90e5`. Their patches differ. The launchers define the wheel URL and install the matching files. [The wheel checksum](../v1/WHEEL.sha256) is recorded separately.

## Check the Live engine on CPU

These optional checks require the Live vLLM wheel with its Python dependencies and the Live overlay installed. The quickstart environment omits vLLM. None of these checks loads model weights.

| Command | What it checks |
| --- | --- |
| `python tools/check_vllm.py` | Compare Inkling and DeepSeek image preprocessing with the upstream processors, including padding, patch layout and interpolation differences. |
| `python tools/check_history.py` | Compare the foreground requests with `shrink_ahead` on and off. The test runs 342 paired Qwen turns and 84 paired turns for each other profile. It uses the vLLM request types and serializer with synthetic images, tokenization and replies. |
| `python live/synctest.py 42 160` | Reconstruct full frames and tile updates, pass tensors through vLLM serialization and verify that earlier frames held for context keep their original bytes. |

## Compile the CUDA libraries

Use a CUDA compiler supporting `sm_100a` and `sm_103a`. The build was checked with CUDA 13.0. Set `CUDA_HOME` to the toolkit root and make its shared runtime visible to the dynamic linker.

```bash
tools/build_cuda.sh
LD_LIBRARY_PATH="$CUDA_HOME/lib:$CUDA_HOME/lib64:$LD_LIBRARY_PATH" python tools/check_cuda.py
tools/build_experiments.sh
```

The first script builds the Qwen4 verify kernel for B200 and B300 and five Glimmer libraries for B300. The checker loads the libraries and calls their metadata exports. The last script compiles the standalone CUDA experiments, including the older `sm_89` targets. The PEAR extensions use their own [PyTorch build](../ril/build_pear_ext.py). Compiling and checking the bindings cannot establish numerical equivalence, throughput, or latency on a GPU.

## Source map

| Directory | What to look for |
| --- | --- |
| [live](../live/README.md) | Server, session state, ahead-of-time history compaction, Rust transport, macOS and Linux clients, replay and session viewer |
| [q4](../q4/) | Qwen4 kernels, weight packing, speculative decoding and profiling |
| [inkling](../inkling/) | Inkling 2 Small, replay, Tinker and stock vLLM comparisons |
| [deepseek](../deepseek/) | DeepSeek serving profiles, replay, grounding checks, dev sandbox and trace summaries |
| [glimmer](../glimmer/) | Muse Glimmer 1.5 patch, kernels and draft model |
| [asr](../asr/) | Speech experiments and the [X2 streaming runtime](../asr/x2/) used by Live |
| [ril](../ril/) | Action training, replay and the three-episode screenshot workload |
| [kit](../kit/) | Earlier serving experiments, vLLM patches and [benchmark tools](../kit/rt_bench/) |
| [v0](../v0/README.md), [v1](../v1/README.md) | Historical HTTP baselines with saved aggregate measurements |
| [pear_run](../pear_run/), [megakernel](../megakernel/), [modal_run](../modal_run/) | PEAR integration, earlier CUDA experiments and cloud probes |
| [tests](../tests/), [tools](../tools/) | Regression tests, build scripts and source verification |

## Reproduction boundaries

The repository includes source, patches, and a small replay workload. Model weights, credentials, private session logs, training data, external provider accounts, compiled kernels and the original v0 binary archives are separate. Some research scripts depend on them. The optional author comparison in `asr/x2/author.py` uses the upstream X2Streaming-ASR sources under `asr/x2/repo/`. You can run Live without that checkout.

Historical measurements are specific to the model, workload, client location, and machine used. The HTTP replay tables and a remote desktop session time different portions of a request. To report new measurements, include the Git revision, model and processor revisions, GPU type and count, image size, session settings, timing boundaries, and sample count.

Keep credentials in your environment or the provider's credential store. Treat generated reports, traces, and screenshots as private data. Review staged files before publishing. Third-party models, dependencies, and vendored code retain their own terms.
