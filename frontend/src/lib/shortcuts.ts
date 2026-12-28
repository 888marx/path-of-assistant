export const CURRENCY_SHORTCUT_STORAGE_KEY = "poa_currency_shortcut_v1";
export const SHORTCUT_UPDATED_EVENT = "poa:shortcut-updated";
export const DEFAULT_CURRENCY_SHORTCUT = "Alt+C";

const MODIFIER_KEYS = new Set(["Control", "Shift", "Alt", "Meta", "AltGraph"]);
const RESERVED_EDITING_SHORTCUTS = new Set([
  "Ctrl+C",
  "Ctrl+V",
  "Ctrl+X",
  "Ctrl+A",
  "Ctrl+Z",
  "Ctrl+Y",
]);
const FUNCTION_KEY_RE = /^F(?:[1-9]|1[0-2])$/;

export function loadCurrencyShortcut(): string {
  if (typeof window === "undefined") return DEFAULT_CURRENCY_SHORTCUT;
  try {
    const raw = window.localStorage.getItem(CURRENCY_SHORTCUT_STORAGE_KEY);
    if (raw === null) return DEFAULT_CURRENCY_SHORTCUT;
    return raw;
  } catch {
    return DEFAULT_CURRENCY_SHORTCUT;
  }
}

export function saveCurrencyShortcut(combo: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(CURRENCY_SHORTCUT_STORAGE_KEY, combo);
  } catch {
    // Ignore storage errors (private mode / quota).
  }
  window.dispatchEvent(new CustomEvent(SHORTCUT_UPDATED_EVENT, { detail: combo }));
}

function normalizeKeyToken(e: KeyboardEvent): string | null {
  if (MODIFIER_KEYS.has(e.key)) return null;

  // Prefer physical key code for letters/digits so Alt combinations on non-US keyboards stay stable.
  if (e.code?.startsWith("Key") && e.code.length === 4) {
    return e.code.slice(3).toUpperCase();
  }
  if (e.code?.startsWith("Digit") && e.code.length === 6) {
    return e.code.slice(5);
  }
  if (e.code && FUNCTION_KEY_RE.test(e.code)) {
    return e.code;
  }
  if (e.key === " ") return "Space";
  if (e.key.length === 1) return e.key.toUpperCase();
  if (FUNCTION_KEY_RE.test(e.key)) return e.key;
  return e.key;
}

export function formatKeyboardEventToCombo(e: KeyboardEvent): string | null {
  const key = normalizeKeyToken(e);
  if (!key) return null;

  const parts: string[] = [];
  if (e.ctrlKey || e.metaKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  parts.push(key);
  return parts.join("+");
}

export function isReservedEditingShortcut(combo: string): boolean {
  return RESERVED_EDITING_SHORTCUTS.has(combo);
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return target.isContentEditable;
}

export function matchesShortcut(e: KeyboardEvent, combo: string): boolean {
  if (!combo) return false;
  const pressed = formatKeyboardEventToCombo(e);
  if (!pressed || pressed.toLowerCase() !== combo.toLowerCase()) return false;

  if (isEditableTarget(e.target)) {
    const usesAlt = combo.includes("Alt+");
    const isFunctionKey = FUNCTION_KEY_RE.test(combo.split("+").pop() || "");
    if (!usesAlt && !isFunctionKey) return false;
  }
  return true;
}
