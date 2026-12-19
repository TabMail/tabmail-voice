// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { describe, expect, test } from "vitest";
import { DesktopAgent } from "../../../src/core/agent/requests.js";
import { ToolRegistry, type RegisteredTool } from "../../../src/core/agent/toolRegistry.js";
import { AgentError } from "../../../src/core/agent/tools.js";
import { CompletionsClient, type ServerToolEvent, type ToolCall } from "../../../src/core/backend/completions.js";
import * as config from "../../../src/core/config.js";
import { bundledEngine, PrivacyLoopScope, PrivacyPreparedRequest, PrivacySessionContext, PrivacyToolLoop } from "../../../src/core/privacyFilter/loop.js";
import { screen } from "../../support/screens.js";
import { Fixtures, keyedEngine, loggedContent, signedIn, StubTransport, withoutClock } from "../../support/stubs.js";

// The agent's privacy filter end to end over a stubbed backend: what reaches the wire, what the tools run
// with, and what is shown. Synthetic values only.
const CODE = "482193";
const REQUEST = `Your verification code is ${CODE}. Save it.`;
const PLACEHOLDER = /\[CODE_[^\]\s]+\]/;
const UNKNOWN = "[CODE_zzzzz]";
const noPersonalization = { knowledgeBase: "", writingStyle: "" };

function setup(auth = new StubTransport()) {
  const completions = new StubTransport();
  const client = new CompletionsClient("https://api.example.com", "v", completions.transport);
  return { completions, client, account: signedIn(auth) };
}

/** A chat's request: flagged on every request, as the controller runs one. */
const chatLoop = (session = new PrivacySessionContext(keyedEngine())) => new PrivacyToolLoop(PrivacyLoopScope.session(session));

/** Every request body as sent, as text. */
/** Every request body as sent, less its clock. */
const wire = (completions: StubTransport) => completions.requests.map((request) => withoutClock(request.body)).join("\n");

async function run(
  client: CompletionsClient, account: ReturnType<typeof signedIn>, tools: RegisteredTool[],
  options: { request?: string; privacy?: PrivacyToolLoop; context?: Parameters<typeof DesktopAgent.run>[1]; onServerTool?: (event: ServerToolEvent) => void } = {},
) {
  return DesktopAgent.run(options.request ?? REQUEST, options.context ?? null, false, "", "", noPersonalization, new ToolRegistry(tools), client, account,
    Fixtures.userID, options.privacy ?? chatLoop(), options.onServerTool ?? (() => {}));
}

async function thrown(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return undefined;
}

/** `calls` as the model writes them, each argument object JSON text, with ids `call-0`, `call-1`, ... */
const modelCalls = (calls: [string, unknown][]) => calls.map(([name, args], index) => ({ id: `call-${index}`, name, arguments: JSON.stringify(args) }));

describe("the agent's privacy filter", () => {
  test("round one's filtered message is resent byte-identical in every later round, and tool outputs reach the wire hidden", async () => {
    const { completions, client, account } = setup();
    const state = Fixtures.loopState();
    completions.enqueue(200, Fixtures.toolCalls(modelCalls([["lookup", {}]]), state));
    completions.enqueue(200, Fixtures.toolCalls(modelCalls([["lookup", {}]]), state));
    completions.enqueue(200, Fixtures.reply("Done."));
    const outputs = ["Your login code: 771904", "nothing new"];
    const tools: RegisteredTool[] = [
      { name: "lookup", terminal: false, run: async () => outputs.shift() ?? "" },
      { name: "answer", terminal: true, response: true, advertise: false, run: async (call) => (JSON.parse(call.function.arguments) as { text: string }).text },
    ];

    expect(await run(client, account, tools)).toMatchObject({ tool: "answer", text: "Done." });

    expect(completions.requests).toHaveLength(3);
    expect(wire(completions)).not.toContain(CODE);
    expect(wire(completions)).not.toContain("771904");
    const first = JSON.stringify(completions.message(0));
    expect(JSON.stringify(completions.message(1))).toBe(first);
    expect(JSON.stringify(completions.message(2))).toBe(first);
    expect(first).toMatch(PLACEHOLDER);
    // The backend's records go back as it returned them; only the tool's result is added, filtered.
    const replayed = (completions.body(1).conversation_state as { harmony_messages: unknown[] }).harmony_messages;
    expect(JSON.stringify(replayed[0])).toBe(JSON.stringify((state.harmony_messages as unknown[])[0]));
    expect(JSON.stringify(replayed[1])).toMatch(/Your login code: \[CODE_[^\]\s]+\]/);
    // Every request of a chat carries the flag.
    expect(completions.requests.every((_, index) => completions.body(index).redacted_placeholders === true)).toBe(true);
  });

  test("a retry after a refreshed token sends the same filtered fields", async () => {
    const auth = new StubTransport();
    const { completions, client, account } = setup(auth);
    completions.enqueue(401, { error: "invalid_token" });
    completions.enqueue(200, Fixtures.reply("Done."));
    auth.enqueue(200, Fixtures.sessionJSON({ access: "access-2", refresh: "refresh-2" }));
    const tools: RegisteredTool[] = [{ name: "answer", terminal: true, response: true, advertise: false, run: async () => "Done." }];

    await run(client, account, tools);

    expect(wire(completions)).not.toContain(CODE);
    const { client_timestamp_ms: _sent, ...first } = completions.body(0);
    const { client_timestamp_ms: _resent, ...again } = completions.body(1);
    expect(again).toEqual(first);
  });

  test("a single writing call runs with the restored value; an unknown placeholder pastes nothing and ends the request", async () => {
    for (const known of [true, false]) {
      const { completions, client, account } = setup();
      const { session, tag } = seeded();
      completions.enqueue(200, Fixtures.toolCalls(modelCalls([["compose", { text: `Code: ${known ? tag : UNKNOWN}` }]])));
      const written: string[] = [];
      const tools: RegisteredTool[] = [{ name: "compose", terminal: true, writtenArgument: "text", run: async (call) => {
        written.push(argument(call, "text"));
        return argument(call, "text");
      } }];

      const outcome = run(client, account, tools, { privacy: chatLoop(session) });

      if (known) {
        // Delivered restored; kept for memory as the model wrote it, its id with the value's entry.
        expect(await outcome).toEqual({ tool: "compose", text: `Code: ${CODE}`, stored: { text: `Code: ${tag}`, values: [entryOf(tag, CODE)] } });
        expect(written).toEqual([`Code: ${CODE}`]);
      } else {
        const error = await thrown(outcome);
        expect(error).toBeInstanceOf(AgentError);
        expect((error as AgentError).kind).toBe("privacyStopped");
        expect(written).toEqual([]);
      }
    }
  });

  test("a full card number with no cue reaches the wire only as its placeholder and is written back restored", async () => {
    const card = "4111 1111 1111 1111";
    // The chat already hid the card, so the model can name its placeholder; the same card again gets the same one.
    const session = new PrivacySessionContext(keyedEngine());
    const seed = chatLoop(session).prepare({ role: "system", content: "seed", vars: { text: `Card ${card}` } });
    const tag = /\[CARD_[^\]\s]+\]/.exec(seed.vars.text ?? "")?.[0];
    expect(tag).toBeDefined();
    const { completions, client, account } = setup();
    completions.enqueue(200, Fixtures.toolCalls(modelCalls([["lookup", {}]])));
    completions.enqueue(200, Fixtures.toolCalls(modelCalls([["compose", { text: `Card on file: ${tag}` }]])));
    const written: string[] = [];
    const tools: RegisteredTool[] = [
      { name: "lookup", terminal: false, run: async () => `Billing card ${card}, receipt 1234 5678.` },
      { name: "compose", terminal: true, run: async (call) => {
        written.push(argument(call, "text"));
        return argument(call, "text");
      } },
    ];

    expect(await run(client, account, tools, { request: `Pay with ${card} please.`, privacy: chatLoop(session) }))
      .toMatchObject({ tool: "compose", text: `Card on file: ${card}` });

    expect(completions.requests).toHaveLength(2);
    expect(wire(completions)).not.toContain(card);
    expect(wire(completions)).not.toContain(card.replaceAll(" ", ""));
    // No group of it either, in what the requests carry (the request's own clock field, `client_timestamp_ms`, is left out).
    const carried = completions.requests.map((_, i) => JSON.stringify([completions.message(i), completions.body(i).conversation_state])).join("\n");
    expect(carried).not.toContain("1111");
    expect(JSON.stringify(completions.message(0))).toContain(`Pay with ${tag} please.`);
    expect(wire(completions)).toContain(`Billing card ${tag}`);
    // Control: digits that are no card go as written.
    expect(wire(completions)).toContain("receipt 1234 5678");
    expect(written).toEqual([`Card on file: ${card}`]);
  });

  test("a held writing call and the round's other tools all run with restored values", async () => {
    const { completions, client, account } = setup();
    const { session, tag } = seeded();
    completions.enqueue(200, Fixtures.toolCalls(modelCalls([["kb_add", { fact: `Code is ${tag}` }], ["compose", { text: `Use ${tag}` }]])));
    completions.enqueue(200, Fixtures.reply("Saved."));
    const ran: string[] = [];
    const tools: RegisteredTool[] = [
      { name: "kb_add", terminal: false, run: async (call) => { ran.push(argument(call, "fact")); return "added"; } },
      { name: "compose", terminal: true, writtenArgument: "text", check: (call) => { ran.push(`checked ${argument(call, "text")}`); }, run: async (call) => { ran.push(argument(call, "text")); return argument(call, "text"); } },
    ];

    // Delivered restored once the round's other tools ran; kept for memory as the model wrote it, its id with the
    // value's entry, never the restored call held meanwhile.
    expect(await run(client, account, tools, { privacy: chatLoop(session) })).toEqual({ tool: "compose", text: `Use ${CODE}`, stored: { text: `Use ${tag}`, values: [entryOf(tag, CODE)] } });
    expect(ran).toEqual([`checked Use ${CODE}`, `Code is ${CODE}`, `Use ${CODE}`]);
    // The model's form is what the backend replays; the tool result it reads holds no value.
    expect(wire(completions)).not.toContain(CODE);
  });

  test("a held writing call that cannot be restored ends the request before the round's other tools run", async () => {
    const { completions, client, account } = setup();
    const { session, tag } = seeded();
    completions.enqueue(200, Fixtures.toolCalls(modelCalls([["kb_add", { fact: `Code is ${tag}` }], ["compose", { text: `Use ${UNKNOWN}` }]])));
    const ran: string[] = [];
    const tools: RegisteredTool[] = [
      { name: "kb_add", terminal: false, run: async () => { ran.push("kb_add"); return "added"; } },
      { name: "compose", terminal: true, run: async () => { ran.push("compose"); return "pasted"; } },
    ];

    const error = await thrown(run(client, account, tools, { privacy: chatLoop(session) }));

    expect((error as AgentError).kind).toBe("privacyStopped");
    expect(ran).toEqual([]);
    expect(completions.requests).toHaveLength(1);
  });

  test("a held writing call still delivers when an unknown placeholder is only in the reply it ignores", async () => {
    const { completions, client, account } = setup();
    const { session, tag } = seeded();
    completions.enqueue(200, Fixtures.toolCalls(modelCalls([["lookup", {}], ["compose", { text: `Use ${tag}` }]])));
    completions.enqueue(200, Fixtures.reply(`Also ${UNKNOWN}`));
    const tools: RegisteredTool[] = [
      { name: "lookup", terminal: false, run: async () => "found" },
      { name: "compose", terminal: true, run: async (call) => argument(call, "text") },
    ];

    expect(await run(client, account, tools, { privacy: chatLoop(session) })).toMatchObject({ tool: "compose", text: `Use ${CODE}` });
  });

  test("the reply is restored before it is used; an unknown placeholder in it ends the request", async () => {
    for (const known of [true, false]) {
      const { completions, client, account } = setup();
      const { session, tag } = seeded();
      completions.enqueue(200, Fixtures.reply(`  Your code is ${known ? tag : UNKNOWN}.  `));
      const shown: string[] = [];
      const tools: RegisteredTool[] = [{ name: "answer", terminal: true, response: true, advertise: false, run: async (call) => { shown.push(argument(call, "text")); return argument(call, "text"); } }];

      const outcome = run(client, account, tools, { privacy: chatLoop(session) });

      if (known) {
        expect(await outcome).toEqual({ tool: "answer", text: `Your code is ${CODE}.`, stored: { text: `Your code is ${tag}.`, values: [entryOf(tag, CODE)] } });
      } else {
        expect(((await thrown(outcome)) as AgentError).kind).toBe("privacyStopped");
        expect(shown).toEqual([]);
      }
    }
  });

  test("a device URL holding a placeholder is not opened and its result does not repeat it; a plain URL opens (control)", async () => {
    const { completions, client, account } = setup();
    const { session, tag } = seeded();
    const privateURL = `https://example.com/reset?code=${tag}`;
    completions.enqueue(200, Fixtures.toolCalls(modelCalls([["web_open", { url: privateURL }], ["web_read", { url: "https://example.com/help" }]])));
    completions.enqueue(200, Fixtures.reply("Done."));
    const opened: string[] = [];
    const tools: RegisteredTool[] = [
      { name: "web_open", terminal: false, run: async (call) => { opened.push(argument(call, "url")); return "opened"; } },
      { name: "web_read", terminal: false, run: async (call) => { opened.push(argument(call, "url")); return "Help page"; } },
      { name: "answer", terminal: true, response: true, advertise: false, run: async (call) => argument(call, "text") },
    ];

    await run(client, account, tools, { privacy: chatLoop(session) });

    expect(opened).toEqual(["https://example.com/help"]);
    const results = (completions.body(1).conversation_state as { harmony_messages: { role: string; content: string }[] }).harmony_messages.filter((record) => record.role === "tool");
    expect(results.map((record) => record.content)).toEqual([bundledEngine().config.toolCalls.results.privateLink, "Help page"]);
  });

  test("a server tool's label is shown restored; one with an unknown placeholder is dropped and the round goes on", async () => {
    const { completions, client, account } = setup();
    const { session, tag } = seeded();
    const started = (label: string) => `event: tool_started\ndata: ${JSON.stringify({ tool_name: "search_web", display_label: label })}\n\n`;
    completions.enqueue(200, `${started(`Searching ${tag}`)}${started(`Searching ${UNKNOWN}`)}${Fixtures.reply("Done.")}`);
    const heard: (string | null)[] = [];
    const tools: RegisteredTool[] = [{ name: "answer", terminal: true, response: true, advertise: false, run: async (call) => argument(call, "text") }];

    expect(await run(client, account, tools, { privacy: chatLoop(session), onServerTool: (event) => heard.push(event.label) })).toMatchObject({ tool: "answer", text: "Done." });
    expect(heard).toEqual([`Searching ${CODE}`, null]);
  });

  test("the screen's caret and selection markers never split a value and sit at the moved offsets", async () => {
    const { completions, client, account } = setup();
    const rendered = `## Example\n» Your verification code is 482‸193.\n» Plain ‸word‸ here`;
    completions.enqueue(200, Fixtures.toolCalls(modelCalls([[config.screenReadTool, {}]])));
    completions.enqueue(200, Fixtures.reply("Done."));
    const tools: RegisteredTool[] = [
      { name: config.screenReadTool, terminal: false, run: async () => rendered },
      { name: "answer", terminal: true, response: true, advertise: false, run: async (call) => argument(call, "text") },
    ];

    await run(client, account, tools, { request: "Read it", context: screen({ appName: "Example Notes", renderedText: rendered }) });

    const sent = completions.message(0)?.screen_text as string;
    expect(sent).toMatch(/^## Example\n» Your verification code is \[CODE_[^\]\s]+\]‸\.\n» Plain ‸word‸ here$/);
    const read = (completions.body(1).conversation_state as { harmony_messages: { role: string; content: string }[] }).harmony_messages.find((record) => record.role === "tool");
    expect(read?.content).toMatch(/^## Example\n» Your verification code is \[CODE_[^\]\s]+\]‸\.\n» Plain ‸word‸ here$/);
    for (const part of ["482", "193"]) expect(wire(completions)).not.toContain(part);
  });

  test("a screen_read after a JSON output in the same round puts its markers back at its own moved offsets, whatever the JSON's string count", async () => {
    // The JSON output's strings come first among the round's filtered texts; the screen_read's offsets are the ones
    // after all of them. Its value sits before its marker, so a map of one of the JSON's (unmoved) strings would put
    // the marker inside or before the placeholder. One string is the control.
    for (const count of [3, 1]) {
      const { completions, client, account } = setup();
      const rendered = "» Your verification code is 482193 and ‸this‸ word";
      const found = JSON.stringify(Object.fromEntries(Array.from({ length: count }, (_, index) => [`note${index}`, `Plain note ${index}`])));
      completions.enqueue(200, Fixtures.toolCalls(modelCalls([["memory_lookup", {}], [config.screenReadTool, {}]])));
      completions.enqueue(200, Fixtures.reply("Done."));
      const tools: RegisteredTool[] = [
        { name: "memory_lookup", terminal: false, run: async () => found },
        { name: config.screenReadTool, terminal: false, run: async () => rendered },
        { name: "answer", terminal: true, response: true, advertise: false, run: async (call) => argument(call, "text") },
      ];

      await run(client, account, tools, { request: "Read it" });

      const results = (completions.body(1).conversation_state as { harmony_messages: { role: string; content: string }[] }).harmony_messages.filter((record) => record.role === "tool");
      expect(results.map((record) => record.content)).toHaveLength(2);
      expect(results[0]?.content).toBe(found);
      expect(results[1]?.content).toMatch(/^» Your verification code is \[CODE_[^\]\s]+\] and ‸this‸ word$/);
      expect(wire(completions)).not.toContain("482193");
    }
  });

  /** A cut a tool records inside a JSON output is one of the round's filtered texts once assembled: the screen_read
   * after it takes its own moved offsets, not those of a text before it. */
  test("a screen_read after a JSON output holding a recorded cut puts its markers back at its own moved offsets", async () => {
    const { completions, client, account } = setup();
    const rendered = "» Your verification code is 482193 and ‸this‸ word";
    completions.enqueue(200, Fixtures.toolCalls(modelCalls([["memory_lookup", {}], [config.screenReadTool, {}]])));
    completions.enqueue(200, Fixtures.reply("Done."));
    const tools: RegisteredTool[] = [
      { name: "memory_lookup", terminal: false, run: async (_call, _round, recorder) => JSON.stringify({ first: "Plain note", preview: recorder.cut("A long plain note that is cut here.", 12) }) },
      { name: config.screenReadTool, terminal: false, run: async () => rendered },
      { name: "answer", terminal: true, response: true, advertise: false, run: async (call) => argument(call, "text") },
    ];

    await run(client, account, tools, { request: "Read it" });

    const results = (completions.body(1).conversation_state as { harmony_messages: { role: string; content: string }[] }).harmony_messages.filter((record) => record.role === "tool");
    expect(results.map((record) => record.content)).toHaveLength(2);
    expect(JSON.parse(results[0]?.content ?? "")).toEqual({ first: "Plain note", preview: expect.stringMatching(/^A long plain/u) });
    expect(results[1]?.content).toMatch(/^» Your verification code is \[CODE_[^\]\s]+\] and ‸this‸ word$/);
    expect(wire(completions)).not.toContain("482193");
  });

  test("a writing call whose arguments are not JSON goes on as written, as it does with no value hidden", async () => {
    const { completions, client, account } = setup();
    completions.enqueue(200, Fixtures.toolCalls([{ id: "call-0", name: "compose", arguments: "not json" }]));
    const given: string[] = [];
    const tools: RegisteredTool[] = [{ name: "compose", terminal: true, run: async (call) => { given.push(call.function.arguments); return "pasted"; } }];

    expect(await run(client, account, tools)).toMatchObject({ tool: "compose", text: "pasted" });
    expect(given).toEqual(["not json"]);
  });

  test("the content log keeps the request's real values while the wire carries the placeholder", async () => {
    const { completions, client, account } = setup();
    completions.enqueue(200, Fixtures.reply("Done."));
    const tools: RegisteredTool[] = [{ name: "answer", terminal: true, response: true, advertise: false, run: async () => "Done." }];

    const logged = await loggedContent(async () => { await run(client, account, tools); });

    const request = logged.find((entry) => entry.label.startsWith("Completions ") && entry.label.endsWith(" request"));
    expect(request?.text).toContain(CODE);
    expect(wire(completions)).not.toContain(CODE);
  });
});

describe("CompletionsClient and the privacy filter", () => {
  const message = (text: string) => ({ role: "system", content: "system_prompt_example", vars: { dictation: text, app_name: "Example Notes" } });
  /** A request its caller filtered (the polish): `sent` goes in place of `text`, flagged when it carries a placeholder. */
  const prepared = (text: string, sent: string, flagged: boolean) =>
    new PrivacyPreparedRequest(message(text), message(sent), { flagged, restored: (reply) => reply });

  test("a prepared request with a value hidden carries the flag; one with none is sent as given, unflagged (control)", async () => {
    const { completions, client } = setup();
    completions.enqueue(200, Fixtures.reply("ok"));
    completions.enqueue(200, Fixtures.reply("ok"));

    await client.complete(message(REQUEST), prepared(REQUEST, REQUEST.replace(CODE, "[CODE_abcde]"), true), "t");
    await client.complete(message("Plain words."), prepared("Plain words.", "Plain words.", false), "t");

    expect(completions.body(0).redacted_placeholders).toBe(true);
    expect(withoutClock(completions.requests[0]?.body ?? "{}")).not.toContain(CODE);
    expect(completions.body(1).redacted_placeholders).toBeUndefined();
    expect(completions.message(1)).toEqual({ role: "system", content: "system_prompt_example", dictation: "Plain words.", app_name: "Example Notes" });
  });

  test("a prompt's reply is restored; one with a placeholder the request did not carry is refused", async () => {
    for (const known of [true, false]) {
      const { completions, client } = setup();
      const { session, tag } = seeded();
      completions.enqueue(200, Fixtures.reply(`Code: ${known ? tag : UNKNOWN}`));

      const reply = client.complete(message(REQUEST), chatLoop(session), "t");

      if (known) expect(await reply).toBe(`Code: ${CODE}`);
      else expect(((await thrown(reply)) as { code?: string }).code).toBe("unresolvedAnswer");
    }
  });
});

/** A chat context that already hid the request's code, and the placeholder it gave it: a request on it sends that
 * placeholder, so a test can script the model echoing it. */
function seeded(): { session: PrivacySessionContext; tag: string } {
  const session = new PrivacySessionContext(keyedEngine());
  const sent = chatLoop(session).prepare({ role: "system", content: "seed", vars: { text: REQUEST } });
  const tag = PLACEHOLDER.exec(sent.vars.text ?? "")?.[0];
  if (tag === undefined) throw new Error("the seed hid nothing");
  return { session, tag };
}

/** The stored entry of the placeholder `tag` (`[KIND_id]`) for `value`. */
function entryOf(tag: string, value: string): { kind: string; id: string; value: string } {
  const [, kind = "", id = ""] = /^\[([A-Z]+)_([0-9a-z]+)\]$/.exec(tag) ?? [];
  return { kind, id, value };
}

function argument(call: ToolCall, key: string): string {
  const value = (JSON.parse(call.function.arguments) as Record<string, unknown>)[key];
  return typeof value === "string" ? value : "";
}
