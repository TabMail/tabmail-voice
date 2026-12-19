// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { describe, expect, test } from "vitest";
import { DesktopAgent } from "../../../src/core/agent/requests.js";
import { ToolRegistry, type RegisteredTool } from "../../../src/core/agent/toolRegistry.js";
import { CompletionsClient, type ToolCall } from "../../../src/core/backend/completions.js";
import { PrivacyLoopScope, PrivacySessionContext, PrivacyToolLoop } from "../../../src/core/privacyFilter/loop.js";
import { decodedText } from "../../../src/core/privacyFilter/storedText.js";
import { leaks, placeholderOf, ROUND_TRIP_KINDS, type RoundTripKind } from "../../support/privacyRoundTripKinds.js";
import { Fixtures, keyedEngine, passesLuhn, signedIn, StubTransport } from "../../support/stubs.js";

// The agent's privacy filter both ways, for every kind it writes: the value is hidden in every byte sent to the AI,
// and the placeholder the model writes back is the exact original wherever the agent uses it.
//
// THE SYSTEM PROPERTIES pinned here, each for every kind in ROUND_TRIP_KINDS:
//  1. The reply the agent delivers holds the exact value.
//  2. A server tool's label is shown with the exact value.
//  3. Each tool that gets restored arguments runs with the exact value (memory and notes search, notes, messages,
//     events, reminders, contacts, mail, knowledge base); a device-URL tool holding the placeholder is refused and not
//     run.
//  4. A card-shaped memory timestamp the model copies from a search result reaches memory_read as the exact digits.
const noPersonalization = { knowledgeBase: "", writingStyle: "" };
const REFUSED_LINK = "This link is private to the user and cannot be opened.";

function setup() {
  const completions = new StubTransport();
  const client = new CompletionsClient("https://api.example.com", "v", completions.transport);
  return { completions, client, account: signedIn(new StubTransport()) };
}

const chatLoop = () => new PrivacyToolLoop(PrivacyLoopScope.session(new PrivacySessionContext(keyedEngine())));

/** Answers each request as it arrives: `answer(placeholder, index)` is the reply body, `placeholder` the first one of
 * `kind` the first request carried. */
function answering(completions: StubTransport, kind: string, answer: (placeholder: string, index: number) => string): void {
  completions.gate = () => {
    const index = completions.requests.length - 1;
    completions.enqueue(200, answer(placeholderOf(kind, completions.requests[0]?.body ?? ""), index));
    return Promise.resolve();
  };
}

function expectHidden(completions: StubTransport, { kind, original }: RoundTripKind): void {
  const bodies = completions.requests.map((request) => request.body);
  expect(bodies.length).toBeGreaterThan(0);
  expect(leaks(original, bodies)).toBe(false);
  expect(placeholderOf(kind, bodies[0] ?? "")).not.toBe("");
  expect(completions.body(0).redacted_placeholders).toBe(true);
}

function argument(call: ToolCall, key: string): string {
  const value = (JSON.parse(call.function.arguments) as Record<string, unknown>)[key];
  return typeof value === "string" ? value : "";
}

const modelCalls = (calls: [string, unknown][]) => calls.map(([name, args], index) => ({ id: `call-${index}`, name, arguments: JSON.stringify(args) }));

const answerTool = (shown: string[] = []): RegisteredTool => ({
  name: "answer", terminal: true, response: true, advertise: false,
  run: async (call) => {
    shown.push(argument(call, "text"));
    return argument(call, "text");
  },
});

/** A tool that records the calls it ran with and answers `output`. */
function recording(name: string, output = "ok"): RegisteredTool & { calls: ToolCall[] } {
  const calls: ToolCall[] = [];
  return { name, terminal: false, calls, run: async (call) => {
    calls.push(call);
    return output;
  } };
}

function run(client: CompletionsClient, account: ReturnType<typeof signedIn>, tools: RegisteredTool[], request: string,
  onServerTool: (event: { label: string | null }) => void = () => {}) {
  return DesktopAgent.run(request, null, false, "", "", noPersonalization, new ToolRegistry(tools), client, account,
    Fixtures.userID, chatLoop(), onServerTool);
}

/** The tools that get restored arguments, each with an argument it reads. */
const RESTORED_TOOLS: [string, string][] = [
  ["memory_search", "query"], ["notes_search", "query"], ["contacts_search", "query"], ["notes_create", "text"],
  ["messages_send", "text"], ["calendar_event_create", "title"], ["reminder_create", "title"], ["contacts_add", "name"],
  ["email_compose", "body"], ["kb_add", "statement"],
];

describe.each(ROUND_TRIP_KINDS)("a $kind value", (row) => {
  const { kind, text, original } = row;

  test("comes back exact in the reply the agent delivers", async () => {
    const { completions, client, account } = setup();
    answering(completions, kind, (p) => Fixtures.reply(`Yes, ${p}.`));
    const shown: string[] = [];

    const outcome = await run(client, account, [answerTool(shown)], text);
    expect(outcome).toMatchObject({ tool: "answer", text: `Yes, ${original}.` });
    // Kept for memory with the value as its id, and decoded back from its own entries.
    expect(outcome.stored.text).not.toContain(original);
    expect(decodedText(outcome.stored.text, outcome.stored.values)).toBe(`Yes, ${original}.`);
    expectHidden(completions, row);
    expect(shown).toEqual([`Yes, ${original}.`]);
  });

  test("comes back exact in a server tool's label", async () => {
    const { completions, client, account } = setup();
    answering(completions, kind, (p) =>
      `event: tool_started\ndata: ${JSON.stringify({ tool_name: "search_web", display_label: `Looking up ${p}` })}\n\n${Fixtures.reply("Done.")}`);
    const heard: (string | null)[] = [];

    await run(client, account, [answerTool()], text, (event) => heard.push(event.label));
    expectHidden(completions, row);
    expect(heard).toEqual([`Looking up ${original}`]);
  });

  test("runs each tool that gets restored arguments with the exact value, and refuses a link holding the placeholder without running it", async () => {
    const { completions, client, account } = setup();
    answering(completions, kind, (p, index) => index > 0 ? Fixtures.reply("Done.") : Fixtures.toolCalls(modelCalls([
      ...RESTORED_TOOLS.map(([name, key]): [string, unknown] => [name, { [key]: `About ${p} here` }]),
      ["web_open", { url: `https://example.com/p?q=${p}` }],
      ["web_read", { url: p }],
    ])));
    const tools = [...RESTORED_TOOLS.map(([name]) => recording(name)), recording("web_open"), recording("web_read")];

    await run(client, account, [...tools, answerTool()], text);
    expectHidden(completions, row);
    for (const [name, key] of RESTORED_TOOLS) {
      const ran = tools.find((tool) => tool.name === name)?.calls ?? [];
      expect(ran.map((call) => argument(call, key)), name).toEqual([`About ${original} here`]);
    }
    expect(tools.filter((tool) => tool.name.startsWith("web_")).flatMap((tool) => tool.calls)).toEqual([]);
    const results = ((completions.body(1).conversation_state as { harmony_messages: { role: string; content: string }[] }).harmony_messages)
      .filter((message) => message.role === "tool").map((message) => message.content);
    expect(results.filter((content) => content === REFUSED_LINK)).toHaveLength(2);
  });
});

describe("a card-shaped memory timestamp", () => {
  test("reaches memory_read as the exact digits the search result held", async () => {
    let dateMs = Date.now() - 3 * 86_400_000;
    while (!passesLuhn(String(dateMs))) dateMs += 1;
    const digits = String(dateMs);
    const { completions, client, account } = setup();
    let written = "";
    completions.gate = () => {
      const index = completions.requests.length - 1;
      if (index === 0) completions.enqueue(200, Fixtures.toolCalls(modelCalls([["memory_search", { query: "kinkajou" }]])));
      else if (index === 1) {
        written = placeholderOf("CARD", completions.requests[1]?.body ?? "");
        completions.enqueue(200, Fixtures.toolCalls(modelCalls([["memory_read", { timestamp: written, tolerance_minutes: 1 }]])));
      } else completions.enqueue(200, Fixtures.reply("Done."));
      return Promise.resolve();
    };
    const search = recording("memory_search", `1. [timestamp: ${digits}] kinkajou plan`);
    const read = recording("memory_read", "kinkajou plan");

    await run(client, account, [search, read, answerTool()], "What was the kinkajou plan?");
    expect(written).not.toBe("");
    expect(leaks(digits, completions.requests.map((request) => request.body))).toBe(false);
    expect(read.calls.map((call) => argument(call, "timestamp"))).toEqual([digits]);
  });
});
