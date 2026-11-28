FROM cloudron/base:5.0.0

# unkernel requires Node.js >= 24 (V8 WebAssembly JSPI support).
# Install Node.js 24 LTS cleanly alongside cloudron/base without mutating system apt state unnecessarily.
ARG NODE_VERSION=24.22.3
ARG PREFETCH_DISTROS="alpine"

RUN set -eux; \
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
    /usr/local/node-24/bin/node -v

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
