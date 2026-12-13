// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import * as config from "../config.js";

/** The key held to dictate. */
export type DictationHotkey = "rightOption" | "function" | "rightControl" | "rightAlt" | "F8" | "F9";

export const dictationHotkeys: readonly DictationHotkey[] = ["rightOption", "function", "rightControl", "rightAlt", "F8", "F9"];

export const defaultHotkey: DictationHotkey = "rightOption";

export function isDictationHotkey(value: unknown): value is DictationHotkey {
  return typeof value === "string" && (dictationHotkeys as readonly string[]).includes(value);
}

/** The helper that holds and records a key (ADR-DESK-069): one per platform, GNOME's only with its extension. */
export type HotkeyHolder = "macos" | "windows" | "gnome";

export const hotkeyHolders: readonly HotkeyHolder[] = ["macos", "windows", "gnome"];

/** A gesture a recorded key can't have: `shiftAgent`, Shift with the key starting agent mode (the key needs
 * Shift, or is Shift). */
export type HotkeyLoss = "shiftAgent";

/** A key the user recorded (ADR-DESK-069). `binding` is the holder's own words for the key, from its
 * `captureKey` reply, handed back to it unchanged at `configure` and never read here; `name` is what the key
 * was called when recorded; `loses` the gestures it can't have. */
export interface RecordedHotkey {
  holder: HotkeyHolder;
  binding: string;
  name: string;
  loses: HotkeyLoss[];
}

/** The dictation key: a built-in key, or one the user recorded. */
export type Hotkey = DictationHotkey | RecordedHotkey;

/** Whether `value`, as stored or received, is a recorded key: its binding names its holder, as every
 * holder writes it (`<holder>:` then numbers), and its name and binding are within bounds. */
export function isRecordedHotkey(value: unknown): value is RecordedHotkey {
  if (typeof value !== "object" || value === null) return false;
  const { holder, binding, name, loses } = value as Record<string, unknown>;
  return (hotkeyHolders as readonly unknown[]).includes(holder)
    && typeof binding === "string" && binding.length <= config.recordedHotkeyBindingMaxLength && new RegExp(`^${String(holder)}:[0-9]+(:[0-9]+)*$`).test(binding)
    && typeof name === "string" && name.length > 0 && name.length <= config.recordedHotkeyNameMaxLength
    && Array.isArray(loses) && loses.every((loss) => loss === "shiftAgent");
}

/** What the hotkey helper's `configure` takes for `hotkey`: the built-in id, or the recorded binding. */
export function hotkeyWire(hotkey: Hotkey): string {
  return typeof hotkey === "string" ? hotkey : hotkey.binding;
}

/** Whether two keys are the same key. */
export function isSameHotkey(a: Hotkey, b: Hotkey): boolean {
  return hotkeyWire(a) === hotkeyWire(b);
}

/** How the key is named: in Settings and the menu (`displayName`), and on a keycap in tips. */
export function hotkeyName(hotkey: Hotkey): { displayName: string; keycap: string } {
  return typeof hotkey === "string" ? hotkeyNames[hotkey] : { displayName: hotkey.name, keycap: hotkey.name };
}

export const hotkeyNames: Record<DictationHotkey, { displayName: string; keycap: string }> = {
  F8: { displayName: "F8", keycap: "F8" },
  F9: { displayName: "F9", keycap: "F9" },
  rightOption: { displayName: "Right Option (⌥)", keycap: "right ⌥" },
  rightAlt: { displayName: "Right Alt (Alt)", keycap: "right Alt" },
  rightControl: { displayName: "Right Control (Ctrl)", keycap: "right Ctrl" },
  function: { displayName: "Fn / Globe (🌐)", keycap: "fn" },
};

/** What the speech is for: text to insert, or a request for the agent to carry out. Space, pressed
 * while the hotkey is held, switches between them. */
export type DictationMode = "dictation" | "agent";

export function toggled(mode: DictationMode): DictationMode {
  return mode === "dictation" ? "agent" : "dictation";
}

/** What the platform's hotkey helper recognized (the push-to-talk gesture runs beside the key tap,
 * so a key that starts a dictation is swallowed before any app sees it). `closeChat`: Escape while
 * the chat window is open. `showHistory`: a triple tap, for the paste history (ADR-DESK-043). */
export type HotkeyAction = "start" | "startHandsFree" | "startAgent" | "startAgentHandsFree" | "listenHandsFree" | "finish" | "cancel" | "toggleMode" | "closeChat" | "showHistory";

export const hotkeyActions: readonly HotkeyAction[] = ["start", "startHandsFree", "startAgent", "startAgentHandsFree", "listenHandsFree", "finish", "cancel", "toggleMode", "closeChat", "showHistory"];

export function isHotkeyAction(value: unknown): value is HotkeyAction {
  return typeof value === "string" && (hotkeyActions as readonly string[]).includes(value);
}
