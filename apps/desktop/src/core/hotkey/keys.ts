// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import type { HotkeyHolder } from "./bindings.js";

/** What a recorded key is called, from what its holder reported (ADR-DESK-069): the modifiers' names, then
 * the key's. The binding the helper holds never comes from here, so a wrong or missing entry gives a poorer
 * name, never a key that doesn't work; the shortcut lists in `config.ts` are written in these names, and a
 * name they don't match is not refused or warned about.
 * - Keys that type nothing, or whose character says little (F keys, arrows, the keypad, the modifier keys),
 *   are named from these tables by the holder's key code: macOS's virtual key codes (`kVK_…`), Windows'
 *   virtual keys (`VK_…`), GNOME's X key codes (Linux input codes plus 8).
 * - Any other key by what it types alone on the layout it was recorded on (`label`), a letter capitalized.
 * - GNOME reports `label` only for a key recorded alone: a chord's key is named by the letter it typed, or
 *   else by its place on a US keyboard (the Shell gives nothing else).
 * - A key none of these names is "Key" and its code. */
export function recordedKeyName(holder: HotkeyHolder, key: { keyCode: number; modifiers: number; label?: string; types?: string }): string {
  const own = specialKeys[holder].get(key.keyCode)
    ?? (key.label !== undefined ? capitalized(key.label) : undefined)
    ?? (holder === "gnome" ? (letter(key.types) ?? gnomeUSKeys.get(key.keyCode)) : undefined)
    ?? `Key ${key.keyCode}`;
  const modifiers = modifierBits.filter((bit) => (key.modifiers & bit) !== 0).map((bit) => modifierNames[holder][bit]);
  return [...modifiers, own].join("+");
}

/** The shared core's modifier bits (ADR-DESK-069), in the order a name lists them. */
const modifierBits = [1, 2, 4, 8] as const;

const modifierNames: Record<HotkeyHolder, Record<(typeof modifierBits)[number], string>> = {
  macos: { 1: "Control", 2: "Option", 4: "Shift", 8: "Command" },
  windows: { 1: "Ctrl", 2: "Alt", 4: "Shift", 8: "Win" },
  gnome: { 1: "Ctrl", 2: "Alt", 4: "Shift", 8: "Super" },
};

function capitalized(label: string): string {
  return [...label].length === 1 ? label.toUpperCase() : label;
}

/** A single letter, capitalized: what Shift with a letter key types names the key. */
function letter(types: string | undefined): string | undefined {
  return types !== undefined && [...types].length === 1 && types.toLowerCase() !== types.toUpperCase() ? types.toUpperCase() : undefined;
}

const fKeys = (first: number, codes: readonly number[]): [number, string][] => codes.map((code, index) => [code, `F${first + index}`]);

const specialKeys: Record<HotkeyHolder, ReadonlyMap<number, string>> = {
  macos: new Map<number, string>([
    [36, "Return"], [48, "Tab"], [49, "Space"], [51, "Delete"], [53, "Escape"], [76, "Keypad Enter"],
    [54, "Right Command"], [55, "Left Command"], [56, "Left Shift"], [57, "Caps Lock"], [58, "Left Option"], [59, "Left Control"],
    [60, "Right Shift"], [61, "Right Option"], [62, "Right Control"], [63, "Fn"],
    [65, "Keypad ."], [67, "Keypad *"], [69, "Keypad +"], [71, "Keypad Clear"], [75, "Keypad /"], [78, "Keypad -"], [81, "Keypad ="],
    [82, "Keypad 0"], [83, "Keypad 1"], [84, "Keypad 2"], [85, "Keypad 3"], [86, "Keypad 4"], [87, "Keypad 5"], [88, "Keypad 6"], [89, "Keypad 7"], [91, "Keypad 8"], [92, "Keypad 9"],
    [72, "Volume Up"], [73, "Volume Down"], [74, "Mute"],
    [114, "Help"], [115, "Home"], [116, "Page Up"], [117, "Forward Delete"], [119, "End"], [121, "Page Down"],
    [123, "Left Arrow"], [124, "Right Arrow"], [125, "Down Arrow"], [126, "Up Arrow"],
    [122, "F1"], [120, "F2"], [99, "F3"], [118, "F4"], [96, "F5"], [97, "F6"], [98, "F7"], [100, "F8"], [101, "F9"], [109, "F10"],
    [103, "F11"], [111, "F12"], [105, "F13"], [107, "F14"], [113, "F15"], [106, "F16"], [64, "F17"], [79, "F18"], [80, "F19"], [90, "F20"],
  ]),
  windows: new Map<number, string>([
    [0x08, "Backspace"], [0x09, "Tab"], [0x0c, "Clear"], [0x0d, "Enter"], [0x13, "Pause"], [0x14, "Caps Lock"], [0x1b, "Esc"], [0x20, "Space"],
    [0x21, "Page Up"], [0x22, "Page Down"], [0x23, "End"], [0x24, "Home"], [0x25, "Left Arrow"], [0x26, "Up Arrow"], [0x27, "Right Arrow"], [0x28, "Down Arrow"],
    [0x2c, "Print Screen"], [0x2d, "Insert"], [0x2e, "Delete"], [0x5b, "Left Win"], [0x5c, "Right Win"], [0x5d, "Menu"],
    [0x60, "Num 0"], [0x61, "Num 1"], [0x62, "Num 2"], [0x63, "Num 3"], [0x64, "Num 4"], [0x65, "Num 5"], [0x66, "Num 6"], [0x67, "Num 7"], [0x68, "Num 8"], [0x69, "Num 9"],
    [0x6a, "Num *"], [0x6b, "Num +"], [0x6d, "Num -"], [0x6e, "Num ."], [0x6f, "Num /"], [0x90, "Num Lock"], [0x91, "Scroll Lock"],
    [0xa0, "Left Shift"], [0xa1, "Right Shift"], [0xa2, "Left Ctrl"], [0xa3, "Right Ctrl"], [0xa4, "Left Alt"], [0xa5, "Right Alt"],
    [0xad, "Mute"], [0xae, "Volume Down"], [0xaf, "Volume Up"], [0xb0, "Next Track"], [0xb1, "Previous Track"], [0xb2, "Stop"], [0xb3, "Play/Pause"],
    ...fKeys(1, Array.from({ length: 24 }, (_, index) => 0x70 + index)),
  ]),
  gnome: new Map<number, string>([
    [9, "Esc"], [22, "Backspace"], [23, "Tab"], [36, "Enter"], [65, "Space"], [66, "Caps Lock"], [77, "Num Lock"], [78, "Scroll Lock"],
    [37, "Left Ctrl"], [50, "Left Shift"], [62, "Right Shift"], [64, "Left Alt"], [105, "Right Ctrl"], [108, "Right Alt"], [133, "Left Super"], [134, "Right Super"], [135, "Menu"],
    [63, "Keypad *"], [79, "Keypad 7"], [80, "Keypad 8"], [81, "Keypad 9"], [82, "Keypad -"], [83, "Keypad 4"], [84, "Keypad 5"], [85, "Keypad 6"], [86, "Keypad +"],
    [87, "Keypad 1"], [88, "Keypad 2"], [89, "Keypad 3"], [90, "Keypad 0"], [91, "Keypad ."], [104, "Keypad Enter"], [106, "Keypad /"],
    [107, "Print Screen"], [110, "Home"], [111, "Up Arrow"], [112, "Page Up"], [113, "Left Arrow"], [114, "Right Arrow"], [115, "End"], [116, "Down Arrow"], [117, "Page Down"],
    [118, "Insert"], [119, "Delete"], [121, "Mute"], [122, "Volume Down"], [123, "Volume Up"], [127, "Pause"],
    ...fKeys(1, [67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 95, 96]),
    ...fKeys(13, Array.from({ length: 12 }, (_, index) => 191 + index)),
  ]),
};

/** GNOME: the character keys by their place on a US keyboard, X key codes. */
const gnomeUSKeys = new Map<number, string>([
  ...[..."1234567890-="].map((name, index): [number, string] => [10 + index, name]),
  ...[..."QWERTYUIOP[]"].map((name, index): [number, string] => [24 + index, name]),
  ...[..."ASDFGHJKL;'`"].map((name, index): [number, string] => [38 + index, name]),
  [51, "\\"],
  ...[..."ZXCVBNM,./"].map((name, index): [number, string] => [52 + index, name]),
]);
