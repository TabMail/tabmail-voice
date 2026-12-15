// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

// loop.ts - one request chain's privacy filter and restore, on the copied filter module (`./module`). Voice's
// translation of the Thunderbird add-on's agent/modules/privacyLoop.js (`PrivacySessionContext`, `PrivacyLoopScope`,
// `PrivacyToolLoop`), which follows iOS PrivacyToolLoop.swift, keeping only what Voice's requests need: one named
// prompt whose variables are all text, resent unchanged every round, and the tool outputs each round appends. Each
// function names the add-on function it follows. The context lives in memory only: never stored, logged or sent.

import configFile from "./module/privacyFilter/privacy-filter-config.json";
import { PrivacyFilterChain } from "./module/privacyFilter/chain.js";
import { decodeConfig, PrivacyFilterError } from "./module/privacyFilter/config.js";
import { PrivacyFilterContext } from "./module/privacyFilter/context.js";
import { PrivacyEngine } from "./module/privacyFilter/exchange.js";
import { placeholderKey } from "./module/privacyFilter/placeholder.js";
import { PrivacyCarried } from "./module/privacyFilter/restore.js";
import { PrivacyToolRound } from "./module/privacyFilter/toolRound.js";
import type { PrivacyOffsetMap } from "./module/privacyFilter/offsetMap.js";
import { partStrings } from "./module/privacyFilter/parts.js";
import type { CompletionsMessage, ToolCall } from "../backend/completions.js";
import { caretMarker, screenMarkerOffsets } from "../dictation/screenContext.js";

export { PrivacyFilterError, PrivacyToolRound };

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

/** A chat's filter context (privacyLoop.js `PrivacySessionContext`): every request of the chat filters with it, so a
 * value keeps one placeholder across the chat's turns. A request past the context's bound renews it. Memory only. */
export class PrivacySessionContext {
  context: PrivacyFilterContext;

  constructor(readonly engine: PrivacyEngine) {
    this.context = new PrivacyFilterContext(engine.config);
  }

  /** Replaces the context with a fresh one and returns it. */
  renew(): PrivacyFilterContext {
    this.context = new PrivacyFilterContext(this.engine.config);
    return this.context;
  }
}

/** Where a chain's context comes from, and how its requests are flagged. */
export interface PrivacyScope {
  readonly engine: PrivacyEngine;
  readonly context: PrivacyFilterContext;
  readonly session: PrivacySessionContext | null;
  /** Every request carries the flag (a chat), or only one that carries a placeholder. */
  readonly flagsEveryRequest: boolean;
}

/** The scopes Voice's requests filter in (privacyLoop.js `PrivacyLoopScope`). */
export const PrivacyLoopScope = Object.freeze({
  /** A request with its own context, flagged only when it carries a placeholder: a fresh one (the polish), or one
   * the caller keeps for several requests (a dictation's uploads). */
  single: (engine: PrivacyEngine, context = new PrivacyFilterContext(engine.config)): PrivacyScope =>
    Object.freeze({ engine, context, session: null, flagsEveryRequest: false }),
  /** An agent chat's request, on the chat's context; every request is flagged. */
  session: (session: PrivacySessionContext): PrivacyScope =>
    Object.freeze({ engine: session.engine, context: session.context, session, flagsEveryRequest: true }),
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

/** A tool call ready to run, with its arguments as the tool uses them on the device, and beside them, when the chain
 * is flagged, the arguments the tool forwards to a third party as the model wrote them. */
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

  constructor(readonly scope: PrivacyScope) {
    this.context = scope.context;
    this.carried = new PrivacyCarried([], this.context);
  }

  /** Whether the first round was filtered. */
  get started(): boolean {
    return this.chain !== null;
  }

  /** Whether the chain's requests carry the flag: every one of a chat, else one with a placeholder. */
  get flagged(): boolean {
    return this.scope.flagsEveryRequest || this.written.size > 0;
  }

  /** The message to send (privacyLoop.js `prepare`). The first call filters every variable of `message` (all text; its
   * `role` and `content`, a prompt's name, are structure), read in sorted key order so tags are drawn as on iOS, with
   * `scanOnly` read for values only. A first round past the context's bound is filtered once more on a renewed chat
   * context. Every later call must give the same message and gets the held filtered one, after the chain's check.
   * Never changes `message`. The variables named in `marked` hold a screen render: its caret and selection markers are
   * taken out before filtering, so none splits a value, and put back at the moved offsets. Throws a
   * `PrivacyFilterError` (`startedChainChanged` when the message differs, `frozenPrefix`, `contextBound`), and nothing
   * is to be sent. */
  prepare(message: CompletionsMessage, scanOnly: readonly string[] = [], marked: readonly string[] = []): CompletionsMessage {
    const input = JSON.stringify(message);
    if (this.held !== null && this.chain !== null) {
      if (this.held.input !== input) throw new PrivacyFilterError("startedChainChanged");
      this.chain.check();
      return this.held.sent;
    }
    const keys = Object.keys(message.vars).sort();
    const texts = keys.map((key) => (marked.includes(key) ? unmarked(message.vars[key] ?? "") : { text: message.vars[key] ?? "", at: [] }));
    const parts = texts.map(({ text }) => ({ text }));
    let chain: PrivacyFilterChain;
    try {
      chain = this.newChain(parts, scanOnly);
    } catch (error) {
      if (!(error instanceof PrivacyFilterError) || error.code !== "contextBound" || this.scope.session === null) throw error;
      this.context = this.scope.session.renew();
      this.carried = new PrivacyCarried([], this.context);
      chain = this.newChain(parts, scanOnly);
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
   * at the indices in `marked` are screen renders, their markers handled as `prepare` handles them. */
  round(outputs: readonly string[], recorder: PrivacyToolRound, marked: readonly number[] = []): string[] {
    if (this.chain === null) throw new PrivacyFilterError("startedChainChanged");
    const texts = outputs.map((output, i) => (marked.includes(i) ? unmarked(output) : { text: output, at: [] }));
    const parts = recorder.parts(texts.map(({ text }) => text));
    let result;
    try {
      result = this.chain.roundParts(parts);
    } catch (error) {
      if (error instanceof PrivacyFilterError && error.code === "contextBound") this.scope.session?.renew();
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
   * `unavailable`). A flagged chain's call has every string argument restored on a copy, the
   * arguments a tool forwards to a third party kept as the model wrote them, and a device URL holding a placeholder
   * refused; empty argument text is the empty object, as the backend reads it. An unflagged chain's call runs as
   * written. The call as written stays in the conversation state the backend replays. */
  preparedCall(call: ToolCall): { call: PreparedToolCall } | { refused: string; code: string } {
    if (!this.flagged) return { call };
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

  /** The chain's text answer with its real values back (privacyLoop.js `restored`, a text reader's `assistant`); an
   * unflagged answer is read as given. Throws `unresolvedAnswer` when it holds a placeholder the chain did not carry. */
  restoredReply(text: string): string {
    if (!this.flagged) return text;
    return this.scope.engine.restore.restoreText(text, this.carried);
  }

  /** A text shown from the stream (a server tool's label) restored, or null when it holds an unresolved match: it is
   * dropped, not shown (privacyLoop.js `shown`). Unflagged, it is shown as given. */
  shown(text: string): string | null {
    if (!this.flagged) return text;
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
