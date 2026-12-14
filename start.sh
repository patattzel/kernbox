#!/bin/bash
set -eu

mkdir -p /app/data/users /app/data/templates /app/data/cache/distros

if [[ ! -f /app/data/env.sh ]]; then
  cat <<'EOF' > /app/data/env.sh
# Kernbox optional Cloudron runtime configuration.
# Edit these values via Cloudron File Manager and restart the app.

# Per-user quotas
export MAX_INSTANCES_PER_USER=12
export MAX_RUNNING_PER_USER=3
export MAX_TEMPLATES_PER_USER=16

# Guest VM compute & memory bounds
export MIN_MEMORY_MIB=128
export DEFAULT_MEMORY_MIB=512
export MAX_MEMORY_MIB=2048
export DEFAULT_CPUS=2
export MAX_CPUS_PER_INSTANCE=4
export DEFAULT_DISK_GIB=4
export MAX_DISK_GIB=32

# Automatically stop idle VMs (minutes with no active terminal connections; 0 disables)
export IDLE_TIMEOUT_MINUTES=30

# Maximum file upload size into /work (MiB), archive import size (MiB), and snapshots per instance
export MAX_UPLOAD_MB=50
export MAX_IMPORT_MB=500
export MAX_SNAPSHOTS_PER_INSTANCE=8

# Block private/loopback/Cloudron-internal IPs from guest outbound networking (recommended: false)
export ALLOW_PRIVATE_NETWORK=false

# Optional 64-char hex master key for the AES-256-GCM per-user secret vault.
# If unset, Kernbox generates and persists /app/data/.secrets-master-key (mode 0600).
# export SECRETS_MASTER_KEY=""
EOF
fi

# shellcheck disable=SC1091
source /app/data/env.sh

chown -R cloudron:cloudron /app/data

export HOME=/tmp
export XDG_CACHE_HOME=/app/data/cache
export NODE_COMPILE_CACHE=/tmp/node-compile-cache
export DATA_DIR=/app/data
export BUNDLED_DISTRO_DIR=/app/code/distros
export WEB_DIST_DIR=/app/code/dist/web
export PORT=3000
export NODE_ENV=production
export ALLOW_DEV_AUTH=false

echo "==> Starting Kernbox on port ${PORT} (Node $(node -v))"
exec /usr/local/bin/gosu cloudron:cloudron "$(command -v node)" /app/code/dist/server/index.js
