// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import * as config from "../../../src/core/config.js";
import { configureLog } from "../../../src/core/log.js";
import type { Rect } from "../../../src/core/ui/overlayGeometry.js";
import { deferred } from "../../support/stubs.js";
import { PasteTargetError } from "../../../src/core/dictation/targetWindow.js";
import { CancellationError } from "../../../src/core/util/timeout.js";
import { HelperError, HelperClient } from "../../../src/main/native/helperClient.js";
import { ScreenReader } from "../../../src/main/native/screenReader.js";
import { type NativeTargetWindow, TargetWindows } from "../../../src/main/native/targetWindow.js";

function setup(platform: NodeJS.Platform, caretOf?: (target: NativeTargetWindow) => Promise<Rect | null>) {
  const calls: { helper: string; method: string; params: unknown }[] = [];
  const native = { window: platform === "darwin" ? "00000000-0000-0000-0000-000000000001" : 42, pid: 123 };
  const replies = new Map<string, unknown>([["captureTarget", native], ["preparePaste", { transaction: 7 }]]);
  const failures = new Map<string, Error>();
  const helper = (name: string) => ({
    request: async (method: string, params: unknown) => {
      calls.push({ helper: name, method, params });
      if (failures.has(method)) throw failures.get(method);
      return await replies.get(method) ?? null;
    },
    restart: () => calls.push({ helper: name, method: "restart", params: undefined }),
  } as unknown as HelperClient);
  const main = helper("system");
  const reader = new ScreenReader(helper("reader"));
  return { targets: new TargetWindows(main, reader, platform, caretOf), native, calls, replies, failures, reader };
}

test.each(["darwin", "win32", "linux"] as const)("%s uses the same captured native identity for paste and correction learning", async (platform) => {
  const { targets, native, calls } = setup(platform);
  const handle = await targets.capture();
  expect(handle).not.toBeNull();
  expect(targets.native(handle)).toEqual(native);
  expect(targets.appOf(handle!)).toBe(native.pid);
  await targets.paste("Synthetic text", new AbortController().signal, handle!);
  expect(calls.find(call => call.method === (platform === "darwin" ? "pasteTarget" : "insert"))?.params).toMatchObject({ target: native });
  if (platform === "darwin") {
    expect(calls.map(call => [call.helper, call.method])).toEqual([
      ["reader", "captureTarget"], ["system", "preparePaste"], ["reader", "pasteTarget"], ["system", "finishPaste"],
    ]);
  }
});

test.each(["pasteTarget", "insert"])("a refused %s reports an unavailable target and finishes a prepared clipboard", async (method) => {
  const { targets, calls, failures } = setup(method === "insert" ? "win32" : "darwin");
  const handle = await targets.capture();
  failures.set(method, new HelperError("failed", method));
  await expect(targets.paste("Synthetic text", new AbortController().signal, handle!)).rejects.toBeInstanceOf(PasteTargetError);
  if (method === "pasteTarget") expect(calls.at(-1)).toMatchObject({ method: "finishPaste", params: { operation: handle } });
});

test("an unknown clipboard preparation outcome is finished without sending keys", async () => {
  const { targets, calls, failures } = setup("darwin");
  const handle = await targets.capture();
  failures.set("preparePaste", new HelperError("failed", "preparePaste"));
  await expect(targets.paste("Synthetic text", new AbortController().signal, handle!)).rejects.toBeInstanceOf(HelperError);
  expect(calls.map(call => call.method)).toEqual(["captureTarget", "preparePaste", "finishPaste"]);
});

test("a new key-down invalidates the old target, including when its capture fails", async () => {
  const { targets, replies } = setup("win32");
  const first = await targets.capture();
  replies.set("captureTarget", null);
  expect(await targets.capture()).toBeNull();
  expect(targets.native(first)).toBeNull();
  await expect(targets.paste("Synthetic text", new AbortController().signal, first!)).rejects.toBeInstanceOf(PasteTargetError);
});

test.each([null, {}, { window: 0, pid: 123 }, { window: 42, pid: 0 }])("an unreadable identity is not a target: %j", async (reply) => {
  const { targets, replies } = setup("linux");
  replies.set("captureTarget", reply);
  expect(await targets.capture()).toBeNull();
});

test("a canceled paste mutates no clipboard and posts no keys", async () => {
  const { targets, calls } = setup("darwin");
  const handle = await targets.capture();
  const cancel = new AbortController();
  cancel.abort();
  await expect(targets.paste("Synthetic text", cancel.signal, handle!)).rejects.toBeInstanceOf(CancellationError);
  expect(calls.map(call => call.method)).toEqual(["captureTarget"]);
});

test("a delayed old capture cannot replace the next dictation's window", async () => {
  const { targets, replies, native } = setup("win32");
  let settle!: (value: unknown) => void;
  replies.set("captureTarget", new Promise(resolve => { settle = resolve; }));
  const old = targets.capture();
  replies.set("captureTarget", { window: 84, pid: 456 });
  const current = await targets.capture();
  settle(native);
  expect(await old).toBeNull();
  expect(targets.native(current)).toEqual({ window: 84, pid: 456 });
});


test("a lost preparation acknowledgement still finishes its known operation before any keys", async () => {
  const main = new HelperClient({ name: "prepared-paste-fixture", executable: process.execPath,
    args: [join(__dirname, "../../support/preparedPasteHelper.mjs")] });
  main.start();
  const { reader, calls } = setup("darwin");
  const targets = new TargetWindows(main, reader, "darwin");
  try {
    const handle = await targets.capture();
    await expect(targets.paste("Synthetic dictated text", new AbortController().signal, handle!))
      .rejects.toMatchObject({ kind: "timeout", method: "preparePaste" });
    expect(await main.request("state")).toEqual({ clipboard: "Synthetic prior copy", prepares: 1, finishes: [handle] });
    expect(calls.map(call => call.method)).toEqual(["captureTarget"]);
  } finally { main.stop(); }
}, 10_000);

afterEach(() => { vi.useRealTimers(); });

const caret: Rect = { x: 400, y: 300, width: 1, height: 20 };

test("a hold is placing from its capture until the caret of the target it captured answers", async () => {
  const answer = deferred<Rect | null>();
  const caretOf = vi.fn(() => answer.promise);
  const { targets, native } = setup("darwin", caretOf);
  const placed = vi.fn();
  targets.onPlaced = placed;
  const capturing = targets.capture();
  expect(targets.isPlacing).toBe(true);
  await capturing;
  expect(caretOf).toHaveBeenCalledExactlyOnceWith(native);
  expect(targets.isPlacing).toBe(true);
  expect(targets.caret).toBeNull();
  answer.resolve(caret);
  await vi.waitFor(() => expect(placed).toHaveBeenCalledOnce());
  expect(targets.isPlacing).toBe(false);
  expect(targets.caret).toEqual(caret);
});

test.each([["no caret", () => Promise.resolve(null)], ["an error", () => Promise.reject(new HelperError("failed", "caretAnchor"))]] as const)("a caret lookup answering %s places the hold without a caret", async (_answer, caretOf) => {
  const { targets } = setup("win32", caretOf);
  const placed = vi.fn();
  targets.onPlaced = placed;
  await targets.capture();
  await vi.waitFor(() => expect(placed).toHaveBeenCalledOnce());
  expect(targets.isPlacing).toBe(false);
  expect(targets.caret).toBeNull();
});

test("past the placing timeout from the capture's start the hold is placed without a caret, and the late caret changes nothing", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const answer = deferred<Rect | null>();
  const target = deferred<NativeTargetWindow | null>();
  const { targets, replies, native } = setup("darwin", () => answer.promise);
  replies.set("captureTarget", target.promise);
  const placed = vi.fn();
  targets.onPlaced = placed;
  const capturing = targets.capture();
  vi.advanceTimersByTime(config.caretPlacingTimeout - 1);
  expect(targets.isPlacing).toBe(true);
  target.resolve(native);
  await capturing;
  vi.advanceTimersByTime(1);
  expect(placed).toHaveBeenCalledOnce();
  expect(targets.isPlacing).toBe(false);
  answer.resolve(caret);
  await Promise.resolve(); await Promise.resolve();
  expect(targets.caret).toBeNull();
  expect(placed).toHaveBeenCalledOnce();
});

test("a newer hold's capture supersedes the older: the older caret never becomes the newer hold's place", async () => {
  const old = deferred<Rect | null>();
  const fresh: Rect = { x: 800, y: 200, width: 1, height: 20 };
  const caretOf = vi.fn().mockImplementationOnce(() => old.promise).mockResolvedValue(fresh);
  const { targets } = setup("win32", caretOf);
  const placed = vi.fn();
  targets.onPlaced = placed;
  await targets.capture();
  await targets.capture();
  await vi.waitFor(() => expect(targets.caret).toEqual(fresh));
  old.resolve(caret);
  await Promise.resolve(); await Promise.resolve();
  expect(targets.caret).toEqual(fresh);
  expect(placed).toHaveBeenCalledOnce();
});

/** The older hold's answers come while the newer hold is still being placed: none of them places it.
 * Its caret, its capture finding no target, and its capture failing all leave the newer hold placing,
 * with no place and no word, until the newer hold's own caret answers. */
test("an older hold's late answers never place the newer hold still being placed", async () => {
  const older = deferred<Rect | null>();
  const fresh: Rect = { x: 800, y: 200, width: 1, height: 20 };
  const caretOf = vi.fn().mockImplementationOnce(() => older.promise).mockImplementationOnce(() => deferred<Rect | null>().promise);
  const { targets, replies } = setup("win32", caretOf);
  const placed = vi.fn();
  targets.onPlaced = placed;
  const stillPlacing = () => {
    expect(targets.isPlacing).toBe(true);
    expect(targets.caret).toBeNull();
    expect(placed).not.toHaveBeenCalled();
  };

  await targets.capture();
  await targets.capture();
  older.resolve(caret);
  await Promise.resolve(); await Promise.resolve();
  stillPlacing();

  // An older capture still waiting for its target, superseded by a newer one: its answer, none or a
  // failure, does not place the newest.
  const slowTarget = deferred<unknown>();
  replies.set("captureTarget", slowTarget.promise);
  const noTarget = targets.capture();
  replies.set("captureTarget", deferred<unknown>().promise);
  void targets.capture();
  slowTarget.resolve(null);
  expect(await noTarget).toBeNull();
  stillPlacing();

  let fail: (error: Error) => void = () => undefined;
  replies.set("captureTarget", new Promise((_resolve, reject) => { fail = reject; }));
  const failed = targets.capture();
  const newest = deferred<unknown>();
  replies.set("captureTarget", newest.promise);
  const last = targets.capture();
  fail(new Error("synthetic"));
  await expect(failed).rejects.toThrow("synthetic");
  stillPlacing();

  const newestCaret = deferred<Rect | null>();
  caretOf.mockImplementationOnce(() => newestCaret.promise);
  newest.resolve({ window: 42, pid: 123 });
  await last;
  stillPlacing();
  newestCaret.resolve(fresh);
  await vi.waitFor(() => expect(placed).toHaveBeenCalledOnce());
  expect(targets.caret).toEqual(fresh);
});

/** The last hold's caret is never the next hold's: hidden while the next hold is placing, and gone
 * once it is placed with no caret or no target, in whatever app it was. */
test("a hold placed without a caret never keeps the last hold's", async () => {
  const pending = deferred<Rect | null>();
  const caretOf = vi.fn().mockResolvedValueOnce(caret).mockImplementationOnce(() => pending.promise);
  const { targets, replies } = setup("win32", caretOf);
  await targets.capture();
  await vi.waitFor(() => expect(targets.caret).toEqual(caret));

  await targets.capture();
  expect(targets.isPlacing).toBe(true);
  expect(targets.caret).toBeNull();
  pending.resolve(null);
  await vi.waitFor(() => expect(targets.isPlacing).toBe(false));
  expect(targets.caret).toBeNull();

  caretOf.mockResolvedValueOnce(caret);
  await targets.capture();
  await vi.waitFor(() => expect(targets.caret).toEqual(caret));
  replies.set("captureTarget", null);
  expect(await targets.capture()).toBeNull();
  expect(targets.isPlacing).toBe(false);
  expect(targets.caret).toBeNull();
});

test("a capture that finds no target places the hold at once, asking no caret", async () => {
  const caretOf = vi.fn(async () => caret);
  const { targets, replies } = setup("linux", caretOf);
  replies.set("captureTarget", null);
  const placed = vi.fn();
  targets.onPlaced = placed;
  expect(await targets.capture()).toBeNull();
  expect(placed).toHaveBeenCalledOnce();
  expect(targets.isPlacing).toBe(false);
  expect(targets.caret).toBeNull();
  expect(caretOf).not.toHaveBeenCalled();
});

test("a failed capture places the hold at once and still fails", async () => {
  const caretOf = vi.fn(async () => caret);
  const { targets, failures } = setup("darwin", caretOf);
  failures.set("captureTarget", new HelperError("exited", "captureTarget"));
  const placed = vi.fn();
  targets.onPlaced = placed;
  await expect(targets.capture()).rejects.toBeInstanceOf(HelperError);
  expect(placed).toHaveBeenCalledOnce();
  expect(targets.isPlacing).toBe(false);
  expect(caretOf).not.toHaveBeenCalled();
});

test("the debug log says what placed the hold and how long after key-down, and a caret that came too late", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const lines: string[] = [];
  configureLog({ isDebugBuild: true, sinks: { file: (_level, text) => lines.push(text), error: () => {} } });
  try {
    const late = deferred<Rect | null>();
    const caretOf = vi.fn().mockResolvedValueOnce(caret).mockImplementationOnce(() => late.promise);
    const { targets } = setup("darwin", caretOf);
    await targets.capture();
    await Promise.resolve(); await Promise.resolve();
    await targets.capture();
    vi.advanceTimersByTime(config.caretPlacingTimeout);
    late.resolve(null);
    await Promise.resolve(); await Promise.resolve();
  } finally {
    configureLog({ isDebugBuild: false, sinks: { error: () => {} } });
  }
  expect(lines.filter((line) => line.startsWith("TargetWindows"))).toEqual([
    expect.stringMatching(/^TargetWindows: placed with a caret \d+ms after key-down$/),
    expect.stringMatching(/^TargetWindows: placed with no answer in time \d+ms after key-down$/),
    "TargetWindows: the caret answered no caret after its hold was placed or superseded",
  ]);
});
