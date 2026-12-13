// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.
import { expect, test } from "vitest";
import { recordedKeyName } from "../../../src/core/hotkey/keys.js";

test("modifiers come first, in one order, in each holder's words", () => {
  expect(recordedKeyName("macos", { keyCode: 2, modifiers: 15, label: "d" })).toBe("Control+Option+Shift+Command+D");
  expect(recordedKeyName("windows", { keyCode: 0x44, modifiers: 15, label: "d" })).toBe("Ctrl+Alt+Shift+Win+D");
  expect(recordedKeyName("gnome", { keyCode: 40, modifiers: 15 })).toBe("Ctrl+Alt+Shift+Super+D");
});

test("a key the tables name is named by its code, before what it types", () => {
  // The keypad's 1 types what the row's 1 does.
  expect(recordedKeyName("macos", { keyCode: 83, modifiers: 0, label: "1" })).toBe("Keypad 1");
  expect(recordedKeyName("macos", { keyCode: 96, modifiers: 1 })).toBe("Control+F5");
  expect(recordedKeyName("macos", { keyCode: 54, modifiers: 0 })).toBe("Right Command");
  expect(recordedKeyName("windows", { keyCode: 0x74, modifiers: 0 })).toBe("F5");
  expect(recordedKeyName("windows", { keyCode: 0x87, modifiers: 0 })).toBe("F24");
  expect(recordedKeyName("windows", { keyCode: 0xa1, modifiers: 0 })).toBe("Right Shift");
  expect(recordedKeyName("gnome", { keyCode: 96, modifiers: 0 })).toBe("F12");
  expect(recordedKeyName("gnome", { keyCode: 191, modifiers: 0 })).toBe("F13");
  expect(recordedKeyName("gnome", { keyCode: 105, modifiers: 0 })).toBe("Right Ctrl");
});

test("any other key is named by what it types alone, a letter capitalized", () => {
  expect(recordedKeyName("macos", { keyCode: 2, modifiers: 4, label: "d", types: "D" })).toBe("Shift+D");
  expect(recordedKeyName("windows", { keyCode: 0xde, modifiers: 0, label: "é" })).toBe("É");
  expect(recordedKeyName("macos", { keyCode: 50, modifiers: 0, label: "`" })).toBe("`");
  // A label of several characters stays as it is.
  expect(recordedKeyName("windows", { keyCode: 0xba, modifiers: 0, label: "ab" })).toBe("ab");
});

test("GNOME names a chord's key by the letter it typed, or else by its place on a US keyboard", () => {
  // Shift+D on a layout where that key is D.
  expect(recordedKeyName("gnome", { keyCode: 40, modifiers: 4, types: "D" })).toBe("Shift+D");
  // The same key types a letter of its own on another layout: that letter names it.
  expect(recordedKeyName("gnome", { keyCode: 40, modifiers: 4, types: "E" })).toBe("Shift+E");
  // Control types no character: the place names it.
  expect(recordedKeyName("gnome", { keyCode: 40, modifiers: 1 })).toBe("Ctrl+D");
  expect(recordedKeyName("gnome", { keyCode: 10, modifiers: 4, types: "!" })).toBe("Shift+1");
  expect(recordedKeyName("gnome", { keyCode: 61, modifiers: 1 })).toBe("Ctrl+/");
  expect(recordedKeyName("gnome", { keyCode: 51, modifiers: 1 })).toBe("Ctrl+\\");
  // A key recorded alone has its label.
  expect(recordedKeyName("gnome", { keyCode: 40, modifiers: 0, label: "e", types: "e" })).toBe("E");
  // The place is GNOME's alone: macOS and Windows always report the label.
  expect(recordedKeyName("macos", { keyCode: 40, modifiers: 1 })).toBe("Control+Key 40");
});

test("a key nothing names is named by its code", () => {
  expect(recordedKeyName("gnome", { keyCode: 250, modifiers: 0 })).toBe("Key 250");
  expect(recordedKeyName("windows", { keyCode: 0xff, modifiers: 2 })).toBe("Alt+Key 255");
});
