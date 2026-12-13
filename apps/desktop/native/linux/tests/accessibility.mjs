// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const directory = await mkdtemp(join(tmpdir(), "voice-linux-fixture-"));
const desktopFile = join(directory, "ai.tabmail.voice.fixture.desktop");
await writeFile(desktopFile, "[Desktop Entry]\nType=Application\nName=Synthetic fixture\nExec=python3\n");
let diagnostic = "";
const pending = new Map();
let id = 0;
function start(executable) {
  const child = spawn(executable, [], { stdio: ["pipe", "pipe", "pipe"] });
  child.stderr.on("data", (chunk) => { diagnostic += chunk; });
  const replies = createInterface({ input: child.stdout });
  replies.on("line", (line) => {
    const reply = JSON.parse(line);
    assert.ok(pending.has(reply.id));
    pending.get(reply.id)(reply);
    pending.delete(reply.id);
  });
  return { child, replies };
}
const helper = start(process.argv[2]);
// The screen is read by voice-screen-reader and the focused field by voice-field-reader, programs of
// their own beside the helper.
const reader = start(join(dirname(process.argv[2]), "voice-screen-reader"));
const fieldReader = start(join(dirname(process.argv[2]), "voice-field-reader"));
function send(target, method, params) {
  const next = ++id;
  const reply = new Promise((resolve) => pending.set(next, resolve));
  target.child.stdin.write(`${JSON.stringify({ id: next, method, params })}\n`);
  return reply;
}
const request = (method, params = {}) => send(method === "readScreen" ? reader : method === "focusedFieldValue" ? fieldReader : helper, method, params);
// A field is read by the process of the window pasted into, as the main helper's key-down capture
// names it: window tokens are each process's own, so the two programs share the process.
const fieldTarget = async () => (await send(helper, "captureTarget", {})).result.pid;
/** The helpers' debug lines written since `from` (a length of `diagnostic`), once `line` shows. */
async function diagnosticSince(from, line) {
  for (let i = 0; i < 20 && !diagnostic.slice(from).includes(line); ++i) await delay(25);
  return diagnostic.slice(from);
}
const fixture = spawn("/usr/bin/python3", [process.argv[3]], {
  env: { ...process.env, GDK_BACKEND: "wayland", GIO_LAUNCHED_DESKTOP_FILE: desktopFile },
  stdio: ["pipe", "pipe", "pipe"],
});
const fixtureOutput = createInterface({ input: fixture.stdout });
let fixtureError = "";
fixture.stderr.on("data", (chunk) => { fixtureError += chunk; });
const timeout = setTimeout(() => { helper.child.kill(); reader.child.kill(); fieldReader.child.kill(); fixture.kill(); process.exitCode = 1; }, 25_000);
const policy = { excludedAppIDs: [], excludedHosts: [] };
async function command(value) {
  const done = once(fixtureOutput, "line");
  fixture.stdin.write(`${JSON.stringify(value)}\n`);
  assert.equal(JSON.parse((await done)[0]).done, value.kind);
  await delay(150); // Let the fixture's own accessibility events reach the helper.
}
async function context() {
  let lastKind = "none";
  for (let i = 0; i < 20; ++i) {
    const reply = await request("readScreen", policy);
    if (reply.result?.bundleID === "ai.tabmail.voice.fixture.desktop") return reply.result;
    lastKind = reply.error ? "error" : reply.result === null ? "refused" : "other app";
    await delay(100);
  }
  const target = await request("captureTarget");
  throw new Error(`fixture context unavailable (${lastKind}, target=${Boolean(target.result)}); native diagnostics: ${diagnostic}`);
}
try {
  assert.equal(JSON.parse((await once(fixtureOutput, "line"))[0]).ready, true);
  assert.equal((await request("appInfo", { path: desktopFile })).result?.bundleIdentifier, "ai.tabmail.voice.fixture.desktop");
  let read = await context();
  assert.equal(read.appName, "Synthetic fixture");
  assert.equal(read.textBeforeCaret, "Synthetic field content");
  assert.ok(read.renderedText.includes("Synthetic visible heading"));
  assert.ok(!JSON.stringify(read).includes("synthetic-password-must-not-be-read"));
  const capturedTarget = (await request("captureTarget")).result;
  assert.equal(capturedTarget.pid, fixture.pid, "the target belongs to the original fixture process");
  await command({ kind: "second" });
  const captured = (await request("readScreen", { ...policy, target: capturedTarget, read: 40 })).result;
  assert.ok(captured?.renderedText.includes("Synthetic visible heading"), "the captured background frame is read");
  assert.ok(captured.renderedText.includes("Synthetic field content"), "the background editor text is retained");
  assert.ok(!captured.renderedText.includes("Synthetic other window"), "another window with the same title is never substituted");
  const entire = (await request("readScreen", { ...policy, target: capturedTarget, read: 41, wholeWindow: true, sameWindowAs: 40 })).result;
  assert.ok(entire?.renderedText.includes("Synthetic visible heading"), "the whole read uses that same background frame");
  assert.ok(entire.renderedText.includes("Synthetic field content"), "the whole background read retains editor text");
  await command({ kind: "first" });
  // GTK can select the entry when it regains focus. Compare cancellation reads with
  // that current selection, independently of the background-window checks above.
  read = await context();
  // The app numbers its reads and can stop one (ADR-DESK-053): a stop answers null, a read numbered
  // after it is not cut short, and a read number the shared core refuses refuses the request.
  const stop = await send(reader, "readScreenStop", { read: 5 });
  assert.equal(stop.result, null);
  assert.equal(stop.error, undefined);
  assert.equal((await send(reader, "readScreen", { ...policy, read: 6 })).result?.renderedText, read.renderedText, "a later read is read whole");
  const stopped = await send(reader, "readScreen", { ...policy, read: 4 });
  assert.equal(stopped.error, undefined, "a stopped read answers with what it read");
  assert.ok(!JSON.stringify(stopped).includes("synthetic-password-must-not-be-read"));
  for (const number of [0, -1, 1.5, "2", null]) {
    assert.ok((await send(reader, "readScreen", { ...policy, read: number })).error, `read ${JSON.stringify(number)} is refused`);
    assert.ok((await send(reader, "readScreenStop", { read: number })).error, `a stop of read ${JSON.stringify(number)} is refused`);
  }
  assert.ok((await send(reader, "readScreenStop", {})).error, "a stop names its read");
  // A read takes the whole window only when asked with true (ADR-DESK-016, 2026-10-25): the
  // fixture's window is all on screen, so both scopes read it alike.
  const whole = await send(reader, "readScreen", { ...policy, wholeWindow: true });
  assert.ok(whole.result?.renderedText.includes("Synthetic visible heading"), "a read of the whole window is answered");
  assert.ok(!JSON.stringify(whole).includes("synthetic-password-must-not-be-read"));
  for (const wholeWindow of ["yes", 1, null]) {
    assert.ok((await send(reader, "readScreen", { ...policy, wholeWindow })).error, `whole window ${JSON.stringify(wholeWindow)} is refused`);
  }
  const helperTarget = (await request("captureTarget")).result.window;
  assert.ok(Number.isSafeInteger(helperTarget) && helperTarget > 0);
  const target = await fieldTarget();
  assert.equal(target, fixture.pid, "the main helper names the app in front by its process");
  // A hold's caret is the captured window's alone: asked for another window, the caret is not read.
  let from = diagnostic.length;
  const held = await request("caretAnchor", { window: helperTarget });
  assert.ok(!held.error, "the captured window's caret is asked");
  assert.ok(!(await diagnosticSince(from, "debug accessibility: caret ")).includes("caret other window"), "the captured window is the target");
  from = diagnostic.length;
  assert.equal((await request("caretAnchor", { window: helperTarget + 1 })).result, null, "another window's caret is not given");
  assert.ok((await diagnosticSince(from, "caret other window")).includes("debug accessibility: caret other window"), "another window is not the target");
  for (const window of [0, -1, "1", 1.5, null])
    assert.ok((await request("caretAnchor", { window })).error, `window ${JSON.stringify(window)} is refused`);
  assert.ok((await request("caretAnchor", {})).error, "a caret asked for no window is refused, never whatever is in front");
  assert.equal((await send(helper, "frontmostApp", {})).error?.message, "native request failed", "the main helper no longer names the window in front apart from a capture");
  assert.equal((await request("focusedFieldValue", { ...policy, pid: target, maxLength: 20000 })).result.value, "Synthetic field content");
  // Only the app pasted into is read: another process, or a window token (each process's own), reads nothing.
  for (const named of [{ pid: target + 1 }, { pid: -target }, { pid: String(target) }, { window: helperTarget }, {}])
    assert.equal((await request("focusedFieldValue", { ...policy, ...named, maxLength: 20000 })).result, null, `no field for ${JSON.stringify(named)}`);
  // The shared core's bound: 1 to 20,000 UTF-16 units, a longer field sent as null.
  for (const maxLength of [0, 20001, undefined]) assert.ok((await request("focusedFieldValue", { ...policy, pid: target, maxLength })).error);
  assert.equal((await request("focusedFieldValue", { ...policy, pid: target, maxLength: 23 })).result.value, "Synthetic field content");
  assert.deepEqual((await request("focusedFieldValue", { ...policy, pid: target, maxLength: 22 })).result, { value: null });
  assert.deepEqual((await request("readScreen", { ...policy, excludedAppIDs: ["AI.TABMAIL.VOICE.FIXTURE.DESKTOP"] })).result, { hidden: true });
  // The bound is checked before anything else, so an excluded app does not hide a bad request.
  assert.ok((await request("focusedFieldValue", { ...policy, excludedAppIDs: ["AI.TABMAIL.VOICE.FIXTURE.DESKTOP"], pid: target, maxLength: 0 })).error);
  assert.ok((await request("readScreen", { excludedAppIDs: [] })).error);
  assert.equal((await request("readScreen", { ...policy, excludedHosts: Array(1001).fill("synthetic.example") })).result?.bundleID, "ai.tabmail.voice.fixture.desktop");
  await command({ kind: "select", from: 10, to: 15 });
  read = await context();
  assert.equal(read.selectedText, "field");
  assert.equal(read.selectionRedacted, false);
  await command({ kind: "password" });
  read = await context();
  assert.equal(read.textBeforeCaret, "");
  assert.equal(read.selectedText, "");
  assert.ok(!JSON.stringify(read).includes("synthetic-password-must-not-be-read"));
  const passwordTarget = await fieldTarget();
  assert.equal(passwordTarget, target, "changing fields keeps the original app");
  assert.equal((await request("captureTarget")).result.window, helperTarget, "changing fields keeps the original window target");
  assert.deepEqual((await request("focusedFieldValue", { ...policy, pid: passwordTarget, maxLength: 20000 })).result, { value: null });
  await command({ kind: "entry", text: "password: syntheticvalue123" });
  read = await context();
  assert.equal(read.textBeforeCaret, "password: [redacted]");
  assert.ok(!JSON.stringify(read).includes("syntheticvalue123"));
  const redactedTarget = await fieldTarget();
  assert.equal((await request("focusedFieldValue", { ...policy, pid: redactedTarget, maxLength: 20000 })).result.value, "password: [redacted]");
  // An emoji is two UTF-16 units: "a😀" fits in 3, not in 2.
  await command({ kind: "entry", text: "a😀" });
  await context();
  const emojiTarget = await fieldTarget();
  assert.equal((await request("focusedFieldValue", { ...policy, pid: emojiTarget, maxLength: 3 })).result.value, "a😀");
  assert.deepEqual((await request("focusedFieldValue", { ...policy, pid: emojiTarget, maxLength: 2 })).result, { value: null });
  // The main helper reads neither the screen nor the field, and each reader nothing else.
  assert.equal((await send(helper, "readScreen", policy)).error?.message, "native request failed", "the main helper reads no screen");
  assert.equal((await send(helper, "focusedFieldValue", { ...policy, window: helperTarget, maxLength: 20000 })).error?.message, "native request failed", "the main helper reads no field");
  for (const method of ["caretAnchor", "insert", "focusedFieldValue", "captureTarget", "microphoneStart", "appInfo"])
    assert.equal((await send(reader, method, {})).error?.message, "native request failed", `the screen reader does no ${method}`);
  for (const method of ["caretAnchor", "insert", "readScreen", "captureTarget", "microphoneStart", "appInfo"])
    assert.equal((await send(fieldReader, method, {})).error?.message, "native request failed", `the field reader does no ${method}`);
  const exits = [once(helper.child, "exit"), once(reader.child, "exit"), once(fieldReader.child, "exit")];
  helper.child.stdin.end(); reader.child.stdin.end(); fieldReader.child.stdin.end();
  for (const exit of exits) assert.deepEqual(await exit, [0, null], "EOF ends every process");
  process.stdout.write("native Wayland focus, selection, password exclusion and redacted screen context passed" + "\n");
} finally {
  clearTimeout(timeout);
  helper.child.stdin.end(); reader.child.stdin.end(); fieldReader.child.stdin.end(); fixture.stdin.end();
  helper.child.kill(); reader.child.kill(); fieldReader.child.kill(); fixture.kill();
  helper.replies.close(); reader.replies.close(); fieldReader.replies.close(); fixtureOutput.close();
  await rm(directory, { recursive: true, force: true });
  if (fixture.exitCode && fixtureError) process.stderr.write("synthetic fixture failed\n");
}
