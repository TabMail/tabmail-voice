// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ScreenExclusions } from "../../../src/core/dictation/excludedSites.js";
import { CorrectionWatch } from "../../../src/core/dictionary/correctionWatch.js";

const interval = 100;
const duration = 1_000;
const pid = 42;
const pasted = "Please forward the Zivora contract today.";
const none: ScreenExclusions = { apps: [], sites: [] };
const vault: ScreenExclusions = { apps: ["org.example.vault"], sites: ["example.com"] };
const corrected = "Please forward the Xyvora contract today.";

/** A field the test edits, read as the field reader would read it (of the target the watch was
 * given), and the words learned. */
function setup(initial: string | null = pasted) {
  // `delay`: how long each read takes, its text as the field was when the read began.
  // `starts`: when each read began, by the clock the watch keeps.
  const field = { value: initial as string | null, reads: 0, pids: [] as number[], excluded: [] as ScreenExclusions[], fails: false, delay: 0, starts: [] as number[] };
  const learned: string[][] = [];
  const watch = new CorrectionWatch(
    {
      value: async (readPid, exclusions) => {
        field.reads += 1;
        field.starts.push(performance.now());
        field.pids.push(readPid);
        field.excluded.push(exclusions);
        if (field.fails) throw new Error("helper gone");
        const value = field.value;
        if (field.delay > 0) await new Promise((resolve) => setTimeout(resolve, field.delay));
        return value;
      },
    },
    (words) => learned.push(words),
    interval,
    duration,
  );
  return { field, learned, watch };
}

/** One poll, and the read it makes. */
const poll = () => vi.advanceTimersByTimeAsync(interval);

/** Learns the user's corrections of the pasted text: the one the field settles on, when the watch
 * ends (ADR-DESK-038). */
describe("CorrectionWatch", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  /** Every read of the field carries the apps and websites excluded from screen reading as the dictation started,
   * so the helper reads none of them; a field it won't read (null) ends the watch, nothing learned. */
  test("every read carries the dictation's excluded apps and websites, and an app not read teaches nothing", async () => {
    const { field, learned, watch } = setup();
    watch.watch(pid, pasted, vault);
    await poll();
    await poll();
    expect(field.excluded).toEqual([{ apps: ["org.example.vault"], sites: ["example.com"] }, { apps: ["org.example.vault"], sites: ["example.com"] }]);

    field.value = null;
    await poll();
    await vi.advanceTimersByTimeAsync(duration);
    watch.stop();
    expect(field.reads).toBe(3);
    expect(learned).toEqual([]);
  });

  /** A terminal's field is the box around its cursor, its rows joined by the core's breaks (U+2029):
   * a dictation a full-screen program wrapped at a word, its next row indented, is found and its
   * correction learned, as is one a shell wrapped inside a word. */
  test("learns a correction in a terminal's box, across the rows the terminal wrapped", async () => {
    const box = (text: string) => `> ${text.replace("Zivora ", "Zivora\u2029  ").replace("Xyvora ", "Xyvora\u2029  ")}`;
    const { field, learned, watch } = setup(box(pasted));
    watch.watch(pid, pasted, none);
    await poll();
    field.value = box(corrected);
    await poll();
    await poll();
    watch.stop();
    expect(learned).toEqual([["Xyvora"]]);

    const shell = setup("$ Please forward the Zivora con\u2029tract today.");
    shell.watch.watch(pid, pasted, none);
    await poll();
    shell.field.value = "$ Please forward the Xyvora con\u2029tract today.";
    await poll();
    await poll();
    shell.watch.stop();
    expect(shell.learned).toEqual([["Xyvora"]]);
  });

  /** The whole-row rule is a terminal's: a field without rows learns what it teaches though it is not
   * in the field as written (the words of a respelling, read apart by two spaces). */
  test("a field without rows learns a respelling not written as one", async () => {
    const dictated = "Please forward the zivora corp contract today.";
    const { field, learned, watch } = setup(dictated);
    watch.watch(pid, dictated, none);
    await poll();
    field.value = "Please forward the Xyvora  Corp contract today.";
    await poll();
    await poll();
    watch.stop();
    expect(learned).toEqual([["Xyvora Corp"]]);
  });

  /** A shell wraps its line at a column, and an edit that changes a word's length moves every wrap
   * after it: a word the terminal split, or two words a wrap at a blank runs together, is never
   * learned. While the field has rows, only a word read whole on one row is (the core's breaks
   * joined differently each read would teach words that were never typed). */
  test("learns only words read whole on a row of a terminal the user's edit rewrapped", async () => {
    const dictated = "Ask Steven to send the legal team the contract today and tell them we are ready";
    const fixed = dictated.replace("Steven", "Stephen");
    // The rows of a shell `width` columns wide, as the core cuts them: trailing blanks dropped.
    const wrapped = (text: string, width: number) => {
      const line = `$ git commit -m "${text}`;
      const rows: string[] = [];
      for (let at = 0; at < line.length; at += width) rows.push(line.slice(at, at + width).trimEnd());
      return rows.join("\u2029");
    };
    const outcomes = new Set<string>();
    for (let width = 12; width <= 80; width += 1) {
      const { field, learned, watch } = setup(wrapped(dictated, width));
      watch.watch(pid, dictated, none);
      await poll();
      field.value = wrapped(fixed, width);
      await poll();
      await poll();
      watch.stop();
      outcomes.add(JSON.stringify(learned));
    }
    expect([...outcomes].sort()).toEqual([JSON.stringify([]), JSON.stringify([["Stephen"]])].sort());
  });

  /** Only the core's breaks are joined: a field whose own line break falls inside the pasted text
   * does not hold it, and teaches nothing. */
  test("never joins a field's own line breaks", async () => {
    const { field, learned, watch } = setup("Please forward the Zivora\ncontract today.");
    watch.watch(pid, pasted, none);
    await poll();
    field.value = "Please forward the Xyvora\ncontract today.";
    await poll();
    await poll();
    watch.stop();
    expect(learned).toEqual([]);
  });

  /** A dictation of paragraphs, an empty line between them, read from an editor whose text leaves its
   * empty lines out, break and all (Chrome's rich editors on macOS: each line a block, an empty line a
   * block with nothing in it), is found and its correction learned; so is one with several empty lines
   * or a line of blanks between them. A field that keeps its empty lines (the other platforms) is read
   * as it is. */
  test("learns a correction in a field read without its empty lines", async () => {
    const paragraphs = "Please forward the Zivora contract today.\n\nThe signed copy follows.";
    const dropped = (text: string) => `Hello team,\n${text.replace("\n\n", "\n")}\nBest regards`;
    const chrome = setup(dropped(paragraphs));
    chrome.watch.watch(pid, paragraphs, none);
    await poll();
    chrome.field.value = dropped(paragraphs.replace("Zivora", "Xyvora"));
    await poll();
    await poll();
    chrome.watch.stop();
    expect(chrome.learned).toEqual([["Xyvora"]]);

    for (const dictated of [paragraphs.replace("\n\n", "\n\n\n"), paragraphs.replace("\n\n", "\n  \n")]) {
      const { field, learned, watch } = setup(`Hello team,\n${paragraphs.replace("\n\n", "\n")}`);
      watch.watch(pid, dictated, none);
      await poll();
      field.value = `Hello team,\n${paragraphs.replace("\n\n", "\n").replace("Zivora", "Xyvora")}`;
      await poll();
      await poll();
      watch.stop();
      expect(learned).toEqual([["Xyvora"]]);
    }

    const kept = setup(`Hello team,\n${paragraphs}`);
    kept.watch.watch(pid, paragraphs, none);
    await poll();
    kept.field.value = `Hello team,\n${paragraphs.replace("Zivora", "Xyvora")}`;
    await poll();
    await poll();
    kept.watch.stop();
    expect(kept.learned).toEqual([["Xyvora"]]);
  });

  /** Read without its empty lines, a correction the user undoes teaches nothing: the field back as it
   * was holds the pasted text again. */
  test("a correction undone in a field read without its empty lines teaches nothing", async () => {
    const paragraphs = "Please forward the Zivora contract today.\n\nThe signed copy follows.";
    const read = paragraphs.replace("\n\n", "\n");
    const { field, learned, watch } = setup(read);
    watch.watch(pid, paragraphs, none);
    await poll();
    field.value = read.replace("Zivora", "Xyvora");
    await poll();
    await poll();
    field.value = read;
    await poll();
    await poll();
    watch.stop();
    expect(learned).toEqual([]);
  });

  /** Empty lines count as one break, never as none: two paragraphs read as one line, or one line read
   * as two paragraphs, do not hold the pasted text, and teach nothing. */
  test("a run of empty lines is still a line break", async () => {
    const paragraphs = "Please forward the Zivora contract today.\n\nThe signed copy follows.";
    const oneLine = paragraphs.replace("\n\n", " ");
    for (const [dictated, read] of [[paragraphs, oneLine], [oneLine, paragraphs]] as const) {
      const { field, learned, watch } = setup(read);
      watch.watch(pid, dictated, none);
      await poll();
      field.value = read.replace("Zivora", "Xyvora");
      await poll();
      await poll();
      watch.stop();
      expect(learned).toEqual([]);
    }
  });

  /** A correction that has stayed for an interval is learned once the watch ends (here, the next
   * dictation's key-down), and only once. */
  test("learns a correction that stayed, when the watch ends", async () => {
    const { field, learned, watch } = setup();
    watch.watch(pid, pasted, none);
    await poll();
    field.value = corrected;
    await poll();
    await poll();
    await poll();
    expect(learned).toEqual([]);
    watch.stop();
    expect(learned).toEqual([["Xyvora"]]);
    watch.stop();
    await vi.advanceTimersByTimeAsync(duration);
    expect(learned).toEqual([["Xyvora"]]);
    expect(new Set(field.pids)).toEqual(new Set([pid]));
  });

  /** A pause in the middle of an edit is a settled field too; only the edit the field ends on is
   * learned, never a spelling on the way to it, and an edit undone teaches nothing. */
  test.each([
    ["Sync the tab mail inbox.", ["Sync the tabmail inbox.", "Sync the TabMail inbox."], ["TabMail"]],
    [pasted, ["Please forward the Xyvor contract today."], ["Xyvora"]],
    [pasted, ["Please forward the Ziv contract today."], ["Xyvora"]],
    [pasted, ["Please forward the Xyvora contract today."], []],
  ])("only the edit the field ends on is learned: %s", async (text, steps, words) => {
    const { field, learned, watch } = setup(text);
    watch.watch(pid, text, none);
    await poll();
    for (const step of steps) {
      field.value = step;
      await poll();
      await poll();
    }
    field.value = words.length === 0 ? text : text.replace(/tab mail|Zivora/, words[0]!);
    await poll();
    await poll();
    watch.stop();
    expect(learned).toEqual(words.length === 0 ? [] : [words]);
  });

  /** A correction kept is learned though the field then empties (the message sent) or shows other
   * text (focus moved on); undone, with words added after it, it teaches nothing. */
  test.each([
    ["", ["Xyvora"]],
    ["Something else entirely.", ["Xyvora"]],
    [`${pasted} Thanks!`, []],
  ])("after a correction settles, a field reading %j learns %j", async (after, words) => {
    const { field, learned, watch } = setup();
    watch.watch(pid, pasted, none);
    await poll();
    field.value = corrected;
    await poll();
    await poll();
    field.value = after;
    await poll();
    await poll();
    watch.stop();
    expect(learned).toEqual(words.length === 0 ? [] : [words]);
  });

  /** A spelling paused on, then changed or undone and sent before that change stayed, teaches nothing:
   * only a spelling the field held at the end of the edit is learned. */
  test.each([
    ["Please forward the Xyvor contract today.", corrected],
    [corrected, pasted],
  ])("paused on %j, then changed and sent at once, teaches nothing", async (paused, last) => {
    const { field, learned, watch } = setup();
    watch.watch(pid, pasted, none);
    await poll();
    field.value = paused;
    await poll();
    await poll();
    field.value = last;
    await poll();
    field.value = "";
    await poll();
    await poll();
    watch.stop();
    expect(learned).toEqual([]);
  });

  /** Text typed after a correction, read before it stays, keeps the correction. */
  test("a correction then words added and sent at once is learned", async () => {
    const { field, learned, watch } = setup();
    watch.watch(pid, pasted, none);
    await poll();
    field.value = corrected;
    await poll();
    await poll();
    field.value = `${corrected} Thanks`;
    await poll();
    field.value = "";
    await poll();
    await poll();
    watch.stop();
    expect(learned).toEqual([["Xyvora"]]);
  });

  /** While the user is still typing the field changes at every read: nothing is compared until it
   * holds still. */
  test("a field still changing is not compared", async () => {
    const { field, learned, watch } = setup();
    watch.watch(pid, pasted, none);
    await poll();
    for (const partial of ["Please forward the X contract today.", "Please forward the Xy contract today.", "Please forward the Xyv contract today."]) {
      field.value = partial;
      await poll();
    }
    expect(learned).toEqual([]);
    field.value = corrected;
    await poll();
    await poll();
    watch.stop();
    expect(learned).toEqual([["Xyvora"]]);
  });

  /** The paste may not have landed at the first read: the field before any edit is the first one that
   * holds the pasted text. */
  test("waits for the pasted text to be in the field", async () => {
    const { field, learned, watch } = setup("");
    watch.watch(pid, pasted, none);
    await poll();
    await poll();
    field.value = pasted;
    await poll();
    field.value = corrected;
    await poll();
    await poll();
    watch.stop();
    expect(learned).toEqual([["Xyvora"]]);
  });

  /** Words added after the paste settle as an edit, but respell nothing. */
  test("an edit that respells nothing teaches nothing", async () => {
    const { field, learned, watch } = setup();
    watch.watch(pid, pasted, none);
    await poll();
    field.value = `${pasted} Thanks!`;
    await poll();
    await poll();
    expect(field.reads).toBe(3);
    watch.stop();
    expect(learned).toEqual([]);
  });

  test("a field that never holds the pasted text teaches nothing", async () => {
    const { field, learned, watch } = setup("Something else.");
    watch.watch(pid, pasted, none);
    await poll();
    field.value = "Something else, Xyvora.";
    await vi.advanceTimersByTimeAsync(duration);
    watch.stop();
    expect(learned).toEqual([]);
  });

  /** At the end of its duration the watch stops reading and learns the correction the field
   * settled on; one made after it is not learned. */
  test("learns when its duration ends", async () => {
    const { field, learned, watch } = setup();
    watch.watch(pid, pasted, none);
    await poll();
    field.value = corrected;
    await vi.advanceTimersByTimeAsync(duration - 2 * interval);
    expect(learned).toEqual([]);
    await poll();
    expect(learned).toEqual([["Xyvora"]]);
    expect(field.reads).toBe(duration / interval);
  });

  test("stops reading after its duration", async () => {
    const { field, learned, watch } = setup();
    watch.watch(pid, pasted, none);
    await vi.advanceTimersByTimeAsync(duration);
    expect(field.reads).toBe(duration / interval);
    field.value = corrected;
    await vi.advanceTimersByTimeAsync(duration);
    expect(field.reads).toBe(duration / interval);
    expect(learned).toEqual([]);
  });

  /** The watch lasts its duration, however long each read takes (a rich editor's can take seconds):
   * no read starts after it, the last one starts when the next would not fit, and an edit made after
   * it is never learned. */
  test.each([2.1, 3.4])("no read starts after its duration with reads of %f intervals each", async (cost) => {
    const { field, learned, watch } = setup();
    field.delay = cost * interval;
    const began = performance.now();
    watch.watch(pid, pasted, none);
    await vi.advanceTimersByTimeAsync(duration + interval + field.delay);
    const reads = field.reads;
    const starts = field.starts.map((start) => start - began);
    expect(starts.length).toBeGreaterThan(1);
    expect(Math.max(...starts)).toBeLessThanOrEqual(duration);
    expect(starts.at(-1)! + field.delay + interval).toBeGreaterThan(duration);
    field.value = corrected;
    await vi.advanceTimersByTimeAsync(10 * duration);
    expect(field.reads).toBe(reads);
    expect(learned).toEqual([]);
  });

  /** A poll that wakes late, past the duration (a busy app), reads nothing more, though the last read
   * ended in time for one more: however little late, from a millisecond to a whole poll. */
  test.each([1, interval])("a poll that wakes %d ms after its duration reads no more", async (lateness) => {
    const { field, learned, watch } = setup();
    // The clock the watch keeps jumps ahead while it sleeps after the read just before its end.
    const clock = performance.now.bind(performance);
    let late = 0;
    const now = vi.spyOn(performance, "now").mockImplementation(() => clock() + late);
    try {
      const began = performance.now();
      watch.watch(pid, pasted, none);
      await vi.advanceTimersByTimeAsync(duration - interval);
      expect(field.reads).toBe(duration / interval - 1);
      setTimeout(() => (late = lateness), interval / 2);
      field.value = corrected;
      await vi.advanceTimersByTimeAsync(10 * duration);
      expect(field.reads).toBe(duration / interval - 1);
      expect(Math.max(...field.starts.map((start) => start - began))).toBeLessThanOrEqual(duration);
      expect(learned).toEqual([]);
    } finally {
      now.mockRestore();
    }
  });

  /** A read that started within the duration and answers after it still counts: the correction it
   * settles is learned once, when it answers. */
  test("a slow read started in time settles a correction after the duration", async () => {
    const { field, learned, watch } = setup();
    field.delay = 3.4 * interval;
    const began = performance.now();
    watch.watch(pid, pasted, none);
    await vi.advanceTimersByTimeAsync(interval + field.delay + interval / 10);
    field.value = corrected;
    await vi.advanceTimersByTimeAsync(duration - (interval + field.delay + interval / 10) + field.delay - interval);
    expect(learned).toEqual([]);
    await vi.advanceTimersByTimeAsync(interval);
    expect(learned).toEqual([["Xyvora"]]);
    await vi.advanceTimersByTimeAsync(10 * duration);
    expect(Math.max(...field.starts.map((start) => start - began))).toBeLessThanOrEqual(duration);
    expect(field.starts.length).toBe(3);
    expect(learned).toEqual([["Xyvora"]]);
  });

  /** A poll that wakes late, past the duration, reads no more but learns the correction already
   * settled, once: from a millisecond late to a whole poll. */
  test.each([1, interval])("a poll that wakes %d ms after its duration learns what the field settled on", async (lateness) => {
    const { field, learned, watch } = setup();
    const clock = performance.now.bind(performance);
    let late = 0;
    const now = vi.spyOn(performance, "now").mockImplementation(() => clock() + late);
    try {
      watch.watch(pid, pasted, none);
      await poll();
      field.value = corrected;
      await vi.advanceTimersByTimeAsync(duration - 2 * interval);
      expect(learned).toEqual([]);
      setTimeout(() => (late = lateness), interval / 2);
      await vi.advanceTimersByTimeAsync(10 * duration);
      expect(field.reads).toBe(duration / interval - 1);
      expect(learned).toEqual([["Xyvora"]]);
    } finally {
      now.mockRestore();
    }
  });

  /** A watch that wakes after its duration, though a new watch has begun, leaves the new one alone:
   * it is ended, not over. */
  test("an ended watch waking late leaves the new watch alone", async () => {
    const { field, learned, watch } = setup();
    const clock = performance.now.bind(performance);
    let late = 0;
    const now = vi.spyOn(performance, "now").mockImplementation(() => clock() + late);
    try {
      watch.watch(pid, pasted, none);
      await vi.advanceTimersByTimeAsync(duration - interval / 2);
      late = 1;
      field.value = "Meet Brevale.";
      watch.watch(7, "Meet Brevale.", none);
      await vi.advanceTimersByTimeAsync(interval);
      field.value = "Meet Brevalle.";
      await poll();
      await poll();
      watch.stop();
      expect(field.pids.filter((read) => read === 7)).toHaveLength(3);
      expect(learned).toEqual([["Brevalle"]]);
    } finally {
      now.mockRestore();
    }
  });

  /** No field to read (a password field, one too long, none focused), or a failed read: the watch
   * ends. */
  test.each([
    ["no field", (field: { value: string | null; fails: boolean }) => (field.value = null)],
    ["a failed read", (field: { value: string | null; fails: boolean }) => (field.fails = true)],
  ])("%s ends the watch", async (_label, fail) => {
    const { field, learned, watch } = setup();
    watch.watch(pid, pasted, none);
    await poll();
    fail(field);
    await poll();
    const reads = field.reads;
    field.value = corrected;
    field.fails = false;
    await vi.advanceTimersByTimeAsync(duration);
    expect(field.reads).toBe(reads);
    watch.stop();
    expect(learned).toEqual([]);
  });

  /** A field it can no longer read (focus moved to a password field, say) ends the watch, learning
   * the correction the field had settled on. */
  test("the end of the field learns what it settled on", async () => {
    const { field, learned, watch } = setup();
    watch.watch(pid, pasted, none);
    await poll();
    field.value = corrected;
    await poll();
    await poll();
    field.value = null;
    expect(learned).toEqual([]);
    await poll();
    expect(learned).toEqual([["Xyvora"]]);
  });

  /** The next dictation's key-down stops the watch, so its paste is never taken for a correction. */
  test("stop ends the watch", async () => {
    const { field, learned, watch } = setup();
    watch.watch(pid, pasted, none);
    await poll();
    watch.stop();
    field.value = corrected;
    await vi.advanceTimersByTimeAsync(duration);
    expect(field.reads).toBe(1);
    watch.stop();
    expect(learned).toEqual([]);
  });

  /** A stop while a read is on its way: its answer is dropped, though it would have settled an edit. */
  test("a read answered after stop is dropped", async () => {
    let answer: (value: string) => void = () => {};
    const learned: string[][] = [];
    let reads = 0;
    const watch = new CorrectionWatch(
      {
        value: (): Promise<string> => {
          reads += 1;
          if (reads === 1) return Promise.resolve(pasted);
          if (reads === 2) return Promise.resolve(corrected);
          return new Promise((resolve) => (answer = resolve));
        },
      },
      (words) => learned.push(words),
      interval,
      duration,
    );
    watch.watch(pid, pasted, none);
    await poll();
    await poll();
    await poll();
    watch.stop();
    answer(corrected);
    await vi.advanceTimersByTimeAsync(duration);
    watch.stop();
    expect(reads).toBe(3);
    expect(learned).toEqual([]);
  });

  /** A new watch replaces the last, learning what the last settled on: only the new one reads. */
  test("a new watch ends the last", async () => {
    const { field, learned, watch } = setup();
    watch.watch(pid, pasted, none);
    await poll();
    field.value = corrected;
    await poll();
    await poll();
    watch.watch(7, "Meet Brevale.", none);
    expect(learned).toEqual([["Xyvora"]]);
    field.value = "Meet Brevale.";
    await poll();
    field.value = "Meet Brevalle.";
    await poll();
    await poll();
    watch.stop();
    expect(field.pids).toEqual([pid, pid, pid, 7, 7, 7]);
    expect(learned).toEqual([["Xyvora"], ["Brevalle"]]);
  });
});
