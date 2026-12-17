// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import * as config from "../config.js";
import { type Hotkey, hotkeyName } from "../hotkey/bindings.js";
import { type KeyValueStore, storedBool } from "../util/keyValueStore.js";

/** A tip the overlay shows by the listening pill (`hintCenter`). Each shows every time its moment
 * comes, until the user clicks its own "Don't show again" (`dismiss`), which ends that tip alone,
 * for good (owner, 2026-12-17). Nothing else ends a tip: no display count, nor doing what it teaches.
 * One tip at a time, in the order below. Its words and display duration are in the config
 * (`tipDetails`).
 * - `agentAndHistory`: Space switches between dictation and agent mode, and a triple tap shows the
 *   paste history; shown as a hold starts listening (Space puts it away for that hold only).
 * - `doubleTap`: a double tap of the hotkey dictates without holding it; shown once a hold passes
 *   `config.doubleTapTipHoldDuration`.
 * - `handsFree`: how hands-free listening ends (tap the hotkey, or Escape); shown the whole time it
 *   listens, but for the name tip's turn.
 * - `setName`: adding a name in Settings lets agent mode tell the user's messages from others'; shown
 *   as agent mode is switched on while no name is set (a name set ends it).
 * - `agentKnowledgeBase`: what's new, first in line at each dictation: agent mode keeps its requests on
 *   this computer and can look them up (ADR-DESK-061), and what the user asks it to remember there too
 *   (ADR-DESK-063). A new what's-new has a new id, so the click on the one before (`agentMemory`)
 *   never holds it back.
 * - `bluetoothMic`: the input is a Bluetooth one, slower to start, and the built-in mic can be picked
 *   in Settings › Dictation (ADR-DESK-032); shown as a hold starts listening on a Bluetooth input
 *   when no other hold tip may show. Picking a mic does not end it. */
export type DictationTip = "agentAndHistory" | "doubleTap" | "handsFree" | "setName" | "agentKnowledgeBase" | "bluetoothMic";

export const tipDetails: Record<DictationTip, config.TipSettings> = {
  agentAndHistory: config.agentAndHistoryTip,
  doubleTap: config.doubleTapTip,
  handsFree: config.handsFreeTip,
  setName: config.setNameTip,
  agentKnowledgeBase: config.agentKnowledgeBaseTip,
  bluetoothMic: config.bluetoothMicTip,
};

/** Whether `value` names a tip (a command from a page names one). */
export function isDictationTip(value: unknown): value is DictationTip {
  return typeof value === "string" && Object.hasOwn(tipDetails, value);
}

/** One piece of a tip's line: words, or a key drawn as a keycap. */
export type TipPart = { words: string } | { key: string };

/** The tip's lines, a few words each, so the tooltip stays not much wider than the pill (owner,
 * 2026-09-26: "should be multi-line instead"), as the config writes them. */
export function tipLines(tip: DictationTip, hotkey: Hotkey, gnomeRecordingKeys = false): TipPart[][] {
  if (hotkey === "F8" || hotkey === "F9") {
    if (tip === "agentAndHistory") return [[{ words: "Agent mode:" }, { key: gnomeRecordingKeys ? "Space" : `Shift+${hotkey}` }], [{ words: "Triple-tap for paste history" }]];
    if (tip === "handsFree") return [[{ words: "Finish:" }, { key: hotkey }], [{ words: "Cancel:" }, { key: gnomeRecordingKeys ? "Esc" : `Ctrl+Shift+${hotkey}` }]];
  }
  return tipDetails[tip].lines.map((line) => tipParts(line, hotkey));
}

/** A configured line's words and keycaps: `[space]` is a keycap, `[hotkey]` the dictation key's. */
export function tipParts(line: string, hotkey: Hotkey): TipPart[] {
  const parts: TipPart[] = [];
  const addWords = (words: string) => {
    const trimmed = words.trim();
    if (trimmed !== "") parts.push({ words: trimmed });
  };
  let rest = line;
  for (;;) {
    const open = rest.indexOf("[");
    const close = open < 0 ? -1 : rest.indexOf("]", open);
    if (close < 0) break;
    addWords(rest.slice(0, open));
    const key = rest.slice(open + 1, close);
    parts.push({ key: key === "hotkey" ? hotkeyName(hotkey).keycap : key });
    rest = rest.slice(close + 1);
  }
  addWords(rest);
  return parts;
}

/** The key a tip names. */
export function tipKeycap(tip: DictationTip, hotkey: Hotkey): string | null {
  for (const part of tipLines(tip, hotkey).flat()) if ("key" in part) return part.key;
  return null;
}

/** Which tips the user has asked not to see again, kept in the app's store. */
export class TipBook {
  constructor(private readonly store: KeyValueStore) {}

  /** Whether `tip` may still show: until its "Don't show again" is clicked. */
  isEligible(tip: DictationTip): boolean {
    return !(storedBool(this.store, dismissedKey(tip)) ?? false);
  }

  /** The user clicked `tip`'s "Don't show again": it never shows again. */
  dismiss(tip: DictationTip): void {
    this.store.set(dismissedKey(tip), true);
  }
}

/** A key of its own: the `tip.<name>.learned` flags and `tip.<name>.displays` counts earlier versions
 * stored (a microphone pick, a double tap, the history or the welcome ended a tip) end none now. */
function dismissedKey(tip: DictationTip): string {
  return `tip.${tip}.dismissed`;
}
