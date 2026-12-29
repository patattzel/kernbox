#!/bin/bash
set -eu

mkdir -p /app/data/users /app/data/templates /app/data/cache/distros

if [[ ! -f /app/data/env.sh ]]; then
  cat <<'EOF' > /app/data/env.sh
# Kernbox optional Cloudron runtime configuration.
# Edit these values via Cloudron File Manager and restart the app.

# Set a count quota below to 0 for unlimited. Stored instances include stopped VMs.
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

# Automatically stop or hibernate idle VMs (minutes with no active terminal/WS connections; 0 disables)
export IDLE_TIMEOUT_MINUTES=30
# Set to true to auto-hibernate (Scale-to-Zero RAM checkpoint + Wake-on-HTTP/WS/MCP) instead of stopping on idle
export DEFAULT_AUTO_HIBERNATE=false
# Maximum time (ms) HTTP/WS/MCP requests wait for a hibernated VM to wake up
export WAKE_TIMEOUT_MS=30000

# Blueprint Builder recipe timeout in minutes (default 20, max 60)
export BLUEPRINT_BUILD_TIMEOUT_MINUTES=20

# Maximum file upload size into /work (MiB), archive import size (MiB), OCI image import size (MiB), and snapshots per instance
export MAX_UPLOAD_MB=50
export MAX_IMPORT_MB=500
export MAX_OCI_IMPORT_MB=1536
# 0 allows unlimited snapshots per instance.
export MAX_SNAPSHOTS_PER_INSTANCE=8

# Block private/loopback/Cloudron-internal IPs from guest outbound networking (recommended: false)
export ALLOW_PRIVATE_NETWORK=false
# Optional comma-separated sibling Cloudron app hostnames or *.domain patterns reachable from guest VMs
# even when internal/hairpin DNS resolves them to RFC1918/Docker IPs (cloud metadata 169.254.169.254 remains blocked).
# Example: export ALLOWED_PRIVATE_HOSTS="rakazo.yourdomain.com,gitea.yourdomain.com"
export ALLOWED_PRIVATE_HOSTS=""

# Exact HTTPS pairs, for example https://registry.example=https://auth.example
export OCI_TRUSTED_TOKEN_ORIGINS=""
# Disable only new dynamic MCP registrations. Existing grants remain valid.
export MCP_REGISTRATION_ENABLED=true
# Comma-separated stable OIDC subject IDs allowed to manage idle registrations
export MCP_ADMIN_OIDC_SUBJECTS=""

# Maximum concurrent outbound TCP/UDP streams per VM through the Wisp relay (increase for P2P/Tor)
export WISP_MAX_STREAMS=256

# Optional custom domain & wildcard subdomain routing (requires Cloudron Location -> Aliases):
# - PREVIEW_WILDCARD_DOMAIN: auto-detected from Cloudron's CLOUDRON_ALIAS_DOMAINS when a wildcard alias
#   like "*.apps.example.com" is added in Cloudron -> Location -> Aliases. Set explicitly to override,
#   or set to "off" to disable automatic https://<port>-<instanceId>.<wildcard>/ previews.
# - ALLOWED_CUSTOM_DOMAINS: optional comma-separated allowlist (e.g. "zeronet.example.com,*.apps.example.com")
# - MAX_DOMAINS_PER_USER: max explicit custom domain routes per user (0 disables)
# - ALLOW_PUBLIC_DOMAIN_ROUTES: allow users to set public (no-login) access on custom domains
export PREVIEW_WILDCARD_DOMAIN=""
export ALLOWED_CUSTOM_DOMAINS=""
export MAX_DOMAINS_PER_USER=5
export ALLOW_PUBLIC_DOMAIN_ROUTES=true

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
export LOCAL_AUTH_ENABLED="${LOCAL_AUTH_ENABLED:-false}"

echo "==> Starting Kernbox on port ${PORT} (Node $(node -v))"
exec /usr/local/bin/gosu cloudron:cloudron "$(command -v node)" /app/code/dist/server/index.js
