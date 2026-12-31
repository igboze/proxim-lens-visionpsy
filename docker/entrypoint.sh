#!/usr/bin/env bash
set -euo pipefail

export LLAMA_ARG_CHAT_TEMPLATE_KWARGS='{"enable_thinking":false}'
export LD_LIBRARY_PATH="/app:${LD_LIBRARY_PATH:-}"

echo "[proxim-lens] Starting QVAC VisionPsy2-850M llama-server on 127.0.0.1:8080 (threads=${LLAMA_THREADS:-4})..."
/app/llama-server \
  --model /opt/models/VisionPsy2-850M-q4_k_m-imat.gguf \
  --mmproj /opt/models/mmproj-VisionPsy2-850M-q8.gguf \
  --host 127.0.0.1 \
  --port 8080 \
  --threads "${LLAMA_THREADS:-4}" \
  --ctx-size 8192 \
  --image-min-tokens 64 \
  --image-max-tokens 16384 \
  --temp 0 &

LLAMA_PID=$!
trap 'kill "${LLAMA_PID}" 2>/dev/null || true' EXIT INT TERM

echo "[proxim-lens] Starting Proxim Lens HTTP server on ${HOST:-0.0.0.0}:${PORT:-3090}..."
exec node /srv/proxim-lens/src/server.js
