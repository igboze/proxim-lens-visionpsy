#!/usr/bin/env bash
set -euo pipefail

# Serves QVAC VisionPsy2-850M locally via llama-server with Tether's exact non-thinking flags.
QUANT="${QUANT:-q4_k_m-imat}"
MODEL_PATH="${MODEL_PATH:-./models/VisionPsy2-850M-${QUANT}.gguf}"
MMPROJ_PATH="${MMPROJ_PATH:-./models/mmproj-VisionPsy2-850M-q8.gguf}"
PORT="${LLAMA_PORT:-8080}"
HOST="${LLAMA_HOST:-127.0.0.1}"

if [[ ! -f "$MODEL_PATH" || ! -f "$MMPROJ_PATH" ]]; then
  echo "Missing GGUF weights. Run ./scripts/download_models.sh first."
  exit 1
fi

exec llama-server \
  --model "$MODEL_PATH" \
  --mmproj "$MMPROJ_PATH" \
  --host "$HOST" \
  --port "$PORT" \
  --ctx-size 16384 \
  --temp 0 \
  --chat-template-kwargs '{"enable_thinking":false}'
