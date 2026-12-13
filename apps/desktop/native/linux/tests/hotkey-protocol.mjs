// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";

// Another desktop than GNOME: no recording (`canRecord: false`).
const child = spawn(process.argv[2], [], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, XDG_CURRENT_DESKTOP: "KDE" } });
const pending = new Map();
let id = 0;
let stderr = "";
child.stderr.on("data", (chunk) => { stderr += chunk; });
child.on("error", (error) => { throw error; });
const lines = createInterface({ input: child.stdout });
// The event written just before each reply: a hold's answer goes out as `hotkeyState` first.
let lastEvent = null;
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (typeof message.event === "string") { lastEvent = message; return; }
  const completion = pending.get(message.id);
  assert.ok(completion, "every reply matches its request");
  pending.delete(message.id);
  completion({ ...message, lastEvent });
  lastEvent = null;
});
function request(method, params = {}) {
  id += 1;
  const requestID = id;
  return new Promise((resolve) => {
    pending.set(requestID, resolve);
    child.stdin.write(`${JSON.stringify({ id: requestID, method, params })}\n`);
  });
}
const timeout = setTimeout(() => {
  child.kill();
  process.stderr.write("hotkey protocol timed out\n");
  process.exitCode = 1;
}, 10_000);
try {
  child.stdin.write("not JSON\n[]\n{\"method\":\"configure\"}\n");
  // No portal answers in this private session: a key is not held, and the answer says why, first as
  // the hotkeyState event the app reads, then as the reply (ADR-DESK-069).
  const notHeld = (hotkey) => ({ hotkey, held: false, canRecord: false, reason: "needsShortcutPermission" });
  const configured = await request("configure", { hotkey: "F8", tapMaxDuration: 0.2, doubleTapWindow: 0.3 });
  assert.deepEqual(configured.result, notHeld("F8"));
  assert.deepEqual(configured.lastEvent, { event: "hotkeyState", ...notHeld("F8") });
  assert.deepEqual((await request("setChatOpen", { isOpen: true })).result, {});
  assert.deepEqual((await request("setChatOpen", { isOpen: false })).result, {});
  assert.deepEqual((await request("dictationEnded")).result, {});
  const nine = await request("configure", { hotkey: "F9", tapMaxDuration: 0.2, doubleTapWindow: 0.3 });
  assert.deepEqual(nine.result, notHeld("F9"));
  assert.deepEqual(nine.lastEvent, { event: "hotkeyState", ...notHeld("F9") });
  assert.ok((await request("configure", { hotkey: "function", tapMaxDuration: 0.2, doubleTapWindow: 0.3 })).error);
  assert.ok((await request("configure", { hotkey: "F8", tapMaxDuration: -1, doubleTapWindow: 0.3 })).error);
  assert.ok((await request("setChatOpen", { isOpen: "yes" })).error);
  assert.ok((await request("unknown")).error);
  assert.deepEqual((await request("configure", { hotkey: "F8", tapMaxDuration: 0.2, doubleTapWindow: 0.3 })).result, notHeld("F8"));
  // A recorded key's binding (ADR-DESK-069) goes to the Shell, which is not here; one the helper could not have recorded is refused.
  const recorded = await request("configure", { hotkey: "gnome:40:1:0", tapMaxDuration: 0.2, doubleTapWindow: 0.3 });
  assert.deepEqual(recorded.result, { hotkey: "gnome:40:1:0", held: false, canRecord: false, reason: "needsGnomeIntegration" });
  assert.deepEqual(recorded.lastEvent, { event: "hotkeyState", ...recorded.result });
  for (const hotkey of ["gnome:9:0:0", "gnome:40:16:0", "gnome:040:1:0", "windows:68:32:0:0", "macos:2:0"]) {
    assert.ok((await request("configure", { hotkey, tapMaxDuration: 0.2, doubleTapWindow: 0.3 })).error, hotkey);
  }
  // `shell`: the app says the Shell holds the key (a GNOME the extension supports): F8 and F9 go to the Shell too, never
  // the portal, and answer by name; `shell: false` is the portal again. Anything but a boolean is refused.
  const shellEight = await request("configure", { hotkey: "F8", shell: true, tapMaxDuration: 0.2, doubleTapWindow: 0.3 });
  assert.deepEqual(shellEight.result, { hotkey: "F8", held: false, canRecord: false, reason: "needsGnomeIntegration" });
  assert.deepEqual(shellEight.lastEvent, { event: "hotkeyState", ...shellEight.result });
  assert.deepEqual((await request("configure", { hotkey: "F9", shell: true, tapMaxDuration: 0.2, doubleTapWindow: 0.3 })).result,
    { hotkey: "F9", held: false, canRecord: false, reason: "needsGnomeIntegration" });
  assert.deepEqual((await request("configure", { hotkey: "F9", shell: false, tapMaxDuration: 0.2, doubleTapWindow: 0.3 })).result, notHeld("F9"));
  for (const shell of ["yes", 1, null]) assert.ok((await request("configure", { hotkey: "F8", shell, tapMaxDuration: 0.2, doubleTapWindow: 0.3 })).error, `shell ${shell}`);
  // A recording needs a deadline; with no Shell to capture in, it is unavailable at once. captureCancel with none under way.
  for (const deadline of [undefined, 0, -1, "1", null]) assert.ok((await request("captureKey", { deadline })).error, `deadline ${deadline}`);
  assert.ok((await request("captureKey")).error);
  assert.deepEqual((await request("captureKey", { deadline: 5 })).result, { ended: "unavailable", reason: "needsGnomeIntegration" });
  assert.deepEqual((await request("captureCancel")).result, {});
  assert.deepEqual((await request("configure", { hotkey: "F8", tapMaxDuration: 0.2, doubleTapWindow: 0.3 })).result, notHeld("F8"));
  const exit = once(child, "exit");
  child.stdin.end();
  assert.deepEqual(await exit, [0, null], "EOF ends the helper");
  assert.equal(pending.size, 0);
  assert.equal(stderr, "", "no keyboard contents or portal credentials are logged");
  process.stdout.write("hotkey request, refusal, malformed input, recovery and EOF checks passed\n");
} finally {
  clearTimeout(timeout);
  child.kill();
  lines.close();
}
