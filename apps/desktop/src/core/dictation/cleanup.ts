// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import type { CleanupVariables } from "../backend/transcription.js";
import * as config from "../config.js";
import { log } from "../log.js";
import { unspacedScript } from "./chunkJoin.js";
import { caretMarker, focusedLinePrefix, lineBreak, screenMarkerOffsets, type ScreenContext, type TerminalViewport } from "./screenContext.js";
import { charCount, trimWhitespace } from "../util/text.js";

/**
 * The backend pass over a transcript: with the text around the caret when the dictation started, it fixes
 * speech-recognition errors (names and terms shown on screen, capitalization that doesn't fit where
 * the text lands), removes filler words and accidentally repeated words, and corrects grammar,
 * changing nothing else. The instructions live in the backend prompt `system_prompt_dictate_cleanup`,
 * which the backend runs in the transcription request, under its own deadline (backend ADR-027).
 */
export const DictationCleanup = {
  /** The backend prompt, run by the backend in the transcription request, and by the app itself over
   * a long dictation's joined text (`POST /completions/chat`, its `dictation` variable). */
  prompt: "system_prompt_dictate_cleanup",
  /** The cleanup's variables, as real values (the content log and the polish's message as built; what is sent is
   * `filteredDictation`'s). Anything not known is sent empty; the prompt
   * reads an empty field as unknown. */
  variables(context: ScreenContext | null, dictionary: readonly string[]): CleanupVariables {
    return {
      app_name: withinLimit(context?.appName ?? ""),
      web_host: withinLimit(context?.host ?? ""),
      terminal_program: withinLimit(context?.terminalProgram ?? ""),
      window_title: withinLimit(context?.windowTitle ?? ""),
      screen_text: withinLimit(textAroundCaret(context)),
      // One word per line: a dictionary word holds no line break (`dictionaryWord`).
      dictionary: withinLimit(dictionary.join("\n")),
    };
  },

  /** What to paste for `transcript`: the backend's cleanup of it, or the transcript as heard when the
   * cleanup failed, ran out of time or was not returned (`cleanedText` empty or null). A failed
   * cleanup never costs the user their dictation (ADR-DESK-008). */
  pasted(transcript: string, cleanedText: string | null): string {
    const text = cleanedText === null ? "" : trimWhitespace(cleanedText);
    // The prompt removes only fillers and repetitions, and returns a dictation of nothing but
    // fillers as given, so an empty cleanup is a failure.
    if (text === "") {
      log.error(`DictationCleanup: ${cleanedText === null ? "no cleanup returned" : "cleanup failed or timed out"}; pasting the transcript as heard`);
      return transcript;
    }
    log.debug(() => `DictationCleanup: cleaned up (${charCount(transcript)} → ${charCount(text)} chars)`);
    log.content("DictationCleanup: cleaned text", text);
    return text;
  },
};

/** What a dictation is spaced from when the caret is right after it (owner, 2026-10-05): a delimiter, or
 * a closing bracket. Not an opening one: what is dictated there goes inside it. */
const spacedDelimiter = /[,;:.…!?\p{Pe}]$/u;
/** Quotes that close a quotation: a run of them after a word or a mark ('hi'│, “Done.”│, students'│,
 * "he said 'no'"│), not after a space, a line's start or an opening bracket (said "│, (“│, said "'│),
 * where they open one. Which way a quote is drawn doesn't count (owner, 2026-10-05): „Hallo“│ closes,
 * and so does a quote typed the wrong way round. */
const closingQuote = /[^\s\p{Ps}"'\p{Pi}\p{Pf}]["'\p{Pi}\p{Pf}]+$/u;
/** What a dictation starts with to be spaced from one: a letter, a digit, a currency sign, an opening
 * bracket, Spanish ¿ ¡, or quotes that open a quotation, told as at the caret by what is next to them
 * rather than how they are drawn: followed by one of those (”Hej”, »Hallo«, "hi"), not by a space or
 * punctuation (" and left). */
const spacedStart = /^["'\p{Pi}\p{Pf}]*[\p{L}\p{N}\p{Sc}\p{Ps}¿¡]/u;
/** The last letter or digit of a text, and the first: the script on each side of the caret (a bracket,
 * a quote or a digit belongs to none). */
const lastLetter = /[\p{L}\p{N}](?=[^\p{L}\p{N}]*$)/u;
const firstLetter = /[\p{L}\p{N}]/u;

/** `text` as pasted at a caret between `textBeforeCaret` and `textAfterCaret` (the focused field's,
 * read at key-down): with a space ahead of it when the text before ends with a delimiter, a closing
 * bracket or a closing quote, so "Note:" and "buy milk" give "Note: buy milk", and a space after it
 * when it ends with one and a word follows (owner, 2026-10-06), so "Done." before "Next" gives
 * "Done. Next". Unchanged otherwise: next to a space, a word, an opening bracket or an opening quote,
 * with no field read, before punctuation, or in a script written without spaces. */
export function spacedFromCaret(textBeforeCaret: string, text: string, textAfterCaret = ""): string {
  const before = spacedBetween(textBeforeCaret, text) ? " " : "";
  const after = spacedBetween(text, textAfterCaret) ? " " : "";
  if (before !== "") log.debug("DictationCleanup: a space added after the delimiter or closing mark before the caret");
  if (after !== "") log.debug("DictationCleanup: a space added before the word after the caret");
  return `${before}${text}${after}`;
}

/** Whether `left` and `right`, side by side, are spaced: `left` ends with a delimiter, a closing
 * bracket or a closing quote, and `right` starts with a word or an opening mark. */
function spacedBetween(left: string, right: string): boolean {
  const closes = spacedDelimiter.test(left) || closingQuote.test(left);
  // No space where either side is written without spaces, as where a long dictation's chunks meet.
  const sides = [lastLetter.exec(left)?.[0] ?? "", firstLetter.exec(right)?.[0] ?? ""];
  return closes && spacedStart.test(right) && !sides.some((letter) => unspacedScript.test(letter));
}

/** `value` within the backend's limit on a cleanup field (`config.cleanupFieldMaxLength`), its start
 * kept, cut between characters. Bounds the cleanup model's input only. */
function withinLimit(value: string): string {
  if (value.length <= config.cleanupFieldMaxLength) return value;
  return value.slice(0, characters.segment(value).containing(config.cleanupFieldMaxLength)?.index);
}

/** The prefix of another field's lines: where a terminal without tmux keeps its lines. */
const fieldLinePrefix = "> ";

const characters = new Intl.Segmenter(undefined, { granularity: "grapheme" });


/** The screen within `config.cleanupContextBefore` before the caret and `config.cleanupContextAfter`
 * after it, cut between characters: the paragraph the dictation lands in and what is around it, with
 * one inserted caret marker where the dictation goes. Empty without a screen read or an exact terminal caret.
 * Real values: what the uploads and the polish send is `filteredDictation`'s (cleanupPrivacy.ts). */
export function textAroundCaret(context: ScreenContext | null): string {
  const placed = placedScreen(context);
  if (placed === null) return "";
  const { text: plain, caret } = removedSpans(placed.text, placed.caret, placed.selection);
  const text = plain.slice(0, caret) + caretMarker + plain.slice(caret);
  const segments = characters.segment(text);
  const start = caret <= config.cleanupContextBefore ? 0 : (segments.containing(caret - config.cleanupContextBefore)?.index ?? 0);
  const afterCaret = caret + caretMarker.length + config.cleanupContextAfter;
  const end = afterCaret >= text.length ? text.length : (segments.containing(afterCaret)?.index ?? text.length);
  return text.slice(start, end);
}

/** A span of a text: `[start, end)` in UTF-16 units. */
export interface Span {
  start: number;
  end: number;
}

/** The screen the cleanup reads, before its selection is left out: the text with no caret or selection marker, the
 * caret's offset in it, and the selected spans (the dictation replaces them, owner 2026-09-28), which the text still
 * holds so a value running across a selection's edge is seen whole (`filteredDictation`). `leftOut`: the text within
 * `reach` units of each edge where the helper's own limits cut the read (`cuts`, and `caretCuts` for a field added
 * after the screen), as spans of the placed text; none at reach 0, and none for a
 * terminal, whose read is never cut. Null without a screen read or an exact terminal caret. */
export function placedScreen(context: ScreenContext | null, reach = 0): { text: string; caret: number; selection: Span[]; leftOut: Span[] } | null {
  if (context === null) return null;
  if (context.terminalViewport !== undefined) {
    const placed = placeTerminalCaret(context.terminalViewport);
    return placed === null ? null : { ...placed, leftOut: [] };
  }
  return placeCaret(context, reach);
}

/** The text within `reach` units of each edge where the helper's own limits cut the read (`cuts`), as spans of
 * `renderedText`, in order, joined where they meet. A span may split a surrogate pair: the privacy filter deletes an
 * unpaired half from every text it reads, so none is sent. */
export function cutEdgeSpans(context: ScreenContext, reach: number): Span[] {
  const rendered = context.renderedText;
  const spans = reach <= 0 ? [] : (context.cuts ?? []).map((cut) => cutReach(cut.at, cut.side === "start", reach, rendered.length));
  const joined: Span[] = [];
  for (const span of spans.filter((item) => item.end > item.start).sort((a, b) => a.start - b.start)) {
    const last = joined.at(-1);
    if (last !== undefined && span.start <= last.end) last.end = Math.max(last.end, span.end);
    else joined.push({ ...span });
  }
  return joined;
}

/** `renderedText` without the helper's caret and selection markers, and with each of `cutEdgeSpans` replaced by a line
 * break, each span first widened to the blank space around it so it splits no word: what the screen's terms are taken
 * from, as a value near a cut may have lost its cue to it, and a word split there would be a term that is part of a
 * value (ADR-DESK-008). */
export function withoutCutEdges(context: ScreenContext, reach: number): string {
  const markers = screenMarkerOffsets(context.renderedText);
  let plain = "";
  let at = 0;
  for (const marker of markers) {
    plain += context.renderedText.slice(at, marker);
    at = marker + caretMarker.length;
  }
  plain += context.renderedText.slice(at);
  // A rendered offset in the text without the markers.
  const moved = (offset: number): number => offset - markers.filter((marker) => marker < offset).length * caretMarker.length;
  const blank = (character: string | undefined): boolean => character === undefined || /[\s\u0085]/u.test(character);
  let text = "";
  let from = 0;
  for (const span of cutEdgeSpans(context, reach)) {
    let start = Math.max(from, moved(span.start));
    let end = Math.max(start, moved(span.end));
    while (start > from && !blank(plain[start - 1])) start -= 1;
    while (end < plain.length && !blank(plain[end])) end += 1;
    text += `${plain.slice(from, start)}\n`;
    from = end;
  }
  return text + plain.slice(from);
}

/** `[at - reach, at)` for a cut that ends the text at `at`, `[at, at + reach)` for one that starts it, within
 * `[0, length)`. */
function cutReach(at: number, start: boolean, reach: number, length: number): Span {
  return start ? { start: Math.max(0, Math.min(at, length)), end: Math.min(length, at + reach) } : { start: Math.max(0, at - reach), end: Math.max(0, Math.min(at, length)) };
}

/** `text` without `spans` (in order, not overlapping), and the caret moved with it: to a span's start when inside it. */
export function removedSpans(text: string, caret: number, spans: readonly Span[]): { text: string; caret: number } {
  let kept = "";
  let from = 0;
  let moved = caret;
  for (const span of spans) {
    kept += text.slice(from, span.start);
    moved -= Math.max(0, Math.min(caret, span.end) - Math.min(caret, span.start));
    from = span.end;
  }
  return { text: kept + text.slice(from), caret: moved };
}

/** A typed terminal anchor is authoritative. Unavailable means no around-caret
 * context; the complete safe viewport remains available for Answer and debug. The selection's
 * ranges, when complete, are the spans the dictation replaces. */
function placeTerminalCaret(viewport: TerminalViewport): { text: string; caret: number; selection: Span[] } | null {
  if (viewport.caret.status !== "exact") return null;
  const rendered = viewport.renderedText;
  const at = viewport.caret.renderedOffset;
  const boundary = (offset: number): boolean => Number.isSafeInteger(offset) && offset >= 0 && offset <= rendered.length
    && !(offset > 0 && offset < rendered.length && /[\uD800-\uDBFF]/.test(rendered[offset - 1] ?? "") && /[\uDC00-\uDFFF]/.test(rendered[offset] ?? ""));
  if (!boundary(at)) return null;
  const surfaceID = viewport.caret.surface;
  const surface = viewport.surfaces.find((item) => item.id === surfaceID);
  const runID = viewport.caret.run;
  const run = surface?.runs.find((item) => item.id === runID);
  if (run === undefined || viewport.caret.offset < 0 || viewport.caret.offset > run.text.length
      || run.renderedOffset + viewport.caret.offset !== at
      || !boundary(run.renderedOffset) || !boundary(run.renderedOffset + run.text.length)
      || rendered.slice(run.renderedOffset, run.renderedOffset + run.text.length) !== run.text) return null;
  const ranges = viewport.selectionComplete && surface?.selection.complete === true ? surface.selection.ranges : [];
  let sourceOffset = 0;
  const selection: Span[] = [];
  for (const range of ranges) {
    const start = range.renderedStart;
    const end = range.renderedEnd;
    if (range.redacted || !boundary(start) || !boundary(end) || start < sourceOffset || end < start) return null;
    selection.push({ start, end });
    sourceOffset = end;
  }
  return { text: rendered, caret: at, selection };
}

/**
 * The screen with no marker, where the dictation goes in it, and the selection the dictation replaces (owner,
 * 2026-09-28), still in the text. The caret is, in order:
 * - the helper's marker on the focused field's lines;
 * - else, when the helper placed none (a terminal without tmux, a focused element that is
 *   no field, or a walk that stopped before the field), on the caret's line as the helper read it around the caret, selection included as the
 *   screen still shows it, found on screen as whole field lines (`> `), the last such;
 * - else, after the screen, the field as the helper read it around the caret, as a focused field.
 */
function placeCaret(context: ScreenContext, reach: number): { text: string; caret: number; selection: Span[]; leftOut: Span[] } {
  const rendered = context.renderedText;
  const markers = screenMarkerOffsets(rendered);
  const marked = markers[0];
  // The text within `reach` of each cut edge of the rendered screen, as offsets of it.
  const renderedReach = cutEdgeSpans(context, reach);
  if (marked !== undefined) {
    // The helper brackets a selection with a marker on each side: both are taken out (a marker after
    // them is the field's own text), and the selection is what lay between them.
    const selection = context.selectedText === "" ? 0 : focusedLines(context.selectedText).length - focusedLinePrefix.length;
    const after = marked + caretMarker.length;
    const text = selection === 0
      ? rendered.slice(0, marked) + rendered.slice(after)
      : rendered.slice(0, marked) + rendered.slice(after, after + selection) + rendered.slice(after + selection + caretMarker.length);
    // A rendered offset in `text`: the markers taken out before it no longer count.
    const removed = selection === 0 ? [{ start: marked, end: after }] : [{ start: marked, end: after }, { start: after + selection, end: after + selection + caretMarker.length }];
    const moved = (offset: number): number => offset - removed.reduce((sum, span) => sum + Math.max(0, Math.min(offset, span.end) - span.start), 0);
    const leftOut = renderedReach.map((span) => ({ start: moved(span.start), end: moved(span.end) })).filter((span) => span.end > span.start);
    log.debug("DictationCleanup: caret marked on screen");
    return { text, caret: marked, selection: selection === 0 ? [] : [{ start: marked, end: marked + selection }], leftOut };
  }
  // The caret's lines as the screen shows them, the selection still there, whatever ends them.
  const before = context.textBeforeCaret.split(/\r?\n/).at(-1) ?? "";
  const after = context.textAfterCaret.split(/\r?\n/)[0] ?? "";
  const shown = `${before}${context.selectedText}${after}`;
  const found = shown.trim() === "" ? null : fieldLinesSpan(rendered, shown.split(/\r?\n/), before.length, context.selectedText);
  if (found !== null) {
    log.debug("DictationCleanup: caret's line found on screen");
    const leftOut = renderedReach;
    return { text: rendered, caret: found.caret, selection: found.end === found.caret ? [] : [{ start: found.caret, end: found.end }], leftOut };
  }
  const head = rendered === "" ? "" : `${rendered}\n`;
  log.debug("DictationCleanup: caret's field added after the screen");
  const caret = head.length + focusedLines(context.textBeforeCaret).length;
  const end = head.length + focusedLines(`${context.textBeforeCaret}${context.selectedText}`).length;
  const field = `${context.textBeforeCaret}${context.selectedText}${context.textAfterCaret}`;
  const text = head + focusedLines(field);
  // The field's far ends where the helper cut them at the caret's side limit, measured in the field's own text.
  const at = (offset: number): number => head.length + focusedLines(field.slice(0, offset)).length;
  const fieldReach = reach <= 0 ? [] : [
    ...(context.caretCuts?.before === true ? [cutReach(0, true, reach, field.length)] : []),
    ...(context.caretCuts?.after === true ? [cutReach(field.length, false, reach, field.length)] : []),
  ].map((span) => ({ start: at(span.start), end: at(span.end) }));
  const leftOut = [...renderedReach, ...fieldReach].filter((span) => span.end > span.start);
  return { text, caret, selection: end === caret ? [] : [{ start: caret, end }], leftOut };
}

/** Where the caret goes, and where the selection after it ends, on the last run of field lines (`> `)
 * of `rendered` that are `lines` (trailing blanks aside), the caret `beforeCaret` code units into the
 * first; null without one. Whole lines only: the caret's text inside another word or line is not its
 * line. */
function fieldLinesSpan(rendered: string, lines: string[], beforeCaret: number, selection: string): { caret: number; end: number } | null {
  const screen = rendered.split("\n");
  const starts: number[] = [];
  let offset = 0;
  for (const line of screen) {
    starts.push(offset);
    offset += line.length + 1;
  }
  const field = (index: number): string | null => {
    const text = screen[index];
    return text?.startsWith(fieldLinePrefix) === true ? text.slice(fieldLinePrefix.length) : null;
  };
  for (let first = screen.length - lines.length; first >= 0; first -= 1) {
    if (!lines.every((line, index) => field(first + index)?.trimEnd() === line.trimEnd())) continue;
    const last = first + lines.length - 1;
    const caret = (starts[first] ?? 0) + fieldLinePrefix.length + Math.min(beforeCaret, (lines[0] ?? "").trimEnd().length);
    const endColumn = lines.length === 1 ? beforeCaret + selection.length : (selection.split(/\r?\n/).at(-1) ?? "").length;
    const end = (starts[last] ?? 0) + fieldLinePrefix.length + Math.min(endColumn, (field(last) ?? "").length);
    return { caret, end };
  }
  return null;
}

/** `text` as the helper renders the focused field: each line prefixed. */
function focusedLines(text: string): string {
  return text.split(lineBreak).map((line) => `${focusedLinePrefix}${line}`).join("\n");
}

