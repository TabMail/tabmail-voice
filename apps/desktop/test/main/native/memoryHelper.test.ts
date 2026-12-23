// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { configureLog, errorName, observeContent, setDebugMode } from "../../../src/core/log.js";
import { MemoryPage } from "../../../src/core/memory/page.js";
import { MemoryError, memoryRow } from "../../../src/core/memory/store.js";
import { MemoryTools } from "../../../src/core/memory/tools.js";
import { MemoryHelper, type MemoryHelperOptions, memoryFolders } from "../../../src/main/native/memoryHelper.js";
import { chatLoop, roundOutput, testRecorder } from "../../support/stubs.js";

const fake = join(__dirname, "../../support/fakeMemoryHelper.mjs");
const day = 24 * 60 * 60 * 1_000;

/** Memory kept by the memory helper over its native messaging, here a stand-in helper
 * (`fakeMemoryHelper.mjs`) that keeps memory in a file in its database folder and records its starts,
 * arguments and `init` in a folder of the test's own. */
describe("MemoryHelper", () => {
  let directory: string;
  let record: string;
  let helper: MemoryHelper | null = null;
  const errors: string[] = [];

  function make(flags: string[] = [], options: Partial<MemoryHelperOptions> = {}): MemoryHelper {
    helper = new MemoryHelper({ executable: process.execPath, args: [fake, "--record-dir", record, ...flags], directory, ...options });
    return helper;
  }

  const lines = (name: string) => {
    const file = join(record, name);
    return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((line) => line !== "") : [];
  };
  const starts = () => lines("starts.log").length;
  const ends = () => lines("ends.log").length;
  const lastArgs = () => JSON.parse(readFileSync(join(record, "args.json"), "utf8")) as string[];
  const rowsOf = (memory: MemoryHelper) => memory.search({ query: "", from: "", to: "", limit: 100 });

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "voice-memory-test-"));
    record = mkdtempSync(join(tmpdir(), "voice-memory-record-"));
    errors.length = 0;
    configureLog({ isDebugBuild: false, sinks: { error: (text) => errors.push(text) } });
  });

  afterEach(async () => {
    helper?.stop();
    helper = null;
    configureLog({ isDebugBuild: false, sinks: { error: () => {} } });
    // Let a stopped helper exit before its folder goes.
    await new Promise((resolve) => setTimeout(resolve, 50));
    rmSync(directory, { recursive: true, force: true });
    rmSync(record, { recursive: true, force: true });
  });

  test("starts on first use, in memory's own folders, told where everything goes", async () => {
    const memory = make();
    expect(starts()).toBe(0);
    expect(await memory.stats()).toEqual({ docs: 0, usedBytes: 0 });
    const folders = memoryFolders(directory);
    expect(folders.databaseFile).toBe(join(directory, "database", "tabmail_fts", "memory.db"));
    // The helper makes the folders it is told.
    expect(existsSync(folders.database)).toBe(true);
    expect(JSON.parse(readFileSync(join(record, "init.json"), "utf8"))).toEqual({ profilePath: folders.database, modelDir: folders.models });
    expect(starts()).toBe(1);
  });

  test("prepare starts it ahead of a request, which then reuses it", async () => {
    const memory = make();
    memory.prepare();
    await vi.waitFor(() => expect(existsSync(join(record, "init.json"))).toBe(true));
    await memory.stats();
    expect(starts()).toBe(1);
  });

  test("keeps, searches, reads, counts, trims, removes and clears", async () => {
    const memory = make();
    const now = Date.now();
    const rows = [0, 1, 2].map((i) => memoryRow(`budget question ${i} café 日本語`, `answer ${i}`, now - (3 - i) * day, String(i)));
    await memory.index(rows, 1 << 30);
    const size = Buffer.byteLength(rows[0]?.content ?? "", "utf8");
    expect(await memory.stats()).toEqual({ docs: 3, usedBytes: size * 3 });

    const found = await memory.search({ query: "budget 日本語", from: "", to: "", limit: 2 });
    expect(found).toEqual([
      { memId: "turn:2", content: rows[2]?.content, snippet: null, dateMs: rows[2]?.dateMs },
      { memId: "turn:1", content: rows[1]?.content, snippet: null, dateMs: rows[1]?.dateMs },
    ]);
    expect(await memory.read(rows[1]?.dateMs ?? 0, day / 2)).toEqual([{ memId: "turn:1", content: rows[1]?.content, snippet: "", dateMs: rows[1]?.dateMs }]);

    expect(await memory.trim(size * 2)).toEqual({ removed: 1, withinLimit: true });
    expect(await memory.trim(1)).toEqual({ removed: 2, withinLimit: false });
    await memory.index(rows, 1 << 30);
    expect(await memory.remove(["turn:0", "turn:9"])).toBe(1);
    expect(starts()).toBe(1);
    await memory.clear();
    expect(await memory.stats()).toEqual({ docs: 0, usedBytes: 0 });
  });

  /** "What have we discussed" in the dates asked: the tool's empty query reaches the helper with the
   *  dates, which bound the listing (it ignores them only when none is given). */
  test.each<[string, (now: number) => Record<string, string>, string[]]>([
    ["a start", (now) => ({ from_date: new Date(now - 2.5 * day).toISOString() }), ["turn:3", "turn:2"]],
    ["an end", (now) => ({ to_date: new Date(now - 2.5 * day).toISOString() }), ["turn:1", "turn:0"]],
    ["a start and an end", (now) => ({ from_date: new Date(now - 3.5 * day).toISOString(), to_date: new Date(now - 1.5 * day).toISOString() }), ["turn:2", "turn:1"]],
    ["no dates", () => ({}), ["turn:3", "turn:2", "turn:1", "turn:0"]],
  ])("the memory search tool with no query lists only the exchanges in the dates asked: %s", async (_name, dates, expected) => {
    const memory = make();
    const now = Date.now();
    const rows = [0, 1, 2, 3].map((i) => memoryRow(`question ${i}`, `answer ${i}`, now - (4 - i) * day, String(i)));
    await memory.index(rows, 1 << 30);
    const recorder = testRecorder();
    const loop = chatLoop();
    const result = JSON.parse(roundOutput(await new MemoryTools(memory).run("memory_search", dates(now), recorder), recorder, loop)) as { results: string; totalItems: number };
    expect(result.totalItems).toBe(expected.length);
    // Read as the model's calls get them back: a timestamp that passes as a card number reaches the model hidden.
    const shown = [...loop.restoredReply(result.results).matchAll(/\[timestamp: (\d+)\]/g)].map((m) => Number(m[1]));
    expect(shown).toEqual(expected.map((memId) => rows.find((row) => row.memId === memId)?.dateMs));
    // The stored exchanges are all still there.
    expect((await rowsOf(memory)).map((hit) => hit.memId)).toEqual(["turn:3", "turn:2", "turn:1", "turn:0"]);
  });

  test("a reply longer than one pipe read arrives whole", async () => {
    const memory = make();
    const now = Date.now();
    const rows = Array.from({ length: 200 }, (_, i) => memoryRow(`long ${i}`, "x".repeat(2_000), now - i, String(i)));
    await memory.index(rows, 1 << 30);
    expect(await memory.search({ query: "long", from: "", to: "", limit: 200 })).toHaveLength(200);
  });

  test("the limit goes with every write, and the oldest rows go first", async () => {
    const memory = make();
    const now = Date.now();
    const rows = [0, 1, 2].map((i) => memoryRow(`r${i}`, "a", now - (3 - i) * day, String(i)));
    const size = Buffer.byteLength(rows[0]?.content ?? "", "utf8");
    await memory.index(rows, size * 2);
    expect((await memory.search({ query: "", from: "", to: "", limit: 10 })).map((hit) => hit.memId)).toEqual(["turn:2", "turn:1"]);
  });

  test("a helper's error rejects that request only, with its reason kept out of what is logged", async () => {
    const memory = make(["--error-on", "memoryRemoveBatch"]);
    const error = await memory.remove(["turn:1"]).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(MemoryError);
    expect(error).toMatchObject({ method: "memoryRemoveBatch", reason: "memoryRemoveBatch failed" });
    expect(errorName(error)).toBe("MemoryError(memoryRemoveBatch)");
    expect(await memory.stats()).toEqual({ docs: 0, usedBytes: 0 });
  });

  test("a search the helper refuses rejects with its reason, which no error log line carries", async () => {
    const memory = make();
    for (const query of ["re: invoice", "50%", "(invoice", "invoice AND"]) {
      const error = await memory.search({ query, from: "", to: "", limit: 5 }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(MemoryError);
      expect((error as MemoryError).reason).toContain(query);
      expect(errorName(error)).not.toContain(query);
    }
    expect(errors.filter((line) => /invoice|50%/.test(line))).toEqual([]);
  });

  test("a search asks for each exchange's preview only when given one, and whole otherwise (#247)", async () => {
    const memory = make();
    await memory.index([memoryRow("a long request", "a long reply", Date.now(), "preview")], 1 << 30);
    expect((await memory.search({ query: "", from: "", to: "", limit: 5, previewChars: 1 })).map((hit) => hit.content)).toEqual(["["]);
    expect((await memory.search({ query: "", from: "", to: "", limit: 5 })).map((hit) => hit.content)).toEqual(["[USER]: a long request\n\n[AGENT]: a long reply"]);
  });

  /** A row's entries (stored AI text) are kept by the helper beside it and come back with it on every read and search
   * (native-fts ADR-NF-029); a preview keeps only the entries whose id it still shows. Malformed entries read as none. */
  test("keeps a row's entries and returns them on every read and search", async () => {
    const memory = make();
    const now = Date.now();
    const values = [{ kind: "CODE", id: "a1b2c3d4e5", value: "482193" }];
    await memory.index([memoryRow("what was it?", "It is [CODE_a1b2c3d4e5].", now, "kept", values), memoryRow("hi", "hello", now - day, "plain")], 1 << 30);
    const [kept, plain] = await rowsOf(memory);
    expect(kept?.privacyValues).toEqual(values);
    expect(plain && "privacyValues" in plain).toBe(false);
    expect((await memory.search({ query: "what", from: "", to: "", limit: 5 }))[0]?.privacyValues).toEqual(values);
    expect((await memory.read(now, day / 2)).map((hit) => hit.privacyValues)).toEqual([values]);
    // A preview that cuts the id off keeps none of its entries.
    const cut = await memory.search({ query: "", from: "", to: "", limit: 5, previewChars: 10 });
    expect(cut.every((hit) => hit.privacyValues === undefined)).toBe(true);
  });

  test("reads a malformed entry list as none", async () => {
    const memory = make();
    const now = Date.now();
    const row = { ...memoryRow("q", "It is [CODE_a1b2c3d4e5].", now, "bad"), privacyValues: [{ kind: "CODE", id: "a1b2c3d4e5", value: "1" }, { kind: "CODE", id: "a1b2c3d4e5", value: "2" }] };
    await memory.index([row], 1 << 30);
    expect((await rowsOf(memory))[0]?.privacyValues).toBeUndefined();
  });

  /** `ids` goes on the wire only when there are some (native-fts ORs them into its keyword search, ADR-NF-030). */
  test("a search sends the ids it is given, and none when it has none", async () => {
    const memory = make();
    const asked = () => JSON.parse(readFileSync(join(record, "search.json"), "utf8")) as Record<string, unknown>;
    await memory.index([memoryRow("what was it?", "It is [CODE_a1b2c3d4e5].", Date.now(), "kept", [{ kind: "CODE", id: "a1b2c3d4e5", value: "482193" }])], 1 << 30);
    expect((await memory.search({ query: "482193", from: "", to: "", limit: 5, ids: ["a1b2c3d4e5"] })).map((hit) => hit.memId)).toEqual(["turn:kept"]);
    expect(asked().ids).toEqual(["a1b2c3d4e5"]);
    await memory.search({ query: "482193", from: "", to: "", limit: 5, ids: [] });
    expect("ids" in asked()).toBe(false);
    await memory.search({ query: "482193", from: "", to: "", limit: 5 });
    expect("ids" in asked()).toBe(false);
  });

  /** `marks` goes on the wire only when asked (native-fts marks matches with brackets without it). */
  test("a search asks for match marks only when given marks", async () => {
    const memory = make();
    const asked = () => JSON.parse(readFileSync(join(record, "search.json"), "utf8")) as Record<string, unknown>;
    await memory.search({ query: "a", from: "", to: "", limit: 5, marks: true });
    expect(asked().marks).toBe(true);
    await memory.search({ query: "a", from: "", to: "", limit: 5 });
    expect("marks" in asked()).toBe(false);
  });

  test("what the helper writes to stderr, which can name the query, reaches only the content log", async () => {
    const seen: string[] = [];
    const stop = observeContent((label, text) => seen.push(`${label}: ${text}`));
    try {
      const memory = make();
      await memory.search({ query: "dentist appointment", from: "", to: "", limit: 5 });
      await vi.waitFor(() => expect(seen.some((line) => line.startsWith("voice-memory: ") && line.includes("dentist appointment"))).toBe(true));
      expect(errors.filter((line) => line.includes("dentist"))).toEqual([]);
    } finally {
      stop();
    }
  });

  /** What memory was asked is never written down: a helper outlives the debug switch and the account
   * signed in, so a log it kept would go on after either changed. */
  test("writes no record of what memory was asked, with debug logging on, or turned off while it runs", async () => {
    setDebugMode(true);
    const memory = make();
    await memory.search({ query: "dentist appointment", from: "", to: "", limit: 5 });
    setDebugMode(false);
    await memory.search({ query: "bravo invoice", from: "", to: "", limit: 5 });
    expect(starts()).toBe(1);
    expect(lastArgs()).toEqual(expect.arrayContaining(["--log-level", "off"]));
    const written = readdirSync(directory, { recursive: true, encoding: "utf8" })
      .map((name) => join(directory, name))
      .filter((path) => statSync(path).isFile())
      .map((path) => readFileSync(path, "utf8"));
    expect(written.length).toBeGreaterThan(0);
    expect(written.filter((text) => text.includes("dentist") || text.includes("bravo"))).toEqual([]);
  });

  describe("Clear All", () => {
    const now = Date.now();
    const rows = [0, 1, 2].map((i) => memoryRow(`question ${i}`, `answer ${i}`, now - (3 - i) * day, String(i)));

    test("keeps memory across helper starts (the file it deletes is where memory is)", async () => {
      const memory = make([], { idleTimeout: 50 });
      await memory.index(rows, 1 << 30);
      await vi.waitFor(() => expect(ends()).toBe(1));
      expect(await rowsOf(memory)).toHaveLength(3);
      expect(starts()).toBe(2);
    });

    test("removes every row, though the helper's own clear would answer ok and keep them", async () => {
      const memory = make(["--clear-keeps-rows"]);
      await memory.index(rows, 1 << 30);
      await memory.clear();
      expect(existsSync(memoryFolders(directory).databaseFile)).toBe(false);
      expect(await memory.stats()).toEqual({ docs: 0, usedBytes: 0 });
      expect(await rowsOf(memory)).toEqual([]);
    });

    test("deletes memory only once the helper has exited, and ends one that doesn't", async () => {
      const memory = make(["--linger", "60000"], { exitTimeout: 200 });
      await memory.index(rows, 1 << 30);
      const pid = Number(lines("starts.log")[0]);
      await memory.clear();
      expect(() => process.kill(pid, 0)).toThrow();
      expect(errors).toEqual(["MemoryHelper: still running after its stdin closed; ending it"]);
      expect(await memory.stats()).toEqual({ docs: 0, usedBytes: 0 });
    });

    test("a request made while it runs waits, and what it keeps stays", async () => {
      const memory = make(["--linger", "200"]);
      await memory.index(rows, 1 << 30);
      const cleared = memory.clear();
      const kept = memory.index([memoryRow("after", "kept", now, "after")], 1 << 30);
      await Promise.all([cleared, kept]);
      expect((await rowsOf(memory)).map((hit) => hit.memId)).toEqual(["turn:after"]);
    });

    /** A Clear All cut short after the database file went, leaving its write-ahead log (which holds
     * the latest exchanges), is finished by the next one from Settings. */
    test("a Clear All cut short is finished by the next, from Settings", async () => {
      const memory = make([], { idleTimeout: 50 });
      const folders = memoryFolders(directory);
      const page = new MemoryPage(memory, () => existsSync(folders.databaseFile), { memorySizeLimit: 1 << 30, setMemorySizeLimit: () => true }, () => []);
      await memory.index(rows, 1 << 30);
      await vi.waitFor(() => expect(ends()).toBe(1));
      // What the cut-short clear left.
      rmSync(folders.databaseFile);
      writeFileSync(`${folders.databaseFile}-wal`, "the latest exchanges");
      await page.clear();
      expect(page.state.status).toBe("Memory cleared.");
      expect(existsSync(folders.databases)).toBe(false);
    });

    /** A search the helper is still answering when Clear All starts would answer with what is being
     * cleared: it fails instead. */
    test("a request under way when it starts fails rather than answer with what it clears", async () => {
      const memory = make(["--slow-on", "memorySearch", "300", "--linger", "1000"]);
      await memory.index(rows, 1 << 30);
      const search = memory.search({ query: "", from: "", to: "", limit: 5 });
      search.catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 50));
      await memory.clear();
      await expect(search).rejects.toMatchObject({ kind: "exited", method: "memorySearch" });
    });

    /** The embedding model is downloaded once; Clear All deletes only the database. */
    test("keeps the embedding model", async () => {
      const memory = make();
      const folders = memoryFolders(directory);
      await memory.index(rows, 1 << 30);
      mkdirSync(folders.models, { recursive: true });
      const model = join(folders.models, "model.onnx");
      writeFileSync(model, "the model");
      await memory.clear();
      expect(existsSync(folders.databases)).toBe(false);
      expect(readFileSync(model, "utf8")).toBe("the model");
    });

    /** A delete can fail (a file still locked, a folder that can't be written): the requests waiting
     * on it go ahead, and the delete's error, which names memory's folder, reaches none of them. */
    test.skipIf(process.platform === "win32")("a request made while a Clear All that fails runs still goes ahead, naming no folder", async () => {
      const memory = make(["--linger", "200"]);
      const folders = memoryFolders(directory);
      await memory.index(rows, 1 << 30);
      chmodSync(folders.databases, 0o500);
      try {
        const cleared = memory.clear();
        const read = new MemoryTools(memory).run("memory_read", { timestamp: rows[2]?.dateMs }, testRecorder());
        await expect(cleared).rejects.toThrow();
        const answer = await read;
        expect(answer).not.toContain(directory);
        expect(answer).toContain("answer 2");
        expect(starts()).toBe(2);
      } finally {
        chmodSync(folders.databases, 0o700);
      }
    });

    test("with no helper running, still deletes what memory holds", async () => {
      const memory = make([], { idleTimeout: 50 });
      await memory.index(rows, 1 << 30);
      await vi.waitFor(() => expect(ends()).toBe(1));
      await memory.clear();
      expect(existsSync(memoryFolders(directory).databaseFile)).toBe(false);
      expect(await memory.stats()).toEqual({ docs: 0, usedBytes: 0 });
    });
  });

  test.each([["memoryStats", (m: MemoryHelper) => m.stats()], ["memorySearch", (m: MemoryHelper) => m.search({ query: "a", from: "", to: "", limit: 1 })], ["memoryTrim", (m: MemoryHelper) => m.trim(1)]])(
    "a reply of the wrong shape to %s rejects",
    async (method, call) => {
      const memory = make(["--bad-on", method]);
      await expect(call(memory)).rejects.toMatchObject({ kind: "failed", method, helperMessage: "unexpected reply" });
    },
  );

  test("a failed init rejects, and the next request starts the helper afresh", async () => {
    const memory = make(["--init-error"]);
    await expect(memory.stats()).rejects.toMatchObject({ name: "MemoryError", method: "init" });
    await expect(memory.stats()).rejects.toMatchObject({ name: "MemoryError", method: "init" });
    expect(starts()).toBe(2);
  });

  test("a helper that exits mid-request fails it, and the next request starts another", async () => {
    const memory = make(["--exit-on", "memorySearch"]);
    await memory.stats();
    await expect(memory.search({ query: "a", from: "", to: "", limit: 1 })).rejects.toMatchObject({ kind: "exited", method: "memorySearch" });
    expect(await memory.stats()).toEqual({ docs: 0, usedBytes: 0 });
    expect(starts()).toBe(2);
  });

  test("a helper that can't run fails at once, not at its timeout, and Clear All doesn't wait on it", async () => {
    helper = new MemoryHelper({ executable: join(directory, "missing-helper"), directory, initTimeout: 60_000, requestTimeout: 60_000, exitTimeout: 60_000 });
    const started = Date.now();
    await expect(helper.stats()).rejects.toMatchObject({ kind: "exited" });
    // It reported only an error, never an exit: Clear All, and the request after, still end.
    await helper.clear();
    await expect(helper.stats()).rejects.toMatchObject({ kind: "exited" });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test("a request that gets no answer times out, and the helper still serves the next", async () => {
    const memory = make(["--silent-on", "memorySearch"], { requestTimeout: 200 });
    await expect(memory.search({ query: "a", from: "", to: "", limit: 1 })).rejects.toMatchObject({ kind: "timeout", method: "memorySearch" });
    expect(await memory.stats()).toEqual({ docs: 0, usedBytes: 0 });
    expect(starts()).toBe(1);
  });

  test("ends when unused, and starts again when next used", async () => {
    const memory = make([], { idleTimeout: 100 });
    await memory.stats();
    await vi.waitFor(() => expect(ends()).toBe(1));
    await memory.stats();
    expect(starts()).toBe(2);
  });

  /** Started and ended all day long, it holds on to none of the helpers that have exited: what it
   * keeps of helpers is bounded by those still running. */
  test("keeps nothing of the helpers that have exited", async () => {
    const memory = make([], { idleTimeout: 50 });
    const running = () => (memory as unknown as { running: Map<unknown, unknown> }).running.size;
    for (let cycle = 1; cycle <= 4; cycle += 1) {
      await memory.stats();
      expect(running()).toBe(1);
      await vi.waitFor(() => expect(ends()).toBe(cycle));
      await vi.waitFor(() => expect(running()).toBe(0));
    }
    expect(starts()).toBe(4);
  });

  test("doesn't end while a request is under way", async () => {
    const memory = make(["--slow-on", "memorySearch", "400"], { idleTimeout: 100 });
    await memory.stats();
    expect(await memory.search({ query: "a", from: "", to: "", limit: 1 })).toEqual([]);
    expect(ends()).toBe(0);
    expect(starts()).toBe(1);
  });

  /** A helper ended for idleness exits a little later; its exit must not fail the requests of the
   * helper started after it. */
  test("an ended helper's exit fails none of the next helper's requests", async () => {
    const memory = make(["--linger", "300", "--slow-on", "memorySearch", "600"], { idleTimeout: 50 });
    await memory.stats();
    await vi.waitFor(() => expect(ends()).toBe(1));
    expect(await memory.search({ query: "a", from: "", to: "", limit: 1 })).toEqual([]);
    // The next helper is still the one in use, and is itself ended when unused: the first one's
    // exit didn't make it forgotten (left running, and a third started beside it on the same files).
    await memory.stats();
    expect(starts()).toBe(2);
    await vi.waitFor(() => expect(ends()).toBe(2), { timeout: 3_000 });
  });

  test("ends when unused after its latest request, not only its first", async () => {
    const memory = make([], { idleTimeout: 150 });
    await memory.stats();
    await memory.stats();
    await vi.waitFor(() => expect(ends()).toBe(1), { timeout: 3_000 });
    expect(starts()).toBe(1);
  });

  test("a request that timed out doesn't keep the helper from ending when unused", async () => {
    const memory = make(["--silent-on", "memorySearch"], { requestTimeout: 100, idleTimeout: 100 });
    await expect(memory.search({ query: "a", from: "", to: "", limit: 1 })).rejects.toMatchObject({ kind: "timeout" });
    await vi.waitFor(() => expect(ends()).toBe(1), { timeout: 3_000 });
  });

  /** The helper died, and a request is written to it before its exit is seen: the write fails, which
   * must fail that request, not throw in the app. */
  test("a request written to a helper that just died fails, and the next starts another", async () => {
    const memory = make();
    await memory.stats();
    process.kill(Number(lines("starts.log")[0]), "SIGKILL");
    // Hold the event loop so the exit isn't seen before the next request is written.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
    await expect(memory.stats()).rejects.toMatchObject({ kind: "exited" });
    expect(await memory.stats()).toEqual({ docs: 0, usedBytes: 0 });
    expect(starts()).toBe(2);
  });

  test("a helper whose model didn't load is kept when unused, so it doesn't download it at every start", async () => {
    const memory = make(["--no-model"], { idleTimeout: 50 });
    await memory.stats();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(ends()).toBe(0);
    await memory.stats();
    expect(starts()).toBe(1);
  });

  /** A trim to a much lower limit runs out of time and answers `withinLimit: false`; the helper goes on
   * trimming while idle, in its own process only. Ending it as unused would drop the rest: memory
   * would stay above the limit the user chose, and a helper started later wouldn't resume it. */
  describe("a trim cut short", () => {
    const sixRows = () => {
      const now = Date.now();
      return [0, 1, 2, 3, 4, 5].map((i) => memoryRow(`question ${i}`, `answer ${i}`, now - (6 - i) * day, String(i)));
    };
    const sizeOf = (rows: readonly { content: string }[]) => Buffer.byteLength(rows[0]?.content ?? "", "utf8");
    // Long past the idle timeout and the fake's remaining idle steps.
    const settle = () => new Promise((resolve) => setTimeout(resolve, 600));

    test("finishes with nothing more asked: memory ends within the limit, the newest kept", async () => {
      const memory = make(["--trim-step", "1", "30"], { idleTimeout: 50 });
      const rows = sixRows();
      await memory.index(rows, 1 << 30);
      const limit = sizeOf(rows) * 2;
      expect(await memory.trim(limit)).toEqual({ removed: 1, withinLimit: false });
      await settle();
      expect(await memory.stats()).toEqual({ docs: 2, usedBytes: limit });
      expect((await rowsOf(memory)).map((hit) => hit.memId)).toEqual(["turn:5", "turn:4"]);
      expect(ends()).toBe(0);
      expect(starts()).toBe(1);
    });

    test("finishes when its answer came after the request timed out", async () => {
      const memory = make(["--trim-step", "1", "30", "--slow-on", "memoryTrim", "1600"], { idleTimeout: 50, requestTimeout: 800 });
      const rows = sixRows();
      await memory.index(rows, 1 << 30);
      const limit = sizeOf(rows) * 2;
      await expect(memory.trim(limit)).rejects.toMatchObject({ kind: "timeout", method: "memoryTrim" });
      // Past its answer (800 ms after the timeout), the idle timeout and the remaining idle steps.
      await new Promise((resolve) => setTimeout(resolve, 1_400));
      expect(await memory.stats()).toEqual({ docs: 2, usedBytes: limit });
      expect(starts()).toBe(1);
    });

    test("finishes when its trim started the helper and answered after the request timed out", async () => {
      const memory = make(["--trim-step", "1", "30", "--slow-on", "memoryTrim", "1600"], { idleTimeout: 50, requestTimeout: 800 });
      const rows = sixRows();
      await memory.index(rows, 1 << 30);
      await vi.waitFor(() => expect(ends()).toBe(1), { timeout: 3_000 });
      const limit = sizeOf(rows) * 2;
      await expect(memory.trim(limit)).rejects.toMatchObject({ kind: "timeout", method: "memoryTrim" });
      await new Promise((resolve) => setTimeout(resolve, 1_400));
      expect(await memory.stats()).toEqual({ docs: 2, usedBytes: limit });
      expect(starts()).toBe(2);
    });

    /** The user changes the limit twice in quick succession; the helper answers trims in turn, the
     * newest after its request timed out. The older trim's answer is no longer the latest word. */
    test("finishes when an older trim answers within its limit while the newest is unanswered", async () => {
      const memory = make(["--trim-step", "1", "30", "--serial-trim", "500"], { idleTimeout: 50, requestTimeout: 800 });
      const rows = sixRows();
      await memory.index(rows, 1 << 30);
      const limit = sizeOf(rows) * 2;
      const older = memory.trim(sizeOf(rows) * 6);
      const newest = memory.trim(limit);
      expect(await older).toEqual({ removed: 0, withinLimit: true });
      await expect(newest).rejects.toMatchObject({ kind: "timeout", method: "memoryTrim" });
      // Past the newest's answer (200 ms after its timeout), the idle timeout and the idle steps.
      await new Promise((resolve) => setTimeout(resolve, 800));
      expect(await memory.stats()).toEqual({ docs: 2, usedBytes: limit });
      expect(starts()).toBe(1);
    });

    test("finishes though an exchange is kept meanwhile, whose own trim leaves nothing pending", async () => {
      const memory = make(["--trim-step", "1", "30"], { idleTimeout: 50 });
      const rows = sixRows();
      await memory.index(rows, 1 << 30);
      const limit = sizeOf(rows) * 2;
      expect(await memory.trim(limit)).toEqual({ removed: 1, withinLimit: false });
      await memory.index([memoryRow("question 6", "answer 6", Date.now(), "6")], limit);
      await settle();
      expect(await memory.stats()).toEqual({ docs: 2, usedBytes: limit });
      expect((await rowsOf(memory)).map((hit) => hit.memId)).toEqual(["turn:6", "turn:5"]);
      expect(starts()).toBe(1);
    });

    test("finishes though the helper ended before it exits late", async () => {
      const memory = make(["--trim-step", "1", "100", "--linger", "400"], { idleTimeout: 50 });
      const rows = sixRows();
      await memory.index(rows, 1 << 30);
      await vi.waitFor(() => expect(ends()).toBe(1), { timeout: 3_000 });
      const first = Number(lines("starts.log")[0]);
      const limit = sizeOf(rows) * 2;
      expect(await memory.trim(limit)).toEqual({ removed: 1, withinLimit: false });
      const alive = () => {
        try {
          process.kill(first, 0);
          return true;
        } catch {
          return false;
        }
      };
      await vi.waitFor(() => expect(alive()).toBe(false), { timeout: 3_000 });
      // A request after that exit (Settings reading usage) waits for the idle end again.
      await memory.stats();
      await settle();
      expect(await memory.stats()).toEqual({ docs: 2, usedBytes: limit });
      expect(starts()).toBe(2);
    });

    test("ends when unused again once a later trim answers within its limit", async () => {
      const memory = make(["--trim-step", "1", "30"], { idleTimeout: 50 });
      const rows = sixRows();
      await memory.index(rows, 1 << 30);
      const limit = sizeOf(rows) * 2;
      expect(await memory.trim(limit)).toEqual({ removed: 1, withinLimit: false });
      await settle();
      expect(ends()).toBe(0);
      expect(await memory.trim(limit)).toEqual({ removed: 0, withinLimit: true });
      await vi.waitFor(() => expect(ends()).toBe(1), { timeout: 3_000 });
    });

    test("Clear All still ends it, and memory starts empty", async () => {
      const memory = make(["--trim-step", "1", "30"], { idleTimeout: 50 });
      const rows = sixRows();
      await memory.index(rows, 1 << 30);
      expect(await memory.trim(sizeOf(rows) * 2)).toEqual({ removed: 1, withinLimit: false });
      await memory.clear();
      expect(ends()).toBe(1);
      expect(await memory.stats()).toEqual({ docs: 0, usedBytes: 0 });
      // The helper started after Clear All has no trim left: it ends when unused.
      await vi.waitFor(() => expect(ends()).toBe(2), { timeout: 3_000 });
    });

    test("a trim no helper could be started for keeps no later helper from ending when unused", async () => {
      const options: MemoryHelperOptions = { executable: "", args: [fake, "--record-dir", record], directory, idleTimeout: 50 };
      helper = new MemoryHelper(options);
      await expect(helper.trim(1)).rejects.toMatchObject({ kind: "failed", method: "init" });
      options.executable = process.execPath;
      await helper.stats();
      await vi.waitFor(() => expect(ends()).toBe(1), { timeout: 3_000 });
    });

    test("a helper that died with its trim unfinished keeps none started after it from ending when unused", async () => {
      const memory = make(["--trim-step", "1", "30"], { idleTimeout: 50 });
      const rows = sixRows();
      await memory.index(rows, 1 << 30);
      expect(await memory.trim(sizeOf(rows) * 2)).toEqual({ removed: 1, withinLimit: false });
      process.kill(Number(lines("starts.log")[0]), "SIGKILL");
      await vi.waitFor(() => expect((memory as unknown as { child: unknown }).child).toBeNull());
      await memory.stats();
      expect(starts()).toBe(2);
      await vi.waitFor(() => expect(ends()).toBe(1), { timeout: 3_000 });
    });

    /** A trim that fails leaves nothing pending in the helper; keeping it loaded would hold its model
     * until quit for nothing. The next limited exchange trims again. */
    test("a failed trim lets the helper end when unused", async () => {
      const memory = make(["--trim-step", "1", "30", "--error-on", "memoryTrim"], { idleTimeout: 50 });
      const rows = sixRows();
      await memory.index(rows, 1 << 30);
      await expect(memory.trim(sizeOf(rows) * 2)).rejects.toMatchObject({ name: "MemoryError", method: "memoryTrim" });
      await vi.waitFor(() => expect(ends()).toBe(1), { timeout: 3_000 });
    });

    /** The helper's latest `memoryTrim` replaces an older one's pending limit before it fails, so
     * a trim cut short that a later failed trim follows leaves nothing pending either. */
    test("a failed trim after one cut short lets the helper end when unused", async () => {
      const memory = make(["--trim-step", "1", "60000", "--error-nth-on", "memoryTrim", "2"], { idleTimeout: 50 });
      const rows = sixRows();
      await memory.index(rows, 1 << 30);
      expect(await memory.trim(sizeOf(rows) * 2)).toEqual({ removed: 1, withinLimit: false });
      await expect(memory.trim(sizeOf(rows) * 2)).rejects.toMatchObject({ name: "MemoryError", method: "memoryTrim" });
      await vi.waitFor(() => expect(ends()).toBe(1), { timeout: 3_000 });
      // What the first trim committed stays, and the next helper ends when unused as usual.
      expect(await memory.stats()).toEqual({ docs: 5, usedBytes: sizeOf(rows) * 5 });
      await vi.waitFor(() => expect(ends()).toBe(2), { timeout: 3_000 });
    });

    /** A reply of the wrong shape says nothing about what is left to trim, so the helper is kept. */
    test("a reply of the wrong shape to a trim keeps the helper", async () => {
      const memory = make(["--bad-on", "memoryTrim"], { idleTimeout: 50 });
      await memory.stats();
      await expect(memory.trim(1)).rejects.toMatchObject({ kind: "failed", method: "memoryTrim", helperMessage: "unexpected reply" });
      // Several idle timeouts past the reply.
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(ends()).toBe(0);
    });

    test("an older trim's failure doesn't let the helper end while the newest is unanswered", async () => {
      const memory = make(["--trim-step", "1", "30", "--serial-trim", "500", "--error-nth-on", "memoryTrim", "1"], { idleTimeout: 50, requestTimeout: 800 });
      const rows = sixRows();
      await memory.index(rows, 1 << 30);
      const limit = sizeOf(rows) * 2;
      const older = memory.trim(sizeOf(rows) * 4);
      const newest = memory.trim(limit);
      await expect(older).rejects.toMatchObject({ name: "MemoryError", method: "memoryTrim" });
      await expect(newest).rejects.toMatchObject({ kind: "timeout", method: "memoryTrim" });
      // Past the newest's answer (200 ms after its timeout), the idle timeout and the idle steps.
      await new Promise((resolve) => setTimeout(resolve, 800));
      expect(await memory.stats()).toEqual({ docs: 2, usedBytes: limit });
      expect(starts()).toBe(1);
    });

    test("quitting still ends it", async () => {
      const memory = make(["--trim-step", "1", "30"], { idleTimeout: 50 });
      const rows = sixRows();
      await memory.index(rows, 1 << 30);
      expect(await memory.trim(sizeOf(rows) * 2)).toEqual({ removed: 1, withinLimit: false });
      memory.stop();
      await vi.waitFor(() => expect(ends()).toBe(1), { timeout: 3_000 });
    });
  });

  test("an idle end that came while the helper was starting waits from when it answered", async () => {
    const memory = make(["--slow-on", "init", "200"], { idleTimeout: 50 });
    memory.prepare();
    await vi.waitFor(() => expect(ends()).toBe(1), { timeout: 3_000 });
    expect(starts()).toBe(1);
  });

  test("a search within dates finds only the requests within them", async () => {
    const memory = make();
    const now = Date.now();
    await memory.index([memoryRow("older budget", "a", now - 3 * day, "old"), memoryRow("newer budget", "b", now - day, "new")], 1 << 30);
    const since = new Date(now - 2 * day).toISOString();
    expect((await memory.search({ query: "budget", from: since, to: "", limit: 10 })).map((hit) => hit.memId)).toEqual(["turn:new"]);
    const until = new Date(now - 2 * day).toISOString();
    expect((await memory.search({ query: "budget", from: "", to: until, limit: 10 })).map((hit) => hit.memId)).toEqual(["turn:old"]);
    expect((await memory.search({ query: "budget", from: "", to: "", limit: 10 })).map((hit) => hit.memId)).toEqual(["turn:new", "turn:old"]);
  });

  test("the agent key pressed while Clear All runs starts no helper on the files being deleted", async () => {
    const memory = make(["--linger", "300"]);
    await memory.index([memoryRow("old request", "old reply", Date.now() - 1_000, "old")], 1 << 30);
    const cleared = memory.clear();
    memory.prepare();
    await cleared;
    expect(starts()).toBe(1);
    expect(await rowsOf(memory)).toEqual([]);
  });

  test("a reply that arrives after its request timed out is ignored", async () => {
    const memory = make(["--slow-on", "memorySearch", "400"], { requestTimeout: 150 });
    await memory.stats();
    await expect(memory.search({ query: "a", from: "", to: "", limit: 1 })).rejects.toMatchObject({ kind: "timeout" });
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(await memory.stats()).toEqual({ docs: 0, usedBytes: 0 });
    expect(starts()).toBe(1);
  });

  describe("when memory's folder can't be used", () => {
    // A file where the app's data folder should be: nothing under it can be made.
    function blocked(): string {
      const file = join(directory, "userData");
      writeFileSync(file, "a file in the way");
      return join(file, "memory");
    }

    test("the agent key doesn't throw, and memory's requests fail without naming the folder", async () => {
      const memory = make([], { directory: blocked() });
      expect(() => memory.prepare()).not.toThrow();
      await expect(memory.stats()).rejects.toMatchObject({ name: "HelperError", method: "init" });
      const tools = new MemoryTools(memory);
      const recorder = testRecorder();
      const searched = roundOutput(await tools.run("memory_search", { query: "invoice" }, recorder), recorder);
      const read = await tools.run("memory_read", { timestamp: Date.now() }, testRecorder());
      expect(JSON.parse(searched)).toEqual({ error: "memory search failed" });
      expect(JSON.parse(read)).toEqual({ error: "Failed to read memory: Something went wrong. Try again." });
      for (const text of [searched, read, ...errors]) expect(text).not.toContain(directory);
    });

    test("a helper that can't be spawned at all fails its requests, and the agent key doesn't throw", async () => {
      helper = new MemoryHelper({ executable: "", directory });
      expect(() => helper?.prepare()).not.toThrow();
      await expect(helper.stats()).rejects.toMatchObject({ name: "HelperError", kind: "failed", method: "init" });
      expect(errors.some((line) => line.includes("MemoryHelper: couldn't run"))).toBe(true);
    });
  });

  test("once stopped, ends its helper and starts none again", async () => {
    const memory = make();
    await memory.stats();
    await memory.stop();
    expect(ends(), "stop resolves only once it has ended").toBe(1);
    await expect(memory.stats()).rejects.toMatchObject({ kind: "exited" });
    memory.prepare();
    expect(starts()).toBe(1);
  });
});
