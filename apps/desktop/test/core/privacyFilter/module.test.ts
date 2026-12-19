// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import ts from "typescript";
import { describe, expect, test } from "vitest";
import vitestConfig from "../../../vitest.config.mts";

/**
 * src/core/privacyFilter/module is a byte-identical copy of the Thunderbird add-on's filter
 * (tabmail-thunderbird agent/modules/privacyFilter/ and agent/modules/markdownLinks.js, at 5a06c9bc),
 * in the same relative layout. Voice never edits it: a change is made in the add-on first and copied
 * again with these hashes. The public CI has no Thunderbird checkout, so the hashes are written here.
 */
const MODULE = path.resolve(__dirname, "../../../src/core/privacyFilter/module");
const COPIED: [file: string, sha256: string][] = [
  ["markdownLinks.js", "bfeff9c1cae54df532eeddcc48b707508343e6b39cae96f513434a1613594583"],
  ["privacyFilter/answerCheck.js", "dbb61e47fbdacc96822e8b37fa5764bec4194198efd8f6a4647301386bb12e8b"],
  ["privacyFilter/cardDetector.js", "dcc569ac9a2815ce10095ca25e14122dfabf95dc0809a6babb0fa2936be451c1"],
  ["privacyFilter/chain.js", "f002657469bb3481c9a483392d05cbce92e9bb22260bfbd5a77745de721d2f74"],
  ["privacyFilter/codeDetector.js", "42a08ed2c347218bb9163e8267f930ff9b97b42c9a30ad6bb09cbae592e865da"],
  ["privacyFilter/config.js", "bb337e19e4574745e74fe0409677f042d11a89b8e4c55f71f6d25af6640f410b"],
  ["privacyFilter/context.js", "3c5d109dfa7c07706430e249bc9e29f058131edd13fd2f69f75f5d41bb690f03"],
  ["privacyFilter/credentialDetector.js", "5b74dba3ab048822b697f16564d27807401028f1b26cc06b9f172bacf6c088e5"],
  ["privacyFilter/cues.js", "3f20fc9913d9c8e3218627ec01563ddc059d776ea7f24c35a0ec3003daa5bd64"],
  ["privacyFilter/cuts.js", "43c34375cad7b88c43eeb1a2e455892e3cff1147cea38c14bafcea1cfb289d7c"],
  ["privacyFilter/detection.js", "fdf7bae317f9c0a7ebda201989a198a736456bc59fdf60abaa1a4a7f853ff689"],
  ["privacyFilter/detector.js", "770d54f1a1793fe2da47cd76bab95987c1a963d59b6c89539cae7bf4a180c0e2"],
  ["privacyFilter/encoded.js", "dadd508a4e12e09ed699ee3f2c438b8e1ff64cd1dd4bfb4d83718e469aa52980"],
  ["privacyFilter/excerpts.js", "b40cec677dbbe7cabbcc00784b63f850f09d957f85aa06ab457f8fde99e6863e"],
  ["privacyFilter/exchange.js", "31a393a88b37ab30f23823000681f60bec0b3b341eb72b119578c903134a0855"],
  ["privacyFilter/jsonValues.js", "1e3af67b2c362a79b58c3dd6dcc68fa01164cef4ef2aaf6f57b8bd16e40f38ec"],
  ["privacyFilter/keyedId.js", "a7712c546855950afe98c47eb5cc83c6b0096528cf979ca53d846ba2c4ec8661"],
  ["privacyFilter/linkDetector.js", "edd6171941e06992e2f172c1e33a3c476f418d48777c6f8ef67a58803e3b2360"],
  ["privacyFilter/occurrenceIndex.js", "efa97a9cfd43b4af255def10b8a4e31f2d81135ac22088be945f484405bfe08a"],
  ["privacyFilter/offsetMap.js", "c7723095b3fed96ff33a575a3901dde8b5eedd1ea273f47966863e8fbf7d07d6"],
  ["privacyFilter/parts.js", "654f4c14b08d4a0b8efead9569ec9d6e1e3aacf172dcb9d8c8d95ba153ee2337"],
  ["privacyFilter/passwordDetector.js", "1a5812cc3205da81da8a6e79af09fe1aaecc8dadd8ba671e4899d7f4978284f1"],
  ["privacyFilter/placeholder.js", "f5e6b887688e04f7bf1df7901341461de43870108422855bc5827139d22d28ff"],
  ["privacyFilter/privacy-filter-config.json", "d346fc5cea2873ba9225b296f6619aef3f223df0bcefc8ec011b71f748f37df6"],
  ["privacyFilter/randomDetector.js", "b1acc4226f4408bf6c0cf977f500430cad61e16b8edf05946c5b590101d6eb25"],
  ["privacyFilter/readingView.js", "1f0815adbc6adb9b2a57062b14b0105fa99ce4a5001716b98e7916086ad9c22e"],
  ["privacyFilter/requestFilter.js", "e9b151368a67d612c539380bf8d99a40482d038888d0c905f2c1f2ace9bd4a77"],
  ["privacyFilter/restore.js", "a6e62382ed1f3e973be74f76327d9f2b8cbae13e347af50482406708a54c73bd"],
  ["privacyFilter/site.js", "bd2e12c6e3b98d3524e5c9f8d6f4652e67ce1c1a819179cdd143243a95a47749"],
  ["privacyFilter/textDeletion.js", "79c9abe0b664d030c8cfb9a4f1c56b27e4e27a37aa2386b743c39efbc8faad63"],
  ["privacyFilter/toolCall.js", "cac5d9d01aef9aea39e7b6a8b71f11dbd4353c18fac68f0cb41321e977a3b17e"],
  ["privacyFilter/toolRound.js", "8c51d4f7285c258d2d67569109571aad72e4e5b70488a45f59ea217d24e1c01e"],
  ["privacyFilter/urlParts.js", "0552d698e4e901c1d247c1f6d57dca7520d94879557a4fd815f28f1bac973bc7"],
];

function filesUnder(folder: string): string[] {
  return fs.readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => path.relative(MODULE, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
    .sort();
}

describe("the shared vectors test", () => {
  // It is JavaScript, so it diffs line for line against the add-on's; it runs only while Vitest's include takes it.
  test("is collected by the Vitest config; a support module is not (control)", () => {
    const root = path.resolve(__dirname, "../../..");
    const collected = new Set(fs.globSync(vitestConfig.test?.include ?? [], { cwd: root }));
    expect(collected.has("test/core/privacyFilter/privacyFilterVectors.test.js")).toBe(true);
    const support = fs.readdirSync(path.join(root, "test/support")).filter(file => file.endsWith(".mjs"));
    expect(support.length).toBeGreaterThan(0);
    for (const file of support) expect(collected.has(`test/support/${file}`), file).toBe(false);
  });
});

describe("the copied privacy filter module", () => {
  test("holds exactly the copied files, none missing and none added", () => {
    expect(filesUnder(MODULE)).toEqual(COPIED.map(([file]) => file).sort());
  });

  test("each file is byte-identical to the add-on's", () => {
    for (const [file, sha256] of COPIED) {
      expect(createHash("sha256").update(fs.readFileSync(path.join(MODULE, file))).digest("hex"), file).toBe(sha256);
    }
  });
});

/**
 * The build proof: the main build (tsconfig.main.json, CommonJS output since package.json has no "type")
 * takes every copied file, and its output of them loads under Node and filters. The packaged app ships
 * that output (electron-builder's "dist/node/**").
 */
describe("the main build of the module", () => {
  const root = path.resolve(__dirname, "../../..");
  const parsed = ts.getParsedCommandLineOfConfigFile(path.join(root, "tsconfig.main.json"), {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: diagnostic => { throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")); },
  });
  if (parsed === undefined) throw new Error("tsconfig.main.json did not parse");

  test("takes every copied file", () => {
    const built = new Set(parsed.fileNames.map(file => path.resolve(file)));
    expect(COPIED.map(([file]) => file).filter(file => !built.has(path.join(MODULE, file)))).toEqual([]);
  });

  test("emits CommonJS that loads and hides a cued code", () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "voice-privacy-module-"));
    try {
      for (const [file] of COPIED) {
        const source = fs.readFileSync(path.join(MODULE, file), "utf8");
        const target = path.join(out, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const text = file.endsWith(".js")
          ? ts.transpileModule(source, { compilerOptions: parsed.options, fileName: path.join(MODULE, file) }).outputText
          : source;
        if (file.endsWith(".js")) expect(text, file).not.toMatch(/^\s*(import|export)\s/m);
        fs.writeFileSync(target, text);
      }
      const load = createRequire(path.join(out, "index.js"));
      const { decodeConfig } = load("./privacyFilter/config.js");
      const { PrivacyFilterContext } = load("./privacyFilter/context.js");
      const { PrivacyRequestFilter } = load("./privacyFilter/requestFilter.js");
      const decoded = decodeConfig(fs.readFileSync(path.join(out, "privacyFilter/privacy-filter-config.json"), "utf8"));
      expect(decoded.ok).toBe(true);
      const [sent] = new PrivacyRequestFilter(decoded.config)
        .filterTexts(["Your verification code is 482193."], new PrivacyFilterContext(decoded.config, new Uint8Array(32))).texts;
      expect(sent).not.toContain("482193");
      expect(sent).toMatch(/^Your verification code is \[CODE_[^\]]+\]\.$/);
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
  });
});
