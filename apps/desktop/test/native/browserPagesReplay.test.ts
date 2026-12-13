// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { cases, lines, type Case, type Page } from "../../native/shared/browser-pages/document.mjs";
import { fieldMaxLength, pages, RequestTimeoutError, timing } from "../../native/shared/browser-pages/driver.mjs";
import { recordingName, treeRecorder } from "../../native/shared/browser-pages/record.mjs";
import { checkCorpus, replayAll, type Recording, type ReplayHelpers } from "../../native/shared/browser-pages/replay.mjs";

const policy = { excludedAppIDs: [], excludedHosts: [] };
const browsers = ["firefox", "chrome"];
/** The process the replay helpers give the recorded app. */
const recordedPid = 4194305;
/** The window the replay main helper names for each recording: a token of its own, never 0. */
const recordedWindow = 1;

/** The caret's rectangle in the page: eight pixels a character, twenty a line. */
const rect = (line: number, offset: number) => ({ x: offset * 8, y: line * 20, height: 16 });
/** Chrome's pages recorded at twice the scale, so an anchor is judged in the page's own scale. */
const scaleOf = (browser: string) => (browser === "chrome" ? 2 : 1);

function recording(browser: string, page: Page, testCase: Case): Recording {
  const text = lines(page, testCase.size)[testCase.line] ?? "";
  return {
    browser, page, case: testCase,
    report: { selected: text.slice(testCase.from, testCase.to), caret: rect(testCase.line, testCase.to), start: rect(testCase.line, testCase.from), scale: scaleOf(browser), screen: { x: 0, y: 0, frameX: 0, frameY: 0 } },
    app: { id: `${browser}.desktop`, name: browser },
    nodes: [],
  };
}
const corpus = (names = browsers) => names.flatMap((browser) => pages.flatMap((page) => cases(page).map((testCase) => recording(browser, page, testCase))));
const files = (recordings: Recording[]): [string, string][] => recordings.map((each) => [`${each.browser}-${each.page}-${each.case.name}.json`, JSON.stringify(each)]);

/** Stand-in replay helpers over each recording: right reads, unless `answer` says otherwise for a
 * recording's request (`"browser page case method"`). Each page's anchors sit their own distance
 * from its carets, so only anchors of one page and size agree with each other. */
function stand(answer: (key: string, request: () => unknown) => unknown = (_key, right) => right(), ended: (key: string) => Promise<never> = () => new Promise<never>(() => undefined)) {
  const asked: { key: string; helper: string; method: string; params: unknown }[] = [];
  const stopped: string[] = [];
  const startHelpers = (each: Recording): ReplayHelpers => {
    const key = `${each.browser} ${each.page} ${each.case.name}`;
    const text = lines(each.page as Page, each.case.size as Case["size"]);
    const { line, from, to } = each.case;
    const scale = scaleOf(each.browser);
    const offset = { x: (each.page === "compose" ? 300 : 30) + (each.case.size === "long" ? 1000 : 0), y: 90 };
    const right: Record<string, () => unknown> = {
      captureTarget: () => ({ pid: recordedPid, window: recordedWindow, bus: ":1.recorded", path: "/org/a11y/atspi/accessible/recorded" }),
      readScreen: () => ({ bundleID: `${each.browser}.desktop`, appName: each.browser, textBeforeCaret: `${text.slice(0, line).join("\n")}\n${(text[line] ?? "").slice(0, from)}`,
        selectedText: (text[line] ?? "").slice(from, to), textAfterCaret: `${(text[line] ?? "").slice(to)}\n${text.slice(line + 1).join("\n")}` }),
      focusedFieldValue: () => ({ value: text.join("\n") }),
      caretAnchor: () => ({ x: offset.x + to * 8 * scale, y: offset.y + line * 20 * scale, height: 16 * scale }),
    };
    const helper = (name: string) => ({
      request: (method: string, params: object = {}) => {
        asked.push({ key, helper: name, method, params });
        const reply = answer(`${key} ${method}`, right[method] ?? (() => new Error(`${name} is not asked ${method}`)));
        return reply instanceof Promise ? reply : reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply);
      },
    });
    return { main: helper("main"), reader: helper("reader"), fieldReader: helper("field"), stop: () => { stopped.push(key); }, ended: ended(key) };
  };
  return { startHelpers, asked, stopped };
}

async function replay(options: { recordings?: Recording[]; answer?: Parameters<typeof stand>[0]; ended?: Parameters<typeof stand>[1] } = {}) {
  const { startHelpers, asked, stopped } = stand(options.answer, options.ended);
  const output: string[] = [];
  const waits: number[] = [];
  const status = await replayAll({ recordings: options.recordings ?? corpus(), startHelpers, write: (line) => { output.push(line); }, wait: (ms) => { waits.push(ms); return Promise.resolve(); } });
  return { status, output, asked, stopped, waits };
}

describe("the browser-page recordings", () => {
  test("are exactly every case of every page in each browser, given in that order", () => {
    const recordings = corpus();
    expect(checkCorpus(files([...recordings].reverse()), browsers)).toEqual(recordings);
  });

  test("a case missing, one not to replay, or a file holding another case fails before anything is replayed, naming each", () => {
    const recordings = corpus();
    const longCompose = recordings.filter(({ page, case: { size } }) => page === "compose" && size === "long");
    const kept = files(recordings.filter((each) => !longCompose.includes(each)));
    expect(() => checkCorpus(kept, browsers)).toThrow(/firefox-compose-long-empty-line\.json is missing.*firefox-compose-long-mid-line\.json is missing.*chrome-compose-long-empty-line\.json is missing.*chrome-compose-long-mid-line\.json is missing/);
    const edge = files(corpus(["edge"])).slice(0, 1);
    expect(() => checkCorpus([...files(recordings), ...edge], browsers)).toThrow(`${edge[0]?.[0]} is not a case to replay`);
    // A copy of one case under another case's name.
    const [first, second] = files(recordings) as [[string, string], [string, string]];
    expect(() => checkCorpus([first, [second[0], first[1]], ...files(recordings).slice(2)], browsers)).toThrow(`${second[0]} holds ${first[0]}`);
    expect(() => checkCorpus([], browsers)).toThrow(/is missing/);
  });

  test("a file that is no recording, one recorded for another version of its case, or one with no page scale fails", () => {
    const all = files(corpus());
    const [name] = all[0] as [string, string];
    const replaced = (text: string) => [[name, text] as [string, string], ...all.slice(1)];
    expect(() => checkCorpus(replaced("{"), browsers)).toThrow(`${name} is not a recording`);
    expect(() => checkCorpus(replaced(JSON.stringify({ browser: "firefox", page: "codemirror" })), browsers)).toThrow(`${name} is not a recording`);
    const [one] = corpus();
    expect(() => checkCorpus(replaced(JSON.stringify({ ...one, case: { ...one?.case, line: (one?.case.line ?? 0) + 1 } })), browsers)).toThrow(`${name} was recorded for another version of its case`);
    expect(() => checkCorpus(replaced(JSON.stringify({ ...one, report: { ...(one?.report as object), scale: undefined } })), browsers)).toThrow(`${name} has no page scale`);
  });
});

describe("replaying the browser pages", () => {
  test("asks each recording's helpers as the driver asks, once the window in front is named, and passes when every read is right", async () => {
    const recordings = corpus();
    const { status, output, asked, stopped } = await replay();
    expect(status).toBe(0);
    const reads = recordings.length * 3;
    expect(output.at(-1)).toBe(`${reads} of ${reads} replayed reads as expected\n`);
    expect(output.filter((line) => line.startsWith("PASS "))).toHaveLength(reads);
    for (const each of recordings) {
      const key = `${each.browser} ${each.page} ${each.case.name}`;
      expect(asked.filter((request) => request.key === key).map(({ helper, method, params }) => [helper, method, params])).toEqual([
        ["main", "captureTarget", {}],
        ["reader", "readScreen", { ...policy, read: 1 }],
        ["field", "focusedFieldValue", { ...policy, pid: recordedPid, maxLength: fieldMaxLength }],
        ["main", "caretAnchor", { window: recordedWindow }],
      ]);
    }
    // Every recording's helpers stopped, each once.
    expect(stopped).toEqual(recordings.map((each) => `${each.browser} ${each.page} ${each.case.name}`));
  });

  test("a page's carets are judged against each other alone, in the page's scale: one anchor off fails that caret alone", async () => {
    const { status, output } = await replay({ answer: (key, right) => {
      const reply = right();
      return key === "chrome compose long-mid-line caretAnchor" ? { ...(reply as object), x: (reply as { x: number }).x + 10 } : reply;
    } });
    expect(status).toBe(1);
    expect(output.filter((line) => line.startsWith("FAIL "))).toEqual(["FAIL chrome compose long-mid-line caretAnchor: anchor 10,0 off from where long-empty-line's places the page\n"]);
  });

  test("a read that is wrong fails the run; a read its helper refuses is judged as the live run judges it", async () => {
    const wrong = await replay({ answer: (key, right) => (key === "firefox codemirror line-end readScreen" ? new Error("no focused element") : right()) });
    expect(wrong.status).toBe(1);
    expect(wrong.output).toContain("FAIL firefox codemirror line-end readScreen: no screen read; no caret context\n");
    // The long compose field read is recorded as failing in some runs (#390): refused, it is that issue, not a failure.
    const known = await replay({ answer: (key, right) => (key === "firefox compose long-empty-line focusedFieldValue" ? new Error("field census exhausted") : right()) });
    expect(known.status).toBe(0);
    expect(known.output).toContain("KNOWN firefox compose long-empty-line focusedFieldValue: no field value\n");
  });

  test("a helper that ends, cannot start or does not answer in time is the replay's error, never a recorded issue, and its helpers are still stopped", async () => {
    const timedOut = await replay({ answer: (key, right) => (key === "firefox compose long-empty-line focusedFieldValue" ? new RequestTimeoutError("voice-field-reader focusedFieldValue timed out") : right()) });
    expect(timedOut.status).toBe(1);
    expect(timedOut.output).toContain("ERROR firefox compose long-empty-line: voice-field-reader focusedFieldValue timed out\n");
    expect(timedOut.output.some((line) => line.startsWith("KNOWN firefox compose long-empty-line"))).toBe(false);
    expect(timedOut.output.at(-1)).toBe(`${corpus().length * 3 - 3} of ${corpus().length * 3 - 3} replayed reads as expected; 1 recordings could not be replayed\n`);
    expect(timedOut.stopped).toContain("firefox compose long-empty-line");
    // A helper that ends while a read waits for it (a recording that cannot answer a call ends the
    // program: `recorded-provider-tests.cpp`), on a read listed as failing (#390): the read is never answered.
    const ended = await replay({
      answer: (key, right) => (key === "chrome compose long-mid-line focusedFieldValue" ? new Promise(() => undefined) : right()),
      ended: (key) => (key === "chrome compose long-mid-line" ? Promise.reject(new Error("voice-replay-field-reader ended (SIGABRT)")) : new Promise<never>(() => undefined)),
    });
    expect(ended.status).toBe(1);
    expect(ended.output).toContain("ERROR chrome compose long-mid-line: voice-replay-field-reader ended (SIGABRT)\n");
    expect(ended.output.some((line) => line.startsWith("KNOWN chrome compose long-mid-line"))).toBe(false);
    expect(ended.stopped).toContain("chrome compose long-mid-line");
  });

  test("waits for the main helper to name the window in front, a bounded number of times", async () => {
    const tries = new Map<string, number>();
    const late = await replay({ answer: (key, right) => {
      if (!key.endsWith(" captureTarget")) return right();
      tries.set(key, (tries.get(key) ?? 0) + 1);
      return (tries.get(key) ?? 0) <= 2 ? null : right();
    } });
    expect(late.status).toBe(0);
    expect(late.waits).toEqual(corpus().flatMap(() => [timing.retry, timing.retry]));
    const never = await replay({ answer: (key, right) => (key === "firefox codemirror selection captureTarget" ? null : right()) });
    expect(never.status).toBe(1);
    expect(never.output).toContain("ERROR firefox codemirror selection: the main helper never named the window in front\n");
    expect(never.asked.filter(({ key }) => key === "firefox codemirror selection").map(({ method }) => method)).toEqual(Array(timing.front).fill("captureTarget"));
  });
});

describe("browser-replay.mjs", () => {
  const program = join(__dirname, "../../native/linux/tests/browser-replay.mjs");
  function run(recordings: string, programs: string, temp: string) {
    const child = spawn(process.execPath, [program, programs, recordings], { env: { ...process.env, TMPDIR: temp }, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let errors = "";
    child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { errors += chunk.toString(); });
    return new Promise<{ status: number | null; output: string; errors: string }>((resolve) => child.on("exit", (status) => resolve({ status, output, errors })));
  }

  test("an incomplete set of recordings fails before any helper starts or any scratch is made", async () => {
    const root = mkdtempSync(join(tmpdir(), "voice-replay-cli-"));
    try {
      const [recordings, temp] = [join(root, "recorded"), join(root, "tmp")];
      for (const dir of [recordings, temp]) mkdirSync(dir);
      for (const [name, text] of files(corpus()).slice(1)) writeFileSync(join(recordings, name), text);
      const { status, output, errors } = await run(recordings, join(root, "no-programs"), temp);
      expect(status).not.toBe(0);
      expect(output).toBe("");
      expect(errors).toContain("firefox-codemirror-empty-line.json is missing");
      expect(readdirSync(temp)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("helpers that cannot start are the replay's errors: every recording fails, and the scratch is removed", async () => {
    const root = mkdtempSync(join(tmpdir(), "voice-replay-cli-"));
    try {
      const [recordings, temp] = [join(root, "recorded"), join(root, "tmp")];
      for (const dir of [recordings, temp]) mkdirSync(dir);
      for (const [name, text] of files(corpus())) writeFileSync(join(recordings, name), text);
      const { status, output } = await run(recordings, join(root, "no-programs"), temp);
      expect(status).toBe(1);
      expect(output.split("\n").filter((line) => line.startsWith("ERROR "))).toHaveLength(corpus().length);
      expect(output).toMatch(/ERROR firefox codemirror empty-line: voice-replay-\S+ could not start: ENOENT/);
      expect(output).not.toMatch(/^(PASS|FAIL|KNOWN|FIXED) /m);
      expect(readdirSync(temp)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    // Three programs a recording, each failing to start: about 12 s on the Mac.
  }, 120_000);
});

describe("recording a case's window", () => {
  const target = { window: 7, pid: 42, bus: ":1.7", path: "/org/a11y/atspi/accessible/9" };
  const url = "http://127.0.0.1:4242/compose.html?size=long";
  const [testCase] = cases("compose").filter((each) => each.size === "long") as [Case];
  const report = { selected: "", caret: rect(testCase.line, 0), start: rect(testCase.line, 0), scale: 2, screen: { x: 0, y: 0, frameX: 0, frameY: 0 } };
  const screen = { bundleID: "firefox.desktop", appName: "Firefox" };

  /** A stand-in recorder doing what `script` says (it gets its arguments as `args`), and a folder to write to. */
  function recorder(script: string) {
    const root = mkdtempSync(join(tmpdir(), "voice-record-"));
    const [folder, module, program] = [join(root, "recorded"), join(root, "recorder.mjs"), join(root, "voice-record-tree")];
    mkdirSync(folder);
    writeFileSync(module, `import { writeFileSync } from "node:fs";\nconst args = process.argv.slice(2);\nwriteFileSync(${JSON.stringify(join(root, "ran"))}, JSON.stringify(args));\n${script}`);
    writeFileSync(program, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(module)} "$@"\n`);
    chmodSync(program, 0o755);
    return { root, folder, program, ran: () => (existsSync(join(root, "ran")) ? JSON.parse(readFileSync(join(root, "ran"), "utf8")) as string[] : null) };
  }
  const record = (program: string, folder: string, options: { deadline?: number; target?: unknown } = {}) =>
    treeRecorder({ program, folder, deadline: options.deadline ?? timing.record })({ browser: "firefox", page: "compose", testCase, report, screen, target: "target" in options ? options.target : target, url });

  test.skipIf(process.platform === "win32")("writes the window the helpers read, for the page's address, with the case, the page's report and the app the screen read named", () => {
    const { root, folder, program, ran } = recorder(`process.stdout.write(JSON.stringify({ nodes: [{ role: 75 }, { role: 95 }] }) + "\\n");`);
    try {
      record(program, folder);
      expect(ran()).toEqual(["--bus", target.bus, "--path", target.path, "--url", url]);
      const name = recordingName({ browser: "firefox", page: "compose", case: testCase });
      expect(readdirSync(folder)).toEqual([name]);
      expect(JSON.parse(readFileSync(join(folder, name), "utf8"))).toEqual({ browser: "firefox", page: "compose", case: testCase, report, app: { id: "firefox.desktop", name: "Firefox" }, nodes: [{ role: 75 }, { role: 95 }] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === "win32")("a recorder that refuses, is ended, runs out of time or gives no recording fails the case, and nothing is written", () => {
    for (const [script, why, deadline] of [
      [`process.stderr.write("refused: the window shows another page\\n"); process.exit(3);`, "voice-record-tree failed (exit 3): refused: the window shows another page", undefined],
      [`process.kill(process.pid, "SIGTERM");`, "voice-record-tree was ended by SIGTERM", undefined],
      [`setInterval(() => undefined, 1000);`, "voice-record-tree failed: ETIMEDOUT", 500],
      [`process.stdout.write("not json\\n");`, "voice-record-tree gave no recording", undefined],
      [`process.stdout.write(JSON.stringify({ nodes: [] }) + "\\n");`, "voice-record-tree gave no recording", undefined],
      [`process.stdout.write(JSON.stringify({ found: "active" }) + "\\n");`, "voice-record-tree gave no recording", undefined],
    ] as const) {
      const { root, folder, program } = recorder(script);
      try {
        expect(() => record(program, folder, { deadline })).toThrow(why);
        expect(readdirSync(folder)).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  test.skipIf(process.platform === "win32")("no window named, or no recorder to run, fails the case without recording anything", () => {
    const { root, folder, program, ran } = recorder(`process.stdout.write(JSON.stringify({ nodes: [{ role: 75 }] }) + "\\n");`);
    try {
      for (const missing of [null, { ...target, bus: undefined }, { ...target, path: undefined }]) {
        expect(() => record(program, folder, { target: missing })).toThrow("voice-record-tree: the helpers named no window to record");
      }
      expect(ran()).toBeNull();
      expect(() => record(join(root, "no-recorder"), folder)).toThrow("voice-record-tree failed: ENOENT");
      expect(readdirSync(folder)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
