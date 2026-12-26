// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as config from "../../../src/core/config.js";
import { log } from "../../../src/core/log.js";
import { MemoryError, memoryDate, memoryRow } from "../../../src/core/memory/store.js";
import { MemoryTools } from "../../../src/core/memory/tools.js";
import { HelperError } from "../../../src/main/native/helperClient.js";
import { FakeMemory } from "../../support/fakeMemory.js";
import type { PrivacyToolLoop } from "../../../src/core/privacyFilter/loop.js";
import { chatLoop, passesLuhn, roundOutput, testRecorder } from "../../support/stubs.js";
import { bundledEngine } from "../../../src/core/privacyFilter/loop.js";
import { keyedId } from "../../../src/core/privacyFilter/module/privacyFilter/keyedId.js";

const minute = 60 * 1_000;
const day = 24 * 60 * minute;
/** How far ahead a test looks for a daylight-saving day: past two years, so every zone's next ones. */
const transitionSearchDays = 800;

/** The agent loop's memory tools, run on this computer: the same arguments, paging, results and
 * errors as Thunderbird's tools of the same names, each result the JSON of what the tool answers. */
describe("MemoryTools", () => {
  let memory: FakeMemory;
  let tools: MemoryTools;
  const now = Date.now();

  /** `count` exchanges about `topic`, a day apart, the newest yesterday. */
  function keep(count: number, topic: string, request = (i: number) => `${topic} question ${i}`): void {
    for (let i = 0; i < count; i += 1) {
      memory.rows.push(memoryRow(request(i), `About ${topic}: answer ${i}`, now - (i + 1) * day, `${topic}-${i}`));
    }
  }

  /** The numbers of the results a page lists. */
  const listed = (results: unknown) => [...String(results).matchAll(/^(\d+)\. \[timestamp: /gm)].map((m) => Number(m[1]));

  /** The chain that filtered the last answer `run` gave. */
  let modelLoop: PrivacyToolLoop;

  /** The tool's answer as the model reads it: its round, with what it recorded, filtered as the agent loop does. */
  async function run(name: string, args: Record<string, unknown>): Promise<unknown> {
    const recorder = testRecorder();
    modelLoop = chatLoop();
    const output = roundOutput(await tools.run(name, args, recorder), recorder, modelLoop);
    // A text answer (the exchanges read) comes as text; any other as JSON.
    return name === config.memoryReadTool && !output.startsWith("{") ? output : (JSON.parse(output) as unknown);
  }

  /** The timestamps a listing gives, read with any the filter hid put back: a timestamp that passes as a card number is
   * a placeholder in the output. This only reads the listing; the restore of a copied timestamp is pinned in
   * test/core/agent/privacyRoundTrip.test.ts and "reads an exchange whose listed timestamp the filter hid". */
  const timestamps = (results: string) => [...modelLoop.restoredReply(results).matchAll(/\[timestamp: (\d+)\]/g)].map((m) => Number(m[1]));

  beforeEach(() => {
    memory = new FakeMemory();
    tools = new MemoryTools(memory);
  });

  describe(config.memorySearchTool, () => {
    /** Every page of a listing (`args`, with no query), walked from the first until one says no more
     * follow: each exchange's request, in the order listed, and the last page's answer. */
    async function listAll(args: Record<string, unknown>): Promise<{ requests: string[]; stamps: number[]; last: Record<string, unknown> }> {
      const requests: string[] = [];
      const stamps: number[] = [];
      // Every exchange listed once fills at most this many pages; one more says more follow wrongly.
      const most = Math.ceil(memory.rows.length / config.memorySearchPageSize) + 1;
      for (let page = 1; page <= most; page += 1) {
        const result = (await run(config.memorySearchTool, { ...args, page_index: page })) as Record<string, unknown> & { results: string };
        expect(result.page).toBe(page);
        expect(listed(result.results)).toEqual(Array.from({ length: listed(result.results).length }, (_, i) => (page - 1) * config.memorySearchPageSize + i + 1));
        requests.push(...[...result.results.matchAll(/^\[USER\]: (.+)$/gm)].map((m) => m[1]!));
        stamps.push(...timestamps(result.results));
        if (result.comment === undefined) return { requests, stamps, last: result };
        expect(result.comment).toBe(`There are more pages of results. To get the next page, call this tool again with page_index: ${page + 1}`);
        expect(listed(result.results)).toHaveLength(config.memorySearchPageSize);
      }
      throw new Error(`more pages than ${most} for ${memory.rows.length} exchanges`);
    }

    /** Asks for at most `memoryListFetchRows` exchanges more than it has already listed at the
     * millisecond it continues from, and one to know whether more follow. */
    function expectSmallRequests(): void {
      expect(memory.searches.length).toBeGreaterThan(0);
      for (const search of memory.searches) {
        expect(search.query).toBe("");
        const listedAt = memory.rows.filter((row) => search.to !== "" && row.dateMs === Date.parse(search.to)).length;
        expect(search.limit).toBeLessThanOrEqual(config.memoryListFetchRows + listedAt + 1);
      }
    }

    /** "What have we discussed" names no topic: with no query the tool lists the most recent
     * exchanges, newest first, a page at a time (the helper lists the newest for an empty query). Each
     * exchange comes in full, so the helper is asked for a few at a time, never for every page at once. */
    test("with no query lists the most recent exchanges, newest first, fetching a few at a time", async () => {
      const total = config.memorySearchPageSize * 2 + 3;
      keep(total - 1, "budget");
      keep(1, "travel", () => "travel today");
      memory.rows[memory.rows.length - 1]!.dateMs = now;
      const newestFirst = [...memory.rows].sort((x, y) => y.dateMs - x.dateMs);
      for (const args of [{}, { query: "" }, { query: "   " }, { query: 42 }]) {
        tools = new MemoryTools(memory);
        memory.searches.length = 0;
        const first = (await run(config.memorySearchTool, args)) as Record<string, unknown> & { results: string };
        // How many there are isn't known until all are listed.
        expect(first).toMatchObject({ page: 1, comment: "There are more pages of results. To get the next page, call this tool again with page_index: 2" });
        expect(first.totalPages).toBeUndefined();
        expect(first.totalItems).toBeUndefined();
        expect(memory.searches.length).toBeLessThan(config.memorySearchPageSize);
        tools = new MemoryTools(memory);
        memory.searches.length = 0;
        const { stamps, last } = await listAll(args);
        expect(stamps).toEqual(newestFirst.map((row) => row.dateMs));
        expect(stamps[0]).toBe(now);
        expect(last).toMatchObject({ page: 3, totalPages: 3, totalItems: total });
        expectSmallRequests();
        // Each continues from the last exchange listed.
        expect(memory.searches.map((search) => search.to)).toEqual(["", ...memory.searches.slice(1).map((_, i) => new Date(stamps[(i + 1) * config.memoryListFetchRows - 1]!).toISOString())]);
      }
    });

    /** The helper orders a listing by date alone, so exchanges kept in the same millisecond can come
     * in any order, in a different one each time: across the requests that list them, each is listed
     * once, none left out. */
    test("with no query lists exchanges of the same millisecond once each, in whatever order the helper gives them", async () => {
      const stamp = now - day;
      for (let i = 0; i < config.memoryListFetchRows * 3 + 2; i += 1) memory.rows.push(memoryRow(`same ${i}`, `answer ${i}`, stamp, `same-${String(i).padStart(2, "0")}`));
      keep(config.memorySearchPageSize, "older", (i) => `older ${i}`);
      for (const row of memory.rows.filter((row) => row.memId.startsWith("turn:older"))) row.dateMs -= day;
      const search = memory.search.bind(memory);
      let calls = 0;
      vi.spyOn(memory, "search").mockImplementation(async (asked) => {
        calls += 1;
        const all = await search({ ...asked, limit: Number.MAX_SAFE_INTEGER });
        const direction = calls % 2 === 0 ? 1 : -1;
        return all.sort((x, y) => y.dateMs - x.dateMs || direction * x.memId.localeCompare(y.memId)).slice(0, asked.limit);
      });
      const { requests, last } = await listAll({});
      expect(requests).toHaveLength(memory.rows.length);
      expect(new Set(requests)).toEqual(new Set(memory.rows.map((row) => row.content.match(/^\[USER\]: (.+)$/m)![1])));
      expect(requests.slice(-config.memorySearchPageSize)).toEqual(Array.from({ length: config.memorySearchPageSize }, (_, i) => `older ${i}`));
      expect(last).toMatchObject({ totalItems: memory.rows.length });
      expect(calls).toBeGreaterThan(3);
      const asked = vi.mocked(memory.search).mock.calls.map(([call]) => call);
      for (const call of asked) {
        const listedAt = call.to === "" ? 0 : memory.rows.filter((row) => row.dateMs === Date.parse(call.to)).length;
        expect(call.limit).toBeLessThanOrEqual(config.memoryListFetchRows + listedAt + 1);
      }
    });

    /** Paged, a listing still keeps to the dates asked, on every page. */
    test("with no query keeps to the dates asked on every page", async () => {
      keep(config.memorySearchPageSize * 2 + 10, "budget");
      const from = now - (config.memorySearchPageSize * 2 + 4.5) * day;
      const to = now - 3.5 * day;
      const inside = memory.rows.filter((row) => row.dateMs >= from && row.dateMs <= to).sort((x, y) => y.dateMs - x.dateMs);
      const { stamps, last } = await listAll({ from_date: new Date(from).toISOString(), to_date: new Date(to).toISOString() });
      expect(stamps).toEqual(inside.map((row) => row.dateMs));
      expect(last).toMatchObject({ totalItems: inside.length });
      for (const search of memory.searches) {
        expect(search.from).toBe(new Date(from).toISOString());
        expect(Date.parse(search.to)).toBeLessThanOrEqual(to);
      }
      expectSmallRequests();
    });

    /** A page asked for directly is listed as if every page before it had been. */
    test("with no query lists a later page asked for first, and keeps a page asked for within the pages there are", async () => {
      keep(config.memorySearchPageSize * 2 + 3, "budget");
      const newestFirst = [...memory.rows].sort((x, y) => y.dateMs - x.dateMs);
      const second = (await run(config.memorySearchTool, { page_index: 2 })) as { results: string; page: number };
      expect(second.page).toBe(2);
      expect(timestamps(second.results)).toEqual(
        newestFirst.slice(config.memorySearchPageSize, config.memorySearchPageSize * 2).map((row) => row.dateMs),
      );
      expect(await run(config.memorySearchTool, { page_index: 99 })).toMatchObject({ page: 3, totalPages: 3, totalItems: newestFirst.length });
      expect(await run(config.memorySearchTool, { page_index: 0 })).toMatchObject({ page: 1, totalPages: 3 });
      expectSmallRequests();
    });

    /** A listing ends where the exchanges do, an empty one too: whole pages, the last with the
     * totals and no "more pages", each exchange once, newest first, none removed. */
    test.each([0, config.memorySearchPageSize, config.memorySearchPageSize * 2])("with no query lists %i exchanges to their end", async (count) => {
      keep(count, "budget");
      const newestFirst = [...memory.rows].sort((x, y) => y.dateMs - x.dateMs).map((row) => row.dateMs);
      if (count === 0) {
        expect(await run(config.memorySearchTool, {})).toEqual({ results: "No relevant memories found for this query.", page: 1, totalPages: 1, pageCount: 0, totalItems: 0 });
        expect(memory.searches.length).toBeGreaterThan(0);
        return;
      }
      const { stamps, last } = await listAll({});
      expect(stamps).toEqual(newestFirst);
      expect(last).toMatchObject({ page: count / config.memorySearchPageSize, totalPages: count / config.memorySearchPageSize, totalItems: count });
      expect(memory.rows).toHaveLength(count);
    });

    /** A listing ends where a search does (`memorySearchMaxResults`): a far page asked for lists the
     * newest that many, a few at a time, never the whole memory. */
    test("with no query lists at most a search's worth for a far page", async () => {
      const max = config.memorySearchMaxResults;
      keep(max + config.memoryListFetchRows * 3, "budget");
      const newestFirst = [...memory.rows].sort((x, y) => y.dateMs - x.dateMs).map((row) => row.dateMs);
      const pages = max / config.memorySearchPageSize;
      const far = (await run(config.memorySearchTool, { page_index: 1e9 })) as Record<string, unknown> & { results: string };
      expect(far).toMatchObject({ page: pages, totalPages: pages, totalItems: max });
      expect(far.comment).toBeUndefined();
      expect(timestamps(far.results)).toEqual(newestFirst.slice(max - config.memorySearchPageSize, max));
      expect(memory.searches.length).toBeLessThanOrEqual(max / config.memoryListFetchRows + 1);
      expectSmallRequests();
    });

    /** A first request that fails is the tool's error; asked again in the same request, the listing
     * starts over and lists every exchange. */
    test("with no query lists every exchange after its first request failed", async () => {
      keep(config.memorySearchPageSize + 3, "budget");
      const newestFirst = [...memory.rows].sort((x, y) => y.dateMs - x.dateMs).map((row) => row.dateMs);
      memory.failing = true;
      expect(await run(config.memorySearchTool, {})).toEqual({ error: "memory search failed" });
      memory.failing = false;
      const { stamps, last } = await listAll({});
      expect(stamps).toEqual(newestFirst);
      expect(last).toMatchObject({ totalItems: newestFirst.length });
    });

    /** A request that fails mid-listing is the tool's error; the next call goes on from where the
     * listing got to, leaving none out and listing none twice. */
    test("with no query reports a failed request, and goes on from where it got to", async () => {
      keep(config.memorySearchPageSize * 2 + 3, "budget");
      const newestFirst = [...memory.rows].sort((x, y) => y.dateMs - x.dateMs).map((row) => row.dateMs);
      await run(config.memorySearchTool, {});
      memory.failing = true;
      expect(await run(config.memorySearchTool, { page_index: 2 })).toEqual({ error: "memory search failed" });
      memory.failing = false;
      // Kept before the retry, an exchange newer than the listing's first page shows in the next
      // listing, not this one: the retry goes on from the page it had, listing none twice.
      memory.rows.push(memoryRow("budget question kept late", "About budget: answer late", now, "budget-late"));
      const stamps: number[] = [];
      for (const page of [1, 2, 3]) {
        const result = (await run(config.memorySearchTool, { page_index: page })) as { results: string };
        stamps.push(...timestamps(result.results));
      }
      expect(stamps).toEqual(newestFirst);
    });

    test("with no query keeps the exchanges a failed page had already fetched", async () => {
      keep(config.memorySearchPageSize * 2 + 3, "budget");
      await run(config.memorySearchTool, {});
      // Page 2's first fetch succeeds, its next fails.
      const search = memory.search.bind(memory);
      let fetches = 0;
      const asked = vi.spyOn(memory, "search").mockImplementation(async (request) => {
        fetches += 1;
        if (fetches === 2) throw new HelperError("timeout", "memorySearch");
        return search(request);
      });
      expect(await run(config.memorySearchTool, { page_index: 2 })).toEqual({ error: "memory search failed" });
      asked.mockRestore();
      // An exchange kept meanwhile trims the memory to itself: the ones fetched are listed nowhere else.
      const late = memoryRow("budget question kept late", "About budget: answer late", now, "budget-late");
      await memory.index([late], late.content.length);
      expect(memory.rows.map((row) => row.memId)).toEqual([late.memId]);

      const result = (await run(config.memorySearchTool, { page_index: 2 })) as { results: string; page: number; totalItems: number };
      expect(result.page).toBe(2);
      expect(listed(result.results)).toEqual([21, 22, 23, 24, 25]);
      for (let i = 20; i < 25; i += 1) expect(result.results).toContain(`budget question ${i}`);
      expect(result.totalItems).toBe(config.memorySearchPageSize + config.memoryListFetchRows);
    });

    test("with no query gives a helper's refusal of a later page as it gave it, and goes on after", async () => {
      keep(config.memorySearchPageSize * 2 + 3, "budget");
      await run(config.memorySearchTool, {});
      vi.spyOn(memory, "search").mockRejectedValueOnce(new MemoryError("memorySearch", "database is locked"));
      expect(await run(config.memorySearchTool, { page_index: 2 })).toEqual({ error: "memory search failed: database is locked" });
      const result = (await run(config.memorySearchTool, { page_index: 2 })) as { results: string };
      expect(listed(result.results)).toEqual(Array.from({ length: config.memorySearchPageSize }, (_, i) => config.memorySearchPageSize + i + 1));
    });

    /** The dates bound the listing as they bound a search: from a start, to an end, both, or neither. */
    test.each<[string, Record<string, string>, number[]]>([
      ["a start", { from_date: new Date(now - 3.5 * day).toISOString() }, [0, 1, 2]],
      ["an end", { to_date: new Date(now - 2.5 * day).toISOString() }, [2, 3, 4]],
      ["a start and an end", { from_date: new Date(now - 4.5 * day).toISOString(), to_date: new Date(now - 1.5 * day).toISOString() }, [1, 2, 3]],
      ["no dates", {}, [0, 1, 2, 3, 4]],
    ])("with no query keeps to the dates asked: %s", async (_name, dates, expected) => {
      keep(5, "budget");
      const result = (await run(config.memorySearchTool, dates)) as { results: string; totalItems: number };
      expect(result.totalItems).toBe(expected.length);
      for (let i = 0; i < 5; i += 1) {
        if (expected.includes(i)) expect(result.results).toContain(`budget question ${i}`);
        else expect(result.results).not.toContain(`budget question ${i}`);
      }
      expect(memory.rows).toHaveLength(5);
    });

    /** A day alone, as `time_delta` gives "yesterday", is the user's whole local day: west of UTC
     * its evening falls in the next UTC day, east of it its morning in the previous one, and its
     * last second still counts. */
    describe.each(["America/Vancouver", "Asia/Tokyo", "UTC"])("in %s", (zone) => {
      let savedZone: string | undefined;
      beforeEach(() => {
        savedZone = process.env.TZ;
        process.env.TZ = zone;
      });
      afterEach(() => {
        if (savedZone === undefined) delete process.env.TZ;
        else process.env.TZ = savedZone;
      });

      test.each<[string, (day: string) => Record<string, string>, string[]]>([
        ["that day as start and end", (day) => ({ from_date: day, to_date: day }), ["last second", "evening", "morning", "midnight"]],
        ["that day as the end", (day) => ({ to_date: day }), ["last second", "evening", "morning", "midnight", "the night before"]],
        ["that day as the start", (day) => ({ from_date: day }), ["today", "last second", "evening", "morning", "midnight"]],
      ])("with no query lists the whole of a day asked as a date: %s", async (_name, dates, expected) => {
        const today = new Date();
        const at = (days: number, hour: number, minute = 0, second = 0, ms = 0) => new Date(today.getFullYear(), today.getMonth(), today.getDate() + days, hour, minute, second, ms).getTime();
        const exchanges: [string, number][] = [
          ["the night before", at(-2, 23)],
          ["midnight", at(-1, 0)],
          ["morning", at(-1, 2)],
          ["evening", at(-1, 22)],
          ["last second", at(-1, 23, 59, 59, 500)],
          ["today", at(0, 0)],
        ];
        for (const [name, dateMs] of exchanges) memory.rows.push(memoryRow(`${name} question`, `About ${name}`, dateMs, name));
        const yesterday = new Date(at(-1, 12));
        const day = `${yesterday.getFullYear()}-${String(yesterday.getMonth() + 1).padStart(2, "0")}-${String(yesterday.getDate()).padStart(2, "0")}`;
        const result = (await run(config.memorySearchTool, dates(day))) as { results: string; totalItems: number };
        expect(result.totalItems).toBe(expected.length);
        expect([...result.results.matchAll(/^\[AGENT\]: About (.+)$/gm)].map((m) => m[1])).toEqual(expected);
      });
    });

    /** A day is the user's whole local day however long daylight saving makes it (23 or 25 hours, or
     * starting at 01:00 where midnight is skipped), and a time given is that instant: each bound
     * included, the moment either side of it not. */
    describe("date bounds, exactly", () => {
      let savedZone: string | undefined;
      beforeEach(() => {
        savedZone = process.env.TZ;
      });
      afterEach(() => {
        if (savedZone === undefined) delete process.env.TZ;
        else process.env.TZ = savedZone;
      });

      const dayText = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

      /** The next day in `zone` that lasts `hours`, and, when `skipsMidnight`, starts after midnight. */
      function transitionDay(zone: string, hours: number, skipsMidnight: boolean): Date {
        process.env.TZ = zone;
        const today = new Date();
        for (let i = 0; i < transitionSearchDays; i += 1) {
          const start = new Date(today.getFullYear(), today.getMonth(), today.getDate() + i);
          const next = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1);
          if ((next.getTime() - start.getTime()) / (60 * minute) === hours && (start.getHours() !== 0) === skipsMidnight) return start;
        }
        throw new Error(`no ${hours}-hour day in ${zone}`);
      }

      /** Lists exactly the exchanges from `from` to `to` (milliseconds, both included). */
      async function expectListed(from: number, to: number, args: Record<string, string>): Promise<void> {
        const exchanges: [string, number][] = [["before", from - 1], ["start", from], ["inside", Math.floor((from + to) / 2)], ["end", to], ["after", to + 1]];
        for (const [name, dateMs] of exchanges) memory.rows.push(memoryRow(`${name} question`, name, dateMs, name));
        const result = (await run(config.memorySearchTool, args)) as { results: string };
        expect([...result.results.matchAll(/^\[AGENT\]: (.+)$/gm)].map((m) => m[1])).toEqual(["end", "inside", "start"]);
        expect(memory.rows).toHaveLength(exchanges.length);
      }

      /** A zone with a 23-hour and a 25-hour day every year. Not America/Vancouver: current time zone
       * data keeps it on UTC-7 all year, so it has no such day. */
      const clockChangeZone = "America/New_York";

      test.each<[string, number, boolean]>([
        [clockChangeZone, 23, false],
        [clockChangeZone, 25, false],
        ["America/Santiago", 23, true],
      ])("a day in %s of %s hours (midnight skipped: %s) is that whole day", async (zone, hours, skipsMidnight) => {
        const start = transitionDay(zone, hours, skipsMidnight);
        const next = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1);
        await expectListed(start.getTime(), next.getTime() - 1, { from_date: dayText(start), to_date: dayText(start) });
      });

      test.each(["", "Z", "+09:00"])("a time with offset %j is that instant", async (offset) => {
        process.env.TZ = "America/Vancouver";
        const day = dayText(new Date());
        const from = `${day}T10:15:00${offset}`;
        const to = `${day}T11:15:00${offset}`;
        await expectListed(Date.parse(from), Date.parse(to), { from_date: from, to_date: to });
      });
    });

    test("lists matches, newest first, each with its timestamp, date and text", async () => {
      keep(2, "budget");
      keep(1, "travel");
      const result = await run(config.memorySearchTool, { query: "budget" });
      const [newest, older] = memory.rows.filter((row) => row.content.includes("budget"));
      // A timestamp that passes as a card number reaches the model hidden; it is put back here only to compare the
      // listing (the restore itself is pinned in test/core/agent/privacyRoundTrip.test.ts).
      expect({ ...(result as object), results: modelLoop.restoredReply((result as { results: string }).results) }).toEqual({
        results: [
          `1. [timestamp: ${newest?.dateMs}] ${memoryDate(newest?.dateMs ?? 0)}\n${newest?.content}`,
          `2. [timestamp: ${older?.dateMs}] ${memoryDate(older?.dateMs ?? 0)}\n${older?.content}`,
        ].join("\n\n"),
        page: 1,
        totalPages: 1,
        totalItems: 2,
        hint: `Use ${config.memoryReadTool} with a timestamp value to get the full conversation.`,
      });
    });

    test("cuts each result's text to the preview length", async () => {
      memory.rows.push(memoryRow("long", "x".repeat(config.memorySearchPreviewLength * 2), now, "long"));
      const result = (await run(config.memorySearchTool, { query: "long" })) as { results: string };
      const text = result.results.split("\n").slice(1).join("\n");
      expect(text).toHaveLength(config.memorySearchPreviewLength);
    });

    /** The helper gives the words around a match, which can lie past the start of a long exchange: that passage is
     * what the result shows, its match marks removed and aligned with the exchange it came from by the round's filter
     * (an excerpt whose source is the exchange); a hit with an empty snippet shows the start of the exchange. */
    test("shows the helper's snippet without its marks, and the exchange's start for a hit with none", async () => {
      const content = `[USER]: ${"earlier words ".repeat(60)}\n\n[AGENT]: the launch is on Friday`;
      vi.spyOn(memory, "search").mockResolvedValue([
        { memId: "turn:matched", content, snippet: "…the \u0001launch\u0002 is on Friday", dateMs: now - day },
        { memId: "turn:plain", content, snippet: "", dateMs: now - 2 * day },
      ]);
      const result = (await run(config.memorySearchTool, { query: "launch" })) as { results: string };
      expect(modelLoop.restoredReply(result.results)).toBe(
        [
          `1. [timestamp: ${now - day}] ${memoryDate(now - day)}\n…the launch is on Friday`,
          `2. [timestamp: ${now - 2 * day}] ${memoryDate(now - 2 * day)}\n${content.slice(0, config.memorySearchPreviewLength)}`,
        ].join("\n\n"),
      );
    });

    /** A search asks the helper for the marks the filter removes; a listing (no query) has no snippets to mark. */
    test("a search asks for match marks the filter removes", async () => {
      keep(1, "budget");
      const search = vi.spyOn(memory, "search");
      await run(config.memorySearchTool, { query: "budget" });
      expect(search.mock.calls.map(([asked]) => asked.marks)).toEqual([true]);
    });

    /** A cued code on its own line: a snippet holding only the code, and one whose marks split it, are aligned with the
     * whole exchange, so the filter sees the cue: no part of the code, and no mark, reaches the model. The same
     * snippet shape of a plain exchange is sent as the helper cut it, marks removed (control). */
    test.each([
      ["…\u0001482193\u0002…", false],
      ["…48\u00012193\u0002\nthanks", false],
      ["…\u0001482193\u0002…", true],
    ])("a snippet %j of a code whose cue is on the line before (plain exchange: %s)", async (snippet, plain) => {
      const cue = plain ? "Your lucky number is:" : "Your verification code is:";
      const content = `[USER]: ${"earlier words ".repeat(10)}\n${cue}\n482193\nthanks`;
      vi.spyOn(memory, "search").mockResolvedValue([{ memId: "turn:code", content, snippet, dateMs: now - day }]);
      const result = (await run(config.memorySearchTool, { query: "482193" })) as { results: string };
      // The text after the result's header line (its timestamp can hold any digits).
      const shown = result.results.split("\n").slice(1).join("\n");
      for (const mark of ["\u0001", "\u0002"]) expect(shown).not.toContain(mark);
      if (plain) expect(shown).toBe("…482193…");
      else for (const part of ["482", "193"]) expect(shown).not.toContain(part);
    });

    /** The source limit holds for a hit with a snippet too: an exchange of exactly that length shows its snippet,
     * one unit more is withheld, never handed to the filter. */
    test.each([
      [0, false],
      [1, true],
    ])("a snippet's exchange %i unit(s) past the filter's source limit is withheld: %s", async (extra, withheld) => {
      const sources = testRecorder().config.toolSources;
      const end = " the launch is on Friday";
      const content = `[USER]: ${"w".repeat(sources.excerptSourceMaximumUnits - "[USER]: ".length - end.length + extra)}${end}`;
      vi.spyOn(memory, "search").mockResolvedValue([{ memId: "turn:long", content, snippet: "…the \u0001launch\u0002 is on Friday", dateMs: now - day }]);
      const result = (await run(config.memorySearchTool, { query: "launch" })) as { results: string };
      const shown = result.results.split("\n").slice(1).join("\n");
      expect(shown).toBe(withheld ? sources.notes.excerptWithheld : "…the launch is on Friday");
    });

    /** A snippet that is not the exchange's text (here marked with brackets, as a helper not asked for marks writes)
     * can't be aligned with it, so it is withheld with the filter's note, never sent as it came. */
    test("a snippet not found in its exchange is withheld", async () => {
      const sources = testRecorder().config.toolSources;
      const content = "[USER]: when is it?\n\n[AGENT]: the launch is on Friday";
      vi.spyOn(memory, "search").mockResolvedValue([{ memId: "turn:old", content, snippet: "…the [launch] is on Friday", dateMs: now - day }]);
      const result = (await run(config.memorySearchTool, { query: "launch" })) as { results: string };
      expect(modelLoop.restoredReply(result.results)).toBe(`1. [timestamp: ${now - day}] ${memoryDate(now - day)}\n${sources.notes.excerptWithheld}`);
    });

    /** The filter reads each whole exchange: a code the preview's cut runs through, whose cue is in the preview, and a
     * personal link the cut runs through, are sent in no part, through a search (hits with an empty snippet) and through
     * a listing (no query). A plain exchange's preview is unchanged (control). */
    test.each(["invoice", ""])("a value the preview's cut runs through is sent in no part (query %j)", async (query) => {
      const length = config.memorySearchPreviewLength;
      // `length` UTF-16 units of plain words, then `text`, with `at` in `text` landing on the cut.
      const across = (text: string, at: number) => `[USER]: invoice ${"w ".repeat((length - 16 - at) / 2)}${"w".repeat((length - 16 - at) % 2)}${text} and more words`;
      const code = across("Your verification code is 482193.", "Your verification code is 482".length);
      const link = across("Reset it at https://example.com/reset?token=Zq7mWp2vX9kLq4Ht now.", "Reset it at https://example.com/reset?tok".length);
      const plain = across("Your invoice is ready.", "Your invoice is re".length);
      expect([code.indexOf("482193") + 3, link.indexOf("?token=") + 4, plain.indexOf("ready") + 2]).toEqual([length, length, length]);
      memory.rows.push(
        { ...memoryRow("q", "a", now - day, "code"), content: code },
        { ...memoryRow("q", "a", now - 2 * day, "link"), content: link },
        { ...memoryRow("q", "a", now - 3 * day, "plain"), content: plain },
      );
      vi.spyOn(memory, "search").mockImplementation(async () =>
        memory.rows.map((row) => ({ memId: row.memId, content: row.content, snippet: "", dateMs: row.dateMs })),
      );
      const result = (await run(config.memorySearchTool, { query })) as { results: string };
      // Each row's listed timestamp is left out of the check: its digits follow the clock.
      const shown = result.results.replace(/\[timestamp: [^\n]*\]/gu, "");
      for (const part of ["482", "193", "token=", "Zq7"]) expect(shown).not.toContain(part);
      expect(result.results).toContain(`${plain.slice(0, length)}`);
    });

    /** The filter reads the whole exchange, so a value inside the preview whose cue lies past the cut is still found:
     * it is held back with its evidence. With no cue the same digits are no code and are shown (control). */
    test.each([
      ["is your verification code.", false],
      ["is your lucky number.", true],
    ])("a value in the preview followed past the cut by %j is shown: %s", async (after, shown) => {
      const length = config.memorySearchPreviewLength;
      const before = length - "[USER]: ".length - "482193 is ".length;
      const content = `[USER]: ${"w ".repeat(before / 2)}${"w".repeat(before % 2)}482193 ${after} And more words.`;
      expect(content.indexOf("482193 is ") + "482193 is ".length).toBe(length);
      vi.spyOn(memory, "search").mockResolvedValue([{ memId: "turn:code", content, snippet: "", dateMs: now - day }]);
      const result = (await run(config.memorySearchTool, { query: "w" })) as { results: string };
      expect(result.results.includes("482193")).toBe(shown);
      // The cut moves back out of the value's evidence (the value and its cue): no part of it is sent.
      // Its timestamp is left out of the check: its digits follow the clock.
      if (!shown) expect(result.results.replace(/\[timestamp: [^\n]*\]/gu, "")).not.toContain("482");
    });

    /** The source limit is exact: an exchange of exactly that length is previewed, one unit more is withheld. */
    test.each([
      [0, false],
      [1, true],
    ])("an exchange %i unit(s) past the filter's source limit is withheld: %s", async (extra, withheld) => {
      const sources = testRecorder().config.toolSources;
      const content = `[USER]: ${"w".repeat(sources.excerptSourceMaximumUnits - "[USER]: ".length + extra)}`;
      vi.spyOn(memory, "search").mockResolvedValue([{ memId: "turn:long", content, snippet: "", dateMs: now - day }]);
      const result = (await run(config.memorySearchTool, { query: "w" })) as { results: string };
      expect(result.results.includes(sources.notes.excerptWithheld)).toBe(withheld);
    });

    /** An exchange longer than the filter reads as an excerpt's source is shown as withheld, with the filter's note. */
    test("an exchange longer than the filter reads is shown as withheld", async () => {
      const sources = testRecorder().config.toolSources;
      const long = `[USER]: ${"w ".repeat(sources.excerptSourceMaximumUnits / 2)}`;
      vi.spyOn(memory, "search").mockResolvedValue([
        { memId: "turn:long", content: long, snippet: "", dateMs: now - day },
        { memId: "turn:short", content: "[USER]: a short one", snippet: "", dateMs: now - 2 * day },
      ]);
      const result = (await run(config.memorySearchTool, { query: "w" })) as { results: string };
      expect(modelLoop.restoredReply(result.results)).toBe(
        [
          `1. [timestamp: ${now - day}] ${memoryDate(now - day)}\n${sources.notes.excerptWithheld}`,
          `2. [timestamp: ${now - 2 * day}] ${memoryDate(now - 2 * day)}\n[USER]: a short one`,
        ].join("\n\n"),
      );
    });

    test("says when nothing matches", async () => {
      keep(3, "budget");
      expect(await run(config.memorySearchTool, { query: "holiday" })).toEqual({
        results: "No relevant memories found for this query.",
        page: 1,
        totalPages: 1,
        pageCount: 0,
        totalItems: 0,
      });
    });

    test("fetches its best matches once, and serves later pages from them", async () => {
      const total = config.memorySearchPageSize * 2 + 5;
      keep(total, "budget");
      const first = (await run(config.memorySearchTool, { query: "budget" })) as Record<string, unknown>;
      expect(first).toMatchObject({ page: 1, totalPages: 3, totalItems: total });
      expect(first.comment).toBe("There are more pages of results. To get the next page, call this tool again with page_index: 2");
      expect(listed(first.results)).toEqual(Array.from({ length: config.memorySearchPageSize }, (_, i) => i + 1));

      const last = (await run(config.memorySearchTool, { query: "budget", page_index: 3 })) as Record<string, unknown>;
      expect(last).toMatchObject({ page: 3, totalPages: 3 });
      expect(last.comment).toBeUndefined();
      expect(listed(last.results)).toEqual(Array.from({ length: 5 }, (_, i) => config.memorySearchPageSize * 2 + i + 1));

      expect(memory.searches).toEqual([
        { query: "budget", from: "", to: "", limit: config.memorySearchMaxResults, marks: true },
      ]);
    });

    // 100 everywhere, in pages of 20 (owner 2026-10-22, #245): past its 100 best matches the agent
    // refines the query rather than paging deeper.
    test("a search of more matches than 100 gives its 100 best, five pages of 20", async () => {
      keep(130, "budget");
      const first = (await run(config.memorySearchTool, { query: "budget" })) as Record<string, unknown>;
      expect(first).toMatchObject({ page: 1, totalPages: 5, totalItems: 100 });
      expect(listed(first.results)).toHaveLength(20);
      const last = (await run(config.memorySearchTool, { query: "budget", page_index: 5 })) as Record<string, unknown>;
      expect(last).toMatchObject({ page: 5, totalPages: 5 });
      expect(last.comment).toBeUndefined();
      expect(listed(last.results)).toEqual(Array.from({ length: 20 }, (_, i) => 81 + i));
      expect(memory.searches).toEqual([{ query: "budget", from: "", to: "", limit: 100, marks: true }]);
    });

    test("keeps a page asked for within the pages there are", async () => {
      keep(config.memorySearchPageSize + 1, "budget");
      expect(await run(config.memorySearchTool, { query: "budget", page_index: 99 })).toMatchObject({ page: 2 });
      expect(await run(config.memorySearchTool, { query: "budget", page_index: 0 })).toMatchObject({ page: 1 });
      expect(await run(config.memorySearchTool, { query: "budget", page_index: "2" })).toMatchObject({ page: 1 });
    });

    test("passes dates as ISO times to the millisecond, drops one that isn't a date, and searches afresh for other dates", async () => {
      keep(1, "budget");
      const from = new Date(now - 7 * day);
      await run(config.memorySearchTool, { query: "budget", from_date: from.toISOString(), to_date: "last week" });
      await run(config.memorySearchTool, { query: "budget", from_date: from.toISOString(), to_date: "last week" });
      await run(config.memorySearchTool, { query: "budget" });
      expect(memory.searches.map(({ from, to }) => ({ from, to }))).toEqual([
        { from: from.toISOString(), to: "" },
        { from: "", to: "" },
      ]);
    });

    test("a new set of tools searches afresh, as a new request does", async () => {
      keep(1, "budget");
      await run(config.memorySearchTool, { query: "budget" });
      tools = new MemoryTools(memory);
      await run(config.memorySearchTool, { query: "budget" });
      expect(memory.searches).toHaveLength(2);
    });

    test("reports a failed search as the tool's error", async () => {
      memory.failing = true;
      expect(await run(config.memorySearchTool, { query: "budget" })).toEqual({ error: "memory search failed" });
      // Not kept: the next call searches again.
      memory.failing = false;
      keep(1, "budget");
      expect(await run(config.memorySearchTool, { query: "budget" })).toMatchObject({ totalItems: 1 });
    });

    /** As Thunderbird's tool: a query the helper refuses comes back with the helper's reason, so the
     * model can rephrase it rather than retry it; the reason quotes the query, so no error log line
     * carries it. */
    test.each(["50% discount", "re: invoice", "budget AND (meeting OR call)"])("gives the helper's reason for a query it refuses (%s)", async (query) => {
      const error = vi.spyOn(log, "error").mockImplementation(() => {});
      expect(await run(config.memorySearchTool, { query })).toEqual({ error: `memory search failed: fts5: syntax error near "${query}"` });
      expect(error.mock.calls.flat().filter((line) => String(line).includes(query))).toEqual([]);
      expect(error).toHaveBeenCalledWith(`MemoryTools: ${config.memorySearchTool} failed: MemoryError(memorySearch)`);
      error.mockRestore();
    });
  });

  describe(config.memoryReadTool, () => {
    test.each([[{}], [{ timestamp: 0 }], [{ timestamp: -5 }], [{ timestamp: "" }], [{ timestamp: "soon" }], [{ timestamp: "0" }], [{ timestamp: Number.NaN }]])("needs a timestamp (%o)", async (args) => {
      expect(await run(config.memoryReadTool, args)).toEqual({
        error: `Invalid or missing timestamp. Use a timestamp value from ${config.memorySearchTool} results.`,
      });
    });

    test("reads the exchanges within ten minutes of the timestamp, oldest first", async () => {
      const at = now - day;
      memory.rows.push(memoryRow("near after", "a", at + 9 * minute, "1"), memoryRow("far", "b", at - 11 * minute, "2"), memoryRow("near before", "c", at - 9 * minute, "3"));
      const read = await run(config.memoryReadTool, { timestamp: at });
      expect(read).toBe(
        [
          `--- Conversation from ${memoryDate(at - 9 * minute)} ---\n[USER]: near before\n\n[AGENT]: c`,
          `--- Conversation from ${memoryDate(at + 9 * minute)} ---\n[USER]: near after\n\n[AGENT]: a`,
        ].join("\n\n"),
      );
    });

    test("reads a timestamp given as its digits in text, as a number", async () => {
      const at = now - day;
      memory.rows.push(memoryRow("near", "a", at + minute, "1"));
      expect(await run(config.memoryReadTool, { timestamp: String(at) })).toBe(await run(config.memoryReadTool, { timestamp: at }));
      expect(await run(config.memoryReadTool, { timestamp: String(at) })).toContain("[USER]: near");
    });

    /** A listed timestamp of 13 digits that passes the Luhn check is a card number to the filter: the model sees a
     * placeholder, writes it in its call as text, and the call's restored argument is the timestamp's digits. */
    test("reads an exchange whose listed timestamp the filter hid, through the model's call restored", async () => {
      let at = now - day;
      while (!passesLuhn(String(at))) at -= 1;
      expect(String(at)).toHaveLength(13);
      memory.rows.push(memoryRow("card-shaped moment", "a", at, "1"));

      const listing = (await run(config.memorySearchTool, {})) as { results: string };
      expect(listing.results).not.toContain(String(at));
      const placeholder = /\[timestamp: (\[CARD_[^\]\s]+\])\]/.exec(listing.results)?.[1];
      expect(placeholder).toBeDefined();
      const prepared = modelLoop.preparedCall({ id: "call-0", function: { name: config.memoryReadTool, arguments: JSON.stringify({ timestamp: placeholder }) } });
      if (!("call" in prepared)) throw new Error(`the call was refused: ${prepared.code}`);
      const args = JSON.parse(prepared.call.function.arguments) as Record<string, unknown>;
      expect(args).toEqual({ timestamp: String(at) });

      expect(await run(config.memoryReadTool, args)).toContain("[USER]: card-shaped moment");
    });

    test("takes a wider window when asked, as a number or as text", async () => {
      const at = now - day;
      memory.rows.push(memoryRow("far", "b", at - 25 * minute, "2"));
      expect(await run(config.memoryReadTool, { timestamp: at, tolerance_minutes: "30" })).toContain("[USER]: far");
      expect(await run(config.memoryReadTool, { timestamp: at, tolerance_minutes: -5 })).toBe("No conversation found around this timestamp.");
    });

    test("gives at most twenty exchanges, or as many as asked, centred on the closest", async () => {
      const at = now - day;
      for (let i = -15; i <= 15; i += 1) memory.rows.push(memoryRow(`turn ${i}`, "ok", at + i * 1_000, String(i)));
      const turns = (text: unknown) => [...String(text).matchAll(/\[USER\]: turn (-?\d+)/g)].map((m) => Number(m[1]));
      expect(turns(await run(config.memoryReadTool, { timestamp: at }))).toEqual(Array.from({ length: config.memoryReadMaxTurns }, (_, i) => i - 10));
      expect(turns(await run(config.memoryReadTool, { timestamp: at + 2_000, max_turns: 3 }))).toEqual([1, 2, 3]);
      // At either edge, the window still holds as many as asked.
      expect(turns(await run(config.memoryReadTool, { timestamp: at - 15_000, max_turns: 4.7 }))).toEqual([-15, -14, -13, -12]);
      expect(turns(await run(config.memoryReadTool, { timestamp: at + 15_000, max_turns: 4 }))).toEqual([12, 13, 14, 15]);
      // Less than one asked is one, as Thunderbird's tool gives.
      expect(turns(await run(config.memoryReadTool, { timestamp: at, max_turns: 0.5 }))).toEqual([0]);
    });

    test("says when nothing is near, and marks an empty row", async () => {
      expect(await run(config.memoryReadTool, { timestamp: now })).toBe("No conversation found around this timestamp.");
      memory.rows.push({ ...memoryRow("x", "y", now, "e"), content: "" });
      expect(await run(config.memoryReadTool, { timestamp: now })).toBe(`--- Conversation from ${memoryDate(now)} ---\n(empty)`);
    });

    test("reports a failed read as the tool's error", async () => {
      memory.failing = true;
      expect(await run(config.memoryReadTool, { timestamp: now })).toEqual({ error: "Failed to read memory: Something went wrong. Try again." });
    });

    test("gives the helper's reason when it refuses a read, as Thunderbird's tool does", async () => {
      const error = vi.spyOn(log, "error").mockImplementation(() => {});
      memory.read = () => Promise.reject(new MemoryError("memoryRead", "database is locked"));
      expect(await run(config.memoryReadTool, { timestamp: now })).toEqual({ error: "memory read failed: database is locked" });
      expect(error).toHaveBeenCalledWith(`MemoryTools: ${config.memoryReadTool} failed: MemoryError(memoryRead)`);
      error.mockRestore();
    });
  });

  /** A memory row is stored AI text: its hidden values stand as keyed ids, and the helper returns the row's own entries
   * with it. Each tool writes a row (or a preview of it) through the round's recorder with those entries, so its ids
   * are carried: the model reads the id, never the value, and an answer naming it decodes. A row with no entries (kept
   * by an older helper) goes as fresh text. */
  describe("a stored row", () => {
    // An id made under another key: carried only because the row holds its entry.
    const otherKey = Uint8Array.from({ length: 32 }, (_, i) => 255 - i);
    const id = keyedId(otherKey, "CODE", "482193", bundledEngine().config.id) as string;
    const entry = { kind: "CODE", id, value: "482193" };
    const at = now - day;
    const stored = (agent: string, values = [entry]) => memory.rows.push(memoryRow("what was it?", agent, at, "stored", values));

    test(`${config.memoryReadTool} carries the row's own ids and sends no value`, async () => {
      stored(`Your code is [CODE_${id}].`);
      const output = String(await run(config.memoryReadTool, { timestamp: at }));
      expect(output).toContain(`Your code is [CODE_${id}].`);
      expect(output).not.toContain("482193");
      expect(modelLoop.restoredReply(`It was [CODE_${id}].`)).toBe("It was 482193.");
    });

    test(`${config.memoryReadTool} sends a row with no entries as fresh text: a value in it is hidden, an id is a literal`, async () => {
      memory.rows.push(memoryRow("Your verification code is 482193.", `It is [CODE_${id}].`, at, "plain"));
      const output = String(await run(config.memoryReadTool, { timestamp: at }));
      expect(output).toContain("[USER]: Your verification code is [CODE_");
      expect(output).not.toContain("482193");
      expect(output).not.toContain(`[CODE_${id}]`);
      expect(output).toMatch(/It is \[TEXT_[0-9a-z]+\]\./);
    });

    test(`${config.memorySearchTool}'s listing carries a row's own ids in its preview`, async () => {
      stored(`Your code is [CODE_${id}].`);
      const { results } = (await run(config.memorySearchTool, {})) as { results: string };
      expect(results).toContain(`Your code is [CODE_${id}].`);
      expect(results).not.toContain("482193");
      expect(modelLoop.restoredReply(results)).toContain("Your code is 482193.");
    });

    test(`${config.memorySearchTool}'s listing cuts a long row with entries only outside its ids`, async () => {
      const lead = "x".repeat(config.memorySearchPreviewLength - "[USER]: what was it?\n\n[AGENT]: ".length - 4);
      stored(`${lead} [CODE_${id}] and more after it.`);
      const { results } = (await run(config.memorySearchTool, {})) as { results: string };
      expect(results).not.toContain("482193");
      expect(results).not.toMatch(/\[CODE_(?![0-9a-z]{10}\])/);
      expect(results).toContain(config.memorySearchExcerptMarks.ellipsis);
    });

    /** A restored call also searches the ids its model-form query holds (the memory helper ORs them into its words),
     * so a row keeping the value as its id is found; a call with nothing restored, and a listing, send none. */
    test(`${config.memorySearchTool} searches the restored query and the ids of its model form`, async () => {
      stored(`Your code is [CODE_${id}].`);
      memory.rows.push(memoryRow("my code is 482193", "noted", at - minute, "plain"));
      const recorder = testRecorder();
      const answer = await tools.run(config.memorySearchTool, { query: "482193" }, recorder, { query: `[CODE_${id.toUpperCase()}] [CODE_${id}]` });
      expect(memory.searches.at(-1)).toMatchObject({ query: "482193", ids: [id] });
      expect((JSON.parse(roundOutput(answer, recorder)) as { totalItems: number }).totalItems).toBe(2);
      await tools.run(config.memorySearchTool, { query: "482193" }, testRecorder());
      expect(memory.searches.at(-1)?.query).toBe("482193");
      expect(memory.searches.at(-1)?.ids).toBeUndefined();
      await tools.run(config.memorySearchTool, {}, testRecorder(), { query: `[CODE_${id}]` });
      expect(memory.searches.at(-1)?.ids).toBeUndefined();
    });

    test(`${config.memorySearchTool}'s match carries a row's own ids in its snippet`, async () => {
      stored(`Your code is [CODE_${id}].`);
      const search = memory.search.bind(memory);
      memory.search = async (asked) => (await search(asked)).map((hit) => ({ ...hit, snippet: hit.content.replace("code", "\u0001code\u0002") }));
      const { results } = (await run(config.memorySearchTool, { query: "code" })) as { results: string };
      expect(results).toContain(`Your code is [CODE_${id}].`);
      expect(results).not.toContain("482193");
      expect(modelLoop.restoredReply(results)).toContain("Your code is 482193.");
    });
  });
});
