# v1 HTTP baseline

The v1 baseline uses Qwen4-35B-A3B in NVFP4, its own draft tokens and the Qwen4 verify kernel on one Modal B300. For streamed actions and screenshot history compaction see [Live](../live/README.md).

## Recorded measurements

[baseline.json](baseline.json) records three v1 servers on 2026-12-15. Each ran 120 steps. The first row uses `median_of_servers` and the second uses `stock_vllm_same_machine`. The client ran beside the server, sent changed screen tiles and prewarmed the next prompt during the action. These figures exclude the Mac-to-server network path.

| Configuration | Median action | Mean action | Action p90 | Median first token | Decode |
| --- | --- | --- | --- | --- | --- |
| v1 | 75.4 ms | 85.4 ms | 124.2 ms | 44.7 ms | 1,019 tokens/s |
| Stock comparison | 82.0 ms | 93.5 ms | 138.9 ms | 51.7 ms | 941 tokens/s |

The file counts replies that contain a program. This does not measure whether the program completed the task.

## Prepare

Use the [repository setup](../README.md#build-and-check-the-source) and a Git checkout with the `v1-serving` tag. Run `v1/serve.sh prepare` to extract the tagged v1, RIL and kernel sources and prepare the pinned vLLM files using the [manifest](../tools/overlays.json). This command does not allocate a GPU.

The tagged Modal image installs the nightly wheel for [VLLM_BASE](VLLM_BASE). [WHEEL.sha256](WHEEL.sha256) and [requirements.lock](requirements.lock) record the historical wheel digest and package versions. Image creation resolves dependencies again. Compare the installed environment before interpreting new timings.

In the Modal volume `rt-vllm-models`, supply `hf/RadixArk__Qwen4-35B-A3B-NVFP4` for weights and `ril/q38_27b_ril_nothink_s260_nvfp4` for the tokenizer and processor files.

## Run

**Serving and benchmarking allocate paid GPUs.** Run the following from the repository root.

| Command | Effect |
| --- | --- |
| `v1/serve.sh` | Open an HTTPS tunnel and print the URL and key location. Ctrl-C stops serving. The default limit is two hours, configurable with `HOURS`. |
| `v1/serve.sh ask` | Send one example to the running server. |
| `v1/serve.sh bench` | Run a fresh replay and compare it with the recorded baseline. |
| `v1/serve.sh stop` | Stop all matching `rt-v1` apps in the selected Modal environment. |

The engine serves one sequence at a time. Send the entire formatted prompt including the `<|im_start|>` markers. Keep the key and endpoint files private. The captured graphs target the 1920×1080 workload. The six-token verify path is intended for greedy requests. Changes to it need a real-weight check, such as the `m_check` plan in [modal_q4.py](../q4/modal_q4.py), before using its results in a benchmark.
