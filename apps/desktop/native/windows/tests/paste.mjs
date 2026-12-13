// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { isDeepStrictEqual } from "node:util";
const fixture = spawn(process.argv[3], [], { stdio: ["pipe", "pipe", "pipe"] });
const helper = spawn(process.argv[2], [], { stdio: ["pipe", "pipe", "pipe"] });
let id = 0, errors = "";
for (const child of [fixture, helper]) {
  child.stderr.on("data", (value) => { errors += value; });
  child.on("error", (error) => { throw error; });
  child.on("exit", (code) => { if (code !== null && code !== 0) throw new Error(`${child === fixture ? "Fixture" : "Helper"} exited ${code}; ${errors}`); });
}
const pending = new Map();
const helperLines = createInterface({ input: helper.stdout });
helperLines.on("line", (line) => {
  const reply = JSON.parse(line);
  const answer = pending.get(reply.id);
  assert.ok(answer, "each reply matches a request");
  pending.delete(reply.id); answer(reply);
});
const messages = [], readers = [];
const fixtureLines = createInterface({ input: fixture.stdout });
fixtureLines.on("line", (line) => {
  const reply = JSON.parse(line);
  if (readers.length) readers.shift()(reply); else messages.push(reply);
});
const next = () => messages.length ? Promise.resolve(messages.shift()) : new Promise((resolve) => readers.push(resolve));
const methods = new Map();
function request(method, params = {}) {
  const requestID = ++id;
  methods.set(requestID, method);
  const result = new Promise((resolve) => pending.set(requestID, resolve));
  helper.stdin.write(`${JSON.stringify({ id: requestID, method, params })}\n`);
  return { id: requestID, result };
}
async function command(value) {
  const deadline = Date.now() + 1000;
  fixtureCommand = value;
  while (true) {
    fixture.stdin.write(`${value}\n`);
    const reply = await next();
    assert.equal(reply.command ?? reply.mode, value);
    if (value !== "clipboard" || !reply.busy) return reply;
    assert.ok(Date.now() < deadline, "clipboard becomes readable within one second");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let fixtureCommand = "window";
// Say what never answered, or a hung run fails without a word.
const timeout = setTimeout(() => {
  const stages = errors.match(/debug paste stage: [a-z-]+ after \d+ms/gu) ?? [];
  process.stderr.write(`paste test timed out waiting for ${pending.size ? `helper ${[...pending.keys()].map((key) => `${methods.get(key)} #${key}`).join(", ")}` : "no helper reply"}${readers.length ? `, fixture ${fixtureCommand}` : ""}; last paste stages: ${stages.slice(-4).join(" / ")}\n`);
  helper.kill(); fixture.kill(); process.exitCode = 1;
}, 40_000);
try {
  const { window } = await next();
  const params = (extra = {}) => ({ window, text: "Synthetic inserted text", deadline: Date.now() + 2000, ...extra });
  const pastedClipboard = { command: "clipboard", text: "Synthetic inserted text", binary: "", excluded: true };
  const until = async (label, expected) => {
    const by = Date.now() + 4000;
    let value;
    while ((value = (await command("value")).text) !== expected) {
      assert.ok(Date.now() < by, `${label} (field holds ${JSON.stringify(value)})`);
      await pause(20);
    }
  };
  // Past the shared core's restore delay (500 ms) after the field reads the paste, with room for a
  // slow test machine.
  const restoreWait = 1500;
  const clipboardBecomes = async (label, expected) => {
    const by = Date.now() + 4000;
    let value;
    while (!isDeepStrictEqual(value = await command("clipboard"), expected)) {
      assert.ok(Date.now() < by, `${label} (clipboard holds ${JSON.stringify(value)})`);
      await pause(20);
    }
  };
  // Asks the helper to save the clipboard, as the app does while the user speaks, and waits for the
  // save it logs (`outcome`) to be done.
  const keeperLines = (outcome) => errors.split(`debug clipboard keeper: clipboard ${outcome} after `).length;
  const saved = async (outcome = "saved") => {
    const count = keeperLines(outcome);
    assert.deepEqual((await request("clipboardSave").result).result, {}, "the save is answered at once");
    const by = Date.now() + 4000;
    while (keeperLines(outcome) === count) {
      assert.ok(Date.now() < by, `the clipboard is ${outcome}`);
      await pause(20);
    }
  };
  await command("seed");
  const original = await command("clipboard");
  assert.deepEqual(original, {
    command: "clipboard", text: "Synthetic clipboard original",
    binary: "synthetic binary format", excluded: false,
  }, "seeded clipboard contains both formats before insertion");
  const pasted = await request("insert", params()).result;
  assert.equal(pasted.error, undefined, "native insertion succeeds");
  // The helper answers once the paste keys are sent; the field takes the paste when it handles them.
  await until("the text is pasted", "Before Synthetic inserted text after.");
  // With no save of the clipboard ahead, it is not put back: the text stays, kept out of history
  // and the cloud.
  assert.deepEqual(await command("clipboard"), pastedClipboard, "the text stays on the clipboard, marked private");
  // Saved ahead, the clipboard as it was, every format of it, goes back after the paste: the text is
  // on it as the keys are sent, and not after.
  await command("editable");
  await command("seed");
  await saved();
  assert.equal((await request("insert", params()).result).error, undefined, "a paste after a save succeeds");
  assert.deepEqual(await command("clipboard"), pastedClipboard, "the text is on the clipboard as the keys are sent");
  await until("the text is pasted after a save", "Before Synthetic inserted text after.");
  await clipboardBecomes("the clipboard as it was goes back after the paste", original);
  // A copy made after the paste, before the clipboard goes back, is kept.
  await command("editable");
  await saved();
  assert.equal((await request("insert", params()).result).error, undefined);
  await until("the text is pasted before a copy", "Before Synthetic inserted text after.");
  await command("copy");
  await pause(restoreWait);
  assert.equal((await command("clipboard")).text, "Synthetic newer copy", "a copy made after the paste is never overwritten");
  // A save older than a copy made before the paste is never put back over it: the text stays.
  await command("editable");
  await command("seed");
  await saved();
  await command("copy");
  assert.equal((await request("insert", params()).result).error, undefined);
  await until("the text is pasted after a newer copy", "Before Synthetic inserted text after.");
  await pause(restoreWait);
  assert.deepEqual(await command("clipboard"), pastedClipboard, "a save older than the clipboard is not put back");
  // A password manager's clipboard is not saved, and not put back, where its manager would no
  // longer clear it: the text stays.
  await command("editable");
  await command("conceal");
  await saved("not to be saved");
  assert.equal((await request("insert", params()).result).error, undefined);
  await until("the text is pasted over a concealed copy", "Before Synthetic inserted text after.");
  await pause(restoreWait);
  assert.deepEqual(await command("clipboard"), pastedClipboard, "a concealed clipboard is not put back");
  for (const mode of ["password"]) {
    await command(mode);
    await command("seed");
    assert.ok((await request("insert", params()).result).error, `${mode} insertion refused`);
    assert.equal((await command("value")).text, "Before selected after.");
    assert.deepEqual(await command("clipboard"), original, "refusal leaves the clipboard alone");
  }
  for (const mode of ["readOnly", "button"]) {
    await command(mode);
    await command("seed");
    assert.equal((await request("insert", params()).result).error, undefined,
      `${mode} receives a normal paste command without editable-field eligibility`);
    assert.equal((await command("value")).text, "Before selected after.", "non-editable target ignores paste");
    assert.deepEqual(await command("clipboard"), pastedClipboard, "an ignored paste still leaves the text on the clipboard");
  }
  await command("editable");
  await command("seed");
  for (const extra of [{ window: 0 }, { window: window + 1 }, { window: -1 }, { text: "" }, { text: "bad\0text" }]) {
    assert.ok((await request("insert", params(extra)).result).error, `invalid request refused: ${JSON.stringify(extra)}`);
  }
  // A deadline just past is refused every time, not only once the helper's clock next moves on.
  for (let attempt = 0; attempt < 20; attempt++) {
    assert.ok((await request("insert", params({ deadline: Date.now() - 1 })).result).error, `stale request refused (attempt ${attempt})`);
  }
  assert.equal((await command("value")).text, "Before selected after.");
  assert.deepEqual(await command("clipboard"), original);
  // Hold the clipboard so insertion cannot commit until cancellation has been received.
  await command("lock");
  const canceled = request("insert", params());
  helper.stdin.write(`${JSON.stringify({ method: "cancel", params: { id: canceled.id } })}\n`);
  await request("captureTarget").result; // stdin barrier after the cancellation, before unlocking.
  await command("unlock");
  assert.ok((await canceled.result).error, "cancel before mutation refused");
  assert.equal((await command("value")).text, "Before selected after.");
  assert.deepEqual(await command("clipboard"), original);
  // A request canceled while it still waits its turn is answered too: every request gets its reply.
  // The held clipboard keeps the one ahead of it running until both are canceled or refused.
  await command("lock");
  const ahead = request("insert", params());
  const queued = request("insert", params());
  helper.stdin.write(`${JSON.stringify({ method: "cancel", params: { id: queued.id } })}\n`);
  assert.ok((await ahead.result).error, "a clipboard held open past the wait is refused");
  assert.ok((await queued.result).error, "a request canceled while queued is refused");
  await command("unlock");
  assert.equal((await command("value")).text, "Before selected after.");
  assert.deepEqual(await command("clipboard"), original);
  // An app that hands its clipboard over late (a busy app, a VM's clipboard agent) never holds the
  // paste up: the helper never asks it for anything.
  await command("delayed");
  const late = await request("insert", params()).result;
  assert.equal(late.error, undefined, "a late clipboard owner does not block insertion");
  await until("late clipboard owner: the text is pasted", "Before Synthetic inserted text after.");
  assert.equal((await command("asked")).helper, false, "the paste never reads the clipboard");
  assert.deepEqual(await command("clipboard"), pastedClipboard);
  // Saved in the background, the late owner's clipboard is read while the user speaks, and goes back
  // after the paste.
  await command("editable");
  await command("delayed");
  await saved();
  assert.equal((await command("asked")).helper, true, "the save asked the late owner for its data");
  assert.equal((await request("insert", params()).result).error, undefined);
  await until("late clipboard owner saved: the text is pasted", "Before Synthetic inserted text after.");
  await clipboardBecomes("the late owner's clipboard goes back after the paste",
    { command: "clipboard", text: "Synthetic delayed clipboard", binary: "", excluded: false });
  // A clipboard another program holds open can't be written: nothing is sent.
  await command("editable");
  await command("seed");
  await command("lock");
  const held = await request("insert", params()).result;
  assert.ok(held.error, "a clipboard held open past the wait is refused");
  await command("unlock");
  assert.equal((await command("value")).text, "Before selected after.", "a refused paste sends nothing");
  assert.deepEqual(await command("clipboard"), original, "a held clipboard is never written");
  // A deadline that ends while the clipboard is held sends nothing, though it is then let go.
  await command("lock");
  const expired = request("insert", params({ deadline: Date.now() + 300 }));
  await pause(400);
  await command("unlock");
  assert.ok((await expired.result).error, "the clipboard wait does not authorize insertion after its deadline");
  assert.equal((await command("value")).text, "Before selected after.", "expired request never sends input");
  assert.deepEqual(await command("clipboard"), original, "expired request leaves the clipboard intact");
  assert.equal((await request("captureTarget").result).result.window, window, "helper remains available after a refused late insertion");
  // A captured target restores the original window even when another window of the same app
  // takes focus. The text goes to the original field, not the newer foreground window.
  await command("editable");
  const target = (await request("captureTarget").result).result;
  assert.equal(target.window, window);
  await command("second");
  const restored = await request("insert", { target, text: "Synthetic inserted text", deadline: Date.now() + 2000 }).result;
  assert.equal(restored.error, undefined, "the captured original window is restored for paste");
  await until("the target window receives its paste", "Before Synthetic inserted text after.");
  assert.equal((await request("captureTarget").result).result.window, window);
  const exits = [once(fixture, "exit"), once(helper, "exit")];
  fixture.stdin.end(); helper.stdin.end();
  for (const exit of exits) assert.deepEqual(await exit, [0, null]);
  assert.equal(pending.size, 0);
  assert.equal(errors.replaceAll("\r\n", "\n")
    .replace(/^debug paste stage: (focus-check|clipboard-open|final-focus-check|clipboard-write|send-input|complete) after \d+ms\n/gmu, "")
    .replace(/^debug accessibility request insert failed after \d+ms: (target focus unavailable or protected: (protected-field|foreground-changed)|invalid target|target window unavailable|shared core refused|paste is no longer current|clipboard busy)\n/gmu, "")
    .replace(/^debug clipboard keeper: (clipboard (saved|not to be saved|put back) after \d+ms|clipboard unchanged since it was saved|no save of the clipboard as it was; it won't be put back|clipboard changed since the paste; not put back|clipboard couldn't be put back|nothing saved to put back; the paste's text stays|the paste's text read after \d+ms|no app read the paste's text in \d+ms)\n/gmu, ""),
  "", "only categorical, timed insertion diagnostics are emitted");
  process.stdout.write("Windows insertion, clipboard save and put-back, cancellation, privacy and refusal checks passed\n");
} catch (error) {
  // The helpers' own lines say why a request failed: fixed phrases and timings, never text.
  process.stderr.write(`${errors.slice(-2000)}\n`);
  throw error;
} finally {
  clearTimeout(timeout); helper.kill(); fixture.kill(); helperLines.close(); fixtureLines.close();
}
