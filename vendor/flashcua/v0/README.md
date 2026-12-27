# v0 HTTP baseline

This is the historical Qwen3.8-27B RIL no-think fine-tune in NVFP4, with PEAR and a DFlash2 draft on one Modal B300. For the interactive server see [Live](../live/README.md).

## Recorded measurements

[baseline.json](baseline.json) records four fresh servers on 2026-12-15. Each ran three episodes of 40 steps. The client ran beside the server, sent changed screen tiles and prewarmed the next prompt during the action. These figures are the saved `median_of_servers` fields. They exclude the Mac-to-server network path.

| Steps per server | Median action | Mean action | Action p90 | Median first token | Decode |
| --- | --- | --- | --- | --- | --- |
| 120 | 108.8 ms | 117.2 ms | 153.0 ms | 74.6 ms | 883 tokens/s |

## Prepare

Use the [repository setup](../README.md#build-and-check-the-source) and a Git checkout with the `v0-serving` tag. The current launcher extracts v0, RIL and PEAR sources from that tag and reconstructs the vLLM files from the [manifest](../tools/overlays.json). The historical build also requires original external assets. Install the files listed below at the paths recorded in [KIT.sha256](KIT.sha256).

- `kit/data/episode.tar`
- `kit/src/base.tar.gz` and `kit/src/rt-main.tar.gz`
- The x86-64 vLLM wheel under `kit/wheels/`

Run `sha256sum -c v0/KIT.sha256` from the repository root to check the assets. `v0/serve.sh prepare` checks them on the first build and prints the prepared directory. Keep unrelated files out of `kit/` as the tagged launcher uploads that directory.

For serving, supply `ril/q38_27b_ril_nothink_s260_nvfp4` and `ril/v0_dflash2` in the Modal volume `rt-vllm-models`.

## Run

**Serving and benchmarking allocate paid GPUs.** Run the following from the repository root.

| Command | Effect |
| --- | --- |
| `v0/serve.sh` | Open an HTTPS tunnel and print the URL and key location. Ctrl-C stops serving. The default limit is two hours, configurable with `HOURS`. |
| `v0/serve.sh ask` | Send one example to the running server. |
| `v0/serve.sh bench` | Run a fresh replay and compare it with the recorded baseline. |
| `v0/serve.sh stop` | Stop all matching `rt-v0` apps in the selected Modal environment. |

The engine serves one sequence at a time. Send the entire formatted prompt including the `<|im_start|>` markers. Keep the local key and endpoint files private. Historical runs included an unexplained prefill hang. This baseline is intended for controlled replay.
