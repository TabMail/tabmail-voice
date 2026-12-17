// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

// The browser-page tests' reads of a Mac browser kept behind the windows in front
// (`BackgroundTestApp`) are compiled into debug helpers only: release helpers, built `-c release`
// (macosBuild.test.ts), never define `DEBUG`, so none of that code is in them.

const sources = join(__dirname, "../../native/macos/Sources");
/** Every name of the test-only code, and the switch that turns it on. */
const testOnly = /BackgroundTestApp|testBackgroundApp|backgroundTestFocusWalkLimit|VOICE_TEST_BACKGROUND_APP/;

/** The lines of a Swift file naming the test-only code outside an `#if DEBUG` branch (its `#else`
 * is outside), as "line: text". */
function outsideDebug(text: string): string[] {
  // One entry an open `#if`: whether the branch the line is in is a DEBUG-only one.
  const open: boolean[] = [];
  const found: string[] = [];
  text.split("\n").forEach((line, index) => {
    const directive = /^\s*#(if|elseif|else|endif)\b\s*(.*)$/.exec(line);
    if (directive?.[1] === "if") open.push(directive[2]!.trim() === "DEBUG");
    else if (directive?.[1] === "elseif" || directive?.[1] === "else") open[open.length - 1] = false;
    else if (directive?.[1] === "endif") open.pop();
    else if (testOnly.test(line) && !open.includes(true)) found.push(`${index + 1}: ${line.trim()}`);
  });
  return found;
}

function swiftFiles(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".swift"))
    .map((entry) => join(entry.parentPath, entry.name));
}

describe("the Mac helpers' background-app test code", () => {
  test("is named only inside #if DEBUG", () => {
    const files = swiftFiles(sources);
    const using = files.filter((file) => testOnly.test(readFileSync(file, "utf8")));
    // The test code and its three uses: the focus lookup, the screen reader's setup, its walk's limit.
    expect(using.map((file) => file.slice(sources.length + 1)).sort()).toEqual([
      "VoiceMacOSKit/Dictation/CaretLocator.swift",
      "VoiceMacOSKit/HelperConfig.swift",
      "VoiceMacOSKit/ScreenReaderService.swift",
      "VoiceMacOSKit/System/BackgroundTestApp.swift",
    ]);
    for (const file of using) expect(outsideDebug(readFileSync(file, "utf8")), file).toEqual([]);
  });

  test("the check finds a use outside #if DEBUG, in its #else, and after its #endif", () => {
    expect(outsideDebug("#if DEBUG\nBackgroundTestApp.enabled\n#endif")).toEqual([]);
    expect(outsideDebug("#if DEBUG\n#if os(macOS)\nBackgroundTestApp.enabled\n#endif\n#endif")).toEqual([]);
    expect(outsideDebug("BackgroundTestApp.enabled")).toEqual(["1: BackgroundTestApp.enabled"]);
    expect(outsideDebug("#if DEBUG\nlet a = 1\n#else\nBackgroundTestApp.enabled\n#endif")).toEqual(["4: BackgroundTestApp.enabled"]);
    expect(outsideDebug("#if DEBUG\n#endif\nchannel.on(\"testBackgroundApp\")")).toEqual(["3: channel.on(\"testBackgroundApp\")"]);
    expect(outsideDebug("#if os(macOS)\nBackgroundTestApp.enabled\n#endif")).toEqual(["2: BackgroundTestApp.enabled"]);
  });

  test("no build setting defines DEBUG, so a release build leaves it out", () => {
    const manifest = readFileSync(join(__dirname, "../../native/macos/Package.swift"), "utf8");
    expect(manifest).not.toMatch(/\.define\(|-D\s*DEBUG|DEBUG=/);
  });
});
