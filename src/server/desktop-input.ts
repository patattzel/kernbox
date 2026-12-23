import type { Evdev } from "unkernel/node";
import type { DesktopAction } from "./types.js";

export const EVDEV_BTN_LEFT = 0x110;
export const EVDEV_BTN_RIGHT = 0x111;
export const EVDEV_BTN_MIDDLE = 0x112;
export const MAX_DESKTOP_ACTIONS = 24;

const KEY_LEFTSHIFT = 42;
const KEY_LEFTCTRL = 29;
const KEY_LEFTALT = 56;
const KEY_LEFTMETA = 125;

// Linux input-event-codes.h keycodes for US QWERTY layout & special keys
const NAMED_LINUX_KEYS: Record<string, number> = {
  escape: 1,
  esc: 1,
  digit1: 2,
  digit2: 3,
  digit3: 4,
  digit4: 5,
  digit5: 6,
  digit6: 7,
  digit7: 8,
  digit8: 9,
  digit9: 10,
  digit0: 11,
  minus: 12,
  equal: 13,
  backspace: 14,
  tab: 15,
  keyq: 16,
  keyw: 17,
  keye: 18,
  keyr: 19,
  keyt: 20,
  keyy: 21,
  keyu: 22,
  keyi: 23,
  keyo: 24,
  keyp: 25,
  bracketleft: 26,
  bracketright: 27,
  enter: 28,
  return: 28,
  numpadenter: 96,
  controlleft: 29,
  controlright: 97,
  ctrl: 29,
  control: 29,
  keya: 30,
  keys: 31,
  keyd: 32,
  keyf: 33,
  keyg: 34,
  keyh: 35,
  keyj: 36,
  keyk: 37,
  keyl: 38,
  semicolon: 39,
  quote: 40,
  backquote: 41,
  shiftleft: 42,
  shiftright: 54,
  shift: 42,
  backslash: 43,
  keyz: 44,
  keyx: 45,
  keyc: 46,
  keyv: 47,
  keyb: 48,
  keyn: 49,
  keym: 50,
  comma: 51,
  period: 52,
  slash: 53,
  altleft: 56,
  altright: 100,
  alt: 56,
  space: 57,
  spacebar: 57,
  capslock: 58,
  f1: 59,
  f2: 60,
  f3: 61,
  f4: 62,
  f5: 63,
  f6: 64,
  f7: 65,
  f8: 66,
  f9: 67,
  f10: 68,
  f11: 87,
  f12: 88,
  printscreen: 99,
  home: 102,
  arrowup: 103,
  up: 103,
  pageup: 104,
  pgup: 104,
  arrowleft: 105,
  left: 105,
  arrowright: 106,
  right: 106,
  end: 107,
  arrowdown: 108,
  down: 108,
  pagedown: 109,
  pgdn: 109,
  insert: 110,
  ins: 110,
  delete: 111,
  del: 111,
  metaleft: 125,
  metaright: 126,
  meta: 125,
  super: 125,
  cmd: 125,
  command: 125,
  win: 125,
  contextmenu: 127
};

const MODIFIER_LINUX_KEYS: Record<string, number> = {
  ctrl: KEY_LEFTCTRL,
  control: KEY_LEFTCTRL,
  controlleft: KEY_LEFTCTRL,
  controlright: 97,
  shift: KEY_LEFTSHIFT,
  shiftleft: KEY_LEFTSHIFT,
  shiftright: 54,
  alt: KEY_LEFTALT,
  altleft: KEY_LEFTALT,
  altright: 100,
  opt: KEY_LEFTALT,
  option: KEY_LEFTALT,
  meta: KEY_LEFTMETA,
  super: KEY_LEFTMETA,
  cmd: KEY_LEFTMETA,
  command: KEY_LEFTMETA,
  win: KEY_LEFTMETA,
  metaleft: KEY_LEFTMETA,
  metaright: 126
};

const ASCII_CHAR_MAP: Record<string, { code: number; shift: boolean }> = {
  " ": { code: 57, shift: false },
  "1": { code: 2, shift: false },
  "!": { code: 2, shift: true },
  "2": { code: 3, shift: false },
  "@": { code: 3, shift: true },
  "3": { code: 4, shift: false },
  "#": { code: 4, shift: true },
  "4": { code: 5, shift: false },
  "$": { code: 5, shift: true },
  "5": { code: 6, shift: false },
  "%": { code: 6, shift: true },
  "6": { code: 7, shift: false },
  "^": { code: 7, shift: true },
  "7": { code: 8, shift: false },
  "&": { code: 8, shift: true },
  "8": { code: 9, shift: false },
  "*": { code: 9, shift: true },
  "9": { code: 10, shift: false },
  "(": { code: 10, shift: true },
  "0": { code: 11, shift: false },
  ")": { code: 11, shift: true },
  "-": { code: 12, shift: false },
  "_": { code: 12, shift: true },
  "=": { code: 13, shift: false },
  "+": { code: 13, shift: true },
  "[": { code: 26, shift: false },
  "{": { code: 26, shift: true },
  "]": { code: 27, shift: false },
  "}": { code: 27, shift: true },
  "\\": { code: 43, shift: false },
  "|": { code: 43, shift: true },
  ";": { code: 39, shift: false },
  ":": { code: 39, shift: true },
  "'": { code: 40, shift: false },
  "\"": { code: 40, shift: true },
  "`": { code: 41, shift: false },
  "~": { code: 41, shift: true },
  ",": { code: 51, shift: false },
  "<": { code: 51, shift: true },
  ".": { code: 52, shift: false },
  ">": { code: 52, shift: true },
  "/": { code: 53, shift: false },
  "?": { code: 53, shift: true },
  "\n": { code: 28, shift: false },
  "\r": { code: 28, shift: false },
  "\t": { code: 15, shift: false }
};

const LETTER_CODES: Record<string, number> = {
  q: 16,
  w: 17,
  e: 18,
  r: 19,
  t: 20,
  y: 21,
  u: 22,
  i: 23,
  o: 24,
  p: 25,
  a: 30,
  s: 31,
  d: 32,
  f: 33,
  g: 34,
  h: 35,
  j: 36,
  k: 37,
  l: 38,
  z: 44,
  x: 45,
  c: 46,
  v: 47,
  b: 48,
  n: 49,
  m: 50
};

for (const [ch, code] of Object.entries(LETTER_CODES)) {
  ASCII_CHAR_MAP[ch] = { code, shift: false };
  ASCII_CHAR_MAP[ch.toUpperCase()] = { code, shift: true };
}

function badActionError(message: string): Error {
  const err = new Error(message) as Error & { status: number };
  err.status = 400;
  return err;
}

function clamp01(v: number): number {
  if (!Number.isFinite(v)) throw badActionError("Pointer coordinates must be finite numbers");
  return Math.max(0, Math.min(1, v));
}

function normalizeCoordPair(
  rawX: number,
  rawY: number,
  displaySize: { width: number; height: number },
  unit: "normalized" | "px" | undefined,
  defaultPx = false
): [number, number] {
  if (!Number.isFinite(rawX) || !Number.isFinite(rawY)) {
    throw badActionError("Pointer coordinates must be finite numbers");
  }
  const usePx = unit === "px" || (unit === undefined && (defaultPx || rawX > 1 || rawY > 1));
  if (usePx) {
    return [
      clamp01(displaySize.width > 0 ? rawX / displaySize.width : 0),
      clamp01(displaySize.height > 0 ? rawY / displaySize.height : 0)
    ];
  }
  return [clamp01(rawX), clamp01(rawY)];
}

export function resolvePointerButton(button: unknown): number {
  if (button === undefined || button === null || button === "left" || button === 0 || button === EVDEV_BTN_LEFT) {
    return EVDEV_BTN_LEFT;
  }
  if (button === "right" || button === 2 || button === EVDEV_BTN_RIGHT) {
    return EVDEV_BTN_RIGHT;
  }
  if (button === "middle" || button === 1 || button === EVDEV_BTN_MIDDLE) {
    return EVDEV_BTN_MIDDLE;
  }
  throw badActionError(`Unsupported pointer button: ${String(button)}`);
}

export function resolveLinuxKeySpec(
  rawKey: string | undefined,
  rawCode: number | string | undefined,
  extraModifiers?: readonly string[]
): { code: number; modifiers: number[] } {
  const modSet = new Set<number>();
  if (Array.isArray(extraModifiers)) {
    for (const m of extraModifiers) {
      if (typeof m !== "string" || !m.trim()) continue;
      const modCode = MODIFIER_LINUX_KEYS[m.trim().toLowerCase()];
      if (!modCode) {
        throw badActionError(`Unknown keyboard modifier: "${m}"`);
      }
      modSet.add(modCode);
    }
  }

  if (typeof rawCode === "number") {
    if (!Number.isInteger(rawCode) || rawCode < 1 || rawCode > 767) {
      throw badActionError(`Invalid numeric evdev key code: ${rawCode}`);
    }
    return { code: rawCode, modifiers: [...modSet] };
  }

  const tokenSource =
    typeof rawKey === "string" && rawKey.length > 0
      ? rawKey
      : typeof rawCode === "string" && rawCode.length > 0
        ? rawCode
        : "";
  if (!tokenSource) {
    throw badActionError("Key action requires a `key` name or numeric evdev `code`");
  }

  // Single literal character (including "+", " ", uppercase letters, shifted symbols)
  if (tokenSource.length === 1) {
    const mapped = ASCII_CHAR_MAP[tokenSource];
    if (!mapped) {
      throw badActionError(`Unsupported key character: "${tokenSource}"`);
    }
    // Only auto-add Shift for uppercase letters when no explicit modifiers (e.g. Ctrl+C) were supplied,
    // or always for shifted punctuation like "!" / "?"
    const isUpperAsciiLetter = tokenSource >= "A" && tokenSource <= "Z";
    if (mapped.shift && (!isUpperAsciiLetter || modSet.size === 0)) {
      modSet.add(KEY_LEFTSHIFT);
    }
    return { code: mapped.code, modifiers: [...modSet] };
  }

  // Chord notation such as "Ctrl+C", "Ctrl+Shift+T", "Alt+F4", "Super+Return", "Ctrl++"
  if (tokenSource.includes("+")) {
    const trailingPlus = tokenSource.endsWith("++");
    const rawBody = trailingPlus ? tokenSource.slice(0, -2) : tokenSource;
    const parts = rawBody.split("+").map((p) => p.trim()).filter(Boolean);
    if (trailingPlus) {
      parts.push("+");
    }
    if (parts.length >= 2) {
      for (let i = 0; i < parts.length - 1; i++) {
        const modCode = MODIFIER_LINUX_KEYS[parts[i].toLowerCase()];
        if (!modCode) {
          throw badActionError(`Unknown modifier "${parts[i]}" in key chord "${tokenSource}"`);
        }
        modSet.add(modCode);
      }
      const leaf = parts[parts.length - 1];
      if (leaf.length === 1 && ASCII_CHAR_MAP[leaf]?.shift && !(leaf >= "A" && leaf <= "Z")) {
        modSet.add(KEY_LEFTSHIFT);
      }
      return {
        code: resolveSingleKeyName(leaf),
        modifiers: [...modSet]
      };
    }
  }

  return {
    code: resolveSingleKeyName(tokenSource),
    modifiers: [...modSet]
  };
}

function resolveSingleKeyName(name: string): number {
  if (name.length === 1) {
    const mapped = ASCII_CHAR_MAP[name];
    if (mapped) return mapped.code;
  }
  const lower = name.trim().toLowerCase().replace(/^key_/, "");
  const named = NAMED_LINUX_KEYS[lower];
  if (named !== undefined) return named;
  throw badActionError(`Unknown key name: "${name}"`);
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface DesktopActionTimingOptions {
  stepDelayMs?: number;
}

/**
 * Validates and executes a batch of up to 24 GUI actions against an `unkernel`
 * `Evdev` device, guaranteeing `evdev.releaseAll()` on completion or error.
 */
export async function executeDesktopActionsOnEvdev(
  evdev: Evdev,
  actions: readonly DesktopAction[],
  displaySize: { width: number; height: number },
  timing?: DesktopActionTimingOptions
): Promise<number> {
  if (!Array.isArray(actions) || actions.length === 0) {
    throw badActionError("actions must be a non-empty array");
  }
  if (actions.length > MAX_DESKTOP_ACTIONS) {
    throw badActionError(`actions batch cannot exceed ${MAX_DESKTOP_ACTIONS} items (got ${actions.length})`);
  }

  const stepDelay = Math.max(0, timing?.stepDelayMs ?? 8);
  let completed = 0;

  try {
    for (const raw of actions) {
      if (!raw || typeof raw !== "object") {
        throw badActionError("Each desktop action must be an object");
      }
      const rawRecord = raw as Record<string, unknown>;
      const hasRakazoKind = typeof rawRecord.kind === "string";
      const kind = hasRakazoKind
        ? rawRecord.kind === "clipboard"
          ? "type"
          : rawRecord.kind
        : rawRecord.type;
      if (
        kind === "pointer" ||
        kind === "click" ||
        kind === "double_click" ||
        kind === "move" ||
        kind === "down" ||
        kind === "up" ||
        kind === "drag"
      ) {
        const act = raw as Extract<DesktopAction, { type: "pointer" | "click" | "double_click" | "move" | "down" | "up" | "drag" }>;
        const rakazoPointerSub =
          hasRakazoKind && rawRecord.kind === "pointer" && typeof rawRecord.type === "string"
            ? rawRecord.type
            : undefined;
        const subAction =
          kind !== "pointer"
            ? kind
            : act.action ??
              rakazoPointerSub ??
              (typeof act.down === "boolean"
                ? act.down
                  ? "down"
                  : "up"
                : act.toX !== undefined && act.toY !== undefined
                  ? "drag"
                  : act.button !== undefined || act.clicks !== undefined
                    ? "click"
                    : "move");

        if (act.x !== undefined || act.y !== undefined) {
          if (typeof act.x !== "number" || typeof act.y !== "number") {
            throw badActionError("pointer action requires numeric x and y coordinates");
          }
          const [nx, ny] = normalizeCoordPair(act.x, act.y, displaySize, act.unit, hasRakazoKind);
          evdev.moveTo(nx, ny);
        } else if (subAction === "move" || subAction === "drag") {
          throw badActionError(`pointer ${subAction} requires numeric x and y coordinates`);
        }

        if (subAction === "move") {
          await sleep(stepDelay);
        } else if (subAction === "down") {
          evdev.tabletButton(resolvePointerButton(act.button), true);
          await sleep(stepDelay);
        } else if (subAction === "up") {
          evdev.tabletButton(resolvePointerButton(act.button), false);
          await sleep(stepDelay);
        } else if (subAction === "click" || subAction === "double_click" || subAction === "doubleClick") {
          const btn = resolvePointerButton(act.button);
          const clicks =
            subAction === "double_click" || subAction === "doubleClick"
              ? 2
              : Math.max(1, Math.min(3, Math.floor(act.clicks ?? 1)));
          for (let i = 0; i < clicks; i++) {
            evdev.tabletButton(btn, true);
            await sleep(stepDelay);
            evdev.tabletButton(btn, false);
            if (i + 1 < clicks) await sleep(stepDelay * 2);
          }
        } else if (subAction === "drag") {
          if (typeof act.toX !== "number" || typeof act.toY !== "number" || typeof act.x !== "number" || typeof act.y !== "number") {
            throw badActionError("pointer drag requires numeric x, y, toX, and toY coordinates");
          }
          const btn = resolvePointerButton(act.button);
          const useDragPx =
            act.unit === "px" ||
            (act.unit === undefined && (hasRakazoKind || act.x > 1 || act.y > 1 || act.toX > 1 || act.toY > 1));
          const coordUnit = useDragPx ? "px" : act.unit;
          const [startX, startY] = normalizeCoordPair(act.x, act.y, displaySize, coordUnit);
          const [endX, endY] = normalizeCoordPair(act.toX, act.toY, displaySize, coordUnit);
          evdev.tabletButton(btn, true);
          await sleep(stepDelay);
          const steps = 4;
          for (let s = 1; s <= steps; s++) {
            const t = s / steps;
            evdev.moveTo(startX + (endX - startX) * t, startY + (endY - startY) * t);
            await sleep(stepDelay);
          }
          evdev.tabletButton(btn, false);
          await sleep(stepDelay);
        } else {
          throw badActionError(`Unsupported pointer sub-action: "${String(subAction)}"`);
        }
        completed += 1;
        continue;
      }

      if (kind === "scroll") {
        const act = raw as Extract<DesktopAction, { type: "scroll" }>;
        if (act.x !== undefined || act.y !== undefined) {
          if (typeof act.x !== "number" || typeof act.y !== "number") {
            throw badActionError("scroll coordinates x and y must both be numbers when provided");
          }
          const [sx, sy] = normalizeCoordPair(act.x, act.y, displaySize, act.unit, hasRakazoKind);
          evdev.moveTo(sx, sy);
        }
        let clicks = 0;
        if (typeof act.clicks === "number" && Number.isFinite(act.clicks)) {
          clicks = Math.max(-20, Math.min(20, Math.round(act.clicks)));
        } else if (typeof act.deltaY === "number" && Number.isFinite(act.deltaY) && act.deltaY !== 0) {
          const mag = Math.max(1, Math.round(Math.abs(act.deltaY) / 100));
          clicks = Math.max(-20, Math.min(20, act.deltaY < 0 ? mag : -mag));
        } else if (act.direction === "up" || act.direction === "down") {
          const mag = Math.max(1, Math.min(20, Math.round(Number(act.amount ?? 3) || 3)));
          clicks = act.direction === "up" ? mag : -mag;
        } else {
          throw badActionError("scroll action requires numeric clicks, non-zero deltaY, or direction ('up'|'down')");
        }
        if (clicks !== 0) {
          evdev.tabletWheel(clicks);
        }
        await sleep(stepDelay);
        completed += 1;
        continue;
      }

      if (kind === "key") {
        const act = raw as Extract<DesktopAction, { type: "key" }>;
        const { code, modifiers } = resolveLinuxKeySpec(act.key, act.code, act.modifiers);
        const keyMode =
          act.action ?? (typeof act.down === "boolean" ? (act.down ? "down" : "up") : "press");
        if (keyMode === "down") {
          for (const mod of modifiers) evdev.key(mod, true);
          evdev.key(code, true);
          await sleep(stepDelay);
        } else if (keyMode === "up") {
          evdev.key(code, false);
          for (let i = modifiers.length - 1; i >= 0; i--) evdev.key(modifiers[i], false);
          await sleep(stepDelay);
        } else if (keyMode === "press") {
          for (const mod of modifiers) {
            evdev.key(mod, true);
          }
          if (modifiers.length > 0) await sleep(stepDelay);
          evdev.key(code, true);
          await sleep(stepDelay);
          evdev.key(code, false);
          for (let i = modifiers.length - 1; i >= 0; i--) {
            evdev.key(modifiers[i], false);
          }
          await sleep(stepDelay);
        } else {
          throw badActionError(`Invalid key action mode: "${String(keyMode)}"`);
        }
        completed += 1;
        continue;
      }

      if (kind === "type" || kind === "text") {
        const act = raw as Extract<DesktopAction, { type: "type" | "text" }>;
        if (typeof act.text !== "string") {
          throw badActionError("type action requires a string `text` property");
        }
        if (act.text.length > 4096) {
          throw badActionError("type action text exceeds 4096 characters");
        }
        for (let i = 0; i < act.text.length; i++) {
          const ch = act.text[i];
          if (ch === "\r" && act.text[i + 1] === "\n") {
            continue;
          }
          const mapped = ASCII_CHAR_MAP[ch];
          if (!mapped) {
            throw badActionError(
              `Non-ASCII character "${ch}" cannot be typed directly via US evdev keycodes — write UTF-8 text via clipboard or shell`
            );
          }
          if (mapped.shift) {
            evdev.key(KEY_LEFTSHIFT, true);
          }
          evdev.key(mapped.code, true);
          await sleep(stepDelay);
          evdev.key(mapped.code, false);
          if (mapped.shift) {
            evdev.key(KEY_LEFTSHIFT, false);
          }
          await sleep(stepDelay);
        }
        completed += 1;
        continue;
      }

      if (kind === "wait") {
        const act = raw as Extract<DesktopAction, { type: "wait" }>;
        const rawMs = act.ms ?? act.durationMs ?? 100;
        if (typeof rawMs !== "number" || !Number.isFinite(rawMs) || rawMs < 0) {
          throw badActionError("wait action ms must be a non-negative number");
        }
        await sleep(Math.min(10_000, Math.floor(rawMs)));
        completed += 1;
        continue;
      }

      throw badActionError(`Unsupported desktop action type: "${String(kind)}"`);
    }
    return completed;
  } finally {
    try {
      evdev.releaseAll();
    } catch {
      // ignore if VM stopped mid-sequence
    }
  }
}
