// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { describe, expect, test } from "vitest";
import * as config from "../../../src/core/config.js";
import type { RecordedHotkey } from "../../../src/core/hotkey/bindings.js";
import { MemoryStore } from "../../../src/core/util/keyValueStore.js";
import { type DictationTip, isDictationTip, TipBook, tipDetails, tipKeycap, tipLines, tipParts } from "../../../src/core/onboarding/tips.js";

describe("TipBook", () => {
  /** Every tip shows until its own "Don't show again" is clicked, however often it has shown: no count
   * ends one, not even the counts earlier versions kept in the store (owner, 2026-12-17). */
  test.each<DictationTip>(Object.keys(tipDetails) as DictationTip[])("%s shows however often it has shown", (tip) => {
    const store = new MemoryStore();
    store.set(`tip.${tip}.displays`, 1_000);
    expect(new TipBook(store).isEligible(tip)).toBe(true);
  });

  /** Only its own "Don't show again" ends a tip: the flags earlier versions stored as a tip was
   * "learned" (any microphone pick ended the Bluetooth tip, the welcome the what's-new tip, the
   * history and a double tap theirs) end none. */
  test.each<DictationTip>(Object.keys(tipDetails) as DictationTip[])("%s shows though an earlier version stored it learned", (tip) => {
    const store = new MemoryStore();
    store.set(`tip.${tip}.learned`, true);
    expect(new TipBook(store).isEligible(tip)).toBe(true);
    new TipBook(store).dismiss(tip);
    expect(new TipBook(store).isEligible(tip)).toBe(false);
  });

  test("only a tip's names are tips", () => {
    for (const tip of Object.keys(tipDetails)) expect(isDictationTip(tip)).toBe(true);
    for (const other of ["", "agentMemory", "toString", "__proto__", null, 1, {}]) expect(isDictationTip(other)).toBe(false);
  });

  test("a tip whose Don't show again was clicked never shows again, and the others still do", () => {
    const store = new MemoryStore();
    new TipBook(store).dismiss("agentAndHistory");

    const tips = new TipBook(store);
    expect(tips.isEligible("agentAndHistory")).toBe(false);
    expect(tips.isEligible("doubleTap")).toBe(true);
  });

  test("the tips' words, limits and durations come from the config", () => {
    expect(tipDetails).toEqual({ agentAndHistory: config.agentAndHistoryTip, doubleTap: config.doubleTapTip, handsFree: config.handsFreeTip, setName: config.setNameTip, agentKnowledgeBase: config.agentKnowledgeBaseTip, bluetoothMic: config.bluetoothMicTip });
  });
});

describe("tips", () => {
  /** The double-tap tip names the key the user holds. */
  test("the double-tap tip names the hotkey", () => {
    expect(tipKeycap("doubleTap", "rightOption")).toBe("right ⌥");
    expect(tipKeycap("doubleTap", "function")).toBe("fn");
    expect(tipKeycap("agentAndHistory", "function")).toBe("space");
  });

  test("Linux tips name the portal shortcuts rather than unavailable plain Space and Escape", () => {
    expect(tipKeycap("agentAndHistory", "F8")).toBe("Shift+F8");
    const keys = tipLines("handsFree", "F9").flat().flatMap((part) => "key" in part ? [part.key] : []);
    expect(keys).toEqual(["F9", "Ctrl+Shift+F9"]);
  });

  test("active GNOME integration names Space and Escape while preserving other platforms", () => {
    expect(tipLines("agentAndHistory", "F8", true).flat()).toContainEqual({ key: "Space" });
    expect(tipLines("handsFree", "F8", true).flat()).toContainEqual({ key: "Esc" });
    expect(tipLines("agentAndHistory", "rightOption", true)).toEqual(tipLines("agentAndHistory", "rightOption"));
  });

  test("the tips say what the key does", () => {
    const words = (lines: ReturnType<typeof tipLines>) => lines.flat().map((part) => ("words" in part ? part.words : part.key)).join(" ").toLowerCase();
    expect(words(tipLines("agentAndHistory", "rightOption"))).toBe("press space for agent mode, triple-tap right ⌥ for history");
    expect(words(tipLines("doubleTap", "function"))).toBe("double-tap fn to dictate without holding");
    expect(words(tipLines("handsFree", "function"))).toBe("tap fn to finish dictating, or tap esc to cancel");
  });

  /** A configured line's `[key]` is a keycap and `[hotkey]` the dictation key's; the rest is words,
   * an unclosed bracket included. */
  test("configured lines become words and keycaps", () => {
    expect(tipParts("Tap [hotkey] to finish", "function")).toEqual([{ words: "Tap" }, { key: "fn" }, { words: "to finish" }]);
    expect(tipParts("[space] then [hotkey]", "rightOption")).toEqual([{ key: "space" }, { words: "then" }, { key: "right ⌥" }]);
    expect(tipParts("dictating, or", "function")).toEqual([{ words: "dictating, or" }]);
    // A recorded key's keycap is its name, never its binding.
    const recorded: RecordedHotkey = { holder: "macos", binding: "macos:2:9", name: "Control+Command+D", loses: [] };
    expect(tipParts("Tap [hotkey] to finish", recorded)).toEqual([{ words: "Tap" }, { key: "Control+Command+D" }, { words: "to finish" }]);
    expect(tipParts("press [esc", "function")).toEqual([{ words: "press [esc" }]);
    expect(tipLines("handsFree", "function")).toEqual([[{ words: "Tap" }, { key: "fn" }, { words: "to finish dictating," }], [{ words: "or tap" }, { key: "esc" }, { words: "to cancel" }]]);
  });
});
