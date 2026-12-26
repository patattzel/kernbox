#!/usr/bin/env bash
# Kernbox Proxmox VE Unprivileged LXC Creator (Zero Docker, Zero Nesting, Zero KVM passthrough!)
# Run directly on your Proxmox VE host shell.
set -euo pipefail

if ! command -v pct >/dev/null 2>&1 || ! command -v pveam >/dev/null 2>&1; then
  echo "Error: Run this script directly on a Proxmox VE host (pct/pveam required)." >&2
  exit 1
fi

CTID="${CTID:-$(pvesh get /cluster/nextid)}"
HOSTNAME="${HOSTNAME:-kernbox}"
BRIDGE="${BRIDGE:-vmbr0}"
STORAGE="${STORAGE:-local-lvm}"
TEMPLATE_STORAGE="${TEMPLATE_STORAGE:-local}"
MEMORY_MB="${MEMORY_MB:-2048}"
SWAP_MB="${SWAP_MB:-512}"
CORES="${CORES:-2}"
DISK_GB="${DISK_GB:-16}"
IP_CONFIG="${IP_CONFIG:-dhcp}"
KERNBOX_REF="${KERNBOX_REF:-main}"
INSTALLER_URL="${INSTALLER_URL:-https://raw.githubusercontent.com/patattzel/kernbox/${KERNBOX_REF}/deploy/systemd/install-linux.sh}"

echo "==> Finding latest Debian 12 LXC template..."
pveam update >/dev/null
TEMPLATE_NAME="$(pveam available --section system | awk '/debian-12-standard/ {print $2}' | sort -V | tail -n 1)"
if [[ -z "${TEMPLATE_NAME}" ]]; then
  echo "Error: Could not find a Debian 12 LXC template via pveam." >&2
  exit 1
fi
if ! pveam list "${TEMPLATE_STORAGE}" | grep -q "${TEMPLATE_NAME}"; then
  echo "==> Downloading ${TEMPLATE_NAME}..."
  pveam download "${TEMPLATE_STORAGE}" "${TEMPLATE_NAME}"
fi

echo "==> Creating unprivileged LXC CT ${CTID} (${HOSTNAME}, ${CORES} vCPU, ${MEMORY_MB} MiB RAM, ${DISK_GB} GiB disk)..."
# Notice: --unprivileged 1 and NO nesting/keyctl/FUSE features required!
pct create "${CTID}" "${TEMPLATE_STORAGE}:vztmpl/${TEMPLATE_NAME}" \
  --hostname "${HOSTNAME}" \
  --unprivileged 1 \
  --cores "${CORES}" \
  --memory "${MEMORY_MB}" \
  --swap "${SWAP_MB}" \
  --rootfs "${STORAGE}:${DISK_GB}" \
  --net0 "name=eth0,bridge=${BRIDGE},ip=${IP_CONFIG}" \
  --onboot 1 \
  --start 1

echo "==> Waiting for LXC networking..."
for _ in $(seq 1 20); do
  if pct exec "${CTID}" -- bash -lc "getent hosts github.com >/dev/null 2>&1"; then
    break
  fi
  sleep 1
done

echo "==> Installing Kernbox inside unprivileged LXC CT ${CTID}..."
pct exec "${CTID}" -- bash -lc "apt-get update -q && apt-get install -y --no-install-recommends curl ca-certificates && curl -fsSL '${INSTALLER_URL}' | KERNBOX_REF='${KERNBOX_REF}' bash"
pct exec "${CTID}" -- bash -lc "sed -i 's/^HOST=127.0.0.1/HOST=0.0.0.0/' /etc/kernbox/kernbox.env && systemctl restart kernbox"

CT_IP="$(pct exec "${CTID}" -- hostname -I | awk '{print $1}')"
echo ""
echo "✓ Kernbox unprivileged LXC CT ${CTID} is ready (Zero Docker, Zero Nesting)!"
echo "  URL:       http://${CT_IP:-<ct-ip>}:3000"
echo "  Configure: pct exec ${CTID} -- nano /etc/kernbox/kernbox.env"
