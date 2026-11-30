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

/**
 * Generates a 1-click shell script to install & start a lightweight Xorg + Openbox
 * desktop configured directly for unkernel's `/dev/fb0` + `/dev/input/event*` devices
 * (no udev/elogind required).
 */
export function buildDesktopInstallScript(distro: "alpine" | "debian" | "base"): string {
  const xorgConf = `cat <<'EOF' > /etc/X11/xorg.conf.d/10-kernbox.conf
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
EndSection
EOF
cat <<'EOF' > ~/.xinitrc
#!/bin/sh
xsetroot -solid "#0f172a" 2>/dev/null || true
xterm -geometry 86x24+32+32 -bg "#0a0e14" -fg "#e6edf6" &
exec openbox-session
EOF
chmod +x ~/.xinitrc`;

  if (distro === "debian") {
    return [
      "set -e",
      'echo ">>> Installing lightweight Debian desktop (Xorg fbdev + Openbox + xterm + PCManFM)..."',
      "export DEBIAN_FRONTEND=noninteractive",
      "apt-get update && apt-get install -y --no-install-recommends xserver-xorg-core xserver-xorg-video-fbdev xserver-xorg-input-evdev xinit openbox xterm x11-xserver-utils fonts-dejavu-core pcmanfm",
      "mkdir -p /etc/X11/xorg.conf.d",
      xorgConf,
      'echo ">>> Starting Xorg desktop on /dev/fb0..."',
      "exec startx -- :0 -nolisten tcp -nocursor"
    ].join("\n");
  }

  return [
    "set -e",
    'echo ">>> Installing lightweight Alpine desktop (Xorg fbdev + Openbox + xterm + PCManFM)..."',
    "apk add --no-cache xorg-server xf86-video-fbdev xf86-input-evdev xinit openbox xterm xsetroot font-dejavu pcmanfm",
    "mkdir -p /etc/X11/xorg.conf.d",
    xorgConf,
    'echo ">>> Starting Xorg desktop on /dev/fb0..."',
    "exec startx -- :0 -nolisten tcp"
  ].join("\n");
}

export function buildDesktopStartScript(): string {
  return 'if command -v startx >/dev/null 2>&1; then exec startx -- :0 -nolisten tcp; else echo "Desktop not installed yet — click Install Desktop first."; fi';
}
