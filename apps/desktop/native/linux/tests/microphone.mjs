// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { microphoneFailedStart, microphoneList, microphoneLost, microphoneOpens, microphonePrepares, microphoneProtocol } from "../../shared/microphone/protocol.mjs";

// voice-microphone through the shared protocol checks, its input a dedicated silent sink's monitor
// playing a known tone, for this child only. The desktop's default output device is not changed; its
// default microphone is changed only for two prepares, to the test's own Bluetooth-bus input (a
// prepare for the System setting asks the sound server's default, which no variable of this child
// changes), and set back at once and in the cleanup. A picked input is an input made over that monitor (a monitor is
// not listed, nor opened when picked), told apart from the default input, a second, silent sink's
// monitor, by the tone it plays. A failed start is a sound server that isn't there; a lost
// capture is the helper's connection to the sound server cut mid-capture, through a relay this test
// owns, to a TCP listener it loads for the test and unloads after.

/** A port free on 127.0.0.1 now. */
async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const sink = `tabmail_test_${process.pid}`;
const silent = `tabmail_test_silent_${process.pid}`;
const input = `tabmail_test_input_${process.pid}`;
const headset = `tabmail_test_headset_${process.pid}`;
const dir = mkdtempSync(join(tmpdir(), "tabmail-audio-"));
let previousDefault;
let moduleID, silentModuleID, inputModuleID, headsetModuleID, tcpModuleID, player, relay;

/** A list asked of a helper with no sound server fails, and the helper goes on: it answers its next
 * request, and EOF ends it with 0 (a connect that fails at once both reports its failed state and
 * returns an error: the list must answer once, and live on). */
async function listFailsAndHelperGoesOn(executable, env) {
  const child = spawn(executable, [], { env, stdio: ["pipe", "pipe", "ignore"] });
  const closed = new Promise((resolve) => child.once("exit", (code, signal) => resolve([code, signal])));
  const replies = new Map();
  const lines = createInterface({ input: child.stdout });
  const answered = new Promise((resolve) => lines.on("line", (line) => {
    const message = JSON.parse(line);
    if (message.id !== undefined) replies.set(message.id, message);
    if (replies.has(1) && replies.has(2)) resolve();
  }));
  const timer = setTimeout(() => child.kill(), 10_000);
  try {
    child.stdin.write(`${JSON.stringify({ id: 1, method: "microphoneList" })}\n`);
    await new Promise((resolve) => setTimeout(resolve, 500));
    child.stdin.write(`${JSON.stringify({ id: 2, method: "microphoneStop", params: { session: 0 } })}\n`);
    await Promise.race([answered, closed]);
    assert.ok(replies.get(1)?.error && !replies.get(1)?.result, "a list with no sound server fails");
    assert.ok(replies.get(2)?.error, "the helper still answers after a failed list");
    child.stdin.end();
    assert.deepEqual(await closed, [0, null], "EOF ends it");
  } finally {
    clearTimeout(timer);
    child.kill();
    lines.close();
  }
}

/** Whether `samples` carry the test tone; silence cannot pass. */
function heardTone(samples) {
  let energy = 0, positive = 0, negative = 0;
  for (const value of samples) {
    energy += value * value;
    if (value > 0.05) positive++;
    if (value < -0.05) negative++;
  }
  return energy > 10 && positive > 100 && negative > 100;
}
const relayed = new Set();
try {
  moduleID = execFileSync("pactl", ["load-module", "module-null-sink", `sink_name=${sink}`, "rate=16000", "channels=1"], { encoding: "utf8" }).trim();
  assert.match(moduleID, /^\d+$/);
  silentModuleID = execFileSync("pactl", ["load-module", "module-null-sink", `sink_name=${silent}`, "rate=16000", "channels=1"], { encoding: "utf8" }).trim();
  assert.match(silentModuleID, /^\d+$/);
  inputModuleID = execFileSync("pactl", ["load-module", "module-remap-source", `master=${sink}.monitor`, `source_name=${input}`, "source_properties=device.description=TabMail-test-input"], { encoding: "utf8" }).trim();
  assert.match(inputModuleID, /^\d+$/);
  const tone = Buffer.alloc(16000 * 60 * 4);
  for (let i = 0; i < tone.length / 4; i++) tone.writeFloatLE(0.5 * Math.sin(2 * Math.PI * 440 * i / 16000), i * 4);
  const path = join(dir, "tone.raw");
  writeFileSync(path, tone);
  player = spawn("paplay", ["--raw", "--format=float32le", "--rate=16000", "--channels=1", `--device=${sink}`, path], { stdio: "ignore" });
  const samples = await microphoneProtocol(process.argv[2], { env: { ...process.env, PULSE_SOURCE: `${sink}.monitor` }, capture: true, devices: true, bluetooth: false });
  assert.ok(heardTone(samples), "the known tone reaches the samples; silence cannot pass");

  // The inputs listed: the one made here, by its description; no output's monitor.
  const devices = await microphoneList(process.argv[2]);
  assert.deepEqual(devices.filter((device) => device.id === input), [{ id: input, name: "TabMail-test-input", bluetooth: false }], "an input is listed by its name and description");
  assert.ok(devices.every((device) => !device.id.endsWith(".monitor")), "no output's monitor is listed");
  // An input on the Bluetooth bus is listed as Bluetooth; the others are not.
  headsetModuleID = execFileSync("pactl", ["load-module", "module-remap-source", `master=${sink}.monitor`, `source_name=${headset}`, "source_properties=\"device.description=TabMail-test-headset device.bus=bluetooth\""], { encoding: "utf8" }).trim();
  assert.match(headsetModuleID, /^\d+$/);
  const withHeadset = await microphoneList(process.argv[2]);
  assert.deepEqual(withHeadset.find((device) => device.id === headset), { id: headset, name: "TabMail-test-headset", bluetooth: true }, "an input on the Bluetooth bus is Bluetooth");
  assert.equal(withHeadset.find((device) => device.id === input)?.bluetooth, false, "an input on no Bluetooth bus is not");
  // A prepare says whether the input the next start opens is on the Bluetooth bus: the pick while
  // it is there, else the sound server's default input (whichever it is now; a monitor is none).
  assert.equal(await microphonePrepares(process.argv[2], { device: headset }), true, "a prepare for the Bluetooth input says so");
  assert.equal(await microphonePrepares(process.argv[2], { device: input }), false, "a prepare for another input says not");
  const defaultSource = execFileSync("pactl", ["get-default-source"], { encoding: "utf8" }).trim();
  const defaultBluetooth = withHeadset.find((device) => device.id === defaultSource)?.bluetooth ?? false;
  assert.equal(await microphonePrepares(process.argv[2], { device: "not-connected-device" }), defaultBluetooth, "a pick gone prepares the default input");
  assert.equal(await microphonePrepares(process.argv[2], { device: null }), defaultBluetooth, "the system setting prepares the default input");
  // The default on the Bluetooth bus: a pick gone and the System setting both say so.
  previousDefault = defaultSource;
  execFileSync("pactl", ["set-default-source", headset]);
  assert.equal(await microphonePrepares(process.argv[2], { device: "not-connected-device" }), true, "a pick gone prepares the default input, a Bluetooth one");
  assert.equal(await microphonePrepares(process.argv[2], { device: null }), true, "the system setting prepares the default input, a Bluetooth one");
  assert.equal(await microphonePrepares(process.argv[2], { device: input }), false, "a pick there prepares the pick, whatever the default");
  execFileSync("pactl", ["set-default-source", previousDefault]);
  previousDefault = undefined;
  execFileSync("pactl", ["unload-module", headsetModuleID]);
  headsetModuleID = undefined;
  // The default input silent: the picked input is heard, and a monitor picked by its ID or an input
  // that has gone opens the default.
  const silentDefault = { ...process.env, PULSE_SOURCE: `${silent}.monitor` };
  const picked = await microphoneOpens(process.argv[2], { env: silentDefault, device: input });
  assert.equal(picked.opened, "the picked input");
  assert.ok(heardTone(picked.samples), "the picked input is the one heard");
  for (const device of [`${sink}.monitor`, "not-connected-device"]) {
    const fallback = await microphoneOpens(process.argv[2], { env: silentDefault, device });
    assert.equal(fallback.opened, "the picked input is not connected; the system setting", device);
    assert.ok(!heardTone(fallback.samples), `${device} opens the silent default input`);
  }

  await microphoneFailedStart(process.argv[2], { env: { ...process.env, PULSE_SERVER: `unix:${join(dir, "no-server")}` } });
  await listFailsAndHelperGoesOn(process.argv[2], { ...process.env, PULSE_SERVER: `unix:${join(dir, "no-server")}` });

  const serverPort = await freePort();
  tcpModuleID = execFileSync("pactl", ["load-module", "module-native-protocol-tcp", `port=${serverPort}`, "listen=127.0.0.1", "auth-anonymous=1"], { encoding: "utf8" }).trim();
  assert.match(tcpModuleID, /^\d+$/);
  relay = createServer((client) => {
    const server = createConnection({ host: "127.0.0.1", port: serverPort });
    for (const socket of [client, server]) { relayed.add(socket); socket.on("error", () => {}); }
    client.pipe(server).pipe(client);
  }).listen(0, "127.0.0.1");
  await new Promise((resolve) => relay.once("listening", resolve));
  await microphoneLost(process.argv[2], {
    env: { ...process.env, PULSE_SERVER: `tcp:127.0.0.1:${relay.address().port}`, PULSE_SOURCE: `${sink}.monitor` },
    cut: async () => { relay.close(); for (const socket of relayed) socket.destroy(); },
  });
  process.stdout.write("native waveform, one capture per process, session ownership, the input list and picked input, failed list, failed start and lost capture passed\n");
} finally {
  if (previousDefault) execFileSync("pactl", ["set-default-source", previousDefault]);
  player?.kill();
  relay?.close();
  for (const socket of relayed) socket.destroy();
  if (tcpModuleID) execFileSync("pactl", ["unload-module", tcpModuleID]);
  if (headsetModuleID) execFileSync("pactl", ["unload-module", headsetModuleID]);
  if (inputModuleID) execFileSync("pactl", ["unload-module", inputModuleID]);
  if (silentModuleID) execFileSync("pactl", ["unload-module", silentModuleID]);
  if (moduleID) execFileSync("pactl", ["unload-module", moduleID]);
  rmSync(dir, { recursive: true, force: true });
}
