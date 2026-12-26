FROM cloudron/base:6.0.1

# unkernel requires Node.js >= 24 (V8 WebAssembly JSPI support).
# Use cloudron/base's built-in Node 24+ when present; otherwise install Node 24 LTS into /usr/local/node-24.
ARG NODE_VERSION=24.22.3
ARG PREFETCH_DISTROS="alpine"

RUN set -eux; \
    MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"; \
    if [ "${MAJOR}" -lt 24 ]; then \
      ARCH="$(dpkg --print-architecture)"; \
      case "${ARCH}" in \
        amd64) NODE_ARCH="x64" ;; \
        arm64) NODE_ARCH="arm64" ;; \
        *) echo "Unsupported architecture: ${ARCH}" >&2; exit 1 ;; \
      esac; \
      curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz" -o /tmp/node.tar.xz; \
      mkdir -p /usr/local/node-24; \
      tar -xJf /tmp/node.tar.xz -C /usr/local/node-24 --strip-components=1; \
      rm -f /tmp/node.tar.xz; \
    fi; \
    export PATH="/usr/local/node-24/bin:${PATH}"; \
    node -v; \
    if ! command -v resize2fs >/dev/null 2>&1 || ! command -v e2fsck >/dev/null 2>&1 || ! command -v git >/dev/null 2>&1; then \
      apt-get update && apt-get install -y --no-install-recommends e2fsprogs git && rm -rf /var/lib/apt/lists/*; \
    fi

ENV PATH="/usr/local/node-24/bin:${PATH}" \
    PORT="3000" \
    DATA_DIR="/app/data" \
    BUNDLED_DISTRO_DIR="/app/code/distros" \
    WEB_DIST_DIR="/app/code/dist/web"

WORKDIR /app/code

COPY package.json package-lock.json ./
RUN npm ci --include=dev

COPY tsconfig.server.json tsconfig.web.json vite.config.ts ./
COPY src ./src
COPY bin ./bin
COPY scripts ./scripts

RUN npm run build \
    && mkdir -p /app/code/distros \
    && BUNDLED_DISTRO_DIR=/app/code/distros PREFETCH_DISTROS="${PREFETCH_DISTROS}" node /app/code/scripts/prefetch-distros.mjs \
    && npm prune --omit=dev \
    && npm cache clean --force \
    && rm -rf /root/.npm /tmp/*

ENV NODE_ENV="production"

COPY start.sh /app/code/start.sh
RUN chmod +x /app/code/start.sh

EXPOSE 3000

CMD [ "/app/code/start.sh" ]
