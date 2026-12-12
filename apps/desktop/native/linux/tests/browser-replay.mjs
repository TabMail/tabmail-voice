// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

// The browser pages as recorded in the Linux test machine (`run.mjs --record`), read again by the
// real helper mains over each recording (`recorded-provider.cpp`, linked into the voice-replay-*
// programs) and judged as the live pages are (`replay.mjs`).
//   node browser-replay.mjs <folder of voice-replay-*> <folder of recordings>
// The recordings must be every case of every page in each browser the test machine records; any
// other set fails before a helper starts.
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rpc } from "../../shared/browser-pages/driver.mjs";
import { checkCorpus, replayAll } from "../../shared/browser-pages/replay.mjs";

// The browsers the Linux test machine records (`run.mjs --browser firefox=… --browser chrome=…`).
const browsers = ["firefox", "chrome"];

const [programs, folder] = process.argv.slice(2);
if (!programs || !folder) throw new Error("usage: node browser-replay.mjs <programs> <recordings>");
const names = readdirSync(folder).filter((name) => name.endsWith(".json")).sort();
const recordings = checkCorpus(names.map((name) => [name, readFileSync(join(folder, name), "utf8")]), browsers);

const scratch = mkdtempSync(join(tmpdir(), "voice-browser-replay-"));
let count = 0;
/** The three replay helpers over one recording, its tree and the page's scale in a file of its own. */
function startHelpers(recording) {
  count += 1;
  const tree = join(scratch, `${count}.json`);
  writeFileSync(tree, JSON.stringify({ app: recording.app, scale: recording.report.scale, nodes: recording.nodes }));
  let fail = () => undefined;
  const ended = new Promise((_, reject) => { fail = reject; });
  const children = [];
  const start = (name) => {
    const child = spawn(join(programs, `voice-replay-${name}`), [], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, VOICE_RECORDED_TREE: tree } });
    child.on("error", (error) => fail(new Error(`voice-replay-${name} could not start: ${error.code ?? error.message}`)));
    child.on("exit", (code, signal) => fail(new Error(`voice-replay-${name} ended (${signal ?? `exit ${code}`})`)));
    // A helper that ended is reported by its exit; a request written to it after is not another failure.
    child.stdin.on("error", () => undefined);
    children.push(child);
    return rpc(name, child);
  };
  const helpers = { main: start("linux"), reader: start("screen-reader"), fieldReader: start("field-reader"), ended };
  return {
    ...helpers,
    stop() {
      for (const child of children) {
        child.removeAllListeners("exit");
        child.kill();
      }
    },
  };
}

try {
  process.exitCode = await replayAll({ recordings, startHelpers, write: (line) => process.stdout.write(line) });
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
