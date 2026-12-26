#!/usr/bin/env bash
# Kernbox Zero-Docker Bare-Metal / Debian / Ubuntu Installer (with systemd)
# Runs completely unprivileged — no Docker daemon, no root runtime, no KVM required.
set -euo pipefail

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

if [[ ! -x /usr/local/node-24/bin/node ]] || [[ "$(/usr/local/node-24/bin/node -v)" != "v${NODE_VERSION}" ]]; then
  echo "==> Installing Node.js v${NODE_VERSION} (${NODE_ARCH}) into /usr/local/node-24..."
  TMP_TAR="$(mktemp /tmp/node-v24.XXXXXX.tar.xz)"
  curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz" -o "${TMP_TAR}"
  rm -rf /usr/local/node-24
  mkdir -p /usr/local/node-24
  tar -xJf "${TMP_TAR}" -C /usr/local/node-24 --strip-components=1
  rm -f "${TMP_TAR}"
fi
export PATH="/usr/local/node-24/bin:${PATH}"

if ! id -u kernbox >/dev/null 2>&1; then
  echo "==> Creating unprivileged system user 'kernbox'..."
  useradd --system --home-dir "${DATA_DIR}" --shell /usr/sbin/nologin --create-home kernbox
fi

echo "==> Syncing Kernbox (${KERNBOX_REF}) into ${INSTALL_DIR}..."
if [[ -d "${INSTALL_DIR}/.git" ]]; then
  git -C "${INSTALL_DIR}" fetch --depth 1 origin "${KERNBOX_REF}"
  git -C "${INSTALL_DIR}" checkout -f FETCH_HEAD
else
  rm -rf "${INSTALL_DIR}"
  git clone --depth 1 --branch "${KERNBOX_REF}" "${KERNBOX_REPO}" "${INSTALL_DIR}"
fi

echo "==> Building Kernbox & prefetching distros (${PREFETCH_DISTROS})..."
cd "${INSTALL_DIR}"
npm ci --include=dev
npm run build
mkdir -p "${INSTALL_DIR}/distros-cache"
BUNDLED_DISTRO_DIR="${INSTALL_DIR}/distros-cache" PREFETCH_DISTROS="${PREFETCH_DISTROS}" node "${INSTALL_DIR}/scripts/prefetch-distros.mjs"
npm prune --omit=dev
chmod +x "${INSTALL_DIR}/bin/kernbox.mjs" "${INSTALL_DIR}/bin/kernbox-ssh.mjs"
ln -sf "${INSTALL_DIR}/bin/kernbox.mjs" /usr/local/bin/kernbox
ln -sf "${INSTALL_DIR}/bin/kernbox-ssh.mjs" /usr/local/bin/kernbox-ssh

mkdir -p "${DATA_DIR}" "$(dirname "${ENV_FILE}")"
chown -R kernbox:kernbox "${DATA_DIR}"
chown -R root:root "${INSTALL_DIR}"

if [[ ! -f "${ENV_FILE}" ]]; then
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

echo "==> Installing and starting kernbox.service..."
install -m 0644 "${INSTALL_DIR}/deploy/systemd/kernbox.service" /etc/systemd/system/kernbox.service
systemctl daemon-reload
systemctl enable --now kernbox.service

echo ""
echo "✓ Kernbox is installed and running (Zero-Docker systemd service)!"
echo "  Check status:  systemctl status kernbox"
echo "  Run doctor:    kernbox doctor"
echo "  Configure:     ${ENV_FILE}"
