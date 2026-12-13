// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { describe, expect, test } from "vitest";
import type { Phase } from "../../../src/core/dictation/controller.js";
import { isReady, type MenuState, showsDictationButton, statusLine, type UpdateState, updateItem } from "../../../src/core/ui/menuModel.js";

describe("menu", () => {
  /** The menu's Start Dictation shows only in debug mode; a Stop for a recording in progress shows
   * whatever the mode, so it can always be stopped. */
  test.each<[boolean, Phase, boolean]>([
    [true, { kind: "idle" }, true],
    [false, { kind: "idle" }, false],
    [false, { kind: "arming" }, false],
    [false, { kind: "transcribing" }, false],
    [false, { kind: "failed", message: "x" }, false],
    [false, { kind: "listening" }, true],
    [true, { kind: "listening" }, true],
  ])("debug mode %s, phase %j: shows the dictation button %s", (debugMode, phase, shows) => {
    expect(showsDictationButton(debugMode, phase)).toBe(shows);
  });

  test("the status line says what is missing, else how to dictate", () => {
    const ready: MenuState = { hasConsented: true, isSignedIn: true, microphoneGranted: true, accessibilityTrusted: true, fileProblems: [], optsOutOfAI: false, hotkey: "function", debugMode: false, phase: { kind: "idle" }, update: null };
    expect(statusLine(ready)).toBe("Hold Fn / Globe (🌐) to dictate");
    expect(statusLine({ ...ready, hotkey: { holder: "windows", binding: "windows:68:32:0:4", name: "Shift+D", loses: [] } })).toBe("Hold Shift+D to dictate");
    expect(statusLine({ ...ready, optsOutOfAI: true })).toBe("AI features are off");
    expect(statusLine({ ...ready, optsOutOfAI: true, hasConsented: false })).toBe("AI features are off");
    expect([isReady(ready), isReady({ ...ready, optsOutOfAI: true })]).toEqual([true, false]);
    expect(statusLine({ ...ready, hasConsented: false })).toBe("Setup needed");
    expect(statusLine({ ...ready, isSignedIn: false })).toBe("Sign in to start dictating");
    expect(statusLine({ ...ready, microphoneGranted: false })).toBe("Setup needed");
    expect(statusLine({ ...ready, accessibilityTrusted: false })).toBe("Setup needed");
  });

  /** Check for Updates can be clicked only while nothing is under way; Restart to Update once an
   * update is ready; Retry after a failure, which checks again (ADR-DESK-041, ADR-DESK-050). */
  test.each<[UpdateState, string, boolean, boolean]>([
    [{ kind: "idle" }, "Check for Updates…", true, false],
    [{ kind: "checking" }, "Checking for Updates…", false, false],
    [{ kind: "downloading", version: "1.2.3" }, "Downloading Version 1.2.3…", false, false],
    [{ kind: "ready", version: "1.2.3" }, "Restart to Update to Version 1.2.3", true, true],
    [{ kind: "failed", version: "1.2.3", message: "x" }, "Retry Update to Version 1.2.3", true, false],
  ])("update %j: the menu item says %s, enabled %s, installs %s", (update, label, enabled, install) => {
    expect(updateItem(update)).toEqual({ label, enabled, install });
  });
});
