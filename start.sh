#!/bin/bash
set -eu

mkdir -p /app/data/users /app/data/cache/distros

if [[ ! -f /app/data/env.sh ]]; then
  cat <<'EOF' > /app/data/env.sh
# Kernbox optional Cloudron runtime configuration.
# Edit these values via Cloudron File Manager and restart the app.

# Per-user quotas
export MAX_INSTANCES_PER_USER=12
export MAX_RUNNING_PER_USER=3

# Guest VM memory bounds (MiB)
export MIN_MEMORY_MIB=128
export DEFAULT_MEMORY_MIB=256
export MAX_MEMORY_MIB=1024

# Automatically stop idle VMs (minutes with no active terminal connections; 0 disables)
export IDLE_TIMEOUT_MINUTES=30

# Maximum file upload size into /work (MiB)
export MAX_UPLOAD_MB=50

# Block private/loopback/Cloudron-internal IPs from guest outbound networking (recommended: false)
export ALLOW_PRIVATE_NETWORK=false
EOF
fi

# shellcheck disable=SC1091
source /app/data/env.sh

chown -R cloudron:cloudron /app/data

export HOME=/tmp
export XDG_CACHE_HOME=/app/data/cache
export DATA_DIR=/app/data
export BUNDLED_DISTRO_DIR=/app/code/distros
export WEB_DIST_DIR=/app/code/dist/web
export PORT=3000
export NODE_ENV=production
export ALLOW_DEV_AUTH=false

echo "==> Starting Kernbox on port ${PORT} (Node $(node -v))"
exec /usr/local/bin/gosu cloudron:cloudron /usr/local/node-24/bin/node /app/code/dist/server/index.js
