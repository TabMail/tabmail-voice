// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

// `run.mjs --record`: one case's window recorded by `voice-record-tree` (Linux) and written beside
// the case, for the Linux unit tests to replay (`../../linux/tests/browser-replay.mjs`). Apart from
// `run.mjs` so the tests can run it with a stand-in recorder.
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

/** The file a case's recording is written to: `<browser>-<page>-<case>.json`. */
export function recordingName({ browser, page, case: testCase }) {
  return `${browser}-${page}-${testCase.name}.json`;
}

/** A `readPages` `recordTree`: runs `program` on the window the helpers read (`target`, the main
 * helper's `captureTarget`) and the page's address, for at most `deadline` milliseconds, and writes
 * the elements it gives, with the case, the page's report of it and the app the screen read named,
 * into `folder`. A recorder that cannot start, fails, refuses, runs out of time or gives no
 * recording fails the case's page, as any read that could not go on does; nothing is written then. */
export function treeRecorder({ program, folder, deadline }) {
  return ({ browser, page, testCase, report, screen, target, url }) => {
    if (typeof target?.bus !== "string" || typeof target?.path !== "string") throw new Error("voice-record-tree: the helpers named no window to record");
    const recorded = spawnSync(program, ["--bus", target.bus, "--path", target.path, "--url", url],
      { encoding: "utf8", timeout: deadline, killSignal: "SIGKILL", maxBuffer: 256 * 1024 * 1024 });
    if (recorded.error) throw new Error(`voice-record-tree failed: ${recorded.error.code ?? recorded.error.message}`);
    if (recorded.signal) throw new Error(`voice-record-tree was ended by ${recorded.signal}`);
    if (recorded.status !== 0) throw new Error(`voice-record-tree failed (exit ${recorded.status}): ${recorded.stderr.trim()}`);
    let nodes = null;
    try { ({ nodes } = JSON.parse(recorded.stdout)); } catch { /* judged below */ }
    if (!Array.isArray(nodes) || nodes.length === 0) throw new Error("voice-record-tree gave no recording");
    const recording = { browser, page, case: testCase, report, app: { id: screen?.bundleID ?? "", name: screen?.appName ?? "" }, nodes };
    writeFileSync(join(folder, recordingName(recording)), `${JSON.stringify(recording)}\n`);
  };
}
