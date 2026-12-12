// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

// voice-microphone's wire on Windows and Linux, run against the built helper: it refuses malformed
// requests and goes on, ends itself with the restart code once its one capture is over (its session
// stopped, its start failed, a newer start came), and EOF ends it at once. Run directly:
// `node protocol.mjs <voice-microphone> [--capture] [--devices]`; `--devices` checks the input
// device list and a named device (a helper that lists its inputs); `--capture` requires a working default input
// (Linux's test gives it a synthetic one), which a machine without one can't give. A start that
// fails and a capture lost mid-session also end it (`microphoneFailedStart`, `microphoneLost`): the
// platform's test takes its input away, as only it can.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

/** The line a start logs for the input it opens, which names no device. */
const whichInput = /^debug microphone: the (picked input|system setting|picked input is not connected; the system setting)$/u;
/** A helper's log lines, less the input each start opened. */
const logged = (helper) => helper.stderr().split("\n").filter((line) => line && !whichInput.test(line));

/** The exit code voice-microphone ends itself with, as the shared core's header defines it. */
export const restartExitCode = Number(/VoiceMicrophoneRestartExitCode = (\d+)/.exec(readFileSync(new URL("../rust/include/voice_core.h", import.meta.url), "utf8"))?.[1]);

function start(executable, env) {
  const child = spawn(executable, [], { env: env ?? process.env, stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map();
  const chunks = [];
  let id = 0;
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    const message = JSON.parse(line);
    if (message.event) {
      assert.equal(message.event, "microphoneChunk", "the only event is a chunk");
      chunks.push(message);
      return;
    }
    assert.ok(pending.has(message.id), "every reply matches its request");
    pending.get(message.id)(message);
    pending.delete(message.id);
  });
  // `close` comes after the last stdout line, so every reply and chunk sent before the exit is read.
  const closed = once(child, "close");
  return {
    child, chunks, closed,
    stderr: () => stderr.replaceAll("\r\n", "\n"),
    request(method, params = {}) {
      const next = ++id;
      const reply = new Promise((resolve) => pending.set(next, resolve));
      child.stdin.write(`${JSON.stringify({ id: next, method, params })}\n`);
      return reply;
    },
    lines,
  };
}

/** Runs every check; returns the samples heard for the captured session (none without `capture`). */
/** `bluetooth`, when given, is what every listed device's Bluetooth flag must be (a test machine
 * with no Bluetooth input passes false). */
export async function microphoneProtocol(executable, { env, capture = false, devices = false, bluetooth } = {}) {
  assert.ok(Number.isInteger(restartExitCode) && restartExitCode > 0, "the core header names the restart code");
  const helpers = [];
  const timeout = setTimeout(() => {
    for (const helper of helpers) helper.child.kill();
    process.stderr.write("voice-microphone protocol timed out\n");
    process.exitCode = 1;
  }, 20_000);
  try {
    // Malformed requests are refused and the helper goes on; a stop of a session that never ran
    // changes nothing; EOF ends it with 0.
    const idle = start(executable, env);
    helpers.push(idle);
    idle.child.stdin.write("not JSON\n[]\n{\"method\":\"microphoneStart\"}\n");
    for (const params of [{}, { session: 0 }, { session: -1 }, { session: "1" }, { session: 1.5 }]) {
      assert.ok((await idle.request("microphoneStop", params)).error, `a stop needs a positive session: ${JSON.stringify(params)}`);
      assert.ok((await idle.request("microphoneStart", { ...params, sampleRate: 16000 })).error, `a start needs a positive session: ${JSON.stringify(params)}`);
    }
    for (const sampleRate of [undefined, 0, -1, 7999, 96001, "16000", 16000.5]) {
      assert.ok((await idle.request("microphoneStart", { session: 1, sampleRate })).error, `a start needs a recording rate: ${sampleRate}`);
    }
    assert.ok((await idle.request("readScreen")).error, "voice-microphone does nothing but the microphone");
    assert.ok((await idle.request("caretAnchor")).error, "voice-microphone does nothing but the microphone");
    let listed = [];
    if (devices) {
      // The list's shape; a device the core refuses is refused on a prepare and a start alike.
      const list = (await idle.request("microphoneList")).result;
      assert.ok(Array.isArray(list?.devices), "the list is an array of devices");
      for (const device of list.devices) {
        assert.deepEqual(Object.keys(device).sort(), ["bluetooth", "id", "name"], "a device is its ID, name and Bluetooth flag");
        assert.ok(typeof device.id === "string" && device.id.length > 0 && typeof device.name === "string" && typeof device.bluetooth === "boolean", "each field has its type");
      }
      if (capture) assert.ok(list.devices.length > 0, "a machine with an input lists it");
      if (bluetooth !== undefined) assert.ok(list.devices.every((device) => device.bluetooth === bluetooth), `every input here is ${bluetooth ? "" : "not "}Bluetooth`);
      listed = list.devices;
      for (const device of ["", 5, false, "x".repeat(1025)]) {
        assert.ok((await idle.request("microphonePrepare", { device })).error, `a prepare refuses the device ${JSON.stringify(device).slice(0, 12)}`);
        assert.ok((await idle.request("microphoneStart", { session: 1, sampleRate: 16000, device })).error, `a start refuses the device ${JSON.stringify(device).slice(0, 12)}`);
      }
      assert.ok((await idle.request("microphonePrepare", [])).error, "a prepare's parameters are an object");
    }
    assert.deepEqual((await idle.request("microphoneStop", { session: 5 })).result, {}, "a stop before its start is no error");
    // Session 5 was stopped before it started: its late start does not run, and the helper goes on.
    assert.deepEqual((await idle.request("microphoneStart", { session: 5, sampleRate: 16000 })).result, {}, "a start already stopped is skipped");
    idle.child.stdin.end();
    assert.deepEqual(await idle.closed, [0, null], "EOF ends an idle helper");
    assert.equal(idle.chunks.length, 0, "nothing is heard before a start");

    // One capture per process: the session's stop, or its failed start, ends it with the restart code.
    const once1 = start(executable, env);
    helpers.push(once1);
    const prepared = await once1.request("microphonePrepare");
    const started = await once1.request("microphoneStart", { session: 1, sampleRate: 16000 });
    if (capture) {
      preparedAs(prepared.result, bluetooth, "a working input is prepared");
      assert.deepEqual(started.result, {}, "a working input starts");
      for (const by = Date.now() + 3000; once1.chunks.length < 10 && Date.now() < by;) await new Promise((resolve) => setTimeout(resolve, 50));
      assert.ok(once1.chunks.length >= 10, "a running capture sends chunks");
      assert.deepEqual((await once1.request("microphoneStop", { session: 1 })).result, {}, "its stop is answered before it ends");
    } else if (started.error) {
      // No input on this machine: the failed start ends the process, after its reply.
    } else {
      assert.deepEqual((await once1.request("microphoneStop", { session: 1 })).result, {}, "its stop is answered before it ends");
    }
    assert.deepEqual(await once1.closed, [restartExitCode, null], "the capture over, the helper ends itself to be started afresh");
    const samples = [];
    for (const chunk of once1.chunks) {
      assert.equal(chunk.session, 1, "chunks name their session");
      const bytes = Buffer.from(chunk.samples, "base64");
      assert.equal(bytes.length % 4, 0, "chunks are 32-bit floats");
      for (let i = 0; i < bytes.length; i += 4) samples.push(bytes.readFloatLE(i));
    }
    assert.ok(samples.every(Number.isFinite), "every sample is a number");

    if (capture) {
      // A newer start before the running session's stop gets no second capture: it is refused, and
      // the process ends so the app's retry starts it in a fresh one.
      const twice = start(executable, env);
      helpers.push(twice);
      assert.deepEqual((await twice.request("microphoneStart", { session: 2, sampleRate: 16000 })).result, {});
      assert.ok((await twice.request("microphoneStart", { session: 3, sampleRate: 16000 })).error, "a second capture is refused");
      assert.deepEqual(await twice.closed, [restartExitCode, null], "a newer start ends the process");
      assert.ok(twice.chunks.every((chunk) => chunk.session === 2), "no chunk is sent for the refused session");
    }
    if (capture && devices) {
      // Every listed device is an input that opens by its ID; one that is not connected opens the
      // default input.
      const cases = [...listed.map((device) => [device.id, "the picked input"]), ["not-connected-device", "the picked input is not connected; the system setting"], [null, "the system setting"]];
      for (const [device, opened] of cases) {
        const named = start(executable, env);
        helpers.push(named);
        preparedAs((await named.request("microphonePrepare", { device })).result, bluetooth, `a prepare opens ${opened}`);
        assert.deepEqual((await named.request("microphoneStart", { session: 1, sampleRate: 16000, device })).result, {}, `a start opens ${opened}`);
        for (const by = Date.now() + 3000; named.chunks.length < 5 && Date.now() < by;) await new Promise((resolve) => setTimeout(resolve, 50));
        assert.ok(named.chunks.length >= 5, `${opened} is heard`);
        assert.deepEqual((await named.request("microphoneStop", { session: 1 })).result, {});
        assert.deepEqual(await named.closed, [restartExitCode, null]);
        assert.ok(named.stderr().split("\n").includes(`debug microphone: ${opened}`), `the start says it opened ${opened}`);
      }
    }
    for (const helper of helpers) {
      assert.ok(logged(helper).every((line) => /^debug microphone: (ending, to be started afresh|capture lost; ending)$/u.test(line)), "only fixed debug lines are logged");
    }
    return samples;
  } finally {
    clearTimeout(timeout);
    for (const helper of helpers) { helper.child.kill(); helper.lines.close(); }
  }
}

/** A prepare's answer: whether the input the next start opens is a Bluetooth one, which is
 * `bluetooth` when given. */
function preparedAs(result, bluetooth, what) {
  assert.deepEqual(Object.keys(result ?? {}), ["bluetooth"], `${what}: its answer says whether the input is Bluetooth`);
  assert.equal(typeof result.bluetooth, "boolean", what);
  if (bluetooth !== undefined) assert.equal(result.bluetooth, bluetooth, `${what}: ${bluetooth ? "a" : "no"} Bluetooth input`);
}

/** Runs `check` on a helper started with `env`, bounded, and kills the helper after. */
async function withHelper(executable, env, name, check) {
  const helper = start(executable, env);
  const timeout = setTimeout(() => {
    process.stderr.write(`voice-microphone ${name} timed out\n`);
    process.exitCode = 1;
    helper.child.kill();
  }, 20_000);
  try {
    return await check(helper);
  } finally {
    clearTimeout(timeout);
    helper.child.kill();
    helper.lines.close();
  }
}

/** The input devices a helper lists, through `microphoneList`. */
export async function microphoneList(executable, { env } = {}) {
  return withHelper(executable, env, "list", async (helper) => {
    const devices = (await helper.request("microphoneList")).result?.devices;
    assert.ok(Array.isArray(devices), "the list is an array of devices");
    return devices;
  });
}

/** One capture started naming `device`: which input the helper says it opened (`whichInput`'s
 * words) and the samples it heard, for a test that tells the inputs apart by what they play. */
export async function microphoneOpens(executable, { env, device }) {
  return withHelper(executable, env, "named start", async (helper) => {
    assert.deepEqual((await helper.request("microphoneStart", { session: 1, sampleRate: 16000, device })).result, {}, "a named start runs");
    for (const by = Date.now() + 3000; helper.chunks.length < 25 && Date.now() < by;) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(helper.chunks.length >= 25, "a running capture sends chunks");
    assert.deepEqual((await helper.request("microphoneStop", { session: 1 })).result, {});
    assert.deepEqual(await helper.closed, [restartExitCode, null]);
    const opened = helper.stderr().split("\n").filter((line) => whichInput.test(line));
    assert.equal(opened.length, 1, "the start says once which input it opened");
    const samples = [];
    for (const chunk of helper.chunks) {
      const bytes = Buffer.from(chunk.samples, "base64");
      for (let i = 0; i < bytes.length; i += 4) samples.push(bytes.readFloatLE(i));
    }
    return { opened: opened[0].replace("debug microphone: ", ""), samples };
  });
}

/** A prepare naming `device`: whether the helper says the input the next start opens is a
 * Bluetooth one. */
export async function microphonePrepares(executable, { env, device }) {
  return withHelper(executable, env, "prepare", async (helper) => {
    const { result } = await helper.request("microphonePrepare", { device });
    preparedAs(result, undefined, `a prepare naming ${device}`);
    return result.bluetooth;
  });
}

/** A start that fails (`env` gives the helper no working input) is answered with an error, and
 * the helper then ends itself with the restart code, having sent nothing. */
export async function microphoneFailedStart(executable, { env } = {}) {
  await withHelper(executable, env, "failed start", async (helper) => {
    assert.ok((await helper.request("microphoneStart", { session: 1, sampleRate: 16000 })).error, "a start with no working input fails");
    assert.deepEqual(await helper.closed, [restartExitCode, null], "a failed start ends the helper to be started afresh");
    assert.equal(helper.chunks.length, 0, "nothing is heard from a start that failed");
    assert.deepEqual(logged(helper), ["debug microphone: ending, to be started afresh"], "it says it ends, and nothing else");
  });
}

/** A capture lost mid-session (`cut` takes away the input `env` gives the helper) ends the helper
 * with the restart code with no stop sent, after the chunks heard before: the app's only sign of
 * the loss is that exit. */
export async function microphoneLost(executable, { env, cut }) {
  await withHelper(executable, env, "lost capture", async (helper) => {
    assert.deepEqual((await helper.request("microphoneStart", { session: 1, sampleRate: 16000 })).result, {}, "a working input starts");
    for (const by = Date.now() + 3000; helper.chunks.length < 5 && Date.now() < by;) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(helper.chunks.length >= 5, "a running capture sends chunks");
    await cut();
    assert.deepEqual(await helper.closed, [restartExitCode, null], "a lost capture ends the helper to be started afresh");
    assert.ok(helper.chunks.every((chunk) => chunk.session === 1), "every chunk is the running session's");
    assert.deepEqual(logged(helper), ["debug microphone: capture lost; ending"], "it says the capture was lost, and nothing else");
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  assert.ok(process.argv[2], "pass the voice-microphone executable");
  await microphoneProtocol(process.argv[2], { capture: process.argv.includes("--capture"), devices: process.argv.includes("--devices") });
  process.stdout.write("voice-microphone validation, one capture per process, restart exit and EOF checks passed\n");
}
