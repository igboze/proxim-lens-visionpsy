# syntax=docker/dockerfile:1
# Proxim Lens · Cloudflare Containers Image (linux/amd64)
# Bundles official llama.cpp server + Tether QVAC VisionPsy2-850M GGUF + Node.js Proxim Lens server

FROM --platform=linux/amd64 ghcr.io/ggml-org/llama.cpp:server AS llama

FROM --platform=linux/amd64 ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      libgomp1 \
      libcurl4t64 \
    && curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && rm -rf /var/lib/apt/lists/*

# Copy official llama-server binary and shared libraries
COPY --from=llama /app/ /opt/llama/
ENV LD_LIBRARY_PATH="/opt/llama" \
    PATH="/opt/llama:${PATH}"

# Pre-bake Tether QVAC VisionPsy2-850M (Q4_K_M-imat ~464 MB) + Q8 vision projector (~113 MB)
RUN mkdir -p /opt/models \
    && curl -fL --retry 3 "https://huggingface.co/qvac/VisionPsy2-850M-GGUF/resolve/main/VisionPsy2-850M-q4_k_m-imat.gguf" \
         -o /opt/models/VisionPsy2-850M-q4_k_m-imat.gguf \
    && curl -fL --retry 3 "https://huggingface.co/qvac/VisionPsy2-850M-GGUF/resolve/main/mmproj-VisionPsy2-850M-q8.gguf" \
         -o /opt/models/mmproj-VisionPsy2-850M-q8.gguf

WORKDIR /srv/proxim-lens
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY src ./src
COPY public ./public
COPY eval/fixtures ./eval/fixtures
COPY docker/entrypoint.sh /srv/proxim-lens/entrypoint.sh
RUN sed -i 's/\r$//' /srv/proxim-lens/entrypoint.sh && chmod +x /srv/proxim-lens/entrypoint.sh

ENV PORT=3090 \
    HOST=0.0.0.0 \
    VISIONPSY_RUNTIME=http \
    VISIONPSY_BASE_URL=http://127.0.0.1:8080/v1 \
    VISIONPSY_MODEL=qvac/VisionPsy2-850M \
    VISIONPSY_TIMEOUT_MS=240000 \
    PROXIM_APP_API_BASE=https://proximfi.xyz/api/app/v1 \
    PROXIM_API_BASE=https://proximfi.xyz/api/v1 \
    PROXIM_LENS_CLOUDFLARE_CONTAINER=true \
    LLAMA_THREADS=4

EXPOSE 3090
CMD ["/srv/proxim-lens/entrypoint.sh"]
