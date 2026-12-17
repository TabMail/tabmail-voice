// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";

// scripts/macos/compare-release-helpers.sh, run in a repository of its own whose helpers stand-in
// `cargo` and `swift` programs "build" from one source file: each helper holds the file's text.

const script = join(__dirname, "../../scripts/macos/compare-release-helpers.sh");
const helpers = ["voice-field-reader", "voice-hotkey", "voice-macos", "voice-microphone", "voice-screen-reader"];

describe.skipIf(process.platform === "win32")("compare-release-helpers.sh", () => {
  const roots: string[] = [];
  afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

  /** A repository with two commits differing in the helpers' source, the stand-in programs, and a run. */
  function repository() {
    const root = mkdtempSync(join(tmpdir(), "voice-compare-"));
    roots.push(root);
    const [repo, bin] = [join(root, "repo"), join(root, "bin")];
    const source = join(repo, "apps/desktop/native/macos/Sources/helper.txt");
    mkdirSync(join(repo, "apps/desktop/native/shared/rust"), { recursive: true });
    mkdirSync(join(repo, "apps/desktop/native/macos/Sources"), { recursive: true });
    mkdirSync(bin);
    writeFileSync(join(repo, "apps/desktop/native/shared/rust/Cargo.toml"), "");
    const program = (name: string, body: string) => {
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    };
    program("cargo", "exit 0");
    // `swift build … --show-bin-path` names the release folder; `swift build …` writes each helper from the source.
    program("swift", [
      'out="$PWD/macos/.build/arm64/release"',
      'case " $* " in *" --show-bin-path "*) echo "$out"; exit 0;; esac',
      'mkdir -p "$out"',
      `for helper in ${helpers.join(" ")}; do cat macos/Sources/helper.txt > "$out/$helper"; done`,
    ].join("\n"));
    const git = (...args: string[]) => spawnSync("git", ["-c", "commit.gpgsign=false", "-c", "user.name=Example", "-c", "user.email=test@example.com", ...args], { cwd: repo, encoding: "utf8" });
    git("init", "-q");
    writeFileSync(source, "one\n");
    git("add", "-A");
    git("commit", "-q", "-m", "one");
    writeFileSync(source, "two\n");
    git("commit", "-q", "-am", "two");
    const run = (...args: string[]) => spawnSync("bash", [script, ...args], { cwd: repo, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` } });
    return { source, run };
  }

  test("a commit against itself matches all five helpers, built from the commit, not the working tree", () => {
    const { source, run } = repository();
    // An uncommitted change is not what either side builds.
    writeFileSync(source, "three\n");
    const { status, stdout } = run("HEAD", "HEAD");
    expect(stdout.trim().split("\n").map((line) => line.split(" ").slice(0, 2).join(" "))).toEqual(helpers.map((helper) => `match ${helper}`));
    expect(status).toBe(0);
  });

  test("two commits whose helpers differ are a mismatch of each, and exit 1", () => {
    const { run } = repository();
    const { status, stdout } = run("HEAD~1", "HEAD");
    const lines = stdout.trim().split("\n");
    expect(lines.map((line) => line.split(" ").slice(0, 2).join(" "))).toEqual(helpers.map((helper) => `MISMATCH ${helper}`));
    // Each line names the base's hash, then the commit's: the two builds' own.
    for (const line of lines) {
      const [, , base, head] = line.split(" ");
      expect(base).toMatch(/^[0-9a-f]{64}$/);
      expect(head).toMatch(/^[0-9a-f]{64}$/);
      expect(base).not.toBe(head);
    }
    expect(status).toBe(1);
  });
});
