#!/usr/bin/env bash
# Every benchmark of the kit, in order, each one time-boxed and independent:
#   A  weight-streaming ceiling of this GPU, and the same ops through torch
#   B  the recorded computer-use trajectory through stock vLLM
#   C  the same through our build (plain decode), with fallbacks if a setting fails here
#   D  the same with speculative decoding, with fallbacks
#   E  summary table, output-match checks, dashboards
# Results: work/results/ (summary.txt, logs) and work/site/ (dashboards).
#
#   ./run_all.sh            # all stages
#   STAGES="A E" ./run_all.sh
# Env: GPU (index, default 0), TURNS (default 40), KIT_WORK.
set -uo pipefail
KIT="$(cd "$(dirname "$0")" && pwd)"
WORK="${KIT_WORK:-$KIT/work}"
export RT_BASE="$WORK" MODEL="$WORK/model" MAXLEN=65536 GPU="${GPU:-0}" CLIENT=cua_replay.py HF_HUB_OFFLINE=1
PY="$WORK/.venv/bin/python"; RES="$WORK/results"; mkdir -p "$RES" "$WORK/runs"
STAGES="${STAGES:-A B C D F E}"; TMO="${KIT_RUN_TIMEOUT:-1500}"; TURNS="${TURNS:-40}"
EP=(--episode "$WORK/episode" --turns "$TURNS")
log() { echo "[run_all $(date +%T)] $*" | tee -a "$RES/run_all.log"; }
has() { case " $STAGES " in *" $1 "*) return 0;; esac; return 1; }

# run <name> <tree> <port> <timeout_s> [client args...]; env carries the server settings
run() {
  local name="$1" tree="$2" port="$3" tmo="$4"; shift 4
  log "run $name (RT_PRESET=${RT_PRESET:-} RT_DECODE=${RT_DECODE:-0} head=${RT_DECODE_HEAD:-nvfp4} RT_PATH=${RT_PATH:-stock} SERVE_ARGS=${SERVE_ARGS:-})"
  if PORT="$port" timeout "$tmo" "$WORK/$tree/rt_bench/run_profile.sh" "$name" "${EP[@]}" "$@" > "$RES/$name.out" 2>&1 \
      && [ -f "$WORK/runs/$name/client.json" ]; then
    log "  ok: $(grep -E '^TTFT|^decode' "$RES/$name.out" | tr '\n' ' ')"
    return 0
  fi
  log "  FAILED: $(grep -E 'Error|error|died|refus' "$RES/$name.out" "$WORK/runs/$name/server.log" 2>/dev/null | tail -3 | cut -c1-300)"
  # nothing of a failed run may hold the port or the GPU for the next one
  pkill -f "vllm serve .*--port $port" 2>/dev/null; "$PY" -c "import time; time.sleep(8)"
  return 1
}

nvidia-smi --query-gpu=index,name,memory.total,compute_cap --format=csv,noheader | tee "$RES/gpu.txt"

if has A; then
  log "stage A: streaming ceiling"
  [ -x "$WORK/megakernel/mk_gemv" ] || "$KIT/build_mk.sh" "$WORK" | tee -a "$RES/run_all.log"
  ( cd "$WORK/megakernel" && export CUDA_VISIBLE_DEVICES="$GPU" \
    && { [ -x ./mk_gemv ] && timeout 900 ./mk_gemv shapes_4b_step.txt; timeout 900 "$PY" torch_baseline.py shapes_4b_step.txt; } ) \
    > "$RES/stage_a.log" 2>&1
  grep -E "^gpu|selftest|megakernel walk|read-only walk|per-op|torch" "$RES/stage_a.log" | sort -t' ' -k1,1 -s | tail -4 | tee -a "$RES/run_all.log"
fi

if has B; then
  log "stage B: stock vLLM"
  RT_PRESET="" RT_DECODE=0 run real_base wt-base 8031 "$TMO" || log "stock run failed"
fi

if has C; then
  log "stage C: ours, plain decode"
  # most specific first; each fallback drops one thing that was tuned or verified on another GPU
  RT_PRESET=cua1080_fast RT_DECODE=0 run real_ours vllm 8032 "$TMO" --image-ref uuid-ref --frame-format raw \
  || RT_PRESET=cua1080 RT_DECODE=0 run real_ours vllm 8032 "$TMO" --image-ref uuid-ref --frame-format raw \
  || RT_PRESET="" RT_DECODE=0 SERVE_ARGS="--max-num-batched-tokens 4096" run real_ours vllm 8032 "$TMO" --image-ref uuid-ref --frame-format raw \
  || RT_PRESET="" RT_DECODE=0 run real_ours vllm 8032 "$TMO" --image-ref uuid-ref \
  || log "every plain configuration of ours failed"
  # the same on the kernels every result was verified on, forced (identical to the above on an L40S)
  RT_PATH=l40s RT_PRESET=cua1080_fast RT_DECODE=0 run real_ours_l40s vllm 8036 "$TMO" --image-ref uuid-ref --frame-format raw \
  || RT_PATH=l40s RT_PRESET="" RT_DECODE=0 run real_ours_l40s vllm 8036 "$TMO" --image-ref uuid-ref \
  || log "the forced L40S path failed"
  # which preset worked, for stage D
  grep "run real_ours " "$RES/run_all.log" | grep -o "RT_PRESET=[a-z0-9_]* RT_DECODE=0" | tail -1 | cut -d' ' -f1 | cut -d= -f2 > "$RES/preset.txt"
fi

if has D; then
  P="$(cat "$RES/preset.txt" 2>/dev/null || echo cua1080_fast)"
  log "stage D: ours, speculative decoding (preset '$P')"
  RT_PRESET="$P" RT_DECODE=6 run real_ours_mtp6 vllm 8033 "$TMO" --image-ref uuid-ref --frame-format raw \
  || RT_PRESET="$P" RT_DECODE=6 RT_DECODE_HEAD=none run real_ours_mtp6 vllm 8033 "$TMO" --image-ref uuid-ref --frame-format raw \
  || RT_PRESET="" RT_DECODE=6 RT_DECODE_HEAD=none run real_ours_mtp6 vllm 8033 "$TMO" --image-ref uuid-ref \
  || log "every speculative configuration failed"
  RT_PATH=l40s RT_PRESET="$P" RT_DECODE=6 run real_ours_l40s_mtp6 vllm 8037 "$TMO" --image-ref uuid-ref --frame-format raw \
  || RT_PATH=l40s RT_PRESET="" RT_DECODE=6 RT_DECODE_HEAD=none run real_ours_l40s_mtp6 vllm 8037 "$TMO" --image-ref uuid-ref \
  || log "the forced L40S path with speculation failed"
  RT_PRESET="$P" RT_DECODE=4 run real_ours_mtp4 vllm 8034 "$TMO" --image-ref uuid-ref --frame-format raw || true
  RT_PRESET="$P" RT_DECODE=8 run real_ours_mtp8 vllm 8035 "$TMO" --image-ref uuid-ref --frame-format raw || true
fi

if has F && [ -f "$WORK/model_fp4/config.json" ]; then
  P="$(cat "$RES/preset.txt" 2>/dev/null || echo cua1080_fast)"
  log "stage F: 4-bit weights (preset '$P')"
  MODEL="$WORK/model_fp4" RT_PRESET="$P" RT_DECODE=0 run real4_ours vllm 8041 "$TMO" --image-ref uuid-ref --frame-format raw \
  || MODEL="$WORK/model_fp4" RT_PRESET="" RT_DECODE=0 run real4_ours vllm 8041 "$TMO" --image-ref uuid-ref \
  || log "4-bit plain failed"
  MODEL="$WORK/model_fp4" RT_PRESET="$P" RT_DECODE=6 run real4_ours_mtp6 vllm 8042 "$TMO" --image-ref uuid-ref --frame-format raw \
  || MODEL="$WORK/model_fp4" RT_PRESET="$P" RT_DECODE=6 RT_DECODE_HEAD=none run real4_ours_mtp6 vllm 8042 "$TMO" --image-ref uuid-ref --frame-format raw \
  || MODEL="$WORK/model_fp4" RT_PRESET="" RT_DECODE=6 RT_DECODE_HEAD=none run real4_ours_mtp6 vllm 8042 "$TMO" --image-ref uuid-ref \
  || log "4-bit speculative failed"
  MODEL="$WORK/model_fp4" RT_PRESET="$P" RT_DECODE=8 run real4_ours_mtp8 vllm 8043 "$TMO" --image-ref uuid-ref --frame-format raw || true
fi

if has E; then
  log "stage E: summary"
  "$PY" "$KIT/summary.py" "$WORK" 2>&1 | tee "$RES/summary.txt"
  RT_BASE="$WORK" "$PY" "$WORK/vllm/rt_bench/publish.py" 2>&1 | tail -1
  tar -czf "$WORK/results.tar.gz" -C "$WORK" results site $(cd "$WORK" && ls -d runs/*/client.json runs/*/dashboard.html 2>/dev/null)
  log "wrote $WORK/results.tar.gz"
fi
