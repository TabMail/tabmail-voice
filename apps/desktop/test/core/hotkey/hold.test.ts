// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.
import { expect, test, vi } from "vitest";
import { HotkeyHold } from "../../../src/core/hotkey/hold.js";

function hold() {
  const value = new HotkeyHold();
  const change = vi.fn();
  value.onChange = change;
  return { value, change };
}

test("the answer is the helper's last one for the key last asked about", () => {
  const { value, change } = hold();
  value.ask("rightAlt");
  expect(value.state).toBeNull();
  value.answer({ hotkey: "rightAlt", held: false, reason: "altGr" });
  expect(value.state).toEqual({ held: false, reason: "altGr" });
  value.answer({ hotkey: "rightAlt", held: true });
  expect(value.state).toEqual({ held: true });
  expect(change).toHaveBeenCalledTimes(2);
});

test("an answer about another key never describes the key asked about", () => {
  const { value } = hold();
  value.ask("rightAlt");
  value.answer({ hotkey: "rightAlt", held: false, reason: "altGr" });
  value.ask("F8");
  expect(value.state, "the old key's refusal is not the new key's").toBeNull();
  value.answer({ hotkey: "rightAlt", held: false, reason: "altGr" });
  expect(value.state, "a late event about the old key").toBeNull();
  value.answer({ hotkey: "F8", held: true });
  expect(value.state).toEqual({ held: true });
  value.answer({ hotkey: "rightAlt", held: false, reason: "taken" });
  expect(value.state).toEqual({ held: true });
});

test("asking again for the same key keeps its answer", () => {
  const { value, change } = hold();
  value.ask("F9");
  value.answer({ hotkey: "F9", held: true });
  value.ask("F9");
  expect(value.state).toEqual({ held: true });
  expect(change).toHaveBeenCalledTimes(1);
});

test("the same answer twice changes nothing; another reason does", () => {
  const { value, change } = hold();
  value.ask("rightAlt");
  value.answer({ hotkey: "rightAlt", held: false, reason: "needsGnomeIntegration" });
  value.answer({ hotkey: "rightAlt", held: false, reason: "needsGnomeIntegration" });
  expect(change).toHaveBeenCalledTimes(1);
  value.answer({ hotkey: "rightAlt", held: false, reason: "altGr" });
  expect(change).toHaveBeenCalledTimes(2);
  expect(value.state).toEqual({ held: false, reason: "altGr" });
});

test("a helper that exits holds nothing until it is asked again", () => {
  const { value, change } = hold();
  value.ask("rightControl");
  value.answer({ hotkey: "rightControl", held: true });
  value.forget();
  expect(value.state).toBeNull();
  expect(change).toHaveBeenCalledTimes(2);
  value.answer({ hotkey: "rightControl", held: true });
  expect(value.state, "an answer no one asked for").toBeNull();
  value.ask("rightControl");
  value.answer({ hotkey: "rightControl", held: true });
  expect(value.state).toEqual({ held: true });
});

test.each([
  ["not an object", "held"],
  ["null", null],
  ["no hotkey", { held: true }],
  ["an unknown hotkey", { hotkey: "capsLock", held: true }],
  ["held not a boolean", { hotkey: "F8", held: "true" }],
  ["not held with no reason", { hotkey: "F8", held: false }],
  ["not held with an unknown reason", { hotkey: "F8", held: false, reason: "busy" }],
  ["the old installed reply", { installed: true }],
])("a malformed answer (%s) is dropped", (_case, message) => {
  const { value, change } = hold();
  value.ask("F8");
  value.answer(message);
  expect(value.state).toBeNull();
  expect(change).not.toHaveBeenCalled();
});

test("a recorded key is asked about, and answered, by its binding", () => {
  const { value } = hold();
  value.ask({ holder: "windows", binding: "windows:68:32:0:4", name: "Shift+D", loses: ["shiftAgent"] });
  value.answer({ hotkey: "Shift+D", held: true });
  expect(value.state, "not by its name").toBeNull();
  value.answer({ hotkey: "windows:68:32:0:4", held: false, reason: "hookFailed" });
  expect(value.state).toEqual({ held: false, reason: "hookFailed" });
  // The same binding asked again is the same key: its answer stands.
  value.ask({ holder: "windows", binding: "windows:68:32:0:4", name: "Shift+D", loses: ["shiftAgent"] });
  expect(value.state).toEqual({ held: false, reason: "hookFailed" });
});

test("whether the helper can record is its last answer's, and false before one", () => {
  const { value, change } = hold();
  value.ask("rightOption");
  expect(value.canRecord).toBe(false);
  value.answer({ hotkey: "rightOption", held: true, canRecord: true });
  expect(value.canRecord).toBe(true);
  value.answer({ hotkey: "rightOption", held: true, canRecord: false });
  expect(value.canRecord, "the same hold, told it can't record any more").toBe(false);
  expect(change).toHaveBeenCalledTimes(2);
  value.answer({ hotkey: "rightOption", held: true, canRecord: "yes" });
  expect(value.canRecord, "only true is true").toBe(false);
  value.answer({ hotkey: "rightOption", held: true, canRecord: true });
  value.ask("function");
  expect(value.canRecord, "a new key asked, no answer yet").toBe(false);
  value.answer({ hotkey: "function", held: true, canRecord: true });
  value.forget();
  expect(value.canRecord, "the helper exited").toBe(false);
});
