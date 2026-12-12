// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import * as config from "../config.js";
import { type DictationHotkey, hotkeyNames } from "../hotkey/bindings.js";
import { type KeyValueStore, storedBool, storedInteger } from "../util/keyValueStore.js";

/** A tip the overlay shows by the listening pill (`hintCenter`). Most behave as TipKit tips do: a
 * tip shows until the user has done what it teaches, or has seen it `maxDisplays` times, and then
 * never again. Its words, display duration and display count are in the config (`tipDetails`).
 * - `agentAndHistory`: Space switches between dictation and agent mode, and a triple tap shows the
 *   paste history; shown as a hold starts listening. Learned once the history is opened (Space puts it
 *   away for that hold only).
 * - `doubleTap`: a double tap of the hotkey dictates without holding it; shown once a hold passes
 *   `config.doubleTapTipHoldDuration`.
 * - `handsFree`: how hands-free listening ends (tap the hotkey, or Escape); shown the whole time it
 *   listens, every time, but for the name tip's turn. Never learned: nothing marks it so.
 * - `setName`: adding a name in Settings lets agent mode tell the user's messages from others'; shown
 *   as agent mode is switched on while no name is set, every time. Never learned: a name set ends it.
 * - `agentKnowledgeBase`: what's new, once (owner, 2026-10-03: "an ordinary tooltip that shows with high
 *   priority only once"): agent mode keeps its requests on this computer and can look them up
 *   (ADR-DESK-061), and what the user asks it to remember there too (ADR-DESK-063). First in line at
 *   the next dictation; learned at launch by a user still in the welcome wizard, whose consent page
 *   says it. A new what's-new has a new id, so the count of the one before (`agentMemory`, which
 *   0.4.0 to 0.5.2 showed) never holds it back.
 * - `bluetoothMic`: the input is a Bluetooth one, slower to start, and the built-in mic can be picked
 *   in Settings › Dictation (ADR-DESK-032); shown as a hold starts listening on a Bluetooth input
 *   when no other hold tip may show, at most once a launch. Learned once the user picks a mic. */
export type DictationTip = "agentAndHistory" | "doubleTap" | "handsFree" | "setName" | "agentKnowledgeBase" | "bluetoothMic";

export const tipDetails: Record<DictationTip, config.TipSettings> = {
  agentAndHistory: config.agentAndHistoryTip,
  doubleTap: config.doubleTapTip,
  handsFree: config.handsFreeTip,
  setName: config.setNameTip,
  agentKnowledgeBase: config.agentKnowledgeBaseTip,
  bluetoothMic: config.bluetoothMicTip,
};

/** One piece of a tip's line: words, or a key drawn as a keycap. */
export type TipPart = { words: string } | { key: string };

/** The tip's lines, a few words each, so the tooltip stays not much wider than the pill (owner,
 * 2026-09-26: "should be multi-line instead"), as the config writes them. */
export function tipLines(tip: DictationTip, hotkey: DictationHotkey, gnomeRecordingKeys = false): TipPart[][] {
  if (hotkey === "F8" || hotkey === "F9") {
    if (tip === "agentAndHistory") return [[{ words: "Agent mode:" }, { key: gnomeRecordingKeys ? "Space" : `Shift+${hotkey}` }], [{ words: "Triple-tap for paste history" }]];
    if (tip === "handsFree") return [[{ words: "Finish:" }, { key: hotkey }], [{ words: "Cancel:" }, { key: gnomeRecordingKeys ? "Esc" : `Ctrl+Shift+${hotkey}` }]];
  }
  return tipDetails[tip].lines.map((line) => tipParts(line, hotkey));
}

/** A configured line's words and keycaps: `[space]` is a keycap, `[hotkey]` the dictation key's. */
export function tipParts(line: string, hotkey: DictationHotkey): TipPart[] {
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
    parts.push({ key: key === "hotkey" ? hotkeyNames[hotkey].keycap : key });
    rest = rest.slice(close + 1);
  }
  addWords(rest);
  return parts;
}

/** The key a tip names. */
export function tipKeycap(tip: DictationTip, hotkey: DictationHotkey): string | null {
  for (const part of tipLines(tip, hotkey).flat()) if ("key" in part) return part.key;
  return null;
}

/** Which tips have been shown how often, and which the user has learned, kept in the app's store. */
export class TipBook {
  constructor(private readonly store: KeyValueStore) {}

  /** Whether `tip` may still show. */
  isEligible(tip: DictationTip): boolean {
    if (storedBool(this.store, learnedKey(tip)) ?? false) return false;
    const { maxDisplays } = tipDetails[tip];
    return maxDisplays === null || this.displays(tip) < maxDisplays;
  }

  recordDisplay(tip: DictationTip): void {
    this.store.set(displaysKey(tip), this.displays(tip) + 1);
  }

  /** The user did what `tip` teaches: it never shows again. */
  markLearned(tip: DictationTip): void {
    this.store.set(learnedKey(tip), true);
  }

  private displays(tip: DictationTip): number {
    return storedInteger(this.store, displaysKey(tip)) ?? 0;
  }
}

function displaysKey(tip: DictationTip): string {
  return `tip.${tip}.displays`;
}

function learnedKey(tip: DictationTip): string {
  return `tip.${tip}.learned`;
}
