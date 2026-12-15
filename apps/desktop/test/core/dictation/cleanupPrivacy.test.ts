// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { describe, expect, test } from "vitest";
import { DictationCleanup } from "../../../src/core/dictation/cleanup.js";
import { type DictationInputs, filteredDictation, filteredFitting, holds, scanText, sendable } from "../../../src/core/dictation/cleanupPrivacy.js";
import * as config from "../../../src/core/config.js";
import { bundledEngine } from "../../../src/core/privacyFilter/loop.js";
import { unheldEndLookAhead } from "../../../src/core/privacyFilter/module/privacyFilter/config.js";
import { PrivacyExchange, TEXT_READER } from "../../../src/core/privacyFilter/module/privacyFilter/exchange.js";
import { placeholderText } from "../../../src/core/privacyFilter/module/privacyFilter/placeholder.js";
import type { ScreenContext } from "../../../src/core/dictation/screenContext.js";
import { screen } from "../../support/screens.js";

const CODE = "482193";
const CUED = `Your verification code is ${CODE}.`;
const PLACEHOLDER = /\[CODE_[^\]\s]+\]/g;

/** How far past the cleanup's limits the filter reads (`sendable`). */
const LOOK_AHEAD = unheldEndLookAhead(bundledEngine().config);
const exchange = (scanOnly: string[] = []) => new PrivacyExchange(TEXT_READER, bundledEngine(), scanOnly);
const inputs = (context: ScreenContext | null, dictionary: string[] = [], vocabulary: string[] = []): DictationInputs => ({ cleanup: { context, dictionary }, vocabulary });
const placeholders = (text: string) => text.match(PLACEHOLDER) ?? [];
/** A placeholder shaped as the filter writes them that `issued` is not. */
const unissued = (issued: string) => (issued === "[CODE_zz9qk]" ? "[CODE_zz9qj]" : "[CODE_zz9qk]");

describe("filteredDictation", () => {
  test("with nothing to hide, sends the cleanup's variables as they are, unflagged", () => {
    const context = screen({ appName: "Mail", windowTitle: "Weekly sync", host: "example.com", renderedText: "Notes\n» Agenda: ‸ budget" });
    const sent = filteredDictation(inputs(context, ["Xyvora"], ["Xyvora", "Brevalle"]), exchange());
    expect(sent.cleanup).toEqual(DictationCleanup.variables(context, ["Xyvora"]));
    expect(sent.vocabulary).toEqual(["Xyvora", "Brevalle"]);
    expect(sent.privacy.flagged).toBe(false);
  });

  test("hides a cued value in the screen text and every field that repeats it, the caret kept where it was", () => {
    const context = screen({ windowTitle: `Code ${CODE}`, renderedText: `${CUED}\n» Reply: ‸` });
    const sent = filteredDictation(inputs(context), exchange());
    const json = JSON.stringify(sent.cleanup);
    expect(json).not.toContain(CODE);
    expect(placeholders(sent.cleanup?.screen_text ?? "")).toHaveLength(1);
    expect(sent.cleanup?.window_title).toBe(`Code ${placeholders(sent.cleanup?.screen_text ?? "")[0]}`);
    expect(sent.cleanup?.screen_text.endsWith("» Reply: ‸")).toBe(true);
    expect(sent.privacy.flagged).toBe(true);
  });

  test("a caret inside a value goes after its placeholder", () => {
    const context = screen({ renderedText: `» Your verification code is 482‸193.` });
    const sent = filteredDictation(inputs(context), exchange());
    const text = sent.cleanup?.screen_text ?? "";
    expect(text).not.toContain("482");
    expect(text).toMatch(/\[CODE_[^\]\s]+\]‸\.$/);
  });

  test("hides a value cued only in a read it does not send", () => {
    const context = screen({ renderedText: `» The number ${CODE} ‸` });
    expect(filteredDictation(inputs(context), exchange()).cleanup?.screen_text).toContain(CODE);
    const sent = filteredDictation(inputs(context), exchange([scanText(screen({ renderedText: CUED }))]));
    expect(sent.cleanup?.screen_text).not.toContain(CODE);
    expect(sent.privacy.flagged).toBe(true);
  });

  test("leaves out a vocabulary or dictionary term the filter would hide, or that holds or is a word of a value", () => {
    const words = [CODE, `x${CODE}`, "Xyvora"];
    const sent = filteredDictation(inputs(screen({ renderedText: `${CUED} ‸` }), words, [...words, "Brevalle"]), exchange());
    expect(sent.vocabulary).toEqual(["Xyvora", "Brevalle"]);
    expect(sent.cleanup?.dictionary).toBe("Xyvora");
    expect(holds("sk", "sk-abc")).toBe(true);
    expect(holds("abc", "sk-abc")).toBe(true);
    expect(holds("ab", "sk-abc")).toBe(false);
    expect(holds("sk-abc-def", "sk-abc")).toBe(true);
    expect(holds("", "sk-abc")).toBe(false);
  });

  /** The selection the cleanup leaves out is cut from held text: each end moves out of a value it falls in, so no
   * rest of the value is sent (here a rest the detector would not know alone: "482", or a password's tail). */
  test.each([
    { name: "starting inside a code and ending past it", fields: { renderedText: "» Your verification code is 482‸193 to‸day", selectedText: "193 to" }, gone: /482/, kept: "day" },
    { name: "ending inside a password", fields: { renderedText: "» Hello ‸world Password: Kxm‸QpLzwRtYv", selectedText: "world Password: Kxm" }, gone: /QpLz|Kxm/, kept: "Hello" },
    { name: "in a field appended after the screen", fields: { renderedText: "Notes", textBeforeCaret: "Your verification code is 482", selectedText: "193 to", textAfterCaret: "day" }, gone: /482/, kept: "day" },
  ])("a selection $name takes the whole value with it", ({ fields, gone, kept }) => {
    const text = filteredDictation(inputs(screen(fields)), exchange()).cleanup?.screen_text ?? "";
    expect(text).not.toMatch(gone);
    expect(text).toContain(kept);
    expect(text.split("‸")).toHaveLength(2);
  });

  test("a selection beside a value is left out exactly, and the value hidden whole", () => {
    const context = screen({ renderedText: `» ${CUED} Say ‸hi‸ there`, selectedText: "hi" });
    const sent = filteredDictation(inputs(context), exchange());
    const placeholder = placeholders(sent.cleanup?.screen_text ?? "")[0] ?? "";
    expect(sent.cleanup?.screen_text).toBe(DictationCleanup.variables(context, []).screen_text.replace(CODE, placeholder));
  });

  test("the terminal's selection is left out the same way", () => {
    const rendered = `Your verification code is ${CODE} today`;
    const at = rendered.indexOf("193");
    const context = screen({
      terminalViewport: {
        renderedText: rendered,
        complete: true,
        caret: { status: "exact", surface: 1, run: 1, offset: at, renderedOffset: at },
        selectedText: "193 to",
        selectionComplete: true,
        surfaces: [{
          id: 1,
          frame: [0, 0, 100, 20],
          runs: [{ id: 1, text: rendered, connected: false, complete: true, renderedOffset: 0 }],
          selection: { complete: true, ranges: [{ run: 1, start: at, end: at + 6, redacted: false, renderedStart: at, renderedEnd: at + 6 }] },
        }],
      },
    });
    const text = filteredDictation(inputs(context), exchange()).cleanup?.screen_text ?? "";
    expect(text).not.toMatch(/482/);
    expect(text).toContain("day");
  });

  test("the screen keeps the text nearest the caret on each side", () => {
    const context = screen({ renderedText: `» START ${"x ".repeat(3000)}NEARBEFORE ‸NEARAFTER ${"y ".repeat(3000)}FINISH` });
    const text = filteredDictation(inputs(context), exchange()).cleanup?.screen_text ?? "";
    expect(text).toContain("NEARBEFORE ‸NEARAFTER");
    expect(text).not.toMatch(/START|FINISH/);
  });

  /** A placeholder across a cut edge goes whole or not at all: before the caret, after it, and at a field's limit. */
  /** The screen is cut to what the cleanup could send before filtering, then each side to its limit after it: a
   * placeholder longer than its value can push a side past its limit, and the cut then drops the placeholder whole. */
  test("a cut edge falling in a placeholder drops the placeholder whole", () => {
    // Placed, the text before the caret is one unit past its limit, so "xy" is dropped at the edge; filtered, the
    // 12-unit placeholder makes it 6 units too long. After the caret: exactly its limit, 6 units too long filtered.
    const before = `» xy ${CODE} code ${"a".repeat(config.cleanupContextBefore - 14)}‸`;
    const after = ` ${"b".repeat(config.cleanupContextAfter - 35)} ${CUED}`;
    const title = `${"c".repeat(config.cleanupFieldMaxLength - 33)} ${CUED.slice(0, -1)}`;
    const sent = filteredDictation(inputs(screen({ renderedText: before + after, windowTitle: title })), exchange());
    const text = sent.cleanup?.screen_text ?? "";
    expect(text.startsWith(" code a")).toBe(true);
    expect(text.endsWith("is ")).toBe(true);
    expect(sent.cleanup?.window_title.endsWith("is ")).toBe(true);
    for (const value of Object.values(sent.cleanup ?? {})) expect(value).not.toMatch(/CODE|\]|xy/);
  });

  /** The filter reads the part of the screen the cleanup could send and its look-ahead, around the caret: a value
   * past that is not read at all, and nothing past the cleanup's limits is sent. */
  test("the screen is cut around the caret before filtering", () => {
    const filter = exchange();
    const far = `${CUED} ${"z ".repeat(config.cleanupContextBefore + LOOK_AHEAD)}`;
    const sent = filteredDictation(inputs(screen({ renderedText: `${far}ab${"c".repeat(9)}\n» ‸ ${"y ".repeat((config.cleanupContextAfter + LOOK_AHEAD) / 2)}${CUED}` })), filter);
    const text = sent.cleanup?.screen_text ?? "";
    // Neither far value reaches the filter: nothing is written for it.
    expect(filter.context.snapshot.byOriginal.get(CODE)).toBeUndefined();
    expect(text).not.toMatch(/482|CODE/);
    expect(text).toContain("abccccccccc\n» ‸ y");
    expect(text.length).toBeLessThanOrEqual(config.cleanupContextBefore + 1 + config.cleanupContextAfter);
  });

  /** A value of several words across either of the cleanup's limits is read whole (the look-ahead), so it goes as a
   * placeholder the cut keeps or drops whole: no word of it is left without its cue. */
  test.each([
    // Before the caret, the limit falls inside "482": "193" alone would be left.
    ["before the caret", `» Your verification code is 482 193 ${"a".repeat(config.cleanupContextBefore - 8)}‸`],
    // After it, the limit falls inside "193": "482" alone would be left.
    ["after the caret", `» ‸${"a".repeat(config.cleanupContextAfter - 32)} Your verification code is 482 193 today`],
  ])("a spaced code across the limit %s is not sent in part", (_, renderedText) => {
    const text = filteredDictation(inputs(screen({ renderedText })), exchange()).cleanup?.screen_text ?? "";
    expect(text).not.toMatch(/482|193|CODE/);
    expect(text).toContain("aaaa");
  });

  test("a value the before cut falls in is dropped whole, not sent in part", () => {
    // The cleanup's limit falls two digits into the code: "2193" would be left without its cue.
    const text = filteredDictation(inputs(screen({ renderedText: `» ${CUED.slice(0, -1)} ${"a".repeat(config.cleanupContextBefore - 5)}‸` })), exchange()).cleanup?.screen_text ?? "";
    expect(text).not.toMatch(/2193|CODE/);
    expect(text.trimStart().startsWith("aaa")).toBe(true);
  });

  test("a value written but cut away is not carried: the upload is unflagged, and its placeholder is still refused", () => {
    const filter = exchange();
    const sent = filteredDictation(inputs(screen({ renderedText: `» xy ${CODE} code ${"a".repeat(config.cleanupContextBefore - 14)}‸` })), filter);
    const written = filter.context.snapshot.byOriginal.get(CODE);
    expect(written).toBeDefined();
    expect(sent.cleanup?.screen_text).not.toMatch(/CODE|482/);
    expect(sent.privacy.flagged).toBe(false);
    expect(sent.privacy.holdsPlaceholder(`Use ${placeholderText(written)}`)).toBe(true);
  });

  test("hides a value in every field the cleanup sends", () => {
    const context = screen({ appName: `Mail ${CODE}`, host: `${CODE}.example.com`, terminalProgram: `watch ${CODE}`, windowTitle: `Code ${CODE}`, renderedText: `${CUED}\n» ‸` });
    const sent = filteredDictation(inputs(context, [CODE]), exchange());
    expect(JSON.stringify(sent.cleanup)).not.toContain(CODE);
    for (const field of ["app_name", "web_host", "terminal_program", "window_title", "screen_text"] as const) expect(sent.cleanup?.[field]).toMatch(PLACEHOLDER);
  });

  test("cuts each field to its limit after filtering, never through a placeholder", () => {
    const filler = "word ".repeat(config.cleanupFieldMaxLength);
    const context = screen({ windowTitle: `${CUED} ${filler}`, renderedText: `${filler}${CUED}\n» ‸` });
    const sent = filteredDictation(inputs(context), exchange());
    for (const value of Object.values(sent.cleanup ?? {})) expect(value.length).toBeLessThanOrEqual(config.cleanupFieldMaxLength);
    const text = sent.cleanup?.screen_text ?? "";
    expect(text.length).toBeLessThanOrEqual(config.cleanupContextBefore + 1 + config.cleanupContextAfter);
    expect(text).not.toContain(CODE);
    expect(text).not.toMatch(/\[CODE_[^\]]*$|^[^[]*\]/);
  });

  test("an upload with no cleanup filters its vocabulary alone", () => {
    const sent = filteredDictation({ cleanup: null, vocabulary: ["Xyvora"] }, exchange());
    expect(sent.cleanup).toBeUndefined();
    expect(sent.vocabulary).toEqual(["Xyvora"]);
    expect(sent.privacy.flagged).toBe(false);
  });

  test("the polish's text is filtered with the rest, and its reply restored", () => {
    const sent = filteredDictation(inputs(null), exchange(), `Tell them ${CUED}`);
    const placeholder = placeholders(sent.dictation ?? "")[0] ?? "";
    expect(sent.dictation).toBe(`Tell them Your verification code is ${placeholder}.`);
    expect(sent.privacy.flagged).toBe(true);
    expect(sent.privacy.restored(`Code: ${placeholder}`)).toBe(`Code: ${CODE}`);
    expect(() => sent.privacy.restored(`Code: ${unissued(placeholder)}`)).toThrow(/unresolvedAnswer/);
  });

  test("says whether a text holds a placeholder: one it carried, or one it cannot resolve", () => {
    const sent = filteredDictation(inputs(screen({ renderedText: `${CUED} ‸` })), exchange());
    const placeholder = placeholders(sent.cleanup?.screen_text ?? "")[0] ?? "";
    expect(sent.privacy.holdsPlaceholder(`Use ${placeholder}`)).toBe(true);
    expect(sent.privacy.holdsPlaceholder(`Use ${unissued(placeholder)}`)).toBe(true);
    expect(sent.privacy.holdsPlaceholder("Plain words.")).toBe(false);
  });

  test("a filter failure throws, so nothing is sent", () => {
    const broken = exchange();
    broken.filtered = () => {
      throw new Error("filter failed");
    };
    expect(() => filteredDictation(inputs(screen({ renderedText: "» ‸" })), broken)).toThrow("filter failed");
  });
});

describe("filteredFitting", () => {
  /** A read too large for the filter's bound is left out of the scan, the largest choice first; what is sent is still
   * filtered, and a smaller read that fits still hides its values. */
  test("scans with the first choice that fits the bound", () => {
    const huge = Array.from({ length: 5000 }, (_, i) => `Your verification code is ${100000 + i}.`).join("\n");
    const shown = scanText(screen({ renderedText: "Password: KxmQpLzwRtYv" }));
    const sent = filteredFitting({ cleanup: null, vocabulary: ["KxmQpLzwRtYv", "Xyvora"] }, bundledEngine(), [[shown, huge], [shown], []]);
    expect(sent.scanOnly).toEqual([shown]);
    expect(sent.vocabulary).toEqual(["Xyvora"]);
  });

  test("throws any other failure at once, and the bound when nothing fits", () => {
    const huge = Array.from({ length: 5000 }, (_, i) => `Your verification code is ${100000 + i}.`).join("\n");
    expect(() => filteredFitting({ cleanup: null, vocabulary: [] }, bundledEngine(), [[huge]])).toThrow(/contextBound/);
  });
});

describe("sendable", () => {
  test("ends each cut side on whitespace, dropping the token the cut falls in", () => {
    const side = config.cleanupContextBefore + LOOK_AHEAD;
    const text = `ab cd${"e".repeat(side - 2)} f|g h${"i".repeat(side)}j k`;
    const caret = text.indexOf("|");
    const { start, end } = sendable(text, caret, 0);
    expect(text.slice(start, caret)).toBe("f");
    expect(text.slice(caret, end)).toBe("|g");
  });

  test("keeps a side whole when it fits, and nothing on a side with no whitespace past the cut", () => {
    expect(sendable("short | text", 6, 0)).toEqual({ start: 0, end: 12 });
    const long = "x".repeat(4 * (config.cleanupContextBefore + LOOK_AHEAD));
    expect(sendable(long, long.length / 2, 0)).toEqual({ start: long.length / 2, end: long.length / 2 });
  });
});

describe("scanText", () => {
  test("keeps the part the filter reads of each read, around the caret the cleanup places", () => {
    const far = "Password: KxmQpLzwRtYv";
    const gap = (letter: string) => `${letter} `.repeat(config.cleanupContextBefore + LOOK_AHEAD);
    const marked = scanText(screen({ renderedText: `${far} ${gap("a")}near\n» ‸ ${gap("b")}${far}` }));
    expect(marked).not.toContain("KxmQ");
    expect(marked).toContain("near");
    // No marker: the caret is the field's, after the screen (as the cleanup places it).
    const unmarkedRead = scanText(screen({ renderedText: `start ${gap("c")}${far}` }));
    expect(unmarkedRead).toContain("KxmQ");
    expect(unmarkedRead).not.toContain("start");
  });

  /** A terminal's caret is its cursor, usually at the bottom of the viewport. */
  test("a terminal is read around its cursor, and from its start without an exact one", () => {
    const rendered = `top ${"d ".repeat(config.cleanupContextBefore + LOOK_AHEAD)}Password: KxmQpLzwRtYv\n$ `;
    const run = { id: 1, text: rendered, connected: false, complete: true, renderedOffset: 0 };
    const viewport = (status: "exact" | "unavailable") => ({
      renderedText: rendered,
      complete: true,
      caret: { status, surface: 1, run: 1, offset: rendered.length, renderedOffset: rendered.length },
      selectedText: "",
      selectionComplete: true,
      surfaces: [{ id: 1, frame: [0, 0, 100, 20] as [number, number, number, number], runs: [run], selection: { complete: true, ranges: [] } }],
    });
    const atCursor = scanText(screen({ renderedText: rendered, terminalViewport: viewport("exact") } as Partial<ScreenContext>));
    expect(atCursor).toContain("KxmQpLzwRtYv");
    expect(atCursor).not.toContain("top");
    const fromStart = scanText(screen({ renderedText: rendered, terminalViewport: viewport("unavailable") } as Partial<ScreenContext>));
    expect(fromStart).toContain("top");
    expect(fromStart).not.toContain("KxmQ");
  });

  test("is the read's title, host, screen and field, without the helper's markers", () => {
    expect(scanText(null)).toBe("");
    expect(scanText(screen({ windowTitle: "T", host: "example.com", renderedText: "» a‸b", textBeforeCaret: "a", textAfterCaret: "b" }))).toBe("T\nexample.com\n» ab\nab");
  });
});
