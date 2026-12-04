// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

// The update feeds the release's signing run writes (ADR-DESK-068), as the app's own electron-updater reads
// them. The three files in feeds/ are the release writer's golden feeds, byte for byte: each SHA-256 below is
// the one the writer's own suite pins, so a change on either side fails here or there. They are read by
// electron-updater's own code, at the version the lockfile pins: parseUpdateInfo, resolveFiles and findFile,
// the steps the Mac, Windows and AppImage updaters take to pick their file.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { findFile, parseUpdateInfo, resolveFiles } from "electron-updater/out/providers/Provider.js";
import { describe, expect, test } from "vitest";

const CDN = "https://cdn.tabmail.ai/releases/voice";
const FEEDS = {
  mac: { file: "macos-arm64/latest-mac.yml", sha256: "8d72055aeaa70170ed6709f30e23433c9bb64960038c9a2bfb6f215ac7e2cf30" },
  windows: { file: "windows-x64/latest.yml", sha256: "1542231bb5d0adda469223cdba22693c0a7c48caaaaeb79627cd81773026a61a" },
  appImage: { file: "linux-x64/latest-linux.yml", sha256: "17cbe06d0af87837653aa7d6bcc162c3f1477024a1501f46fe767d33ee019308" },
} as const;

function feed(name: keyof typeof FEEDS): string {
  return readFileSync(join(__dirname, "feeds", FEEDS[name].file), "utf8");
}

/** The file an updater would download, as electron-updater picks it from the feed at `folder`. */
function picked(raw: string, folder: string, extension: string, not?: string[]) {
  const base = new URL(`${CDN}/${folder}/`);
  const info = parseUpdateInfo(raw, "feed", base);
  const file = findFile(resolveFiles(info, base), extension, not);
  if (file == null) throw new Error(`no ${extension} in the feed`);
  return { info, file };
}

describe("the release's update feeds", () => {
  test("are the release writer's golden feeds, byte for byte", () => {
    for (const name of Object.keys(FEEDS) as (keyof typeof FEEDS)[]) {
      expect(createHash("sha256").update(feed(name)).digest("hex"), name).toBe(FEEDS[name].sha256);
    }
  });

  test("the Mac feed gives the versioned ZIP, never the DMG", () => {
    const { info, file } = picked(feed("mac"), "macos-arm64", "zip", ["pkg", "dmg"]);
    expect(info.version).toBe("1.2.3");
    expect(file.url.href).toBe(`${CDN}/macos-arm64/TabMail-Voice-1.2.3-arm64.zip`);
    expect(file.info.sha512).toBe("pbgezY//T9kbAqIRamrrqGOcWUML5Kzof9yaeg76N11KOenGR8yLrKLXcAuMuoWBES0yAEoUQINocWiuQbuaPw==");
    expect(file.info.size).toBe(1280);
    expect(info.files.map((entry) => entry.url)).toEqual(["TabMail-Voice-1.2.3-arm64.zip", "TabMail-Voice-latest-arm64.dmg"]);
  });

  test("the Windows feed gives the signed installer", () => {
    const { info, file } = picked(feed("windows"), "windows-x64", "exe");
    expect(info.version).toBe("1.2.3");
    expect(file.url.href).toBe(`${CDN}/windows-x64/TabMail-Voice-1.2.3-windows-x64.exe`);
    expect(file.info.sha512).toBe("IcucO6eAUZcnJqtm1OzdHQZli0BlLUU6VCxCDtD6XShBgwIdjGriqOOBFgxK6ikgm7xXxVWLVY+AbsMfQ6HCsw==");
    expect(file.info.size).toBe(960);
  });

  test("the AppImage feed gives the AppImage with its block map size and the statement's signature", () => {
    const { info, file } = picked(feed("appImage"), "linux-x64", "AppImage", ["rpm", "deb", "pacman"]);
    expect(info.version).toBe("1.2.3");
    expect(file.url.href).toBe(`${CDN}/linux-x64/TabMail-Voice-1.2.3-linux-x86_64.AppImage`);
    expect(file.info.sha512).toBe("DoxI2cIIc0C+7rj2MoTNuG8AzfC2+VM/ykwppk83gJbUSQAlQH1B3yH0EmcXIGClV8qHFT+Hea42pSYUY3TiVw==");
    expect(file.info.size).toBe(613);
    expect(file.info.blockMapSize).toBe(81);
    const signature = (info as unknown as { signature?: unknown }).signature;
    expect(typeof signature).toBe("string");
    expect(Buffer.from(signature as string, "base64")).toHaveLength(119);
  });

  test("a feed with no sha512 is refused", () => {
    const stripped = feed("mac").split("\n").filter((line) => !line.trimStart().startsWith("sha512:")).join("\n");
    expect(() => picked(stripped, "macos-arm64", "zip", ["pkg", "dmg"])).toThrow(/sha512 checksum/);
  });
});
