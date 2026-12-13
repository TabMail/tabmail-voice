// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { type Hotkey, hotkeyWire } from "./bindings.js";

/** Why the hotkey helper doesn't hold the key it was asked to: each is something its OS said.
 * - `needsAccessibility`: macOS made no event tap (Accessibility isn't granted).
 * - `hookFailed`: Windows installed no keyboard hook.
 * - `needsShortcutPermission`: the desktop's shortcut portal hasn't bound the key (not allowed yet,
 *   still asking, or the session ended).
 * - `needsGnomeIntegration`: GNOME's Shell extension didn't answer (missing or turned off).
 * - `altGr`: GNOME: Right Alt types characters with this keyboard layout.
 * - `taken`: GNOME: the Shell refused the key (another TabMail Voice holds the keys, or the screen is locked). */
export type HotkeyHoldReason = "needsAccessibility" | "hookFailed" | "needsShortcutPermission" | "needsGnomeIntegration" | "altGr" | "taken";

const reasons: readonly HotkeyHoldReason[] = ["needsAccessibility", "hookFailed", "needsShortcutPermission", "needsGnomeIntegration", "altGr", "taken"];

export function isHotkeyHoldReason(value: unknown): value is HotkeyHoldReason {
  return (reasons as readonly unknown[]).includes(value);
}

/** One answer from the holder about one key. */
export type HotkeyHoldState = { held: true } | { held: false; reason: HotkeyHoldReason };

/** Whether the hotkey helper holds the dictation key: the last answer it gave about the key the app
 * last asked it to hold, and nothing else (ADR-DESK-069). The answers are the helper's `hotkeyState`
 * events, `{hotkey, held, reason}`: one for every `configure` and `requestHotkey`, written before its
 * reply, and one whenever the hold changes. Only the events are read: a reply's promise settles after
 * every event that came in the same output, so a reply could overwrite a newer answer. An answer
 * about another key describes that key, not this one, and is dropped. Keys are told apart by what
 * `configure` sent for them (`hotkeyWire`). Each answer also says whether the helper can record a key
 * (`canRecord`). */
export class HotkeyHold {
  private asked: string | null = null;
  private current: HotkeyHoldState | null = null;
  private recordable = false;
  /** Called when the answer for the asked key changes. */
  onChange: (() => void) | undefined;

  /** The answer for the key last asked about; null before the helper has answered for it. */
  get state(): HotkeyHoldState | null { return this.current; }

  /** Whether the helper said, in its last answer for the asked key, that it can record a key; false
   * before it has answered. */
  get canRecord(): boolean { return this.current !== null && this.recordable; }

  /** The app asks the helper to hold `hotkey`: an answer about any earlier key no longer applies. */
  ask(hotkey: Hotkey): void {
    const wire = hotkeyWire(hotkey);
    if (this.asked === wire) return;
    this.asked = wire;
    this.set(null);
  }

  /** A `hotkeyState` event from the helper. Anything malformed is dropped (a boundary). */
  answer(message: unknown): void {
    if (typeof message !== "object" || message === null) return;
    const { hotkey, held, reason, canRecord } = message as Record<string, unknown>;
    if (typeof hotkey !== "string" || hotkey !== this.asked || typeof held !== "boolean") return;
    if (!held && !isHotkeyHoldReason(reason)) return;
    this.set(held ? { held: true } : { held: false, reason: reason as HotkeyHoldReason }, canRecord === true);
  }

  /** The helper exited: it holds nothing, and its next start is asked again. */
  forget(): void {
    this.asked = null;
    this.set(null);
  }

  private set(state: HotkeyHoldState | null, canRecord = false): void {
    const word = (value: HotkeyHoldState | null) => value === null ? "unknown" : value.held ? "held" : value.reason;
    if (word(this.current) === word(state) && this.recordable === canRecord) return;
    this.current = state;
    this.recordable = canRecord;
    this.onChange?.();
  }
}
