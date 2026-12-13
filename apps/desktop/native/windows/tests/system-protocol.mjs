// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { mkdtempSync, copyFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const temporary = mkdtempSync(join(tmpdir(), "voice-app-info-"));
const picked = join(temporary, "Synthetic 앱.EXE");
copyFileSync(process.argv[2], picked);
const invalidApp = join(temporary, "invalid.exe");
writeFileSync(invalidApp, "synthetic non-executable");
const pending = new Map();
let id = 0;
function start(executable) {
  const started = { child: spawn(executable, [], { stdio: ["pipe", "pipe", "pipe"] }), stderr: "" };
  started.child.stderr.on("data", (chunk) => { started.stderr += chunk; });
  started.child.on("error", (error) => { throw error; });
  started.lines = createInterface({ input: started.child.stdout });
  started.lines.on("line", (line) => {
    const message = JSON.parse(line);
    if (typeof message.event === "string") return;
    const completion = pending.get(message.id);
    assert.ok(completion, "every reply matches its request");
    pending.delete(message.id);
    completion(message);
  });
  return started;
}
const helper = start(process.argv[2]);
const child = helper.child;
// The screen is read by voice-screen-reader.exe and the focused field by voice-field-reader.exe,
// programs of their own beside the helper.
const reader = start(join(dirname(process.argv[2]), "voice-screen-reader.exe"));
const fieldReader = start(join(dirname(process.argv[2]), "voice-field-reader.exe"));
function request(method, params = {}) {
  id += 1;
  const requestID = id;
  return new Promise((resolve) => {
    pending.set(requestID, resolve);
    (method === "readScreen" || method === "readScreenStop" ? reader : method === "focusedFieldValue" ? fieldReader : helper).child.stdin.write(`${JSON.stringify({ id: requestID, method, params })}\n`);
  });
}
const timeout = setTimeout(() => {
  child.kill(); reader.child.kill(); fieldReader.child.kill();
  process.stderr.write("system protocol timed out\n");
  process.exitCode = 1;
}, 10_000);
try {
  child.stdin.write("not JSON\n[]\n{\"method\":\"configure\"}\n");
  fieldReader.child.stdin.write("not JSON\n[]\n{\"method\":\"focusedFieldValue\"}\n");
  assert.deepEqual((await request("appInfo", { path: picked })).result,
    { bundleIdentifier: "Synthetic 앱.EXE", name: "Synthetic 앱", path: picked }, "picked executable gets the same file identity used by screen exclusions");
  for (const path of [invalidApp, temporary, join(temporary, "missing.exe")]) {
    assert.equal((await request("appInfo", { path })).result, null, "non-app selection is refused without running it");
  }
  assert.ok((await request("appInfo", { path: 42 })).error);
  assert.deepEqual((await request("redactText", { text: "token=syntheticPrivate123" })).result, { text: "token=[redacted]" });
  assert.deepEqual((await request("redactText", { text: "" })).result, { text: "" });
  for (const [before, text, after, expected] of [
    ["token=", "syntheticPrivate123. Public.", "", "[redacted] Public."],
    ["", "Public. token=synthetic", "Private123 later.", "Public. token=[redacted]"],
    ["Earlier.", "会議は金曜日です。", "次のページ", "会議は金曜日です。"],
  ]) assert.deepEqual((await request("redactText", { before, text, after })).result, { text: expected });
  for (const params of [{}, { text: null }, { text: "😀".repeat(32769) }, { text: "Public.", before: null }]) {
    assert.ok((await request("redactText", params)).error, "invalid explicit text redaction refuses");
  }
  // The screen terms' test (ADR-DESK-038, amended 2026-11-05): the shared core's answer from the app's
  // word list; the rule's own cases run in the core.
  const lists = fileURLToPath(new URL("../../shared/dictionary", import.meta.url));
  assert.deepEqual((await request("wordFrequencies", { folder: lists, words: ["Today", "Xyvora", "สวัสดี"] })).result, { zipf: [57, 0, null] });
  assert.ok((await request("wordFrequencies", { folder: lists, words: [1] })).error);
  assert.ok((await request("wordFrequencies", { folder: "dictionary", words: ["Today"] })).error);
  assert.ok((await request("wordFrequencies", { folder: join(lists, "missing"), words: ["Today"] })).error);
  const front = (await request("captureTarget")).result;
  assert.ok(front === null || (Number.isSafeInteger(front.window) && front.window > 0 && Number.isSafeInteger(front.pid) && front.pid > 0));
  assert.ok((await request("frontmostApp")).error, "the window in front is named only by a capture");
  assert.deepEqual((await request("caretAnchor", { window: 0 })).result, null);
  assert.ok((await request("caretAnchor", { window: "not a window" })).error);
  assert.ok((await request("caretAnchor", {})).error, "a caret asked for no window is refused, never whatever is in front");
  for (const policy of [{}, { excludedAppIDs: [] }, { excludedHosts: [] }, { excludedAppIDs: null, excludedHosts: [] }, { excludedAppIDs: "app.exe", excludedHosts: [] }, { excludedAppIDs: ["app.exe", 2], excludedHosts: [] }, { excludedAppIDs: [], excludedHosts: ["example.com", 2] }]) {
    assert.ok((await request("readScreen", policy)).error, "screen policy must be explicit and entirely valid");
    assert.ok((await request("focusedFieldValue", { window: 0, maxLength: 20_000, ...policy })).error, "field policy must be explicit and entirely valid");
  }
  // The app numbers its reads and can stop one (ADR-DESK-053): a stop answers null, a read numbered
  // after it is not cut short, and a read number the shared core refuses refuses the request.
  assert.deepEqual(await request("readScreenStop", { read: 5 }), { id, result: null });
  assert.equal((await request("readScreen", { excludedAppIDs: [], excludedHosts: [], read: 6 })).error, undefined);
  assert.equal((await request("readScreen", { excludedAppIDs: [], excludedHosts: [], read: 4 })).error, undefined, "a stopped read answers with what it read");
  for (const read of [0, -1, 1.5, "2", null]) {
    assert.ok((await request("readScreen", { excludedAppIDs: [], excludedHosts: [], read })).error, `read ${JSON.stringify(read)} is refused`);
    assert.ok((await request("readScreenStop", { read })).error, `a stop of read ${JSON.stringify(read)} is refused`);
  }
  assert.ok((await request("readScreenStop", {})).error, "a stop names its read");
  // A read takes the whole window only when asked with true (ADR-DESK-016, 2026-10-25).
  assert.equal((await request("readScreen", { excludedAppIDs: [], excludedHosts: [], wholeWindow: true })).error, undefined, "a read of the whole window is answered");
  for (const wholeWindow of ["yes", 1, null]) {
    assert.ok((await request("readScreen", { excludedAppIDs: [], excludedHosts: [], wholeWindow })).error, `whole window ${JSON.stringify(wholeWindow)} is refused`);
  }
  for (const window of [undefined, "not a window", -1, 1.5]) {
    assert.ok((await request("focusedFieldValue", { window, maxLength: 20_000, excludedAppIDs: [], excludedHosts: [] })).error, "a field read names its window");
  }
  const language = (await request("keyboardLanguage")).result;
  assert.ok(language.code === null || typeof language.code === "string");
  assert.equal(typeof (await request("fullUserName")).result.name, "string");
  // The microphone is voice-microphone.exe's, a process of its own.
  for (const [method, params] of [["microphonePrepare", {}], ["microphoneStart", { session: 1, sampleRate: 16000 }], ["microphoneStop", { session: 1 }]]) {
    assert.ok((await request(method, params)).error, `voice-windows does no ${method}`);
  }
  assert.ok((await request("unknown")).error);
  assert.ok((await request("insert", { text: "synthetic test" })).error, "unsupported paste fails closed");
  assert.equal(typeof (await request("fullUserName")).result.name, "string", "refusal leaves helper usable");
  const exits = [once(child, "exit"), once(reader.child, "exit"), once(fieldReader.child, "exit")];
  child.stdin.end(); reader.child.stdin.end(); fieldReader.child.stdin.end();
  for (const exit of exits) assert.deepEqual(await exit, [0, null], "EOF ends the helper");
  assert.equal(pending.size, 0);
  // A read asked to stop withholds what it had not looked at whole, and says so by its category. The valid
  // reads read whatever window is in front, so they may log any of the reader's fixed categories (a protected
  // subtree, an excluded page); none carries text. Every line is one of those, matched whole, or a refusal.
  const readerCategory = new RegExp("^debug (readScreen failed after \\d+ms: (invalid screen policy|shared core refused)"
    + "|accessible text: (metadata ownership unavailable|protected or incomplete subtree|no MSAA focus|focus identity changed"
    + "|protected or unavailable MSAA focus|protected or unavailable UIA metadata|an element changed during the read"
    + "|focus lost at depth \\d+|focused child unavailable at depth \\d+)"
    + "|aggregate text refused: (protected descendant|time budget|incomplete census)"
    + "|screen access: (excluded or unknown page not read|excluded app not read)"
    + "|caret line: the caret covered the line above; placed on its own"
    + "|caret start: (paragraphs or lines unavailable|paragraph \\d+, line \\d+"
    + "|(\\d+|no) block starts near the caret; the caret (ends a line|starts its text)))$", "u");
  assert.deepEqual(reader.stderr.replaceAll("\r\n", "\n").split("\n").filter((line) => line && !readerCategory.test(line)), [],
    "refused screen policies, a stopped read and reads of the window in front log only fixed debug reasons");
  assert.equal(fieldReader.stderr.replaceAll("\r\n", "\n").replace(/^debug focusedFieldValue failed after \d+ms: (invalid screen policy|shared core refused|invalid target)\n/gmu, ""), "",
    "refused field policies log only their fixed debug reason");
  assert.equal(helper.stderr.replaceAll("\r\n", "\n").replace(/^debug accessibility request (caretAnchor|insert) failed after \d+ms: invalid target\n/gmu, ""),
    "debug caret lookup: foreground-changed\ndebug caret lookup: provider-call-failed\ndebug caret lookup: provider-call-failed\n", "invalid caret requests log only fixed categories");
  process.stdout.write("system identity, refusal, malformed input, recovery and EOF checks passed\n");
} finally {
  clearTimeout(timeout);
  child.kill(); reader.child.kill(); fieldReader.child.kill();
  helper.lines.close(); reader.lines.close(); fieldReader.lines.close();
  rmSync(temporary, { recursive: true, force: true });
}
