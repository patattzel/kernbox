#!/usr/bin/env bash
# Kernbox Zero-Docker Bare-Metal / Debian / Ubuntu Installer (with systemd)
# Runs completely unprivileged — no Docker daemon, no root runtime, no KVM required.
set -euo pipefail
umask 022

NODE_VERSION="${NODE_VERSION:-24.22.3}"
KERNBOX_REPO="${KERNBOX_REPO:-https://github.com/patattzel/kernbox.git}"
KERNBOX_REF="${KERNBOX_REF:-main}"
INSTALL_DIR="${INSTALL_DIR:-/opt/kernbox}"
DATA_DIR="${DATA_DIR:-/var/lib/kernbox}"
ENV_FILE="${ENV_FILE:-/etc/kernbox/kernbox.env}"
PREFETCH_DISTROS="${PREFETCH_DISTROS:-alpine}"

if [[ "$(id -u)" -ne 0 ]]; then
  echo "Please run this installer as root (e.g. sudo bash $0)." >&2
  exit 1
fi

# The unit has fixed sandbox paths. Reject overrides before changing the host.
if [[ "$INSTALL_DIR" != /opt/kernbox || "$DATA_DIR" != /var/lib/kernbox || "$ENV_FILE" != /etc/kernbox/kernbox.env ]]; then
  echo "Custom paths require a matching systemd unit. Refusing to install." >&2
  exit 1
fi
if [[ ! "$NODE_VERSION" =~ ^24\.[0-9]+\.[0-9]+$ || -L "$INSTALL_DIR" || -L "$DATA_DIR" || -L "$ENV_FILE" ]]; then
  echo "Invalid Node version or symlinked installation path." >&2
  exit 1
fi
if [[ -e "$INSTALL_DIR" ]]; then
  if [[ ! -d "$INSTALL_DIR/.git" || ! -f "$INSTALL_DIR/deploy/systemd/kernbox.service" ]] ||
     [[ "$(git -C "$INSTALL_DIR" remote get-url origin)" != "$KERNBOX_REPO" ]] ||
     ! git -C "$INSTALL_DIR" diff --quiet HEAD --; then
    echo "Refusing to replace an unrelated or modified installation at $INSTALL_DIR." >&2
    exit 1
  fi
fi

echo "==> Installing base dependencies (curl, ca-certificates, xz-utils, git, e2fsprogs)..."
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -y --no-install-recommends curl ca-certificates xz-utils git e2fsprogs

ARCH="$(dpkg --print-architecture)"
case "${ARCH}" in
  amd64) NODE_ARCH="x64" ;;
  arm64) NODE_ARCH="arm64" ;;
  *) echo "Unsupported CPU architecture: ${ARCH}" >&2; exit 1 ;;
esac

mkdir -p /opt /usr/local/bin
stage="$(mktemp -d /opt/.kernbox-install.XXXXXXXX)"
trap 'rm -rf -- "$stage"' EXIT
node_dir="/usr/local/kernbox-node-${NODE_VERSION}"
if [[ ! -e "$node_dir" ]]; then
  archive="node-v${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz"
  base="https://nodejs.org/dist/v${NODE_VERSION}"
  (
    cd "$stage"
    curl -fsSLO "$base/$archive"
    curl -fsSLO "$base/SHASUMS256.txt"
    awk -v name="$archive" '$2 == name { print }' SHASUMS256.txt | sha256sum --check -
    mkdir runtime
    tar -xJf "$archive" -C runtime --strip-components=1
    mv -T runtime "$node_dir"
  )
fi
export PATH="$node_dir/bin:$PATH"
[[ "$("$node_dir/bin/node" -v)" == "v$NODE_VERSION" ]] || exit 1

if ! id -u kernbox >/dev/null 2>&1; then
  echo "==> Creating unprivileged system user 'kernbox'..."
  useradd --system --user-group --home-dir "${DATA_DIR}" --shell /usr/sbin/nologin --create-home kernbox
fi

echo "==> Staging Kernbox ($KERNBOX_REF)..."
git clone --depth 1 --branch "$KERNBOX_REF" -- "$KERNBOX_REPO" "$stage/app"
cd "$stage/app"
npm ci --include=dev
npm run build
mkdir -p distros-cache
BUNDLED_DISTRO_DIR="$PWD/distros-cache" PREFETCH_DISTROS="$PREFETCH_DISTROS" node scripts/prefetch-distros.mjs
npm prune --omit=dev
node bin/kernbox.mjs doctor
sed "s|/usr/local/node-24/|$node_dir/|g" deploy/systemd/kernbox.service > "$stage/kernbox.service"
cd /opt
install -d -m 0750 -o kernbox -g kernbox "$DATA_DIR"
mkdir -p "$(dirname "$ENV_FILE")"
fresh=false
if [[ ! -f "${ENV_FILE}" ]]; then
  fresh=true
  echo "==> Writing initial ${ENV_FILE} (preserving existing file on upgrades)..."
  cat <<'EOF' > "${ENV_FILE}"
# Kernbox Zero-Docker Systemd Configuration
# Edit and run: sudo systemctl restart kernbox
HOST=127.0.0.1
PORT=3000
APP_ORIGIN=http://localhost:3000
LOCAL_AUTH_ENABLED=true
LOCAL_AUTH_ALLOW_SIGNUP=false
DEFAULT_AUTO_HIBERNATE=true
MAX_OCI_IMPORT_MB=1536
ALLOW_PRIVATE_NETWORK=false
EOF
  chmod 640 "${ENV_FILE}"
  chown root:kernbox "${ENV_FILE}"
fi

# Keep the previous checkout intact. Do not touch data or stop a working
# service until downloads, build and prefetch have all succeeded.
if [[ -d "$INSTALL_DIR" ]]; then
  previous="$(mktemp -d /opt/kernbox-previous.XXXXXXXX)"
  systemctl stop kernbox.service
  mv -T "$INSTALL_DIR" "$previous/app"
  echo "Previous installation retained at $previous/app"
fi
mv -T "$stage/app" "$INSTALL_DIR"
for tool in kernbox kernbox-ssh; do
  printf '#!/bin/sh\nexec "%s/bin/node" "%s/bin/%s.mjs" "$@"\n' "$node_dir" "$INSTALL_DIR" "$tool" > "$stage/$tool"
  install -m 0755 "$stage/$tool" "/usr/local/bin/$tool"
done
install -m 0644 "$stage/kernbox.service" /etc/systemd/system/kernbox.service
systemctl daemon-reload
systemctl enable kernbox.service
systemctl restart kernbox.service
if [[ "$fresh" == true ]]; then
  curl -fsS --max-time 5 --retry 6 --retry-connrefused http://127.0.0.1:3000/health >/dev/null
  echo "Complete first admin setup on localhost:3000 before exposing the service."
fi
systemctl is-active --quiet kernbox.service
echo "Kernbox service started."
echo "  Check status:  systemctl status kernbox"
echo "  Run doctor:    kernbox doctor"
echo "  Configure:     ${ENV_FILE}"
