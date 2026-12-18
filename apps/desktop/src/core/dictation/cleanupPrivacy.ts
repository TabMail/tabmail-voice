// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

// cleanupPrivacy.ts - what a dictation's uploads and its long-dictation polish send beside the audio, filtered by the
// privacy filter (ADR-DESK-008, amended 2026-12-14). Follows iOS DictationCleanup+Privacy.swift: the inputs are
// prepared once, as real values; a send filters them, every text in one call, so a value cued in one is hidden in all.

import type { CleanupVariables } from "../backend/transcription.js";
import * as config from "../config.js";
import { log } from "../log.js";
import { bundledEngine, unmarked } from "../privacyFilter/loop.js";
import { PrivacyAnswerCheck } from "../privacyFilter/module/privacyFilter/answerCheck.js";
import { PrivacyFilterError, unheldEndLookAhead } from "../privacyFilter/module/privacyFilter/config.js";
import { placeholderSafeCut, protectedRangesOf } from "../privacyFilter/module/privacyFilter/cuts.js";
import { type makeSent, PrivacyExchange, TEXT_READER, type PrivacyEngine } from "../privacyFilter/module/privacyFilter/exchange.js";
import { placeholderKey } from "../privacyFilter/module/privacyFilter/placeholder.js";
import { deleteFrom } from "../privacyFilter/module/privacyFilter/textDeletion.js";
import { placedScreen, removedSpans, type Span } from "./cleanup.js";
import { caretMarker, type ScreenContext } from "./screenContext.js";

/** What a dictation's sends carry beside the audio, as real values. */
export interface DictationInputs {
  /** The cleanup's inputs: the screen read at key-down (null when none was read in time) and the user's words, one
   * per line in its `dictionary` field. Null when the upload takes no cleanup. */
  cleanup: { context: ScreenContext | null; dictionary: readonly string[] } | null;
  /** The terms the speech model favors (`dictationVocabulary`). */
  vocabulary: readonly string[];
}

/** What one send carries beside the audio, filtered. */
export interface FilteredDictation {
  /** The vocabulary without the terms the filter would hide. */
  vocabulary: string[];
  /** The cleanup's variables; undefined when the send takes no cleanup. */
  cleanup?: CleanupVariables;
  /** The polish's joined text, filtered. */
  dictation?: string;
  privacy: DictationPrivacy;
}

type Sent = ReturnType<typeof makeSent>;

/** What a send carried, and how its answer is read. */
export class DictationPrivacy {
  constructor(
    private readonly exchange: PrivacyExchange,
    readonly sent: Sent,
  ) {}

  /** The request carries a placeholder: the backend's instruction explains them. */
  get flagged(): boolean {
    return this.sent.flagged;
  }

  /** Whether `text` holds a placeholder: one the send carried, or placeholder-shaped text the restore cannot resolve. */
  holdsPlaceholder(text: string): boolean {
    if (PrivacyAnswerCheck.exactMatches(text, this.sent.carried.placeholders).length > 0) return true;
    try {
      this.exchange.restoreText(text, this.sent);
      return false;
    } catch {
      return true;
    }
  }

  /** `text` with its real values back; throws `unresolvedAnswer` on a placeholder the send did not carry. An unflagged
   * send's answer is read as given. */
  restored(text: string): string {
    return this.flagged ? this.exchange.restoreText(text, this.sent) : text;
  }
}

/** The text a screen read holds, without the helper's markers, for a send's scan-only texts: every read the dictation
 * took text from is read for values to hide, never sent. Each part is the window the cleanup could send of it
 * (`sendable`): around the caret the cleanup places (`placedScreen`: the helper's marker, a field line, the appended
 * field or a terminal's cursor; a read with no marker, a whole window included, is placed at its appended field, so
 * it is read around its end), or from the start for a terminal without an exact cursor. */
export function scanText(screen: ScreenContext | null): string {
  if (screen === null) return "";
  const placed = placedScreen(screen);
  const rendered = placed ?? { text: unmarked(screen.renderedText).text, caret: 0 };
  const field = `${screen.textBeforeCaret}${screen.selectedText}${screen.textAfterCaret}`;
  const windowOf = (text: string, caret: number): string => {
    const { start, end } = sendable(text, caret, 0);
    return text.slice(start, end);
  };
  return [screen.windowTitle ?? "", screen.host ?? "", windowOf(rendered.text, rendered.caret), windowOf(field, screen.textBeforeCaret.length)].join("\n");
}

/**
 * The part of `text` the filter reads around `caret`: `cleanupContextBefore` before it and `cleanupContextAfter` after
 * it, plus `extra` (the selection the cleanup leaves out) and the filter's look-ahead (`unheldEndLookAhead`) on each
 * side. Where a side is cut, its first or last whitespace-separated token is dropped too; a side with no whitespace
 * past the cut keeps nothing on that side. The look-ahead puts a value that crosses the cleanup's own limit inside
 * the filtered text, so it goes as a placeholder, which the cut after filtering keeps or drops whole. The filter's
 * cost does not grow with the screen.
 */
export function sendable(text: string, caret: number, extra: number): Span {
  const margin = unheldEndLookAhead(bundledEngine().config) + extra;
  let start = Math.max(0, caret - config.cleanupContextBefore - margin);
  let end = Math.min(text.length, caret + config.cleanupContextAfter + margin);
  if (start > 0) {
    const gap = text.slice(start, caret).search(/\s/u);
    start = gap === -1 ? caret : start + gap + 1;
  }
  if (end < text.length) {
    let gap = end - 1;
    while (gap >= caret && !/\s/u.test(text[gap] ?? "")) gap -= 1;
    end = Math.max(caret, gap);
  }
  return { start, end };
}

/** `placed` cut to the part the cleanup could send (`sendable`), its caret and selection moved with it, and which of
 * its sides were cut. */
function windowed(placed: { text: string; caret: number; selection: Span[] }): { text: string; caret: number; selection: Span[]; cut: { start: boolean; end: boolean } } {
  const selected = placed.selection.reduce((total, span) => total + span.end - span.start, 0);
  const { start, end } = sendable(placed.text, placed.caret, selected);
  const selection = placed.selection
    .map((span) => ({ start: Math.max(span.start, start) - start, end: Math.min(span.end, end) - start }))
    .filter((span) => span.start < span.end);
  return { text: placed.text.slice(start, end), caret: placed.caret - start, selection, cut: { start: start > 0, end: end < placed.text.length } };
}

/**
 * `filteredDictation` with a fresh exchange on `engine`. The texts the send carries are always filtered; its scan-only
 * texts are the first of `choices` (each a list of them, from all of a dictation's reads down to fewer) that fits the
 * filter's context bound, so a read past the bound does not fail a dictation that worked before the filter. Any other
 * failure throws, as does a bound the last choice passes.
 */
export function filteredFitting(inputs: DictationInputs, engine: PrivacyEngine, choices: readonly (readonly string[])[], dictation?: string): FilteredDictation & { scanOnly: readonly string[] } {
  let failure: unknown = null;
  for (const scanOnly of choices) {
    try {
      return { ...filteredDictation(inputs, new PrivacyExchange(TEXT_READER, engine, [...scanOnly]), dictation), scanOnly };
    } catch (error) {
      if (!(error instanceof PrivacyFilterError) || error.code !== "contextBound") throw error;
      log.debug(() => `DictationCleanup: ${scanOnly.length} scan-only read(s) pass the filter's bound; trying with fewer`);
      failure = error;
    }
  }
  throw failure ?? new PrivacyFilterError("contextBound");
}

/**
 * `inputs` filtered for one send by `exchange`, its texts in one filter call with the exchange's scan-only texts;
 * `dictation` is the polish's joined text.
 * - The screen is first cut to the part the cleanup could send and the filter's look-ahead (`sendable`), so the filter's
 *   cost does not grow with it.
 * - The selection the cleanup leaves out is cut from the screen after each of its ends moves outward out of every value
 *   it falls in, so an unselected rest of a value goes with it.
 * - The caret marker goes in through the filter's offsets: inside a value, after its placeholder.
 * - Each field is cut to its limit after filtering, on the side it is cut for the cleanup, never through a placeholder.
 * - A vocabulary or dictionary entry the filter changes, or that holds or is a word of a value the filter knows, is
 *   left out (the user's dictionary is unchanged).
 * Throws a `PrivacyFilterError` on any failure: nothing is sent unfiltered.
 */
export function filteredDictation(inputs: DictationInputs, exchange: PrivacyExchange, dictation?: string): FilteredDictation {
  const context = inputs.cleanup?.context ?? null;
  const fields = [context?.appName ?? "", context?.host ?? "", context?.terminalProgram ?? "", context?.windowTitle ?? ""];
  const entries = [...new Set([...(inputs.cleanup?.dictionary ?? []), ...inputs.vocabulary])];
  const tail = dictation === undefined ? [] : [dictation];
  const whole = inputs.cleanup === null ? null : placedScreen(context);
  const placed = whole === null ? null : windowed(whole);
  const screen = placed === null ? null : { ...withoutSelection(placed, [...fields, ...entries, ...tail], exchange), cut: placed.cut };
  const result = exchange.filtered([...fields, screen?.text ?? "", ...entries, ...tail]);
  const written = result.written;
  const filtered = (index: number): string => {
    const text = result.texts[index];
    if (typeof text !== "string") throw new Error("a text the filter did not return");
    return text;
  };

  const originals = [...exchange.originals()];
  const leftOut = new Set(entries.filter((entry, i) => filtered(5 + i) !== entry || originals.some((original) => holds(entry, original))));
  const within = (text: string, limit = config.cleanupFieldMaxLength, keepingEnd = false): string =>
    placeholderSafeCut(text, limit, { keepingEnd, written }).text;
  let cleanup: CleanupVariables | undefined;
  if (inputs.cleanup !== null) {
    let screenText = "";
    if (screen !== null) {
      const text = filtered(4);
      const moved = (offset: number, otherwise: number) => result.offsets[4]?.filteredOffset(offset) ?? otherwise;
      const caret = moved(screen.caret, text.length);
      // Only the cleanup's own reach around the caret is sent, and on a side the read was cut, nothing within the
      // look-ahead of that edge: a value or cue the edge cut lies there. Measured on the text the filter reads (the
      // selection, widened out of every value, already left out) and moved through the filter's offsets, so neither
      // the left-out selection nor values shrinking as placeholders bring what is sent nearer the edge. A value the
      // reach's edge falls in goes after its placeholder before the caret (dropped whole) and to its end after it
      // (kept whole).
      const lookAhead = unheldEndLookAhead(bundledEngine().config);
      const from = Math.min(screen.caret, Math.max(screen.caret - config.cleanupContextBefore, screen.cut.start ? lookAhead : 0));
      const to = Math.max(screen.caret, Math.min(screen.caret + config.cleanupContextAfter, screen.text.length - (screen.cut.end ? lookAhead : 0)));
      const start = moved(from, 0);
      const end = moved(to, text.length);
      screenText = within(text.slice(start, caret), config.cleanupContextBefore, true) + caretMarker + within(text.slice(caret, end), config.cleanupContextAfter);
    }
    cleanup = {
      app_name: within(filtered(0)),
      web_host: within(filtered(1)),
      terminal_program: within(filtered(2)),
      window_title: within(filtered(3)),
      screen_text: within(screenText),
      dictionary: within(inputs.cleanup.dictionary.filter((entry) => !leftOut.has(entry)).join("\n")),
    };
  }
  const filteredText = dictation === undefined ? undefined : filtered(5 + entries.length);
  // What the send carries: the placeholders its texts hold once cut.
  const carried = new Map<string, (typeof written)[number]>();
  for (const text of [...Object.values(cleanup ?? {}), ...(filteredText === undefined ? [] : [filteredText])]) {
    for (const match of PrivacyAnswerCheck.exactMatches(text, written)) carried.set(placeholderKey(match.placeholder), match.placeholder);
  }
  const privacy = new DictationPrivacy(exchange, exchange.sent([...carried.values()]));
  log.debug(() => `DictationCleanup: filtered, ${carried.size} placeholder(s), flagged ${privacy.flagged}, ${leftOut.size} term(s) left out`);
  return {
    vocabulary: inputs.vocabulary.filter((entry) => !leftOut.has(entry)),
    ...(cleanup === undefined ? {} : { cleanup }),
    ...(filteredText === undefined ? {} : { dictation: filteredText }),
    privacy,
  };
}

/** The placed screen with its selection left out, each span's ends first moved outward out of every range the filter
 * keeps whole (a value and its cue, a span it would replace), computed on the text with the selection still in it and
 * `others` (the send's other texts) and the exchange's scan-only texts read for values. The deletion set is applied
 * first, as the filter applies it, so the ranges and the caret are offsets of the same text. */
function withoutSelection(placed: { text: string; caret: number; selection: Span[] }, others: readonly string[], exchange: PrivacyExchange): { text: string; caret: number } {
  const deletion = exchange.engine.config.deletion;
  const at = (offset: number): number => deleteFrom(placed.text.slice(0, offset), deletion).length;
  const text = deleteFrom(placed.text, deletion);
  const caret = at(placed.caret);
  if (placed.selection.length === 0) return { text, caret };
  const filter = exchange.engine.filter;
  const prepared = filter.prepare([text], filter.scanned([...exchange.scanOnly, ...others]));
  const ranges: Span[] = protectedRangesOf(filter, prepared, exchange.context.snapshot)[0] ?? [];
  const spans = placed.selection.map((span) => widened({ start: at(span.start), end: at(span.end) }, ranges));
  return removedSpans(text, caret, merged(spans));
}

/** `span` with each end moved outward out of every range it falls inside, until none. */
function widened(span: Span, ranges: readonly Span[]): Span {
  let { start, end } = span;
  for (let moved = true; moved; ) {
    moved = false;
    for (const range of ranges) {
      if (range.start < start && start < range.end) {
        start = range.start;
        moved = true;
      }
      if (range.start < end && end < range.end) {
        end = range.end;
        moved = true;
      }
    }
  }
  return { start, end };
}

/** `spans` in order, those that overlap or meet joined. */
function merged(spans: readonly Span[]): Span[] {
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  const out: Span[] = [];
  for (const span of sorted) {
    const last = out.at(-1);
    if (last !== undefined && span.start <= last.end) last.end = Math.max(last.end, span.end);
    else out.push({ ...span });
  }
  return out;
}

/** Whether `entry` holds `original`, or stands in it as a whole word: no letter or digit next to either end. */
export function holds(entry: string, original: string): boolean {
  if (entry === "" || original === "") return false;
  if (entry.includes(original)) return true;
  const word = (character: string | undefined): boolean => character !== undefined && /[\p{L}\p{N}]/u.test(character);
  for (let at = original.indexOf(entry); at !== -1; at = original.indexOf(entry, at + 1)) {
    const before = Array.from(original.slice(0, at)).at(-1);
    const after = Array.from(original.slice(at + entry.length, at + entry.length + 2))[0];
    if (!word(before) && !word(after)) return true;
  }
  return false;
}
