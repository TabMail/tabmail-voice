// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { type AccountModel, withFreshToken } from "../backend/account.js";
import { BackendError } from "../backend/errors.js";
import { type CompletionsClient, type CompletionsMessage, type ServerToolEvent, type ToolCall } from "../backend/completions.js";
import * as config from "../config.js";
import { ToolRegistry } from "./toolRegistry.js";
import { elapsed, log } from "../log.js";
import type { ScreenContext } from "../dictation/screenContext.js";
import { scanText, screenTextWithoutCutEdges } from "../dictation/cleanupPrivacy.js";
import { trimWhitespace } from "../util/text.js";
import { EncodedText } from "../privacyFilter/module/privacyFilter/encoded.js";
import { decodedText } from "../privacyFilter/storedText.js";
import { AgentError, type AgentToolID, agentToolIDs, agentTools, screenVariables } from "./tools.js";
import { PrivacyFilterError, type PrivacyToolLoop } from "../privacyFilter/loop.js";
import type { StoredText } from "../privacyFilter/storedText.js";

/** The user's knowledge base and writing style (`UserPrompts`), as they were when the request
 * started: a change meanwhile applies to the next one (ADR-DESK-063). */
export interface Personalization {
  /** Stored AI text: an `EncodedText` when its bullets keep entries for ids in it (`UserPrompts.personalization`). */
  knowledgeBase: string | EncodedText;
  writingStyle: string | EncodedText;
}

/** The terminal handler that completed the request, and the text it delivered. */
export interface AgentOutcome {
  tool: string;
  text: string;
  /** What the agent wrote in the form memory stores: the model's own text, its ids in place, with the entries of those
   * ids. `text` is what was delivered, every value restored. */
  stored: StoredText;
}

/**
 * Agent mode on the backend: one tool loop (`run`), as the Thunderbird add-on's and the iOS app's
 * agents are. The model calls the tools it needs, here and on the backend, and ends either by calling
 * the writing tool, Compose or Edit, whose text is pasted, or with a reply for the chat window. The
 * instructions live in the backend prompt, shared by every desktop platform. No call has a deadline of
 * its own: the request takes as long as the model does (owner, 2026-09-26: agent mode has no timeout).
 */
export const DesktopAgent = {
  /** The tools agent mode offers for the screen read at key-down: the writing tool, if the user has it
   * on (`enabled`), Edit when text is selected and Compose when not (never the other: its paste would
   * land on the selection or the caret wrongly), and Answer, the chat window, always. */
  tools(context: ScreenContext | null, enabled: readonly AgentToolID[]): AgentToolID[] {
    return agentToolIDs.filter((tool) => (tool === "answer" || enabled.includes(tool)) && agentTools[tool].available(context));
  },

  /** Dispatch each round's calls through the flat registry, in order. Nonterminal results go back
   * to the model; a completed terminal handler ends the request. Plain assistant text goes through
   * the registered response handler. Backend tools report their activity as the round streams in.
   * Cancellation is checked before and after execution, and the backend enforces the round limit.
   * A round of terminal calls only runs its first one. A terminal call beside other tools (`kb_add`
   * with a Compose) is held instead: checked first, so one that can't complete fails before the
   * others run, then the others run and the loop goes on, the model told the call is held
   * (`agentWritingHeld`). A later terminal call replaces it, and once the loop ends the held call
   * runs, whatever the model replies (owner, 2026-10-19: "let the loop finish").
   *
   * `privacy` is the request's privacy filter, on the chat's context: the message is filtered once and
   * resent so every round; each round's calls are restored once, before any of them runs, the model's
   * form staying in the state the backend replays; the round's outputs are filtered together before
   * they are added; the reply is restored on the path that uses it. A refusal of the filter, or a
   * writing tool's arguments that cannot be restored, ends the request (`privacyStopped`): nothing is
   * pasted, stored or shown, and the actions earlier rounds took stand. */
  async run(
    request: string,
    context: ScreenContext | null,
    screenHidden: boolean,
    conversation: string | EncodedText,
    userName: string,
    personalization: Personalization,
    tools: ToolRegistry,
    client: CompletionsClient,
    account: AccountModel,
    userID: string | null,
    privacy: PrivacyToolLoop,
    onServerTool: (event: ServerToolEvent) => void,
    signal?: AbortSignal,
    scanOnly: readonly string[] = [],
  ): Promise<AgentOutcome> {
    try {
      return await DesktopAgent.loop(request, context, screenHidden, conversation, userName, personalization, tools, client, account, userID, privacy, onServerTool, signal, scanOnly);
    } catch (error) {
      if (error instanceof PrivacyFilterError) {
        log.debug(`DesktopAgent: the privacy filter stopped the request (${error.code})`);
        throw new AgentError("privacyStopped");
      }
      throw error;
    }
  },

  async loop(
    request: string,
    context: ScreenContext | null,
    screenHidden: boolean,
    conversation: string | EncodedText,
    userName: string,
    personalization: Personalization,
    tools: ToolRegistry,
    client: CompletionsClient,
    account: AccountModel,
    userID: string | null,
    privacy: PrivacyToolLoop,
    onServerTool: (event: ServerToolEvent) => void,
    signal?: AbortSignal,
    scanOnly: readonly string[] = [],
  ): Promise<AgentOutcome> {
    const built = DesktopAgent.message(request, context, screenHidden, conversation, userName, personalization, tools.names);
    const { message, kept } = DesktopAgent.withoutCutEdges(built, screenHidden ? null : context, privacy, scanOnly);
    // Filtered once, here, so the screen render's caret and selection markers are taken out first; every send
    // (`CompletionsClient.send`) then resends this filtered form after the chain's check. `scanOnly` (the whole-window
    // read, when it has finished) is read for values to hide and never sent: a value beside a cut the helper made in
    // the screen, its cue past the cut, is hidden when the whole window holds the cue. `kept` (the read the screen text
    // was cut from) is read the same way, and is never left out past the bound.
    privacy.prepare(message, scanOnly, ["screen_text"], kept);
    let state: unknown;
    let round = 0;
    let held: { call: ToolCall; written: ToolCall; round: number } | undefined;
    // A terminal call and the reply go to the user, not to the model: their recorder is never split, and no tool that
    // records runs there. `call` is restored; `written`, the call as the model wrote it, gives the form stored.
    const finish = async (call: ToolCall, written: ToolCall, called: number): Promise<AgentOutcome> => {
      const execution = await tools.execute(call, called, privacy.recorder());
      signal?.throwIfAborted();
      const argument = tools.get(written.function.name)?.writtenArgument;
      const stored = argument === undefined ? { text: execution.text, values: [] } : DesktopAgent.writtenText(written, argument, privacy);
      return { tool: execution.tool, text: execution.text, stored };
    };
    for (;;) {
      // A request canceled while a tool ran (the chat window closed as it asked) asks nothing more.
      signal?.throwIfAborted();
      const started = performance.now();
      const result = await withFreshToken(account, userID, (token) => client.round(message, privacy, tools.names, state, token, signal, onServerTool));
      log.debug(() => `DesktopAgent: round ${round} answered in ${elapsed(started)}`);
      if (result.kind === "reply") {
        if (held !== undefined) return finish(held.call, held.written, held.round);
        const text = trimWhitespace(privacy.restoredReply(result.text));
        if (text === "") throw new AgentError("noText");
        const reply = await tools.respond(text, round, privacy.recorder());
        signal?.throwIfAborted();
        const encoded = privacy.encodedReply(result.text);
        return { tool: reply.tool, text: reply.text, stored: { text: trimWhitespace(encoded.text), values: encoded.values } };
      }
      const called = round;
      round += 1;
      const isTerminal = (call: ToolCall) => tools.get(call.function.name)?.terminal === true;
      // Every call restored once, before any runs. Arguments that are not a JSON object hold no value to
      // restore: the call goes on as written, and its tool refuses them as it always has. Otherwise a writing
      // call that cannot be restored ends the request, and any other refused call gets its refusal as its
      // result and does not run.
      const prepared = result.calls.map((call) => {
        const ready = privacy.preparedCall(call);
        if ("refused" in ready && ready.code === "undecodable") return { call, ready: { call } };
        if ("refused" in ready && isTerminal(call)) throw new PrivacyFilterError("unresolvedAnswer");
        return { call, ready };
      });
      const terminal = prepared.find(({ call }) => isTerminal(call));
      if (terminal !== undefined && "call" in terminal.ready) {
        if (prepared.every(({ call }) => isTerminal(call))) return finish(terminal.ready.call, terminal.call, called);
        tools.get(terminal.call.function.name)?.check?.(terminal.ready.call);
        held = { call: terminal.ready.call, written: terminal.call, round: called };
      }
      // The state is JSON the round checked is there; its history must be a list to add to.
      const fields = result.state as Record<string, unknown>;
      if (!Array.isArray(fields.harmony_messages)) throw new BackendError("invalidResponse");
      const added: unknown[] = [...fields.harmony_messages];
      const outputs: string[] = [];
      // The round's recorder: the cuts and excerpts its tools record are resolved in the round's one filter call.
      const recorder = privacy.recorder();
      for (const { call, ready } of prepared) {
        signal?.throwIfAborted();
        let output: string;
        if (isTerminal(call)) output = config.agentWritingHeld;
        else if ("refused" in ready) output = ready.refused;
        else output = (await tools.execute(ready.call, called, recorder)).text;
        signal?.throwIfAborted();
        outputs.push(output);
      }
      // The round's outputs filtered together, in one call, as the model will read them.
      // `screen_read` returns the screen render, markers and all.
      const marked = prepared.flatMap(({ call }, index) => (call.function.name === config.screenReadTool ? [index] : []));
      const filtered = privacy.round(outputs, recorder, marked);
      prepared.forEach(({ call }, index) => added.push({ role: "tool", content: filtered[index], tool_call_id: call.id }));
      state = { ...fields, harmony_messages: added, current_round: round };
    }
  },

  /** A writing call's text in the form memory stores: its `argument` as the model wrote it, its ids in
   * place, with the entries the chain's context holds for them. Its tool has delivered that argument restored, so it
   * is a nonempty string. */
  writtenText(written: ToolCall, argument: string, privacy: PrivacyToolLoop): StoredText {
    const args: unknown = JSON.parse(written.function.arguments);
    const value = args !== null && typeof args === "object" ? (args as Record<string, unknown>)[argument] : undefined;
    const text = typeof value === "string" ? trimWhitespace(value) : "";
    if (text === "") throw new AgentError("noText");
    return { text, values: privacy.values([text]) };
  },

  /** `message` with its screen text without the text near where the helper cut the read short (ADR-DESK-008), each
   * band widened out of every value this request's filter would hide whole: what its context holds, what the message's
   * other variables and the read the screen was cut from (`kept`: scanned, never sent) cue, and `scanOnly`, left out
   * past the filter's bound as `prepare` leaves it out. A read with no cut leaves the message as it is. */
  withoutCutEdges(message: CompletionsMessage, context: ScreenContext | null, privacy: PrivacyToolLoop, scanOnly: readonly string[]): { message: CompletionsMessage; kept: string[] } {
    if (context === null || (context.cuts ?? []).length === 0) return { message, kept: [] };
    const kept = [scanText(context)];
    // Read for the values they cue, never sent: a stored text (`EncodedText`) with its values in place of its ids. A
    // joined one (the chat's transcript) keeps its entries on its regions.
    const others = Object.entries(message.vars).flatMap(([key, value]) => (key === "screen_text" ? [] : [value instanceof EncodedText ? decodedText(value.text, value.regions.flatMap((region) => region.values)) : value]));
    let text: string;
    try {
      text = screenTextWithoutCutEdges(context, privacy.known([...kept, ...others, ...scanOnly]));
    } catch (error) {
      if (!(error instanceof PrivacyFilterError) || error.code !== "contextBound" || scanOnly.length === 0) throw error;
      text = screenTextWithoutCutEdges(context, privacy.known([...kept, ...others]));
    }
    return { message: { ...message, vars: { ...message.vars, screen_text: text } }, kept };
  },

  /** The agent's prompt and its variables, with the chat window's `conversation` (`chatTranscript`, each
   * answer in its stored form, so an encoded text when one holds a hidden value; empty outside a follow-up) and the user's name (`userName`, empty when none is set), by which the
   * backend tells the user's own messages on screen from other people's. Every variable is sent, empty
   * when unknown: the backend leaves a missing one in the prompt as written. With `screenHidden` (no
   * `context` then) the screen's text says that the screen is hidden for privacy; the program running
   * in a terminal lets a command come out as that program takes it. The knowledge base goes with every
   * request, the writing style only when the loop's `tools` can write (Compose or Edit), as
   * Thunderbird sends it only to its writing prompts (ADR-DESK-063). */
  message(request: string, context: ScreenContext | null, screenHidden: boolean, conversation: string | EncodedText, userName: string, personalization: Personalization, tools: readonly string[]): CompletionsMessage {
    return {
      role: "system",
      content: config.agentPrompt,
      vars: {
        ...screenVariables(request, context, screenHidden),
        terminal_program: context?.terminalProgram ?? "",
        conversation,
        user_name: userName,
        user_kb_content: personalization.knowledgeBase,
        user_composition_prompt: tools.some((tool) => tool === "compose" || tool === "edit") ? personalization.writingStyle : "",
      },
    };
  },
};
