// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import * as config from "../config.js";
import { type Hotkey, type HotkeyHolder, type HotkeyLoss, hotkeyName, isDictationHotkey, isRecordedHotkey } from "./bindings.js";
import { type HotkeyHoldReason, isHotkeyHoldReason } from "./hold.js";
import { recordedKeyName } from "./keys.js";

/** Why the helper refused the key just recorded (ADR-DESK-069), as its OS and the shared core see it:
 * - `gestureKey`: Space, which the gestures use while the key is held.
 * - `modifiersOnly`: several modifiers pressed and released with no other key.
 * - `systemKey`: the system's own key (the Win key, GNOME's overlay key).
 * - `altGr`: a key typed with AltGr, or AltGr itself.
 * - `notHoldable`: a key the holder can't hold (a lock key on GNOME, the paste, a key no binding names). */
export type CaptureRefusal = "gestureKey" | "modifiersOnly" | "systemKey" | "altGr" | "notHoldable";

const refusals: readonly CaptureRefusal[] = ["gestureKey", "modifiersOnly", "systemKey", "altGr", "notHoldable"];

/** How a recording ended without a key: no key came in time, or Voice's window lost the front. */
export type CaptureStop = "deadline" | "focusLost";

/** How one `captureKey` ended, as the helper replied. `cancel` (Escape, the app's `captureCancel`, a newer
 * recording) closes the recorder. A key comes with what it types with its modifiers, and whether the helper
 * could hold it (`held`, false only when GNOME's trial hold found it taken). */
export type CaptureResult =
  | { ended: "key"; hotkey: Hotkey; types: string | null; held: boolean }
  | { ended: "refused"; refusal: CaptureRefusal }
  | { ended: "unavailable"; reason: HotkeyHoldReason }
  | { ended: CaptureStop }
  | { ended: "cancel" };

/** The helper's `captureKey` reply, read at the boundary: anything malformed is null. A built-in key comes
 * back as its id; any other key as a recorded key of `holder`, named here (`recordedKeyName`). What the key
 * types is kept only when its modifiers type text (`config.textModifiers`). */
export function captureResult(reply: unknown, holder: HotkeyHolder): CaptureResult | null {
  if (typeof reply !== "object" || reply === null) return null;
  const fields = reply as Record<string, unknown>;
  switch (fields.ended) {
    case "cancel":
    case "deadline":
    case "focusLost":
      return { ended: fields.ended };
    case "refused":
      return (refusals as readonly unknown[]).includes(fields.refusal) ? { ended: "refused", refusal: fields.refusal as CaptureRefusal } : null;
    case "unavailable":
      return isHotkeyHoldReason(fields.reason) ? { ended: "unavailable", reason: fields.reason } : null;
    case "key":
      break;
    default:
      return null;
  }
  const { hotkey, keyCode, modifiers, held, loses, label, types } = fields;
  if (typeof hotkey !== "string" || typeof held !== "boolean" || !isCode(keyCode) || !isCode(modifiers)) return null;
  if ((label !== undefined && !isText(label)) || (types !== undefined && !isText(types))) return null;
  const shown = typeof types === "string" && (modifiers & ~config.textModifiers[holder]) === 0 ? types : null;
  if (isDictationHotkey(hotkey)) return { ended: "key", hotkey, types: shown, held };
  const recorded = { holder, binding: hotkey, name: recordedKeyName(holder, { keyCode, modifiers, label, types }), loses };
  return isRecordedHotkey(recorded) ? { ended: "key", hotkey: recorded, types: shown, held } : null;
}

function isCode(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= config.recordedHotkeyNameMaxLength;
}

/** What the recorder shows: listening for a key, or how the recording ended. A key shows its name, what
 * saving it means (`lines`, each said before Save: ADR-DESK-069) and whether it may be saved. */
export type HotkeyRecorderState =
  | { phase: "listening" }
  | { phase: "key"; name: string; lines: string[]; canSave: boolean }
  | { phase: "ended"; line: string };

/** The recorder's view of `result` (never `cancel`, which closes it). A key is refused when its holder
 * refused it, couldn't hold it, or it is a system shortcut (`config.reservedShortcuts`); it is allowed with
 * a line for what it types, for a common app shortcut (`config.knownAppShortcuts`) and for each gesture it
 * loses. */
export function recorderState(result: Exclude<CaptureResult, { ended: "cancel" }>, holder: HotkeyHolder): HotkeyRecorderState {
  switch (result.ended) {
    case "refused":
      return { phase: "ended", line: config.captureRefusalLines[result.refusal] };
    case "unavailable":
      return { phase: "ended", line: config.hotkeyHoldLines[result.reason] };
    case "deadline":
    case "focusLost":
      return { phase: "ended", line: config.captureStopLines[result.ended] };
    case "key":
      break;
  }
  const name = hotkeyName(result.hotkey).displayName;
  if (!result.held) return { phase: "key", name, lines: [config.hotkeyHoldLines.taken], canSave: false };
  if (config.reservedShortcuts[holder].includes(name)) return { phase: "key", name, lines: [config.reservedShortcutLine(name)], canSave: false };
  const lines: string[] = [];
  if (result.types !== null) lines.push(config.recordedKeyTypesLine(name, result.types));
  if (config.knownAppShortcuts[holder].includes(name)) lines.push(config.knownAppShortcutLine(name));
  for (const loss of lossesOf(result.hotkey)) lines.push(config.hotkeyLossLines[loss]);
  return { phase: "key", name, lines, canSave: true };
}

function lossesOf(hotkey: Hotkey): readonly HotkeyLoss[] {
  return typeof hotkey === "string" ? [] : hotkey.loses;
}

/** The key a recording gave, when it may be saved. */
export function savableKey(result: CaptureResult | null, holder: HotkeyHolder): Hotkey | null {
  if (result?.ended !== "key") return null;
  const state = recorderState(result, holder);
  return state.phase === "key" && state.canSave ? result.hotkey : null;
}
