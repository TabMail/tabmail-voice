// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

// loop.ts - one request chain's privacy filter and restore, on the copied filter module (`./module`). Voice's
// translation of the Thunderbird add-on's agent/modules/privacyLoop.js (`PrivacySessionContext`, `PrivacyLoopScope`,
// `PrivacyToolLoop`), which follows iOS PrivacyToolLoop.swift, keeping only what Voice's requests need: one named
// prompt whose variables are all text, resent unchanged every round, and the tool outputs each round appends. Each
// function names the add-on function it follows. The context lives in memory only: never stored, logged or sent.

import { log } from "../log.js";
import configFile from "./module/privacyFilter/privacy-filter-config.json";
import { PrivacyFilterChain } from "./module/privacyFilter/chain.js";
import { decodeConfig, PrivacyFilterError } from "./module/privacyFilter/config.js";
import { PrivacyFilterContext } from "./module/privacyFilter/context.js";
import { PrivacyEngine } from "./module/privacyFilter/exchange.js";
import { placeholderKey } from "./module/privacyFilter/placeholder.js";
import { PrivacyCarried } from "./module/privacyFilter/restore.js";
import { PrivacyToolRound as ModuleToolRound } from "./module/privacyFilter/toolRound.js";
import type { PrivacyOffsetMap } from "./module/privacyFilter/offsetMap.js";
import { partStrings } from "./module/privacyFilter/parts.js";
import type { CompletionsMessage, ToolCall } from "../backend/completions.js";
import { caretMarker, screenMarkerOffsets } from "../dictation/screenContext.js";
import { trimWhitespace } from "../util/text.js";

export { PrivacyFilterError };

/** The module's tool-round recorder, plus the texts a tool read but sends only in part (`scan`): the round's filter
 * call reads them for values to hide, wherever the round's outputs repeat them, and never sends them. */
export class PrivacyToolRound extends ModuleToolRound {
  readonly scanned: string[] = [];

  scan(text: string): void {
    this.scanned.push(text);
  }
}

/** The request flag's key: the request carries placeholders the backend's instruction explains. */
export const FLAG_KEY = "redacted_placeholders";

type Placeholder = PrivacyFilterChain["first"]["filtered"]["written"][number];

let bundled: PrivacyEngine | null = null;

/** The engine on the bundled config, decoded once (privacyLoop.js `bundledEngine`). A config that cannot be decoded
 * throws its error at every call, so every request it would filter fails. */
export function bundledEngine(): PrivacyEngine {
  if (bundled !== null) return bundled;
  const decoded = decodeConfig(JSON.stringify(configFile));
  if (!decoded.ok) throw decoded.error;
  bundled = new PrivacyEngine(decoded.config);
  return bundled;
}

/** Numbers each filter context a chat makes, across every chat, so no two share one. */
let contexts = 0;

/** A chat's filter context (privacyLoop.js `PrivacySessionContext`): every request of the chat filters with it, so a
 * value keeps one placeholder across the chat's turns. A request past the context's bound renews it. Memory only.
 * `generation` names the current context: a turn answered on another one is sent in its masked form, since a value
 * that context knew (a bare code) may be one this context cannot see. */
export class PrivacySessionContext {
  context: PrivacyFilterContext;
  generation: number;

  constructor(readonly engine: PrivacyEngine) {
    this.context = new PrivacyFilterContext(engine.config);
    this.generation = ++contexts;
  }

  /** Replaces the context with a fresh one and returns it. */
  renew(): PrivacyFilterContext {
    this.context = new PrivacyFilterContext(this.engine.config);
    this.generation = ++contexts;
    return this.context;
  }
}

/** Where a chain's context comes from: an agent chat's. */
export interface PrivacyScope {
  readonly engine: PrivacyEngine;
  readonly context: PrivacyFilterContext;
  /** `context`'s generation in its session. */
  readonly generation: number;
  readonly session: PrivacySessionContext;
}

/** The scope Voice's tool loops filter in (privacyLoop.js `PrivacyLoopScope`). A dictation's sends filter in
 * `cleanupPrivacy.ts`; its polish sends as a `PrivacyPreparedRequest`. */
export const PrivacyLoopScope = Object.freeze({
  /** An agent chat's request, on the chat's context; every request is flagged. */
  session: (session: PrivacySessionContext): PrivacyScope =>
    Object.freeze({ engine: session.engine, context: session.context, generation: session.generation, session }),
});

/** What a request's send reads of its privacy step: whether to flag it, the message to send, and the reply restored. */
export interface RequestPrivacy {
  readonly flagged: boolean;
  prepare(message: CompletionsMessage): CompletionsMessage;
  restoredReply(text: string): string;
}

/** A single request whose message its caller filtered and cut itself (a dictation's polish): every send of it (a retry
 * after a refreshed token too) sends that message, and its reply is restored with what the message carried. */
export class PrivacyPreparedRequest implements RequestPrivacy {
  private readonly input: string;

  /** `message` is the request as built, with its real values (what `prepare` is given and the content log shows);
   * `sent` is it filtered; `restored` reads the reply back, and `flagged` says whether `sent` carries a placeholder. */
  constructor(
    message: CompletionsMessage,
    private readonly sent: CompletionsMessage,
    private readonly reader: { readonly flagged: boolean; restored(text: string): string },
  ) {
    this.input = JSON.stringify(message);
  }

  get flagged(): boolean {
    return this.reader.flagged;
  }

  /** The filtered message; throws `startedChainChanged`, and nothing is sent, when given another message. */
  prepare(message: CompletionsMessage): CompletionsMessage {
    if (JSON.stringify(message) !== this.input) throw new PrivacyFilterError("startedChainChanged");
    return this.sent;
  }

  restoredReply(text: string): string {
    return this.reader.restored(text);
  }
}

/** A tool call ready to run, with its arguments as the tool uses them on the device, and beside them the arguments
 * the tool forwards to a third party as the model wrote them. */
export type PreparedToolCall = ToolCall & { forwardedArguments?: Record<string, unknown> };

/**
 * One request chain's filter and restore (privacyLoop.js `PrivacyToolLoop`). The request's message is filtered once,
 * in the first round; every later send of the chain (a later tool round, a retry after a refreshed token) sends that
 * held message after the chain's check. Each round's tool outputs are filtered together before they are appended.
 * The answer, the tool calls and the texts shown from the stream are restored against every placeholder the chain
 * carried.
 */
export class PrivacyToolLoop {
  private context: PrivacyFilterContext;
  private chain: PrivacyFilterChain | null = null;
  private held: { input: string; sent: CompletionsMessage } | null = null;
  private readonly written = new Map<string, Placeholder>();
  private carried: PrivacyCarried;
  /** The chain's text answer as a later context is sent it, and the context it was answered on (`restoredReply`). */
  private answer: { masked: string; generation: number } | null = null;
  private writtenArguments: string | null = null;
  /** The generation of `context`, the context this chain filters on. */
  private generation: number;

  constructor(readonly scope: PrivacyScope) {
    this.context = scope.context;
    this.generation = scope.generation;
    this.carried = new PrivacyCarried([], this.context);
  }

  /** Whether the first round was filtered. */
  get started(): boolean {
    return this.chain !== null;
  }

  /** A chat's every request carries the flag. */
  get flagged(): boolean {
    return true;
  }

  /** The message to send (privacyLoop.js `prepare`). The first call filters every variable of `message` (all text; its
   * `role` and `content`, a prompt's name, are structure), read in sorted key order so tags are drawn as on iOS, with
   * `scanOnly` read for values only. A first round past the context's bound is filtered once more on a renewed chat
   * context. Every later call must give the same message and gets the held filtered one, after the chain's check.
   * Never changes `message`. The variables named in `marked` hold a screen render: its caret and selection markers are
   * taken out before filtering, so none splits a value, and put back at the moved offsets. `kept` is read for values as
   * `scanOnly` is, but is never left out past the bound: the read the screen text was cut from. Throws a
   * `PrivacyFilterError` (`startedChainChanged` when the message differs, `frozenPrefix`, `contextBound`), and nothing
   * is to be sent. `renewed` replaces variables of `message` when the context is renewed here: the chat's transcript
   * with every turn in its masked form, since none was answered on the new context. */
  prepare(message: CompletionsMessage, scanOnly: readonly string[] = [], marked: readonly string[] = [], kept: readonly string[] = [], renewed: Readonly<Record<string, string>> = {}): CompletionsMessage {
    const input = JSON.stringify(message);
    if (this.held !== null && this.chain !== null) {
      if (this.held.input !== input) throw new PrivacyFilterError("startedChainChanged");
      this.chain.check();
      return this.held.sent;
    }
    const keys = Object.keys(message.vars).sort();
    const read = (vars: Readonly<Record<string, string>>) => keys.map((key) => (marked.includes(key) ? unmarked(vars[key] ?? "") : { text: vars[key] ?? "", at: [] }));
    let texts = read(message.vars);
    let parts = texts.map(({ text }) => ({ text }));
    let chain: PrivacyFilterChain;
    try {
      chain = this.newChain(parts, [...kept, ...scanOnly]);
    } catch (error) {
      if (!(error instanceof PrivacyFilterError) || error.code !== "contextBound") throw error;
      this.context = this.scope.session.renew();
      this.generation = this.scope.session.generation;
      this.carried = new PrivacyCarried([], this.context);
      texts = read({ ...message.vars, ...renewed });
      parts = texts.map(({ text }) => ({ text }));
      try {
        chain = this.newChain(parts, [...kept, ...scanOnly]);
      } catch (again) {
        // A scan-only read past the bound (a whole window) is left out rather than refusing the request: it is never
        // sent, and the message itself is still filtered (ADR-DESK-008, 2026-12-18).
        if (!(again instanceof PrivacyFilterError) || again.code !== "contextBound" || scanOnly.length === 0) throw again;
        log.debug(() => `PrivacyToolLoop: ${scanOnly.length} scan-only read(s) pass the filter's bound; filtering without them`);
        chain = this.newChain(parts, kept);
      }
    }
    const vars: Record<string, string> = {};
    keys.forEach((key, i) => {
      const text = chain.first.parts[i]?.text;
      const map = chain.first.filtered.offsets[i];
      if (typeof text !== "string" || map === undefined) throw new PrivacyFilterError("unfilteredField");
      vars[key] = remarked(text, texts[i]?.at ?? [], map);
    });
    const sent: CompletionsMessage = { role: message.role, content: message.content, vars };
    this.chain = chain;
    this.held = { input, sent };
    this.record(chain.first.filtered.written);
    return sent;
  }

  /** What this request's filter reads beside what it sends, with `scanOnly`: a text cut before it is filtered (agent
   * mode's screen bands) is widened out of every value the request would hide whole. */
  known(scanOnly: readonly string[]): { engine: PrivacyEngine; context: PrivacyFilterContext; scanOnly: readonly string[] } {
    return { engine: this.scope.engine, context: this.context, scanOnly };
  }

  private newChain(parts: { text: string }[], scanOnly: readonly string[]): PrivacyFilterChain {
    // The copied JavaScript's default `scanOnly = []` reads as `never[]` to TypeScript.
    return new PrivacyFilterChain(this.scope.engine.filter, this.context, parts, { scanOnly: [...scanOnly] as never[] });
  }

  /** A recorder for a tool round (privacyLoop.js `recorder`): a tool that cuts or excerpts a text records it there and
   * writes the handle it gets back in its output. */
  recorder(): PrivacyToolRound {
    return new PrivacyToolRound(this.scope.engine.config);
  }

  /** One later round (privacyLoop.js `round`): the round's tool outputs, split at `recorder`'s handles and filtered in
   * one call, then the chain's check. Returns each output as the model reads it; an output holding a JSON object or
   * array is filtered in its decoded values and encoded again. Throws, and nothing of the round is to be sent, on a
   * handle that is missing, repeated or names no piece (`toolRoundHandles`), a bare earlier value (`frozenPrefix`), or
   * the context's bound (`contextBound`, which renews a chat's context so its next request starts fresh). The outputs
   * at the indices in `marked` are screen renders, their markers handled as `prepare` handles them. The texts the
   * round's tools gave `recorder.scan` are read for values and never sent. */
  round(outputs: readonly string[], recorder: PrivacyToolRound, marked: readonly number[] = []): string[] {
    if (this.chain === null) throw new PrivacyFilterError("startedChainChanged");
    const texts = outputs.map((output, i) => (marked.includes(i) ? unmarked(output) : { text: output, at: [] }));
    const parts = recorder.parts(texts.map(({ text }) => text));
    let result;
    try {
      result = this.chain.roundParts(parts, { scanOnly: [...recorder.scanned] as never[] });
    } catch (error) {
      if (error instanceof PrivacyFilterError && error.code === "contextBound") this.scope.session.renew();
      throw error;
    }
    this.record(result.filtered.written);
    // Each output's first text among the call's filtered texts: a text output is one, a JSON output one per string value
    // once assembled (a cut recorded in it is one of them), so it is counted in the filtered output, whose keys are
    // only reordered.
    let first = 0;
    return result.outputs.map((output: string, i: number) => {
      const part = parts[i];
      const at = texts[i]?.at ?? [];
      const map = result.filtered.offsets[first];
      first += part !== undefined && "json" in part ? partStrings({ json: JSON.parse(output), structural: part.structural }).length : 1;
      if (at.length === 0) return output;
      // A marked output that parsed as JSON has no single text to put its markers back into: it goes without them.
      if (map === undefined || part === undefined || "json" in part) return output;
      return remarked(output, at, map);
    });
  }

  /** A tool call ready to run (privacyLoop.js `preparedCall`): `{ call }`, or `{ refused, code }`, the result the
   * model gets in its place (the call is not run) and why (`undecodable`, `privateLink`, `privateName`,
   * `unavailable`). The call has every string argument restored on a copy, the arguments a tool forwards to a third
   * party kept as the model wrote them, and a device URL holding a placeholder refused; empty argument text is the
   * empty object, as the backend reads it. The call as written stays in the conversation state the backend replays. */
  preparedCall(call: ToolCall): { call: PreparedToolCall } | { refused: string; code: string } {
    const toolCalls = this.scope.engine.toolCalls;
    const text = call.function.arguments.trim() === "" ? "{}" : call.function.arguments;
    const prepared = toolCalls.prepare(call.function.name, text, this.carried);
    if (prepared.refused !== undefined) return { refused: toolCalls.result(prepared.refused), code: prepared.refused };
    if (prepared.run === undefined) throw new PrivacyFilterError("unresolvedAnswer");
    return {
      call: {
        ...call,
        function: { ...call.function, arguments: JSON.stringify(prepared.run.arguments) },
        forwardedArguments: prepared.run.forwarded,
      },
    };
  }

  /** The chain's text answer with its real values back (privacyLoop.js `restored`, a text reader's `assistant`).
   * Throws `unresolvedAnswer` when it holds a placeholder the chain did not carry. Keeps the answer's masked form
   * (`maskedReply`). */
  restoredReply(text: string): string {
    const restored = this.scope.engine.restore.restoreText(text, this.carried);
    this.answer = { masked: trimWhitespace(this.scope.engine.restore.maskText(text, this.carried)), generation: this.generation };
    return restored;
  }

  /** The last answer `restoredReply` gave back, as a request on another context is sent it: as the model wrote it,
   * each value it carried written as its bare kind (`[CODE]`); with the context it was answered on. Null before. */
  get maskedReply(): { masked: string; generation: number } | null {
    return this.answer;
  }

  /** Variable `key` of the message this chain sent, as a request on another context is sent it: each value it carried
   * written as its bare kind (`[CODE]`). Null before the message is filtered. */
  maskedVariable(key: string): string | null {
    const sent = this.held?.sent.vars[key];
    return sent === undefined ? null : this.scope.engine.restore.maskText(sent, this.carried);
  }

  /** Keeps the arguments of the writing call the request ends with, as a request on another context is sent them
   * (`maskedWritten`): as the model wrote them, each value they carried written as its bare kind (`[CODE]`). A
   * placeholder is brackets, letters, digits and an underscore, so the arguments stay the JSON they were. */
  keepWritten(call: ToolCall): void {
    this.writtenArguments = this.scope.engine.restore.maskText(call.function.arguments, this.carried);
  }

  /** The arguments `keepWritten` kept, or null when the request ended in no writing call. */
  get maskedWritten(): string | null {
    return this.writtenArguments;
  }

  /** A text shown from the stream (a server tool's label) restored, or null when it holds an unresolved match: it is
   * dropped, not shown (privacyLoop.js `shown`). */
  shown(text: string): string | null {
    try {
      return this.scope.engine.restore.restoreText(text, this.carried);
    } catch {
      return null;
    }
  }

  private record(written: Placeholder[]): void {
    for (const placeholder of written) this.written.set(placeholderKey(placeholder), placeholder);
    this.carried = new PrivacyCarried([...this.written.values()], this.context);
  }
}

/** `text` without the screen markers on its focused field's lines, and each marker's offset in what is left. */
export function unmarked(text: string): { text: string; at: number[] } {
  let plain = "";
  let from = 0;
  const at: number[] = [];
  for (const offset of screenMarkerOffsets(text)) {
    plain += text.slice(from, offset);
    at.push(plain.length);
    from = offset + caretMarker.length;
  }
  return { text: plain + text.slice(from), at };
}

/** `filtered` with a marker put back at each of `at`'s offsets as `map` moves it: one inside a value goes after its
 * placeholder, one at its start before it. */
function remarked(filtered: string, at: readonly number[], map: PrivacyOffsetMap): string {
  let text = "";
  let from = 0;
  for (const offset of at) {
    const to = map.filteredOffset(offset);
    text += filtered.slice(from, to) + caretMarker;
    from = to;
  }
  return text + filtered.slice(from);
}
