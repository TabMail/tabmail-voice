// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { keyedEngine, testPrivacyKey } from "../../support/stubs.js";
import { describe, expect, test } from "vitest";
import { DictationCleanup } from "../../../src/core/dictation/cleanup.js";
import { type DictationInputs, filteredDictation, filteredFitting, holds, scanText, screenTextWithoutCutEdges } from "../../../src/core/dictation/cleanupPrivacy.js";
import * as config from "../../../src/core/config.js";
import { bundledEngine } from "../../../src/core/privacyFilter/loop.js";
import { PrivacyFilterContext } from "../../../src/core/privacyFilter/module/privacyFilter/context.js";
import { PrivacyFilterError, unheldEndLookAhead } from "../../../src/core/privacyFilter/module/privacyFilter/config.js";
import { PrivacyExchange, TEXT_READER } from "../../../src/core/privacyFilter/module/privacyFilter/exchange.js";
import { placeholderText } from "../../../src/core/privacyFilter/module/privacyFilter/placeholder.js";
import type { ScreenContext, ScreenCut } from "../../../src/core/dictation/screenContext.js";
import { screen } from "../../support/screens.js";

const CODE = "482193";
const CUED = `Your verification code is ${CODE}.`;
const PLACEHOLDER = /\[CODE_[^\]\s]+\]/g;

/** The filter's look-ahead: how far past the cleanup's limits its former window read, where the edge tests below put
 * their values (the filter now reads the whole screen). */
const LOOK_AHEAD = unheldEndLookAhead(bundledEngine().config);
const exchange = (scanOnly: string[] = []) => new PrivacyExchange(TEXT_READER, keyedEngine(), scanOnly);
const inputs = (context: ScreenContext | null, dictionary: string[] = [], vocabulary: string[] = []): DictationInputs => ({ cleanup: { context, dictionary }, vocabulary });
const placeholders = (text: string) => text.match(PLACEHOLDER) ?? [];
/** A placeholder shaped as the filter writes them that `issued` is not. */
const unissued = (issued: string) => (issued === "[CODE_zz9qk]" ? "[CODE_zz9qj]" : "[CODE_zz9qk]");
/** A terminal showing `rendered`, its exact cursor at `selected`, which is selected. */
function terminalSelecting(rendered: string, selected: string): ScreenContext {
  const at = rendered.indexOf(selected);
  const end = at + selected.length;
  return screen({
    terminalViewport: {
      renderedText: rendered,
      complete: true,
      caret: { status: "exact", surface: 1, run: 1, offset: at, renderedOffset: at },
      selectedText: selected,
      selectionComplete: true,
      surfaces: [{
        id: 1,
        frame: [0, 0, 100, 20],
        runs: [{ id: 1, text: rendered, connected: false, complete: true, renderedOffset: 0 }],
        selection: { complete: true, ranges: [{ run: 1, start: at, end, redacted: false, renderedStart: at, renderedEnd: end }] },
      }],
    },
  });
}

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
    const text = filteredDictation(inputs(terminalSelecting(`Your verification code is ${CODE} today`, "193 to")), exchange()).cleanup?.screen_text ?? "";
    expect(text).not.toMatch(/482/);
    expect(text).toContain("day");
  });

  /** The selection's ends move out of a value whose cue is in another text the filter reads: a read the send only
   * scans, or a field it sends. Otherwise the unselected part of the value would go without its cue. */
  test.each([
    ["a read the send only scans", screen(), [CUED]],
    ["the window title", screen({ windowTitle: CUED }), []],
  ])("a selection in a value cued only in %s leaves out the value whole", (_, fields, scanOnly) => {
    const context = { ...terminalSelecting(`Note ${CODE} today`, "193 to"), windowTitle: fields.windowTitle };
    const text = filteredDictation(inputs(context), exchange(scanOnly)).cleanup?.screen_text ?? "";
    expect(text).not.toMatch(/482/);
    expect(text).toContain("Note");
    expect(text).toContain("day");
  });

  test("the screen keeps the text nearest the caret on each side", () => {
    const context = screen({ renderedText: `» START ${"x ".repeat(3000)}NEARBEFORE ‸NEARAFTER ${"y ".repeat(3000)}FINISH` });
    const text = filteredDictation(inputs(context), exchange()).cleanup?.screen_text ?? "";
    expect(text).toContain("NEARBEFORE ‸NEARAFTER");
    expect(text).not.toMatch(/START|FINISH/);
  });

  /** A placeholder across a cut edge goes whole or not at all: before the caret, after it, and at a field's limit. */
  /** The screen is filtered whole, then each side is cut to its limit: a placeholder longer than its value can push a
   * side past its limit, and the cut then drops the placeholder whole. */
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

  /** The filter reads the whole screen, so a value far from the caret is found, and nothing past the cleanup's limits
   * is sent. */
  test("the screen is filtered whole and cut around the caret after filtering", () => {
    const filter = exchange();
    const far = `${CUED} ${"z ".repeat(config.cleanupContextBefore + LOOK_AHEAD)}`;
    const sent = filteredDictation(inputs(screen({ renderedText: `${far}ab${"c".repeat(9)}\n» ‸ ${"y ".repeat((config.cleanupContextAfter + LOOK_AHEAD) / 2)}${CUED}` })), filter);
    const text = sent.cleanup?.screen_text ?? "";
    // The far values reach the filter: a placeholder is written for the code.
    expect(filter.context.snapshot.byOriginal.get(CODE)).toBeDefined();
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

  /** The selection is removed from the text the filter reads, whose control characters the filter deletes first: a
   * deleted character before it moves nothing. */
  test("a control character before the selection does not move what is left out", () => {
    const plain = screen({ renderedText: `» ${CUED} Say ‸hi‸ there`, selectedText: "hi" });
    const controlled = screen({ renderedText: `» \u0001\u0002${CUED} Say ‸hi‸ there`, selectedText: "hi" });
    const sent = (context: ScreenContext) => (filteredDictation(inputs(context), exchange()).cleanup?.screen_text ?? "").replace(PLACEHOLDER, "[CODE]");
    expect(sent(controlled)).toBe("» Your verification code is [CODE]. Say ‸ there");
    expect(sent(controlled)).toBe(sent(plain));
  });

  /** Two selected ranges in one value widen to the same range, which is left out once, the caret where it was. */
  test("two selected ranges in one value leave it out once", () => {
    const rendered = `Your verification code is ${CODE} today`;
    const value = rendered.indexOf(CODE);
    const context = terminalSelecting(rendered, CODE.slice(1, 2));
    const viewport = context.terminalViewport!;
    const range = (start: number) => ({ run: 1, start, end: start + 1, redacted: false, renderedStart: start, renderedEnd: start + 1 });
    viewport.selectedText = `${CODE[1]}${CODE[4]}`;
    viewport.surfaces[0]!.selection = { complete: true, ranges: [range(value + 1), range(value + 4)] };
    expect(filteredDictation(inputs(context), exchange()).cleanup?.screen_text).toBe("Your verification ‸ today");
  });

  /** An end moved out of one range can land in another (a link's source inside a code's evidence): it moves again,
   * until it is in none. */
  test("a selection end moved into another range moves again", () => {
    const text = filteredDictation(inputs(terminalSelecting(`Your verification code is [${CODE}](https://example.com/page) today`, "page")), exchange()).cleanup?.screen_text;
    expect(text).toBe("Your verification ‸ today");
  });

  /** A value just past the cleanup's limit once a long selection is gone is read whole and goes in no part (the
   * filter once read only a window, which the selection's length widened). */
  test("a spaced code across the limit after a long selection is not sent in part", () => {
    const selected = "b".repeat(1000);
    const lead = " Your verification code is 482 ";
    // Where a window without the selection's length would have ended inside "193", leaving "482" alone.
    const renderedText = `» ‸${selected}‸${"a".repeat(config.cleanupContextAfter + LOOK_AHEAD - selected.length - lead.length - 1)}${lead}193 today`;
    const text = filteredDictation(inputs(screen({ renderedText, selectedText: selected })), exchange()).cleanup?.screen_text ?? "";
    expect(text).not.toMatch(/482|193|b{10}/);
    expect(text).toContain("aaaa");
  });

  /** Values between the caret and a card number past the cleanup's limit can shrink to placeholders far shorter than
   * they were, and the text sent then still ends at the cleanup's own limit, never in the card's digits (the card sits
   * where the filter's former window ended, one unit into its group nearest the caret). */
  test.each([
    ["before the caret", "before"],
    ["after the caret", "after"],
  ] as const)("a card number across the edge of what the filter reads is not sent in part %s, however much the values near the caret shrink", (_, side) => {
    const card = "4111 1111 1111 1111";
    const link = `https://example.com/reset?token=${"a1B2".repeat(170)}`;
    // From the caret to where the former window ended, one unit into the card's group nearest the caret.
    const reach = (side === "before" ? config.cleanupContextBefore : config.cleanupContextAfter) + LOOK_AHEAD;
    const sent = (withLink: boolean) => {
      const near = withLink ? ` ${link} ` : ` ${"w".repeat(link.length)} `;
      // The edge lands one unit into the group: past the card's first unit before the caret, at its last group's second
      // unit after it.
      const filler = "v".repeat(reach - (side === "before" ? card.length - 1 : card.length - 3) - near.length - 1);
      // The link sits next to the caret, inside what the cleanup sends, and the filler runs out to the card.
      const between = side === "before" ? ` ${filler}${near}` : `${near}${filler} `;
      const renderedText = side === "before" ? `» Paid. ${card}${between}‸ end` : `» Start ‸${between}${card} paid.`;
      const plain = renderedText.replace("‸", "");
      const at = renderedText.indexOf("‸");
      const edge = side === "before" ? at - reach : at + reach;
      const group = side === "before" ? plain.indexOf(card) : plain.indexOf(card) + card.length - 4;
      expect(edge > group && edge < group + 4, "the read's edge falls in the card's group nearest the caret").toBe(true);
      return filteredDictation(inputs(screen({ renderedText })), exchange()).cleanup?.screen_text ?? "";
    };
    const text = sent(true);
    expect(text).toContain("[LINK_");
    expect(text).not.toMatch(/1111|4111/);
    // Control: with nothing near the caret to shrink, the same screen sends no digit of the card either.
    expect(sent(false)).not.toMatch(/1111|4111/);
    expect(sent(false)).toContain("vvvv");
  });

  /** A selection whose end falls in a long value is left out with the whole value, which can take away more than the
   * look-ahead the read kept for the selection: what is sent still keeps the look-ahead's distance from a cut edge of
   * the read, so a card number cut there goes in no part. */
  test.each([
    ["the selection's end widens past the caret", "after"],
    ["the selection's start widens before the caret", "before"],
  ] as const)("a card number at the read's edge is not sent in part when %s", (_, side) => {
    const card = "4111 1111 1111 1111";
    const link = `https://example.com/reset?token=${"a1B2".repeat(170)}`;
    const reach = (side === "before" ? config.cleanupContextBefore : config.cleanupContextAfter) + LOOK_AHEAD;
    /** The screen sent with the selection's far end in the link (widened away with it, `widen`) or beside it (kept). */
    const sent = (widen: boolean) => {
      // After the caret the selection reaches 5 units into the link; before it the caret is 700 units into the link.
      const into = !widen ? 0 : side === "after" ? 5 : 700;
      let renderedText: string;
      let selected: string;
      if (side === "after") {
        // The caret, then the selection: "pre " and the link's first `into` units.
        selected = `pre ${link.slice(0, into)}`;
        const filler = "v".repeat(reach - (link.length - into) - card.length + 1);
        renderedText = `» Start ‸${selected}‸${link.slice(into)} ${filler} ${card} paid.`;
      } else {
        // The caret `into` units into the link, the selection the next 5 units: the link goes from the caret back.
        selected = into === 0 ? "post" : link.slice(into, into + 5);
        const head = into === 0 ? `${link} ` : link.slice(0, into);
        const rest = into === 0 ? "" : link.slice(into + 5);
        const filler = "v".repeat(reach + selected.length - card.length - 2 - head.length + 1);
        renderedText = `» ${card} ${filler} ${head}‸${selected}‸${rest} end`;
      }
      const plain = renderedText.replaceAll("‸", "");
      const at = renderedText.indexOf("‸");
      const edge = side === "after" ? at + reach + selected.length : at - reach - selected.length;
      const group = side === "after" ? plain.indexOf(card) + card.length - 4 : plain.indexOf(card);
      expect(edge > group && edge < group + 4, "the read's edge falls in the card's group nearest the caret").toBe(true);
      return filteredDictation(inputs(screen({ renderedText, selectedText: selected })), exchange()).cleanup?.screen_text ?? "";
    };
    const widened = sent(true);
    expect(widened).not.toMatch(/1111|4111|token|example/);
    expect(widened).toContain("vvvv");
    // Control: a selection beside the link leaves it, shrunk to its placeholder, and still sends no part of the card.
    const beside = sent(false);
    expect(beside).toContain("[LINK_");
    expect(beside).not.toMatch(/1111|4111/);
  });

  /** The same holds for a value that needs what is past the edge: a code whose cue the read cut is not hidden, and the
   * text near the edge, where it lies, is not sent. */
  test.each([
    ["right at the edge", ""],
    // Inside the cue's reach, well past any card number's length: the look-ahead's whole width is what holds it.
    ["about 90 units past the edge", "as follows; enter it on the sign-in page within ten minutes to finish signing in: "],
  ])("a code whose cue the read's edge cut is not sent when the selection widens before the caret, the code %s", (_, between) => {
    const link = `https://example.com/reset?token=${"a1B2".repeat(170)}`;
    const selected = link.slice(700, 705);
    const lead = "» Your verification code is ";
    // The read's edge falls one unit into "is": it starts after the cue.
    const edgeAt = lead.length - 2;
    const filler = "v".repeat(config.cleanupContextBefore + LOOK_AHEAD + selected.length + edgeAt - lead.length - between.length - "A7K92Q ".length - 700 - 1);
    const renderedText = `${lead}${between}A7K92Q ${filler} ${link.slice(0, 700)}‸${selected}‸${link.slice(705)} end`;
    expect(renderedText.indexOf("‸") - config.cleanupContextBefore - LOOK_AHEAD - selected.length).toBe(edgeAt);
    const text = filteredDictation(inputs(screen({ renderedText, selectedText: selected })), exchange()).cleanup?.screen_text ?? "";
    expect(text).not.toMatch(/A7K|92Q|token/);
    expect(text).toContain("vvvv");
  });

  /** Placeholders longer than their values can make the text after the caret longer than its limit once filtered: it
   * is cut to the limit, never through a placeholder. */
  test("the text after the caret is cut to its limit after filtering, never through a placeholder", () => {
    const codes = Array.from({ length: 5 }, (_, i) => `Your verification code is ${CODE.slice(0, 5)}${i}.`).join(" ");
    const renderedText = `» ‸ ${codes} ${"y ".repeat(config.cleanupContextAfter)}`;
    const text = filteredDictation(inputs(screen({ renderedText })), exchange()).cleanup?.screen_text ?? "";
    const after = text.slice(text.indexOf("‸") + 1);
    expect(placeholders(after)).toHaveLength(5);
    expect(after.length).toBeLessThanOrEqual(config.cleanupContextAfter);
    expect(after.length).toBeGreaterThan(config.cleanupContextAfter - 40);
    expect(after.endsWith("y") || after.endsWith(" ")).toBe(true);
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

  /** A password whose label lies more than the cleanup's reach and the filter's look-ahead from the caret, the password
   * itself within that reach: the filter reads the whole screen, so it finds the password by its label wherever the
   * label lies, and no part of the password is sent. */
  test.each([
    ["quoted", (value: string) => `Password: "${value}"`, 3],
    ["after two spaces", (value: string) => `Password:  ${value}`, 3],
    ["quoted, with a space in it", (value: string) => `Password:  "${value.slice(0, -2)} ${value.slice(-1)}"`, 3],
    ["after a separator word", (value: string) => `Password is ${value}`, 3],
    ["after a label of several words", (value: string) => `mot de passe : ${value}`, 2],
    ["after a run of blank space", (value: string) => `Password:${" ".repeat(600)}${value.slice(-200)}`, 3],
  ] as const)("a password whose label lies far from the caret is sent in no part (%s)", (_, shown, into) => {
    // As long as the filter takes a password, of characters nothing else on the screen holds.
    const value = `${"K7#X".repeat(200).slice(0, bundledEngine().config.detection.password.maximumLength - 1)}Q`;
    const head = `» ${shown(value)} `;
    const label = head.indexOf(head.includes("Password") ? "Password" : "mot");
    const sent = (far: boolean) => {
      // Far: the cleanup's reach and the look-ahead before the caret end `into` units into the label.
      const filler = far ? label + into + config.cleanupContextBefore + LOOK_AHEAD - head.length : 20;
      const renderedText = `${head}${"v".repeat(filler - 1)} ‸ end`;
      if (far) expect(renderedText.indexOf("‸") - config.cleanupContextBefore - LOOK_AHEAD).toBe(label + into);
      return (filteredDictation(inputs(screen({ renderedText })), exchange()).cleanup?.screen_text ?? "").replace(/\[[A-Z]+_[^\]\s]+\]/g, "[…]");
    };
    const text = sent(true);
    expect(text).not.toMatch(/[K7#XQ]/);
    expect(text).toMatch(/vvvv ‸ end$/);
    const near = sent(false);
    expect(near).toContain("[…]");
    expect(near).not.toMatch(/[K7#XQ]/);
  });
});

describe("the helper's cut edges", () => {
  /** A value of characters nothing else on screen holds, with no cue the filter could see: as a cut leaves it. */
  const VALUE = "K7#X".repeat(10).slice(0, 39) + "Q";
  const REACH = config.cleanupCutEdgeLookAheads * LOOK_AHEAD;
  const sent = (context: ScreenContext): string => filteredDictation(inputs(context), exchange([scanText(context)])).cleanup?.screen_text ?? "";
  /** Text as long as the reach, between a value at a cut edge and the caret, so the caret's text lies past it. */
  const pad = "v".repeat(REACH);

  /** Where the helper's own limits cut its read, a value beside the edge may have lost its cue (before a start) or its
   * end (before an end) to the cut, so the filter cannot know it: the text within the reach of each edge is never
   * sent. Without the cut reported, the same value goes (the control: the filter alone cannot find it). */
  test.each<[string, (value: string) => { renderedText: string; cuts: ScreenCut[] }]>([
    ["a window that starts at a cut", (value) => ({ renderedText: `${value} ${pad}\n» note ‸ end`, cuts: [{ at: 0, side: "start", kind: "window" }] })],
    ["a field cut at its end, after the caret", (value) => {
      const renderedText = `» note ‸ ${pad} ${value}`;
      return { renderedText, cuts: [{ at: renderedText.length, side: "end", kind: "field" }] };
    }],
    ["a field's hidden middle on a row", (value) => {
      const renderedText = `» note ‸ ${pad} ${value} tail`;
      const at = renderedText.indexOf(value) + 20;
      return { renderedText, cuts: [{ at, side: "end", kind: "field" }, { at, side: "start", kind: "field" }] };
    }],
    ["a caret window cut on both sides", (value) => {
      const renderedText = `» ${value} ${pad} note ‸ ${pad} ${value}`;
      return { renderedText, cuts: [{ at: 2, side: "start", kind: "caretSide" }, { at: renderedText.length, side: "end", kind: "caretSide" }] };
    }],
  ])("a value within the reach of %s is not sent", (_, shape) => {
    const { renderedText, cuts } = shape(VALUE);
    expect(sent(screen({ renderedText }))).toContain("Q");
    const text = sent(screen({ renderedText, cuts }));
    expect(text).not.toMatch(/[K7#XQ]/);
    expect(text).toContain("note ‸");
  });

  /** The reach is measured on the screen as the cleanup places it: a selection's markers taken out before a cut do not
   * move its reach off the value. */
  test("the reach follows the cut past a selection's markers", () => {
    const renderedText = `» note ‸hi‸ ${pad} ${VALUE}`;
    const text = sent(screen({ renderedText, selectedText: "hi", cuts: [{ at: renderedText.length, side: "end", kind: "field" }] }));
    expect(text).not.toMatch(/[K7#XQ]/);
    expect(text).toContain("note ‸");
  });

  /** A field added after the screen, its far ends cut at the caret's side limit (`caretCuts`): the reach of each cut end
   * is left out, measured in the field's own text, its line prefixes aside. */
  test.each<[string, { before: boolean; after: boolean }, (value: string) => Partial<ScreenContext>]>([
    ["before", { before: true, after: false }, (value) => ({ textBeforeCaret: `${value}\n${pad}\nnote `, textAfterCaret: " end" })],
    ["after", { before: false, after: true }, (value) => ({ textBeforeCaret: "note ", textAfterCaret: ` end\n${pad}\n${value}` })],
  ])("a field added after the screen leaves out the reach of its cut end (%s)", (_, caretCuts, field) => {
    const base = { renderedText: "another window's text", ...field(VALUE) };
    expect(sent(screen(base))).toContain("Q");
    const text = sent(screen({ ...base, caretCuts }));
    expect(text).not.toMatch(/[K7#XQ]/);
    expect(text).toContain("note ‸");
  });

  /** Only the reach goes: text farther from every cut edge is still sent. */
  test("text past the reach of every cut edge is still sent", () => {
    const renderedText = `${"u".repeat(10)}${"w".repeat(REACH)}${VALUE}\n» note ‸ end`;
    const text = sent(screen({ renderedText, cuts: [{ at: 0, side: "start", kind: "window" }] }));
    expect(text).toContain(VALUE);
    expect(text).not.toContain("u");
  });

  /** The reach covers the farthest a value that lost its cue can lie: a password of the filter's longest, starting a
   * whole cue window after a start edge, is sent in no part, and the text from the reach's end on is sent. */
  test("the reach covers a longest password a cue window past a start edge", () => {
    const { code, password } = bundledEngine().config.detection;
    const lead = "x".repeat(code.cueWindow);
    const value = "Zj".repeat(password.maximumLength).slice(0, password.maximumLength);
    const renderedText = `${lead}${value}${"w".repeat(REACH - lead.length - value.length)}MARKER ${pad}\n» note ‸ end`;
    const text = sent(screen({ renderedText, cuts: [{ at: 0, side: "start", kind: "window" }] }));
    expect(text).not.toMatch(/[Zj]/);
    // The text sent starts exactly at the reach's end.
    expect(text).toMatch(/^MARKER /);
  });

  /** The reach is measured where the cut lies once the selection's markers are out: a value starting exactly the reach
   * before an end cut, after both markers, is sent in no part. */
  test("the reach of an end cut after a selection's markers starts exactly the reach before it", () => {
    const renderedText = `» note ‸hi‸ ${pad} ${VALUE}${"u".repeat(REACH - VALUE.length)}`;
    const text = sent(screen({ renderedText, selectedText: "hi", cuts: [{ at: renderedText.length, side: "end", kind: "field" }] }));
    expect(text).not.toMatch(/[K7#XQu]/);
    expect(text).toContain("note ‸");
  });

  /** A caret found on the screen's field lines (`> `), with no marker, leaves out the reach of a cut as the others do. */
  test("a caret found on the screen's field lines leaves out the reach of a cut", () => {
    const base = { renderedText: `${VALUE} ${pad}\n> note text`, textBeforeCaret: "note ", textAfterCaret: "text" };
    expect(sent(screen(base))).toContain("Q");
    const text = sent(screen({ ...base, cuts: [{ at: 0, side: "start", kind: "window" }] }));
    expect(text).not.toMatch(/[K7#XQ]/);
    expect(text).toContain("note ‸text");
  });

  /** A field added after the screen still leaves out the reach of the screen's own cuts. */
  test("a field added after the screen leaves out the reach of the screen's cuts", () => {
    const base = { renderedText: `${VALUE} ${pad}\nanother window's text`, textBeforeCaret: "note ", textAfterCaret: " end" };
    expect(sent(screen(base))).toContain("Q");
    const text = sent(screen({ ...base, cuts: [{ at: 0, side: "start", kind: "window" }] }));
    expect(text).not.toMatch(/[K7#XQ]/);
    expect(text).toContain("note ‸");
  });

  /** The reach never splits a value the filter keeps whole: a cued code across its end goes in no part, and the text
   * after it is still sent. */
  test("a cued code across the reach's end is sent in no part", () => {
    const lead = "Your verification code is ";
    const renderedText = `${"w".repeat(REACH - lead.length - 3)}${lead}${CODE} after\n» note ‸ end`;
    const text = sent(screen({ renderedText, cuts: [{ at: 0, side: "start", kind: "window" }] }));
    expect(text).not.toMatch(/482|193/);
    expect(text).toContain("after");
  });

  /** Only the reach goes before an end cut too: the text just before it is still sent, up to the reach's start. */
  test("the text just before the reach of an end cut is still sent", () => {
    const renderedText = `» note ‸ uuuuuMARKER${"w".repeat(REACH)}`;
    const text = sent(screen({ renderedText, cuts: [{ at: renderedText.length, side: "end", kind: "field" }] }));
    expect(text).toMatch(/uuuuuMARKER$/);
  });

  /** A caret inside a band goes to the band's start: a short caret block cut at both ends sends the marker exactly
   * where the text left out began. */
  test("a caret inside a band is sent at the band's start", () => {
    const renderedText = `» a‸b\n${"w".repeat(REACH)}TAIL`;
    const text = sent(screen({ renderedText, cuts: [{ at: 2, side: "start", kind: "caretSide" }, { at: 5, side: "end", kind: "caretSide" }] }));
    expect(text).toMatch(/^‸w*TAIL$/);
    expect(text).not.toMatch(/[ab»]/);
  });

  /** No half of a character of two code units is sent where a reach's end splits it (the filter deletes an unpaired
   * half from every text it reads). */
  test.each<[string, () => { renderedText: string; cuts: ScreenCut[] }]>([
    ["after a start cut", () => ({ renderedText: `${"w".repeat(REACH - 1)}😀 after\n» note ‸ end`, cuts: [{ at: 0, side: "start", kind: "window" }] })],
    ["before an end cut", () => {
      const renderedText = `» note ‸ ${pad} before 😀${"w".repeat(REACH - 1)}`;
      return { renderedText, cuts: [{ at: renderedText.length, side: "end", kind: "field" }] };
    }],
  ])("an emoji across the reach's end %s leaves no half of it", (_, shape) => {
    const text = sent(screen(shape()));
    expect(text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    expect(text).toContain("note ‸");
  });
});

describe("screenTextWithoutCutEdges", () => {
  const VALUE = "K7#X".repeat(10).slice(0, 39) + "Q";
  const REACH = config.cleanupCutEdgeLookAheads * LOOK_AHEAD;
  const pad = "v".repeat(REACH);
  const known = (scanOnly: readonly string[] = [], context = new PrivacyFilterContext(bundledEngine().config, testPrivacyKey)) => ({ engine: bundledEngine(), context, scanOnly });
  const banded = (context: ScreenContext) => screenTextWithoutCutEdges(context, known());

  /** A read with no cut goes as the helper rendered it, markers and all. */
  test("a read with no cut is unchanged", () => {
    const renderedText = `${VALUE}\n» note ‸hi‸ end`;
    expect(banded(screen({ renderedText, selectedText: "hi" }))).toBe(renderedText);
  });

  /** The text within the reach of each cut is left out; the caret and selection markers outside it stay where they
   * were, and a marker inside a band goes to its start. */
  test("leaves out the reach of each cut and keeps the markers", () => {
    const renderedText = `${VALUE} ${pad}\n» note ‸hi‸ end ${pad} ${VALUE}`;
    const text = banded(screen({ renderedText, selectedText: "hi", cuts: [{ at: 0, side: "start", kind: "window" }, { at: renderedText.length, side: "end", kind: "field" }] }));
    expect(text).not.toMatch(/[K7#XQ]/);
    expect(text).toContain("\n» note ‸hi‸ end ");
  });

  /** A band never splits a value the filter keeps whole: a cued code across the reach's end goes in no part, and the
   * text after it stays. */
  test("a cued code across the reach's end is left out whole", () => {
    const lead = "Your verification code is ";
    const renderedText = `${"w".repeat(REACH - lead.length - 3)}${lead}${CODE} after\n» note ‸ end`;
    const text = banded(screen({ renderedText, cuts: [{ at: 0, side: "start", kind: "window" }] }));
    expect(text).not.toMatch(/482|193/);
    expect(text).toContain(" after\n» note ‸ end");
  });

  /** A band never splits a value the request's filter would hide whole though the render does not cue it: one its
   * scan-only texts cue, or one its context already holds from an earlier turn, goes in no part across the reach's end;
   * the text after it stays. */
  test.each<[string, () => ReturnType<typeof known>]>([
    ["cued in a scan-only text", () => known([`Your verification code is ${CODE}.`])],
    ["held in the context", () => {
      const context = new PrivacyFilterContext(bundledEngine().config, testPrivacyKey);
      bundledEngine().filter.filterTexts([`Your verification code is ${CODE}.`], context, { scanOnly: [] });
      return known([], context);
    }],
  ])("a value %s across the reach's end is left out whole", (_, request) => {
    const renderedText = `${"w".repeat(REACH - 3)} ${CODE} tail\n» note ‸ end`;
    const text = screenTextWithoutCutEdges(screen({ renderedText, cuts: [{ at: 0, side: "start", kind: "window" }] }), request());
    expect(text).not.toMatch(/482|193/);
    expect(text).toContain(" tail\n» note ‸ end");
  });

  /** A band is placed in the text without the markers: a start cut after a marker leaves out exactly the reach from
   * the cut, its first unit too, and keeps the unit just past it. */
  test("a start cut after a marker leaves out exactly its reach", () => {
    const head = "» note‸\n";
    const renderedText = `${head}Z${"w".repeat(REACH - 1)}Y end`;
    const text = banded(screen({ renderedText, cuts: [{ at: head.length, side: "start", kind: "field" }] }));
    expect(text).not.toContain("Z");
    expect(text).toContain("Y end");
  });

  /** A caret inside a band goes to the band's start: a short caret block cut at both ends sends the marker exactly
   * where the text left out began. */
  test("a caret inside a band is sent at the band's start", () => {
    const renderedText = `» a‸b\n${"w".repeat(REACH)}TAIL`;
    const text = banded(screen({ renderedText, cuts: [{ at: 2, side: "start", kind: "caretSide" }, { at: 5, side: "end", kind: "caretSide" }] }));
    expect(text).toMatch(/^‸w*TAIL$/);
  });
});

describe("filteredFitting", () => {
  const huge = Array.from({ length: 5000 }, (_, i) => `Your verification code is ${100000 + i}.`).join("\n");

  /** Reads that fit the bound are all scanned: a value cued only in one of them is hidden in what is sent. */
  test("scans every read that fits the bound", () => {
    const shown = scanText(screen({ renderedText: "ask Xyvora" }));
    const whole = scanText(screen({ renderedText: "Password: KxmQpLzwRtYv" }));
    const withoutScreen: DictationInputs = { cleanup: null, vocabulary: [] };
    const sent = filteredFitting({ cleanup: null, vocabulary: ["KxmQpLzwRtYv", "Xyvora"] }, keyedEngine(), [shown, whole], withoutScreen);
    expect(sent.scanOnly).toEqual([shown, whole]);
    expect(sent.vocabulary).toEqual(["Xyvora"]);
    expect(sent.inputs).not.toBe(withoutScreen);
  });

  test("any other filter failure throws at once, never sending without the screen", () => {
    const original = PrivacyExchange.prototype.filtered;
    PrivacyExchange.prototype.filtered = function (this: PrivacyExchange, texts: string[]) {
      if (this.scanOnly.includes("the read")) throw new PrivacyFilterError("tagDrawExhausted");
      return original.call(this, texts);
    };
    try {
      expect(() => filteredFitting({ cleanup: null, vocabulary: ["Xyvora"] }, keyedEngine(), ["the read"], { cleanup: null, vocabulary: [] })).toThrow(/tagDrawExhausted/);
    } finally {
      PrivacyExchange.prototype.filtered = original;
    }
  });

  /** Reads holding more values than the filter's bound: that dictation goes as one whose read was not done in time,
   * with no screen and no screen terms, rather than failing; the rest of what it sends is still filtered. */
  test.each<[string, string, string[]]>([
    ["the shown screen", `Password: KxmQpLzwRtYv\n${huge}\n» Reply: ‸`, []],
    ["only the whole window, where the value is cued", "KxmQpLzwRtYv\n» Reply: ‸", [`Password: KxmQpLzwRtYv\n${huge}`]],
  ])("reads past the filter's bound (%s) send the dictation with no screen context and no screen terms", (_, shownText, windowTexts) => {
    const context = screen({ appName: "Mail", windowTitle: "Codes", renderedText: shownText });
    const reads = [scanText(context), ...windowTexts.map((renderedText) => scanText(screen({ renderedText })))];
    const withoutScreen: DictationInputs = { cleanup: { context: null, dictionary: ["Xyvora"] }, vocabulary: ["Xyvora"] };
    const sent = filteredFitting(inputs(context, ["Xyvora"], ["Xyvora", "KxmQpLzwRtYv"]), keyedEngine(), reads, withoutScreen);
    expect(sent.cleanup).toEqual(DictationCleanup.variables(null, ["Xyvora"]));
    expect(sent.inputs).toBe(withoutScreen);
    expect(sent.vocabulary).toEqual(["Xyvora"]);
    expect(sent.scanOnly).toEqual([]);
  });
});

describe("scanText", () => {
  test("reads every read whole, however far from the caret, a terminal's included", () => {
    const far = "Password: KxmQpLzwRtYv";
    const gap = (letter: string) => `${letter} `.repeat(config.cleanupContextBefore + LOOK_AHEAD);
    const marked = scanText(screen({ renderedText: `${far} ${gap("a")}near\n» ‸ ${gap("b")}${far}` }));
    expect(marked.match(/KxmQpLzwRtYv/g)).toHaveLength(2);
    expect(marked).toContain("near");
    const rendered = `top ${"d ".repeat(config.cleanupContextBefore + LOOK_AHEAD)}${far}\n$ `;
    const run = { id: 1, text: rendered, connected: false, complete: true, renderedOffset: 0 };
    const terminal = scanText(screen({
      renderedText: rendered,
      terminalViewport: {
        renderedText: rendered,
        complete: true,
        caret: { status: "exact", surface: 1, run: 1, offset: rendered.length, renderedOffset: rendered.length },
        selectedText: "",
        selectionComplete: true,
        surfaces: [{ id: 1, frame: [0, 0, 100, 20], runs: [run], selection: { complete: true, ranges: [] } }],
      },
    } as Partial<ScreenContext>));
    expect(terminal).toContain("top");
    expect(terminal).toContain("KxmQpLzwRtYv");
  });

  test("is the read's title, host, screen and field, without the helper's markers", () => {
    expect(scanText(null)).toBe("");
    expect(scanText(screen({ windowTitle: "T", host: "example.com", renderedText: "» a‸b", textBeforeCaret: "a", textAfterCaret: "b" }))).toBe("T\nexample.com\n» ab\nab");
  });
});
