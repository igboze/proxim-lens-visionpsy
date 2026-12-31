# syntax=docker/dockerfile:1
# Proxim Lens · Cloudflare Containers Image (linux/amd64)
# Built directly on official ghcr.io/ggml-org/llama.cpp:server so glibc/libstdc++ match 100%,
# plus official Node.js 22 LTS + pre-baked Tether QVAC VisionPsy2-850M GGUF weights.

FROM --platform=linux/amd64 ghcr.io/ggml-org/llama.cpp:server

ENV DEBIAN_FRONTEND=noninteractive \
    NODE_VERSION=v22.24.0

# Install xz-utils + ca-certificates and official Node.js 22 LTS binary (OS-codename independent)
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      xz-utils \
    && curl -fsSL "https://nodejs.org/dist/${NODE_VERSION}/node-${NODE_VERSION}-linux-x64.tar.xz" -o /tmp/node.tar.xz \
    && tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 \
    && rm -f /tmp/node.tar.xz \
    && rm -rf /var/lib/apt/lists/* \
    && node -v && npm -v

ENV LD_LIBRARY_PATH="/app"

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
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s CMD curl -f http://127.0.0.1:3090/health || exit 1
ENTRYPOINT []
CMD ["/srv/proxim-lens/entrypoint.sh"]
