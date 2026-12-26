import type { DesktopBackend, DesktopSizePreset, DistroId } from "./types.js";

export const XORG_CONFIG = `Section "ServerFlags"
    Option "AutoAddDevices" "false"
    Option "DontVTSwitch" "true"
EndSection

Section "Device"
    Identifier "KernboxFB"
    Driver "fbdev"
    Option "fbdev" "/dev/fb0"
EndSection

Section "Screen"
    Identifier "KernboxScreen"
    Device "KernboxFB"
    DefaultDepth 24
EndSection

Section "InputDevice"
    Identifier "KernboxKeyboard"
    Driver "evdev"
    Option "Device" "/dev/input/event0"
    Option "CoreKeyboard" "true"
EndSection

Section "InputDevice"
    Identifier "KernboxMouse"
    Driver "evdev"
    Option "Device" "/dev/input/event1"
    Option "SendCoreEvents" "true"
EndSection

Section "InputDevice"
    Identifier "KernboxTablet"
    Driver "evdev"
    Option "Device" "/dev/input/event2"
    Option "CorePointer" "true"
EndSection

Section "ServerLayout"
    Identifier "KernboxLayout"
    Screen "KernboxScreen"
    InputDevice "KernboxKeyboard" "CoreKeyboard"
    InputDevice "KernboxTablet" "CorePointer"
    InputDevice "KernboxMouse" "SendCoreEvents"
EndSection`;

export interface StarterBlueprintPreset {
  id: string;
  label: string;
  name: string;
  distro: DistroId;
  description: string;
  recipe: string;
  startupCommand?: string;
  desktop?: boolean;
  desktopSize?: DesktopSizePreset;
  desktopBackend?: DesktopBackend;
  memoryMiB?: number;
  cpus?: number;
  diskSizeGiB?: number;
}

export const STARTER_BLUEPRINT_PRESETS: readonly StarterBlueprintPreset[] = [
  {
    id: "rakazo-agent-alpine",
    label: "🚀 Rakazo Agent Sandbox (Alpine)",
    name: "rakazo-agent-sandbox",
    distro: "alpine",
    description: "Rakazo AI agent sandbox with git, Python 3, Node.js, curl, jq & ripgrep",
    recipe: [
      'grep -q "/community" /etc/apk/repositories || sed -n "s#/main#/community#p" /etc/apk/repositories >> /etc/apk/repositories',
      "apk add --no-cache git python3 py3-pip nodejs npm curl jq ripgrep bash openssh-client ca-certificates",
      "git --version && python3 --version && node -v && rg --version && jq --version"
    ].join("\n")
  },
  {
    id: "rakazo-agent-debian",
    label: "🚀 Rakazo Agent Sandbox (Debian)",
    name: "rakazo-agent-debian",
    distro: "debian",
    description: "Debian 13 Rakazo AI agent sandbox with git, Python 3, Node.js, curl, jq & ripgrep",
    recipe: [
      "apt-get update -q",
      "apt-get install -y --no-install-recommends git python3 python3-venv python3-pip nodejs npm curl jq ripgrep bash openssh-client ca-certificates",
      "apt-get clean && rm -rf /var/lib/apt/lists/*",
      "git --version && python3 --version && node -v && rg --version && jq --version"
    ].join("\n")
  },
  {
    id: "computer-use-desktop",
    label: "🖥️ Computer-Use Desktop (Debian)",
    name: "computer-use-desktop",
    distro: "debian",
    desktop: true,
    desktopBackend: "fbdev",
    memoryMiB: 1024,
    cpus: 2,
    diskSizeGiB: 8,
    description: "AI Computer-Use GUI sandbox (Xorg fbdev + Openbox + xterm + xdotool + Python 3) ready for MCP screenshot & evdev input",
    startupCommand: "exec /usr/local/bin/start-computer-use-desktop",
    recipe: [
      "export DEBIAN_FRONTEND=noninteractive",
      "apt-get update -q",
      "apt-get install -y --no-install-recommends systemd-standalone-sysusers systemd-standalone-tmpfiles x11-utils dbus-x11 xserver-xorg-core xserver-xorg-video-fbdev xserver-xorg-input-evdev xinit openbox tint2 xterm xdotool xclip x11-xkb-utils fonts-dejavu-core python3 python3-pip curl jq git ca-certificates",
      "mkdir -p /etc/X11/xorg.conf.d /usr/local/bin",
      `cat > /etc/X11/xorg.conf.d/10-kernbox.conf <<'EOF'
${XORG_CONFIG}
EOF`,
      `cat > /usr/local/bin/start-computer-use-desktop <<'EOF'
#!/bin/sh
set -eu
export DISPLAY=:0
mkdir -p "$HOME/.config/openbox"
sudo -n install -d -m 1777 /tmp/.X11-unix
sudo -n setsid --wait Xorg :0 -nolisten tcp -noreset -logfile /tmp/xorg.log </dev/null >/tmp/xorg-stdout.log 2>&1 &
pid=$!
i=0
until xdpyinfo >/dev/null 2>&1; do
  if [ "$i" -ge 100 ]; then
    echo "Xorg failed to start" >&2
    tail -n 25 /tmp/xorg*.log >&2 || true
    exit 1
  fi
  i=$((i+1))
  sleep 0.2
done
openbox >/tmp/openbox.log 2>&1 &
tint2 >/tmp/tint2.log 2>&1 &
xterm -fa 'DejaVu Sans Mono' -fs 11 -geometry 96x28+24+24 >/tmp/xterm.log 2>&1 &
wait "$pid"
EOF`,
      "chmod 755 /usr/local/bin/start-computer-use-desktop",
      "apt-get clean && rm -rf /var/lib/apt/lists/*"
    ].join("\n")
  },
  {
    id: "wayland-desktop-debian",
    label: "🪟 Wayland Desktop (Debian + wland)",
    name: "wayland-desktop-debian",
    distro: "debian",
    desktop: true,
    desktopBackend: "wayland",
    memoryMiB: 1024,
    cpus: 2,
    diskSizeGiB: 8,
    description: "Native multi-window Wayland compositor (wland) with foot terminal, Mousepad editor, XWayland & Mesa",
    startupCommand: "wland foot",
    recipe: [
      "export DEBIAN_FRONTEND=noninteractive",
      "apt-get update -q",
      "apt-get install -y --no-install-recommends foot mousepad xwayland wl-clipboard libwayland-client0 libwayland-egl1 libegl1 libgles2 libvulkan1 mesa-vulkan-drivers dbus-x11 fonts-dejavu-core fonts-liberation git curl jq ca-certificates",
      "apt-get clean && rm -rf /var/lib/apt/lists/*",
      "foot --version; command -v wland; command -v mousepad"
    ].join("\n")
  },
  {
    id: "agent-alpine",
    label: "🤖 Agent Toolkit (Alpine)",
    name: "agent-base-alpine",
    distro: "alpine",
    description: "git, uv, Go, Python 3, ripgrep, jq, curl, bash & OpenSSH",
    recipe: [
      'grep -q "/community" /etc/apk/repositories || sed -n "s#/main#/community#p" /etc/apk/repositories >> /etc/apk/repositories',
      "apk add --no-cache git curl bash jq ripgrep python3 py3-pip go openssh-client ca-certificates",
      "curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR=/usr/local/bin sh",
      "kernbox-compat /usr/local/bin/uv >/dev/null 2>&1 || true",
      "git --version && uv --version && go version"
    ].join("\n")
  },
  {
    id: "agent-debian",
    label: "🤖 Agent Toolkit (Debian)",
    name: "agent-base-debian",
    distro: "debian",
    description: "Debian 13 with git, uv, Go, Python 3, ripgrep, jq & build tools",
    recipe: [
      "apt-get update -q",
      "apt-get install -y --no-install-recommends git curl jq ripgrep python3 python3-venv golang-go openssh-client ca-certificates",
      "curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR=/usr/local/bin sh",
      "kernbox-compat /usr/local/bin/uv >/dev/null 2>&1 || true",
      "apt-get clean",
      "git --version && uv --version && go version"
    ].join("\n")
  },
  {
    id: "dev-node-py",
    label: "🌐 Node + Python (Alpine)",
    name: "dev-node-python",
    distro: "alpine",
    description: "git, Node.js, npm, Python 3, uv, ripgrep & jq",
    recipe: [
      'grep -q "/community" /etc/apk/repositories || sed -n "s#/main#/community#p" /etc/apk/repositories >> /etc/apk/repositories',
      "apk add --no-cache git curl bash jq ripgrep nodejs npm python3 ca-certificates",
      "curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR=/usr/local/bin sh",
      "kernbox-compat /usr/local/bin/uv >/dev/null 2>&1 || true",
      "node -v && uv --version"
    ].join("\n")
  },
  {
    id: "zeronetx-tor",
    label: "🧅 ZeroNetX + Tor (Debian)",
    name: "zeronetx-tor",
    distro: "debian",
    description: "Debian 13 with Tor hidden services + ZeroNetX on :43110 (pair with a Custom Domain or Wildcard Subdomain)",
    recipe: [
      "printf '#!/bin/sh\\nexit 101\\n' > /usr/sbin/policy-rc.d && chmod +x /usr/sbin/policy-rc.d",
      "echo '>>> Installing Debian 13 packages (background service start is intentionally paused during template build)...'",
      "apt-get update -q",
      "apt-get install -y --no-install-recommends curl ca-certificates tor python3 python3-venv python3-pip python3-setuptools python3-gevent python3-msgpack python3-base58 python3-socks python3-rsa python3-pyasn1 python3-websocket python3-maxminddb",
      "rm -f /usr/sbin/policy-rc.d",
      "update-rc.d tor disable 2>/dev/null || true; chmod -x /etc/init.d/tor 2>/dev/null || true",
      "rm -rf /home/user/ZeroNetX && mkdir -p /home/user/ZeroNetX/plugins/NameYo /home/user/ZeroNetX/plugins/PeerMessage /home/user/ZeroNetX/data /home/user/tor-data",
      "curl -fsSL https://github.com/ZeroNetX/ZeroNet/archive/refs/heads/py3-latest.tar.gz | tar -xz --strip-components=1 -C /home/user/ZeroNetX",
      "curl -fsSL https://github.com/ZeroNetX/ZeroNet-Plugins/archive/refs/heads/master.tar.gz | tar -xz --strip-components=1 -C /home/user/ZeroNetX/plugins",
      "curl -fsSL https://github.com/ZeroNetX/Plugin-NameYo/archive/refs/heads/master.tar.gz | tar -xz --strip-components=1 -C /home/user/ZeroNetX/plugins/NameYo",
      "curl -fsSL https://github.com/ZeroNetX/Plugin-PeerMessage/archive/refs/heads/py3.tar.gz | tar -xz --strip-components=1 -C /home/user/ZeroNetX/plugins/PeerMessage",
      "sed -i 's/yield self\\.formatRedirect(url)/yield from self.formatRedirect(url)/' /home/user/ZeroNetX/src/Ui/UiRequest.py",
      // Upstream calls the optional tracker service even for --version.
      // Keep packaged trackers usable when the external service times out or returns 503.
      `python3 - <<'PATCH_TRACKERS'
from pathlib import Path
config = Path("/home/user/ZeroNetX/src/Config.py")
source = config.read_text()
fetch = "            response = urllib.request.urlopen(url)"
if source.count(fetch) != 1:
    raise SystemExit("Review ZeroNetX tracker download before building this upstream version")
source = source.replace(fetch, """            from http.client import HTTPException
            try:
                response = urllib.request.urlopen(url, timeout=8)
            except (OSError, HTTPException) as exc:
                logging.warning("External trackers unavailable, using local trackers: %s", exc)
                return""")
# The download is stored in data_dir, while upstream only looks in start_dir.
source = source.replace('"trackers.txt", "trackers_ext.txt",', '"trackers.txt", "trackers_ext.txt", "{data_dir}/trackers_ext.txt",')
compile(source, str(config), "exec")
config.write_text(source)
PATCH_TRACKERS`,
      // Local admin pages need the site's wrapper key before the first visit to /.
      // Do not block their rendering on a peer download of the homepage.
      `python3 - <<'PATCH_WRAPPERS'
from pathlib import Path
plugins = Path("/home/user/ZeroNetX/plugins")
for plugin in ("UiConfig", "UiPluginManager", "ContentFilter"):
    path = plugins / plugin / (plugin + "Plugin.py")
    source = path.read_text()
    lookup = "site = self.server.site_manager.get(config.homepage)"
    if source.count(lookup) != 1:
        raise SystemExit("Review ZeroNetX homepage lookup in " + str(path))
    source = source.replace(lookup, "site = self.server.site_manager.need(config.homepage, all_file=False)")
    compile(source, str(path), "exec")
    path.write_text(source)
# Keep local controls available when the default P2P home page is not cached.
ui = plugins.parent / "src/Ui/UiRequest.py"
source = ui.read_text()
redirect = '        return self.actionRedirect("/" + config.homepage + "/")'
if source.count(redirect) != 1:
    raise SystemExit("Review ZeroNetX default homepage redirect")
source = source.replace(redirect, """        if config.homepage == "1HELLoE3sFD9569CLCbHEAVqvqV7U2Ri9d":
            site = self.server.site_manager.need(config.homepage, all_file=False)
            if site and not (site.content_manager.contents.get("content.json") and site.storage.isFile("index.html")):
                if site.isServing() and time.time() - site.announcer.time_last_announce > 5:
                    site.download(check_size=True, blind_includes=True)
                self.sendHeader(noscript=True)
                return iter([self.render("src/Ui/template/kernbox-home.html", homepage=config.homepage)])
""" + redirect)
compile(source, str(ui), "exec")
ui.write_text(source)
PATCH_WRAPPERS`,
      `cat > /home/user/ZeroNetX/src/Ui/template/kernbox-home.html <<'LOCAL_HOME'
<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>ZeroNetX · Local controls</title>
<style>
body{background:#f4f6f8;color:#18273a;font:17px/1.55 system-ui,sans-serif;margin:0}
main{max-width:36rem;margin:12vh auto;padding:0 24px}strong{color:#126559}
h1{font-size:clamp(1.8rem,5vw,2.5rem);line-height:1.12;margin:.4em 0}
nav{display:flex;flex-wrap:wrap;gap:12px;margin:1.6rem 0}
a{color:#08584f;font-weight:600;text-underline-offset:4px}
nav a{background:white;border:1px solid #9cadbc;padding:10px 18px;border-radius:6px;text-decoration:none}
nav a:first-child{background:#08584f;color:white;border-color:#08584f}
a:hover{text-decoration:underline}small{display:block;margin-top:2rem;color:#45566c}
</style>
<main><strong>ZeroNetX</strong>
<h1>Local controls are ready</h1>
<p>ZeroHello is not available locally yet. You can use these controls while the dashboard waits for peers.</p>
<nav><a href="/Config">Config</a><a href="/Plugins">Plugins</a><a href="/">Check again</a></nav>
<a href="/{homepage}/">Open ZeroHello and view download progress</a>
<small>To check the Tor circuit, run <code>zeronetx-tor-status</code> in the VM shell.</small></main></html>
LOCAL_HOME`,
      "python3 -m venv --system-site-packages /opt/zeronetx-venv",
      "/opt/zeronetx-venv/bin/pip install --no-cache-dir --no-build-isolation --prefer-binary gevent-ws https://github.com/ZeroNetX/pymerkletools/archive/refs/heads/dev.tar.gz",
      "/opt/zeronetx-venv/bin/pip install --no-cache-dir --only-binary :all: coincurve || true",
      "cat <<'TORCFG' > /etc/tor/torrc.kernbox",
      "SocksPort 127.0.0.1:9052",
      "ControlPort 127.0.0.1:9053",
      "CookieAuthentication 1",
      "DataDirectory /home/user/tor-data",
      "TORCFG",
      // Never print the control cookie, relay details, or onion addresses.
      `cat > /usr/local/bin/zeronetx-tor-status <<'TOR_STATUS'
#!/usr/bin/python3
import pathlib, socket, sys
try:
    with socket.create_connection(("127.0.0.1", 9053), 4) as ctrl:
        cookie = pathlib.Path("/home/user/tor-data/control_auth_cookie").read_bytes()
        with ctrl.makefile("rb") as reader:
            ctrl.sendall(b"AUTHENTICATE " + cookie.hex().encode() + bytes([13, 10]))
            if reader.readline().strip() != b"250 OK":
                sys.exit("Tor control authentication failed")
            ctrl.sendall(b"GETINFO status/bootstrap-phase status/circuit-established" + bytes([13, 10]))
            progress, circuit = "unknown", "unknown"
            for line in reader:
                if line.startswith(b"250-status/bootstrap-phase="):
                    for field in line.split():
                        if field.startswith(b"PROGRESS=") and field[9:].isdigit():
                            progress = field[9:].decode()
                elif line.startswith(b"250-status/circuit-established="):
                    circuit = "yes" if line.strip().endswith(b"=1") else "no"
                elif line.strip() == b"250 OK":
                    print("Tor bootstrap: " + progress + "% | circuit established: " + circuit)
                    sys.exit(0 if progress == "100" and circuit == "yes" else 1)
                else:
                    break
except OSError:
    sys.exit("Tor control unavailable")
sys.exit("Unexpected Tor control response")
TOR_STATUS`,
      "chmod +x /usr/local/bin/zeronetx-tor-status",
      "cat <<'LAUNCHER' > /usr/local/bin/start-zeronetx",
      "#!/bin/sh",
      "set -eu",
      "mkdir -p /home/user/tor-data /home/user/ZeroNetX/data /work/zeronet-log",
      "chmod 700 /home/user/tor-data",
      "tor -f /etc/tor/torrc.kernbox --RunAsDaemon 1",
      `python3 - <<'PROBE'
import pathlib, socket, time, sys
for _ in range(60):
    try:
        cookie = pathlib.Path('/home/user/tor-data/control_auth_cookie').read_bytes()
        with socket.create_connection(('127.0.0.1', 9053), 1) as ctrl:
            ctrl.sendall(b'AUTHENTICATE ' + cookie.hex().encode() + bytes([13, 10]))
            if ctrl.recv(128).startswith(b'250 '):
                with socket.create_connection(('127.0.0.1', 9052), 1) as socks:
                    socks.sendall(bytes([5, 1, 0]))
                    if socks.recv(2, socket.MSG_WAITALL) == bytes([5, 0]):
                        break
    except OSError:
        pass
    time.sleep(0.5)
else:
    sys.exit('Tor control or SOCKS listener unavailable. ZeroNetX was not started.')
PROBE`,
      "cd /home/user/ZeroNetX",
      "exec /opt/zeronetx-venv/bin/python3 /home/user/ZeroNetX/zeronet.py --config_file /home/user/ZeroNetX/zeronet.conf --data_dir /home/user/ZeroNetX/data --log_dir /work/zeronet-log --ui_ip 127.0.0.1 --ui_port 43110 --open_browser False --tor enable --tor_controller 127.0.0.1:9053 --tor_proxy 127.0.0.1:9052 --connected_limit 32",
      "LAUNCHER",
      "chmod +x /usr/local/bin/start-zeronetx",
      "ln -sf /usr/local/bin/start-zeronetx /home/user/ZeroNetX/start.sh",
      "mkdir -p /home/user/ZeroNetX/log",
      "chown -R user:user /home/user/ZeroNetX /home/user/tor-data",
      "apt-get clean && rm -rf /var/lib/apt/lists/*",
      "tor --version && su -s /bin/sh user -c '/opt/zeronetx-venv/bin/python3 /home/user/ZeroNetX/zeronet.py --version'"
    ].join("\n"),
    startupCommand: "exec /usr/local/bin/start-zeronetx"
  }
];
