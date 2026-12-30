#!/usr/bin/env bash
set -euo pipefail

# Download Tether QVAC VisionPsy2-850M quantized GGUF + Q8 vision projector
# Quant options: q4_k_m-imat (464 MB, recommended default), q5_k_m-imat (578 MB), q8_0 (812 MB)
QUANT="${QUANT:-q4_k_m-imat}"
OUT_DIR="${OUT_DIR:-./models}"

mkdir -p "$OUT_DIR"
echo "Downloading VisionPsy2-850M-${QUANT}.gguf + mmproj-VisionPsy2-850M-q8.gguf into ${OUT_DIR}..."
hf download qvac/VisionPsy2-850M-GGUF \
  "VisionPsy2-850M-${QUANT}.gguf" \
  "mmproj-VisionPsy2-850M-q8.gguf" \
  --local-dir "$OUT_DIR"

echo "Done. Start local inference server with: ./scripts/serve_llamacpp.sh"
