// Lightweight DOM KeyboardEvent.code -> Linux input-event-codes.h keycode map
// Used by both Server-VM (WS display) and Browser-VM (local evdev) Desktop canvases.

export const BTN_LEFT = 0x110;
export const BTN_RIGHT = 0x111;
export const BTN_MIDDLE = 0x112;
export const ABS_MAX = 32767;

const DOM_TO_LINUX: Record<string, number> = {
  Escape: 1,
  Digit1: 2,
  Digit2: 3,
  Digit3: 4,
  Digit4: 5,
  Digit5: 6,
  Digit6: 7,
  Digit7: 8,
  Digit8: 9,
  Digit9: 10,
  Digit0: 11,
  Minus: 12,
  Equal: 13,
  Backspace: 14,
  Tab: 15,
  KeyQ: 16,
  KeyW: 17,
  KeyE: 18,
  KeyR: 19,
  KeyT: 20,
  KeyY: 21,
  KeyU: 22,
  KeyI: 23,
  KeyO: 24,
  KeyP: 25,
  BracketLeft: 26,
  BracketRight: 27,
  Enter: 28,
  ControlLeft: 29,
  KeyA: 30,
  KeyS: 31,
  KeyD: 32,
  KeyF: 33,
  KeyG: 34,
  KeyH: 35,
  KeyJ: 36,
  KeyK: 37,
  KeyL: 38,
  Semicolon: 39,
  Quote: 40,
  Backquote: 41,
  ShiftLeft: 42,
  Backslash: 43,
  KeyZ: 44,
  KeyX: 45,
  KeyC: 46,
  KeyV: 47,
  KeyB: 48,
  KeyN: 49,
  KeyM: 50,
  Comma: 51,
  Period: 52,
  Slash: 53,
  ShiftRight: 54,
  NumpadMultiply: 55,
  AltLeft: 56,
  Space: 57,
  CapsLock: 58,
  F1: 59,
  F2: 60,
  F3: 61,
  F4: 62,
  F5: 63,
  F6: 64,
  F7: 65,
  F8: 66,
  F9: 67,
  F10: 68,
  NumLock: 69,
  ScrollLock: 70,
  Numpad7: 71,
  Numpad8: 72,
  Numpad9: 73,
  NumpadSubtract: 74,
  Numpad4: 75,
  Numpad5: 76,
  Numpad6: 77,
  NumpadAdd: 78,
  Numpad1: 79,
  Numpad2: 80,
  Numpad3: 81,
  Numpad0: 82,
  NumpadDecimal: 83,
  IntlBackslash: 86,
  F11: 87,
  F12: 88,
  NumpadEnter: 96,
  ControlRight: 97,
  NumpadDivide: 98,
  PrintScreen: 99,
  AltRight: 100,
  Home: 102,
  ArrowUp: 103,
  PageUp: 104,
  ArrowLeft: 105,
  ArrowRight: 106,
  End: 107,
  ArrowDown: 108,
  PageDown: 109,
  Insert: 110,
  Delete: 111,
  MetaLeft: 125,
  MetaRight: 126,
  ContextMenu: 127
};

export function domCodeToLinuxKey(code: string): number | null {
  return DOM_TO_LINUX[code] ?? null;
}

export function domButtonToLinuxBtn(button: number): number | null {
  if (button === 0) return BTN_LEFT;
  if (button === 1) return BTN_MIDDLE;
  if (button === 2) return BTN_RIGHT;
  return null;
}

export type DesktopKeyboardLayout = "ch" | "ch-fr" | "de" | "us" | "fr" | "gb";

export const DESKTOP_KEYBOARD_LAYOUTS: ReadonlyArray<{
  id: DesktopKeyboardLayout;
  label: string;
  xkbArgs: readonly string[];
}> = [
  { id: "ch", label: "⌨ CH (DE)", xkbArgs: ["ch"] },
  { id: "ch-fr", label: "⌨ CH (FR)", xkbArgs: ["ch", "fr"] },
  { id: "de", label: "⌨ DE", xkbArgs: ["de"] },
  { id: "us", label: "⌨ US", xkbArgs: ["us"] },
  { id: "fr", label: "⌨ FR", xkbArgs: ["fr"] },
  { id: "gb", label: "⌨ UK", xkbArgs: ["gb"] }
];

export function isValidKeyboardLayout(v: string | null | undefined): v is DesktopKeyboardLayout {
  return DESKTOP_KEYBOARD_LAYOUTS.some((l) => l.id === v);
}

export function xkbArgsForLayout(layout: DesktopKeyboardLayout): string[] {
  return [...(DESKTOP_KEYBOARD_LAYOUTS.find((l) => l.id === layout)?.xkbArgs ?? ["us"])];
}

/**
 * Auto-detects the user's keyboard layout:
 * 1. Explicit user preference in localStorage (`kernbox:kbdLayout`)
 * 2. Chromium Keyboard Layout Map API (`navigator.keyboard.getLayoutMap()`)
 * 3. Browser locale fallback (`navigator.languages` / `navigator.language`)
 */
export async function detectKeyboardLayout(): Promise<DesktopKeyboardLayout> {
  try {
    const saved = localStorage.getItem("kernbox:kbdLayout");
    if (isValidKeyboardLayout(saved)) return saved;
  } catch {
    // ignore storage restrictions
  }

  const langList = [...(navigator.languages || []), navigator.language || ""].map((l) => l.toLowerCase());
  const localeGuess = (): DesktopKeyboardLayout => {
    for (const lang of langList) {
      if (lang === "de-ch" || lang.startsWith("gsw")) return "ch";
      if (lang === "fr-ch") return "ch-fr";
      if (lang.startsWith("de")) return "de";
      if (lang.startsWith("fr")) return "fr";
      if (lang === "en-gb") return "gb";
    }
    return "us";
  };

  try {
    const nav = navigator as Navigator & { keyboard?: { getLayoutMap?: () => Promise<Map<string, string>> } };
    if (nav.keyboard?.getLayoutMap) {
      const map = await nav.keyboard.getLayoutMap();
      const keyZ = map.get("KeyZ");
      const keyQ = map.get("KeyQ");
      const minus = map.get("Minus");
      const bracketLeft = map.get("BracketLeft");
      if (keyZ === "y") {
        // QWERTZ family: distinguish Swiss (CH: Minus is "'" and BracketLeft is "ü"/"è") from German (DE: Minus is "ß")
        if (minus === "'" || bracketLeft === "è") {
          return langList.some((l) => l.startsWith("fr")) ? "ch-fr" : "ch";
        }
        if (minus === "ß") return "de";
        const loc = localeGuess();
        return loc === "ch" || loc === "ch-fr" ? loc : "de";
      }
      if (keyQ === "a") return "fr";
      if (map.get("Digit3") === "£" || localeGuess() === "gb") return "gb";
      return "us";
    }
  } catch {
    // Safari / Firefox / restricted iframe: fall back to browser locale
  }

  return localeGuess();
}

/**
 * Checks whether the current browser supports running local `unkernel/web` VMs
 * (requires WebAssembly JSPI + SharedArrayBuffer / crossOriginIsolated).
 */
export function isBrowserComputeSupported(): { ok: boolean; reason?: string } {
  const wa = typeof WebAssembly !== "undefined" ? (WebAssembly as unknown as Record<string, unknown>) : null;
  if (!wa || typeof wa.Suspending !== "function" || typeof wa.promising !== "function") {
    return {
      ok: false,
      reason: "This browser does not support WebAssembly JSPI (use Chrome 137+, Edge, Brave, or Firefox 139+ — or switch this box to ☁️ Server mode)."
    };
  }
  if (typeof SharedArrayBuffer === "undefined" || !self.crossOriginIsolated) {
    return {
      ok: false,
      reason: "SharedArrayBuffer is unavailable (requires HTTPS + COOP/COEP headers)."
    };
  }
  return { ok: true };
}

/**
 * Generates a 1-click shell script (wrapped in a subshell so interactive shells never exit on error)
 * to install & start a lightweight Xorg + Openbox desktop configured directly for unkernel's
 * `/dev/fb0` + `/dev/input/event*` devices (no udev/elogind required).
 */
export function buildDesktopInstallScript(
  distro: "alpine" | "debian" | "base",
  layout: DesktopKeyboardLayout = "us"
): string {
  const xkbCmd = `setxkbmap ${xkbArgsForLayout(layout).join(" ")} 2>/dev/null || true`;
  const writeConfigAndLaunch = `sudo mkdir -p /etc/X11/xorg.conf.d && sudo tee /etc/X11/xorg.conf.d/10-kernbox.conf >/dev/null <<'EOF'
Section "ServerFlags"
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
EndSection
EOF
mkdir -p ~/.config/tint2 ~/.config/openbox
cat > ~/.config/tint2/tint2rc <<'EOF'
# Kernbox dark taskbar for tint2
rounded = 0
border_width = 1
background_color = #111722 100
border_color = #222e42 100

rounded = 4
border_width = 1
background_color = #182030 100
border_color = #32435e 100

rounded = 4
border_width = 1
background_color = #1d2d44 100
border_color = #38bdf8 100

panel_items = TC
panel_size = 100% 32
panel_margin = 0 0
panel_padding = 6 4 6
panel_background_id = 1
panel_position = bottom center horizontal
panel_layer = top
panel_monitor = all
wm_menu = 1

taskbar_mode = single_desktop
taskbar_padding = 2 0 4
taskbar_background_id = 0
taskbar_active_background_id = 0

task_icon = 1
task_text = 1
task_centered = 0
task_maximum_size = 180 24
task_padding = 8 2 6
task_font = DejaVu Sans 9
task_font_color = #94a3b8 100
task_active_font_color = #e6edf6 100
task_background_id = 2
task_active_background_id = 3
mouse_left = toggle_iconify
mouse_middle = close
mouse_right = toggle

time1_format = %H:%M
time1_font = DejaVu Sans Bold 9
clock_font_color = #e6edf6 100
clock_padding = 8 2
clock_background_id = 0
EOF
cat > ~/.config/openbox/menu.xml <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<openbox_menu xmlns="http://openbox.org/3.4/menu">
  <menu id="root-menu" label="Kernbox">
    <item label="Terminal (xterm)">
      <action name="Execute"><command>xterm -fa "DejaVu Sans Mono" -fs 11 -bg "#0a0e14" -fg "#e6edf6"</command></action>
    </item>
    <item label="Files (/work)">
      <action name="Execute"><command>pcmanfm /work</command></action>
    </item>
    <separator />
    <item label="Restart Taskbar (tint2)">
      <action name="Execute"><command>sh -c "pkill -x tint2 2>/dev/null; tint2 &amp;"</command></action>
    </item>
    <item label="Reconfigure Openbox">
      <action name="Reconfigure" />
    </item>
  </menu>
</openbox_menu>
EOF
cat > ~/.xinitrc <<'EOF'
#!/bin/sh
${xkbCmd}
xsetroot -solid "#0f172a" 2>/dev/null || true
tint2 >/tmp/tint2.log 2>&1 &
xterm -fa "DejaVu Sans Mono" -fs 11 -geometry 86x24+32+32 -bg "#0a0e14" -fg "#e6edf6" &
restarts=0
while [ -S /tmp/.X11-unix/X0 ]; do
  openbox >>/tmp/openbox.log 2>&1
  rc=$?
  [ "$rc" -eq 0 ] && break
  [ -S /tmp/.X11-unix/X0 ] || break
  restarts=$((restarts + 1))
  echo "[kernbox-desktop] openbox exited (code $rc), restart $restarts/5" >>/tmp/openbox.log
  [ "$restarts" -ge 5 ] && break
  sleep 0.4
done
EOF
chmod +x ~/.xinitrc
echo ">>> Syncing disk & compacting memory for /dev/fb0..."
sudo sh -c 'sync; echo 3 > /proc/sys/vm/drop_caches 2>/dev/null || true; echo 1 > /proc/sys/vm/compact_memory 2>/dev/null || true'
echo ">>> Starting Xorg desktop on /dev/fb0 — switch to the Desktop tab!"
sudo pkill -x Xorg 2>/dev/null || true
pkill -x openbox 2>/dev/null || true
pkill -x tint2 2>/dev/null || true
sleep 0.3
sudo rm -f /tmp/.X0-lock /tmp/.X11-unix/X0 2>/dev/null || true
sudo install -d -m 1777 /tmp/.X11-unix
sudo setsid Xorg :0 -nolisten tcp -noreset -logfile /tmp/xorg.log </dev/null >/tmp/xorg-stdout.log 2>&1 &
i=0
while [ ! -S /tmp/.X11-unix/X0 ] && [ "$i" -lt 40 ]; do
  sleep 0.2
  i=$((i + 1))
done
if [ -S /tmp/.X11-unix/X0 ]; then
  sleep 0.3
  DISPLAY=:0 setsid sh ~/.xinitrc </dev/null >/tmp/xinit.log 2>&1 &
  sleep 0.5
  echo ">>> Xorg desktop ready on /dev/fb0 (logs: /tmp/xorg.log, /tmp/openbox.log)"
else
  echo ">>> Xorg did not start cleanly — last lines of /tmp/xorg.log:"
  tail -n 25 /tmp/xorg.log 2>/dev/null || true
fi`;

  if (distro === "debian") {
    return `(
set -e
echo ">>> Installing lightweight Debian desktop (Xorg fbdev + Openbox + tint2 + xterm + PCManFM + xclip)..."
sudo dpkg --configure -a </dev/null 2>/dev/null || true
inst_desktop() {
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends systemd-standalone-sysusers systemd-standalone-tmpfiles dbus-x11 xserver-xorg-core xserver-xorg-video-fbdev xserver-xorg-input-evdev x11-xkb-utils xclip openbox tint2 xterm x11-xserver-utils fonts-dejavu-core pcmanfm </dev/null
}
inst_desktop || { sudo apt-get update -q </dev/null && inst_desktop; }
sudo apt-get clean
${writeConfigAndLaunch}
)`;
  }

  return `(
set -e
echo ">>> Enabling Alpine community repository & installing Xorg fbdev + Openbox + tint2 + xterm + PCManFM + xclip..."
grep -q "/community" /etc/apk/repositories || sudo sh -c 'sed -n "s#/main#/community#p" /etc/apk/repositories >> /etc/apk/repositories'
sudo apk add --no-cache xorg-server xf86-video-fbdev xf86-input-evdev xinit setxkbmap xclip openbox tint2 xterm xsetroot font-dejavu pcmanfm
${writeConfigAndLaunch}
)`;
}

export function buildDesktopStartScript(): string {
  return `(
if command -v Xorg >/dev/null 2>&1; then
  sudo pkill -x Xorg 2>/dev/null || true
  pkill -x openbox 2>/dev/null || true
  pkill -x tint2 2>/dev/null || true
  sleep 0.3
  sudo rm -f /tmp/.X0-lock /tmp/.X11-unix/X0 2>/dev/null || true
  sudo install -d -m 1777 /tmp/.X11-unix
  sudo sh -c 'sync; echo 3 > /proc/sys/vm/drop_caches 2>/dev/null || true; echo 1 > /proc/sys/vm/compact_memory 2>/dev/null || true'
  sudo setsid Xorg :0 -nolisten tcp -noreset -logfile /tmp/xorg.log </dev/null >/tmp/xorg-stdout.log 2>&1 &
  i=0
  while [ ! -S /tmp/.X11-unix/X0 ] && [ "$i" -lt 40 ]; do
    sleep 0.2
    i=$((i + 1))
  done
  if [ -S /tmp/.X11-unix/X0 ]; then
    sleep 0.3
    if [ -f ~/.xinitrc ]; then
      DISPLAY=:0 setsid sh ~/.xinitrc </dev/null >/tmp/xinit.log 2>&1 &
    else
      DISPLAY=:0 setsid sh -c 'xsetroot -solid "#0f172a" 2>/dev/null || true; tint2 >/tmp/tint2.log 2>&1 & xterm -fa "DejaVu Sans Mono" -fs 11 -bg "#0a0e14" -fg "#e6edf6" & exec openbox' </dev/null >/tmp/xinit.log 2>&1 &
    fi
    sleep 0.5
    echo ">>> Xorg desktop started on /dev/fb0"
  else
    echo ">>> Xorg did not start — check /tmp/xorg.log"
    tail -n 25 /tmp/xorg.log 2>/dev/null || true
  fi
else
  echo "Desktop not installed yet — click Install & Start Desktop first."
fi
)`;
}
