// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.
import { describe, expect, test } from "vitest";
import * as config from "../../../src/core/config.js";
import { recordedKeyName } from "../../../src/core/hotkey/keys.js";
import { type CaptureResult, captureResult, recorderState, savableKey } from "../../../src/core/hotkey/recording.js";

/** A `captureKey` reply for a key, as the helpers write it (ADR-DESK-069). */
function keyReply(fields: Record<string, unknown>): Record<string, unknown> {
  return { ended: "key", hotkey: "macos:2:4", keyCode: 2, modifiers: 4, modifierKey: false, held: true, loses: ["shiftAgent"], label: "d", types: "D", ...fields };
}

describe("captureResult", () => {
  test("a recorded key keeps the helper's binding unread, and is named from the reply", () => {
    expect(captureResult(keyReply({}), "macos")).toEqual({
      ended: "key",
      hotkey: { holder: "macos", binding: "macos:2:4", name: "Shift+D", loses: ["shiftAgent"] },
      types: "D",
      held: true,
    });
  });

  test("a built-in key comes back as its id", () => {
    expect(captureResult(keyReply({ hotkey: "rightOption", keyCode: 61, modifiers: 0, modifierKey: true, loses: [], label: undefined, types: undefined }), "macos")).toEqual({ ended: "key", hotkey: "rightOption", types: null, held: true });
  });

  test("GNOME's trial hold that found the key taken comes back as not held", () => {
    const reply = { ended: "key", hotkey: "gnome:40:1:0", keyCode: 40, modifiers: 1, modifierKey: false, held: false, reason: "taken", loses: [] };
    expect(captureResult(reply, "gnome")).toEqual({ ended: "key", hotkey: { holder: "gnome", binding: "gnome:40:1:0", name: "Ctrl+D", loses: [] }, types: null, held: false });
  });

  test("every other ending, with its reason", () => {
    expect(captureResult({ ended: "refused", refusal: "gestureKey" }, "macos")).toEqual({ ended: "refused", refusal: "gestureKey" });
    expect(captureResult({ ended: "unavailable", reason: "needsAccessibility" }, "macos")).toEqual({ ended: "unavailable", reason: "needsAccessibility" });
    for (const ended of ["cancel", "deadline", "focusLost"] as const) expect(captureResult({ ended }, "windows")).toEqual({ ended });
  });

  test.each([
    ["not an object", "key"],
    ["no ending", {}],
    ["an unknown ending", { ended: "done" }],
    ["an unknown refusal", { ended: "refused", refusal: "taken" }],
    ["an unknown reason", { ended: "unavailable", reason: "busy" }],
    ["no held", keyReply({ held: undefined })],
    ["a key code that is no code", keyReply({ keyCode: -1 })],
    ["modifiers that are no mask", keyReply({ modifiers: 1.5 })],
    ["an empty label", keyReply({ label: "" })],
    ["a label past its bound", keyReply({ label: "x".repeat(config.recordedHotkeyNameMaxLength + 1) })],
    ["an unknown loss", keyReply({ loses: ["tripleTap"] })],
    ["another holder's binding", keyReply({ hotkey: "windows:68:32:0:4" })],
    ["a binding with more than numbers", keyReply({ hotkey: "macos:2:4;rm" })],
    ["a binding past its bound", keyReply({ hotkey: `macos:${"1".repeat(config.recordedHotkeyBindingMaxLength)}` })],
  ])("a malformed reply is null: %s", (_what, reply) => {
    expect(captureResult(reply, "macos")).toBeNull();
  });
});

describe("recorderState", () => {
  const key = (fields: Record<string, unknown>, holder: "macos" | "windows" | "gnome" = "macos") => {
    const result = captureResult(keyReply(fields), holder);
    if (result?.ended !== "key") throw new Error("not a key");
    return result;
  };

  test("a key that types a character, and loses Shift for agent mode, says both and may be saved", () => {
    expect(recorderState(key({}), "macos")).toEqual({
      phase: "key",
      name: "Shift+D",
      lines: [config.recordedKeyTypesLine("Shift+D", "D"), config.hotkeyLossLines.shiftAgent],
      canSave: true,
    });
  });

  test("a key that types nothing and loses nothing says nothing", () => {
    expect(recorderState(key({ hotkey: "macos:96:1", keyCode: 96, modifiers: 1, loses: [], label: undefined, types: undefined }), "macos")).toEqual({ phase: "key", name: "Control+F5", lines: [], canSave: true });
  });

  test("a common app shortcut is allowed with a line", () => {
    const state = recorderState(key({ hotkey: "windows:67:46:0:1", keyCode: 0x43, modifiers: 1, loses: [], label: "c", types: undefined }, "windows"), "windows");
    expect(state).toEqual({ phase: "key", name: "Ctrl+C", lines: [config.knownAppShortcutLine("Ctrl+C")], canSave: true });
  });

  test("a system shortcut is refused", () => {
    const state = recorderState(key({ hotkey: "windows:9:15:0:2", keyCode: 0x09, modifiers: 2, loses: [], label: undefined, types: undefined }, "windows"), "windows");
    expect(state).toEqual({ phase: "key", name: "Alt+Tab", lines: [config.reservedShortcutLine("Alt+Tab")], canSave: false });
  });

  test("the lists are each holder's: Command+Tab is only a name on Windows", () => {
    // On Windows the 8 bit is the Win key: the reserved name there would be Win+Tab, not listed.
    const state = recorderState(key({ hotkey: "windows:9:15:0:8", keyCode: 0x09, modifiers: 8, loses: [], label: undefined, types: undefined }, "windows"), "windows");
    expect(state).toMatchObject({ name: "Win+Tab", canSave: true });
  });

  test("a key the trial hold found taken is refused, whatever else it is", () => {
    const result: CaptureResult = { ended: "key", hotkey: { holder: "gnome", binding: "gnome:74:4:0", name: "Shift+F8", loses: ["shiftAgent"] }, types: null, held: false };
    expect(recorderState(result, "gnome")).toEqual({ phase: "key", name: "Shift+F8", lines: [config.hotkeyHoldLines.taken], canSave: false });
  });

  test("a built-in key recorded is named as the picker names it", () => {
    expect(recorderState({ ended: "key", hotkey: "rightOption", types: null, held: true }, "macos")).toEqual({ phase: "key", name: "Right Option (⌥)", lines: [], canSave: true });
  });

  test("a refusal, an unavailable helper, the deadline and the focus each end with their line", () => {
    expect(recorderState({ ended: "refused", refusal: "systemKey" }, "windows")).toEqual({ phase: "ended", line: config.captureRefusalLines.systemKey });
    expect(recorderState({ ended: "unavailable", reason: "needsGnomeIntegration" }, "gnome")).toEqual({ phase: "ended", line: config.hotkeyHoldLines.needsGnomeIntegration });
    expect(recorderState({ ended: "deadline" }, "macos")).toEqual({ phase: "ended", line: config.captureStopLines.deadline });
    expect(recorderState({ ended: "focusLost" }, "macos")).toEqual({ phase: "ended", line: config.captureStopLines.focusLost });
  });
});

test("only a key the recorder lets be saved can be saved", () => {
  const recorded = { holder: "macos", binding: "macos:2:4", name: "Shift+D", loses: ["shiftAgent"] } as const;
  expect(savableKey({ ended: "key", hotkey: { ...recorded, loses: [...recorded.loses] }, types: "D", held: true }, "macos")).toEqual(recorded);
  expect(savableKey({ ended: "key", hotkey: { ...recorded, loses: [] }, types: null, held: false }, "macos")).toBeNull();
  expect(savableKey({ ended: "key", hotkey: { holder: "macos", binding: "macos:48:8", name: "Command+Tab", loses: [] }, types: null, held: true }, "macos")).toBeNull();
  expect(savableKey({ ended: "deadline" }, "macos")).toBeNull();
  expect(savableKey(null, "macos")).toBeNull();
});

describe("what a recorded key types", () => {
  const types = (holder: "macos" | "windows" | "gnome", binding: string, modifiers: number, typed: string) => {
    const result = captureResult({ ended: "key", hotkey: binding, keyCode: 38, modifiers, modifierKey: false, held: true, loses: [], label: "j", types: typed }, holder);
    if (result?.ended !== "key") throw new Error("not a key");
    return result.types;
  };

  // The OS's translation gives a character for a shortcut too: macOS's Command layer, Alt on Windows and GNOME.
  test.each([
    ["macos", "macos:38:8", 8, "j", null],
    ["macos", "macos:38:9", 9, "j", null],
    ["macos", "macos:38:2", 2, "∆", "∆"],
    ["macos", "macos:38:6", 6, "Ô", "Ô"],
    ["macos", "macos:38:4", 4, "J", "J"],
    ["windows", "windows:74:36:0:2", 2, "j", null],
    ["windows", "windows:74:36:0:4", 4, "J", "J"],
    ["windows", "windows:74:36:0:6", 6, "J", null],
    ["gnome", "gnome:44:2:0", 2, "j", null],
    ["gnome", "gnome:44:4:0", 4, "J", "J"],
    ["gnome", "gnome:44:12:0", 12, "J", null],
    // Control alone: a digit keeps its character through the OS's translation, and still types nothing.
    ["macos", "macos:18:1", 1, "1", null],
    ["windows", "windows:49:2:0:1", 1, "1", null],
    ["gnome", "gnome:10:1:0", 1, "1", null],
  ] as const)("on %s, %s says it types %s only with modifiers that type text", (holder, binding, modifiers, typed, kept) => {
    expect(types(holder, binding, modifiers, typed)).toBe(kept);
  });

  test("a Command chord says nothing about typing; an Option one still does", () => {
    const command = captureResult({ ended: "key", hotkey: "macos:38:8", keyCode: 38, modifiers: 8, modifierKey: false, held: true, loses: [], label: "j", types: "j" }, "macos");
    if (command?.ended !== "key") throw new Error("not a key");
    expect(recorderState(command, "macos")).toEqual({ phase: "key", name: "Command+J", lines: [], canSave: true });
    const option = captureResult({ ended: "key", hotkey: "macos:38:2", keyCode: 38, modifiers: 2, modifierKey: false, held: true, loses: [], label: "j", types: "∆" }, "macos");
    if (option?.ended !== "key") throw new Error("not a key");
    expect(recorderState(option, "macos")).toEqual({ phase: "key", name: "Option+J", lines: [config.recordedKeyTypesLine("Option+J", "∆")], canSave: true });
  });
});

/** The shortcut lists are written in the names the recorder gives, so each entry is one a recording produces. */
describe("the shortcut lists name keys as recordings name them", () => {
  test.each([
    ["macos", [{ keyCode: 48, modifiers: 8 }, { keyCode: 48, modifiers: 12 }]],
    ["windows", [{ keyCode: 0x09, modifiers: 2 }, { keyCode: 0x09, modifiers: 6 }, { keyCode: 0x73, modifiers: 2 }]],
    ["gnome", [{ keyCode: 23, modifiers: 2 }, { keyCode: 23, modifiers: 6 }, { keyCode: 70, modifiers: 2 }, { keyCode: 68, modifiers: 2 }, { keyCode: 119, modifiers: 3 }]],
  ] as const)("%s's system shortcuts", (holder, keys) => {
    expect(config.reservedShortcuts[holder]).toEqual(keys.map((key) => recordedKeyName(holder, key)));
  });

  // With no `types` given, GNOME names a Control chord's letter by its place on a US keyboard (X key codes); the
  // others name it by its label.
  const gnomeLetters: Record<string, number> = { A: 38, C: 54, F: 41, N: 57, O: 32, P: 33, Q: 24, S: 39, T: 28, V: 55, W: 25, X: 53, Y: 29, Z: 52 };
  test.each([["macos", 8], ["windows", 1], ["gnome", 1]] as const)("%s's common app shortcuts", (holder, modifiers) => {
    for (const shortcut of config.knownAppShortcuts[holder]) {
      const letter = shortcut.slice(-1);
      const key = holder === "gnome" ? { keyCode: gnomeLetters[letter] ?? -1, modifiers } : { keyCode: 0, modifiers, label: letter.toLowerCase() };
      expect(recordedKeyName(holder, key), shortcut).toBe(shortcut);
    }
  });
});
