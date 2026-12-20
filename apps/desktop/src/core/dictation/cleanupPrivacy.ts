// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

// cleanupPrivacy.ts - what a dictation's uploads and its long-dictation polish send beside the audio, filtered by the
// privacy filter (ADR-DESK-008, amended 2026-12-14). Follows iOS DictationCleanup+Privacy.swift: the inputs are
// prepared once, as real values; a send filters them, every text in one call, so a value cued in one is hidden in all.

import type { CleanupVariables } from "../backend/transcription.js";
import * as config from "../config.js";
import { log } from "../log.js";
import { unmarked } from "../privacyFilter/loop.js";
import { PrivacyAnswerCheck } from "../privacyFilter/module/privacyFilter/answerCheck.js";
import { PrivacyFilterError, unheldEndLookAhead } from "../privacyFilter/module/privacyFilter/config.js";
import { placeholderSafeCut, protectedRangesOf } from "../privacyFilter/module/privacyFilter/cuts.js";
import { type makeSent, PrivacyExchange, TEXT_READER, type PrivacyEngine } from "../privacyFilter/module/privacyFilter/exchange.js";
import type { PrivacyFilterContext } from "../privacyFilter/module/privacyFilter/context.js";
import { EncodedText } from "../privacyFilter/module/privacyFilter/encoded.js";
import { placeholderKey } from "../privacyFilter/module/privacyFilter/placeholder.js";
import { deleteFrom } from "../privacyFilter/module/privacyFilter/textDeletion.js";
import { cutEdgeSpans, placedScreen, removedSpans, type Span } from "./cleanup.js";
import { caretMarker, type ScreenContext, screenMarkerOffsets } from "./screenContext.js";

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
 * took text from is read whole for values to hide, never sent. */
export function scanText(screen: ScreenContext | null): string {
  if (screen === null) return "";
  const rendered = placedScreen(screen)?.text ?? unmarked(screen.renderedText).text;
  return [screen.windowTitle ?? "", screen.host ?? "", rendered, `${screen.textBeforeCaret}${screen.selectedText}${screen.textAfterCaret}`].join("\n");
}

/**
 * `filteredDictation` with a fresh exchange on `engine`, scanning every read the dictation took text from
 * (`scanOnly`). When they pass the filter's context bound, the dictation goes as `withoutScreen` (its inputs as for a
 * read not done in time: no screen, no screen terms), with nothing to scan, rather than failing (ADR-DESK-008,
 * 2026-12-18): no term from a read is ever sent unscanned. Any other failure throws. `inputs` in the result is what
 * was filtered: the dictation's other sends (the polish) take the same.
 */
export function filteredFitting(inputs: DictationInputs, engine: PrivacyEngine, scanOnly: readonly string[], withoutScreen: DictationInputs): FilteredDictation & { scanOnly: readonly string[]; inputs: DictationInputs } {
  try {
    return { ...filteredDictation(inputs, new PrivacyExchange(TEXT_READER, engine, [...scanOnly])), scanOnly, inputs };
  } catch (error) {
    if (!(error instanceof PrivacyFilterError) || error.code !== "contextBound") throw error;
    log.debug(() => `DictationCleanup: ${scanOnly.length} read(s) pass the filter's bound; sending the dictation without the screen`);
  }
  return { ...filteredDictation(withoutScreen, new PrivacyExchange(TEXT_READER, engine, [])), scanOnly: [], inputs: withoutScreen };
}

/**
 * `inputs` filtered for one send by `exchange`, its texts in one filter call with the exchange's scan-only texts;
 * `dictation` is the polish's joined text.
 * - The screen is filtered whole, as the helper read it, so every value in it is found with its cue wherever it lies;
 *   what is sent is cut from the filtered text.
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
  // The text near an edge where the helper's own limits cut the read is left out of what is sent with the selection: a
  // value there may have lost its cue or its end to the cut (`config.cleanupCutEdgeLookAheads`).
  const placed = inputs.cleanup === null ? null : placedScreen(context, cutEdgeReach(exchange.engine));
  const screen = placed === null ? null : withoutSelection(placed, [...fields, ...entries, ...tail], exchange);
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
      const caret = result.offsets[4]?.filteredOffset(screen.caret) ?? text.length;
      // The cleanup's own reach on each side of the caret, cut from the filtered text, never through a placeholder.
      screenText = within(text.slice(0, caret), config.cleanupContextBefore, true) + caretMarker + within(text.slice(caret), config.cleanupContextAfter);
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

/** How far from each edge where the screen helper's own limits cut a read its text is not sent (`config.cleanupCutEdgeLookAheads`). */
export function cutEdgeReach(engine: PrivacyEngine): number {
  return config.cleanupCutEdgeLookAheads * unheldEndLookAhead(engine.config);
}

/** The placed screen with its selection left out, each span's ends first moved outward out of every range the filter
 * keeps whole (a value and its cue, a span it would replace), computed on the text with the selection still in it and
 * `others` (the send's other texts) and the exchange's scan-only texts read for values. The deletion set is applied
 * first, as the filter applies it, so the ranges and the caret are offsets of the same text. */
function withoutSelection(placed: { text: string; caret: number; selection: Span[]; leftOut: Span[] }, others: readonly string[], exchange: PrivacyExchange): { text: string; caret: number } {
  const kept = withoutSpans(placed.text, [placed.caret], [...placed.selection, ...placed.leftOut], others, exchange);
  return { text: kept.text, caret: kept.marks[0] ?? 0 };
}

/** `text` with `spans` left out, each span's ends first moved outward out of every range the filter keeps whole, read
 * with `others` and the exchange's scan-only texts; `marks` (offsets of `text`) moved with it, one inside a span to its
 * start. The deletion set is applied first, as the filter applies it, so the ranges and the marks are offsets of the
 * same text. */
/** What a request's filter reads beside the texts it sends: its engine, its context (the values earlier turns learned)
 * and its scan-only texts. */
export interface PrivacyKnown {
  readonly engine: PrivacyEngine;
  readonly context: PrivacyFilterContext;
  readonly scanOnly: readonly (string | EncodedText)[];
}

function withoutSpans(text: string, marks: readonly number[], spans: readonly Span[], others: readonly (string | EncodedText)[], exchange: PrivacyKnown): { text: string; marks: number[] } {
  const deletion = exchange.engine.config.deletion;
  const at = (offset: number): number => deleteFrom(text.slice(0, offset), deletion).length;
  const deleted = deleteFrom(text, deletion);
  const placed = marks.map(at);
  if (spans.length === 0) return { text: deleted, marks: placed };
  const filter = exchange.engine.filter;
  // A stored text is prepared beside the text, so its values are known by its entries, not only by its cues
  // (parts.js `filterParts` reads a cut's stored texts the same way); every other text is read for the values it cues.
  const read = [...exchange.scanOnly, ...others];
  const stored = read.filter((other): other is EncodedText => other instanceof EncodedText);
  const prepared = filter.prepare([deleted, ...stored], filter.scanned(read.filter((other) => !(other instanceof EncodedText)) as never[]));
  const ranges: Span[] = protectedRangesOf(filter, prepared, exchange.context.snapshot)[0] ?? [];
  const removed = merged(spans.map((span) => widened({ start: at(span.start), end: at(span.end) }, ranges)));
  return { text: removedSpans(deleted, 0, removed).text, marks: placed.map((mark) => removedSpans(deleted, mark, removed).caret) };
}

/** A screen read's render with the text near the helper's own cut edges left out, as the cleanup leaves it out (each
 * span moved outward out of every value the request's filter would hide whole, from what it reads: `known`), its caret
 * and selection markers kept: what agent mode sends as the screen (its message's screen text and `screen_read`'s
 * reply), since a value there may have lost its cue to the cut (ADR-DESK-008). The caller has the request's filter read
 * the whole render (`scanText`), so a value the band left out is still hidden where the screen repeats it. A read with
 * no cut is returned as it is. */
export function screenTextWithoutCutEdges(context: ScreenContext, known: PrivacyKnown): string {
  const spans = cutEdgeSpans(context, cutEdgeReach(known.engine));
  if (spans.length === 0) return context.renderedText;
  const markers = screenMarkerOffsets(context.renderedText);
  // A rendered offset in the text without the markers.
  const plain = (offset: number): number => offset - markers.filter((marker) => marker < offset).length * caretMarker.length;
  const kept = withoutSpans(unmarked(context.renderedText).text, markers.map(plain), spans.map((span) => ({ start: plain(span.start), end: plain(span.end) })), [], known);
  let text = "";
  let from = 0;
  for (const mark of kept.marks) {
    text += kept.text.slice(from, mark) + caretMarker;
    from = mark;
  }
  return text + kept.text.slice(from);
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
