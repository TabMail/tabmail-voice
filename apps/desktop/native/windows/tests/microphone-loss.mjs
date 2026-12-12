// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { microphoneFailedStart, microphoneList, microphoneLost, microphoneProtocol } from "../../shared/microphone/protocol.mjs";

// voice-microphone.exe with a real capture: the shared protocol checks with `capture` (one capture
// per process, a newer start ending it), then its own ends that no stop asks for: a start that
// fails, and a capture lost mid-session. Windows Audio (`audiosrv`) is stopped to take the input
// away: before a start, which then fails, and during a capture, which is then lost; the sound card is
// disabled for a moment to check that an input that is not active leaves the list. Stopping a
// service needs an elevated terminal on a machine with a capture endpoint, so this is not a CTest
// test; run it in the test VM, never on a machine someone is using:
// `node microphone-loss.mjs <voice-microphone.exe>`. Windows Audio is started again however the run
// ends.
const executable = process.argv[2];
assert.ok(executable, "pass the voice-microphone executable");
// The test VM's sound card (HD Audio). Disabled, its endpoints are no longer active: Core Audio still
// knows them, as it knows a headset switched off. (Disabling an endpoint's own device node leaves
// Core Audio reporting it active, so that is no test of the list.)
const soundCards = (verb) => execFileSync("powershell.exe", ["-NoProfile", "-Command",
  `Get-PnpDevice -Class MEDIA | Where-Object { $_.InstanceId -like 'HDAUDIO*' } | ForEach-Object { ${verb}-PnpDevice -InstanceId $_.InstanceId -Confirm:$false -ErrorAction Stop }`], { stdio: "ignore" });
/** Lists until `holds` is true of the list, for up to 5 s; returns whether it came true. */
async function listedUntil(holds) {
  for (const by = Date.now() + 5000; Date.now() < by;) {
    if (holds(await microphoneList(executable))) return true;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}
const audio = (verb) => execFileSync("powershell.exe", ["-NoProfile", "-Command", `${verb}-Service audiosrv${verb === "Stop" ? " -Force" : ""}`], { stdio: "ignore" });
try {
  execFileSync("net.exe", ["session"], { stdio: "ignore" });
} catch {
  throw new Error("run from an elevated terminal: the test stops and starts Windows Audio");
}
try {
  // The test VM has no Bluetooth input, so none is labelled Bluetooth.
  const samples = await microphoneProtocol(executable, { capture: true, devices: true, bluetooth: false });
  assert.ok(samples.length > 0, "a running capture is heard");
  // Only active inputs are listed: with the sound card off, its input leaves the list, and comes back
  // when the card is on again.
  const [input] = await microphoneList(executable);
  soundCards("Disable");
  try {
    assert.ok(await listedUntil((devices) => !devices.some((device) => device.id === input.id)), "an input that is not active is not listed");
  } finally {
    soundCards("Enable");
  }
  assert.ok(await listedUntil((devices) => devices.some((device) => device.id === input.id)), "active again, the input is listed");
  audio("Stop");
  await microphoneFailedStart(executable);
  audio("Start");
  await microphoneLost(executable, { cut: async () => audio("Stop") });
  process.stdout.write("voice-microphone capture, failed start and lost capture passed\n");
} finally {
  audio("Start");
}
