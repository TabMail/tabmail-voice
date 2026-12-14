// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { describe, expect, onTestFinished, test } from "vitest";
import { BackendError } from "../../../src/core/backend/errors.js";
import { CompletionsClient, type CompletionsMessage, type ServerToolEvent, SSEParser } from "../../../src/core/backend/completions.js";
import { liveTransport, TransportError } from "../../../src/core/backend/http.js";
import * as config from "../../../src/core/config.js";
import { redirectServers } from "../../support/redirectServers.js";
import { Fixtures, StubTransport } from "../../support/stubs.js";
import { bundledEngine, PrivacyLoopScope, PrivacyToolLoop } from "../../../src/core/privacyFilter/loop.js";

/** A request's privacy loop on its own context, as the polish and a single request use. */
const privacyLoop = () => new PrivacyToolLoop(PrivacyLoopScope.single(bundledEngine()));

const baseURL = "https://api.example.com";
const message: CompletionsMessage = { role: "system", content: "system_prompt_example", vars: { dictation: "hello world", app_name: "Example" } };

function makeClient(stub: StubTransport): CompletionsClient {
  return new CompletionsClient(baseURL, "test-version", stub.transport, () => "Europe/Example");
}

async function backendError(promise: Promise<unknown>): Promise<BackendError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof BackendError) return error;
    throw error;
  }
  throw new Error("expected a BackendError");
}

describe("CompletionsClient", () => {
  test("sends the named prompt with its variables", async () => {
    const stub = new StubTransport();
    stub.enqueue(200, Fixtures.completionsStream(`{"assistant":"Hello, world.","thinking":"","token_usage":{"input_tokens":10,"output_tokens":3,"total_tokens":13}}`));

    const earliest = Date.now();
    const reply = await makeClient(stub).complete(message, privacyLoop(), "token-abc");
    const latest = Date.now();

    expect(reply).toBe("Hello, world.");
    const request = stub.requests[0];
    expect(request?.url).toBe("https://api.example.com/completions/chat");
    expect(request?.method).toBe("POST");
    expect(request?.timeout).toBe(config.completionsRequestTimeout);
    expect(request?.headers).toEqual({
      "Content-Type": "application/json",
      Authorization: "Bearer token-abc",
      "X-Client-Type": "voice",
      "X-Client-Version": "test-version",
      // The backend picks the prompts and tools at this version, on Thunderbird's and iOS's line: it
      // must have them there, so the number changes only with the backend's files.
      "X-Client-Protocol": "1.11.4",
    });
    const body = stub.body(0);
    expect(body.disable_tools).toBe(true);
    expect(body.client_timezone).toBe("Europe/Example");
    expect(body.client_timestamp_ms).toBeGreaterThanOrEqual(earliest);
    expect(body.client_timestamp_ms).toBeLessThanOrEqual(latest);
    // Variables sit beside role and content, not nested: the backend reads them from there.
    expect(body.messages).toEqual([{ role: "system", content: "system_prompt_example", dictation: "hello world", app_name: "Example" }]);
    // Only the agent's choice names the tools it may pick.
    expect(body).not.toHaveProperty("available_tools");
  });

  /** A prompt that calls no tools offers none. */
  test("sends no tools on offer", async () => {
    const stub = new StubTransport();
    stub.enqueue(200, Fixtures.reply("answer"));

    await makeClient(stub).complete(message, privacyLoop(), "token-abc");

    expect(stub.body(0).disable_tools).toBe(true);
    expect(stub.body(0)).not.toHaveProperty("available_tools");
  });

  test("the time zone is the system's by default", async () => {
    const stub = new StubTransport();
    stub.enqueue(200, Fixtures.reply("Hello."));
    await new CompletionsClient(baseURL, "v", stub.transport).complete(message, privacyLoop(), "t");
    expect(stub.body(0).client_timezone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  });

  /** A later keepalive must not hide an earlier stream error. */
  test("a stream error fails", async () => {
    const stub = new StubTransport();
    stub.enqueue(200, ': primer\n\nevent: keepalive\ndata: {}\n\nevent: error\ndata: {"error":"internal_error"}\n\nevent: keepalive\ndata: {}\n\n');
    const error = await backendError(makeClient(stub).complete(message, privacyLoop(), "t"));
    expect([error.kind, error.status]).toEqual(["failed", 200]);
  });

  /** The backend reports a refused request (e.g. a prompt this client can't use) in `final`. */
  test("a final carrying an error fails", async () => {
    const stub = new StubTransport();
    stub.enqueue(200, Fixtures.completionsStream(`{"error":"Requested prompt is not available for this client platform."}`));
    const error = await backendError(makeClient(stub).complete(message, privacyLoop(), "t"));
    expect([error.kind, error.status]).toEqual(["failed", 200]);
  });

  test("a stream without final is invalid", async () => {
    const stub = new StubTransport();
    stub.enqueue(200, ": primer\n\nevent: keepalive\ndata: {}\n\n");
    expect((await backendError(makeClient(stub).complete(message, privacyLoop(), "t"))).kind).toBe("invalidResponse");
  });

  test.each([
    [401, "invalid_token", "unauthorized", undefined],
    [402, "no_active_subscription", "subscriptionRequired", undefined],
    [403, "consent_required", "accountSetupRequired", undefined],
    [403, "access_denied", "accessDenied", undefined],
    [429, "rate_limited", "rateLimited", undefined],
    [500, "internal_error", "failed", 500],
  ])("maps HTTP %i %s", async (status, code, kind, failedStatus) => {
    const stub = new StubTransport();
    stub.enqueue(status, { error: code });
    const error = await backendError(makeClient(stub).complete(message, privacyLoop(), "t"));
    expect([error.kind, error.status]).toEqual([kind, failedStatus]);
  });

  /** A proxy's plain-text error, or a JSON body without a code, still reports the HTTP failure. */
  test.each([
    [502, "upstream unavailable", "failed", 502],
    [403, "{}", "accessDenied", undefined],
  ])("an HTTP %i without an error code keeps its status", async (status, body, kind, failedStatus) => {
    const stub = new StubTransport();
    stub.enqueue(status, body);
    const error = await backendError(makeClient(stub).complete(message, privacyLoop(), "t"));
    expect([error.kind, error.status]).toEqual([kind, failedStatus]);
  });

  /** Selecting a result must filter by event name and use the last final payload. */
  test("uses the last final even when other events follow", async () => {
    const stub = new StubTransport();
    stub.enqueue(200, `${Fixtures.completionsStream(`{"assistant":"Earlier."}`)}event: final\ndata: {"assistant":"Latest."}\n\nevent: keepalive\ndata: {}\n\n`);
    expect(await makeClient(stub).complete(message, privacyLoop(), "t")).toBe("Latest.");
  });

  /** A final event exists, but malformed JSON, a wrong field type or a missing reply cannot succeed. */
  test.each([
    ["{", "invalidResponse", undefined],
    [`{"assistant":42}`, "invalidResponse", undefined],
    ["{}", "failed", 200],
  ])("a final of %s fails", async (payload, kind, failedStatus) => {
    const stub = new StubTransport();
    stub.enqueue(200, Fixtures.completionsStream(payload));
    const error = await backendError(makeClient(stub).complete(message, privacyLoop(), "t"));
    expect([error.kind, error.status]).toEqual([kind, failedStatus]);
  });

  /** The backend's `JSON.stringify` leaves these unescaped; they are part of the reply, not line ends. */
  test.each(["\u0085", " ", " "])("keeps U+%s in the reply", async (separator) => {
    const stub = new StubTransport();
    stub.enqueue(200, Fixtures.completionsStream(`{"assistant":"Alpha${separator}beta"}`));
    expect(await makeClient(stub).complete(message, privacyLoop(), "t")).toBe(`Alpha${separator}beta`);
  });
});

describe("a tool-loop round", () => {
  const tools = ["date_to_day", "time_delta", "example_read"];

  /** A tool-loop round asks with tools on, offering the tools named; the first round sends no state. */
  test("a round offers its tools with tools on", async () => {
    const stub = new StubTransport();
    stub.enqueue(200, Fixtures.reply("Friday is the 3rd."));

    expect(await makeClient(stub).round(message, privacyLoop(), tools, undefined, "token-abc")).toEqual({ kind: "reply", text: "Friday is the 3rd." });

    const body = stub.body(0);
    expect(body.disable_tools).toBe(false);
    expect(body.available_tools).toEqual(tools);
    expect(body.web_search_enabled).toBe(false);
    expect(body).not.toHaveProperty("conversation_state");
    expect(body.messages).toEqual([{ role: "system", content: "system_prompt_example", dictation: "hello world", app_name: "Example" }]);
    expect(stub.requests[0]?.headers.Authorization).toBe("Bearer token-abc");
    // The round that offers the tools reads them at the protocol version, beside the app's own.
    expect(stub.requests[0]?.headers["X-Client-Protocol"]).toBe("1.11.4");
    expect(stub.requests[0]?.headers["X-Client-Version"]).toBe("test-version");
  });

  /** A round that offers the backend's web search says web search is on, without which the backend
   * refuses it and `web_read` and `web_open`; one that doesn't says it is off. */
  test("a round offering web search says so", async () => {
    const stub = new StubTransport();
    stub.enqueue(200, Fixtures.reply("Done."));
    stub.enqueue(200, Fixtures.reply("Done."));
    const client = makeClient(stub);

    await client.round(message, privacyLoop(), ["date_to_day", "search_web", "web_read"], undefined, "t");
    await client.round(message, privacyLoop(), ["date_to_day", "web_read"], undefined, "t");

    expect(stub.body(0).web_search_enabled).toBe(true);
    expect(stub.body(1).web_search_enabled).toBe(false);
  });

  /** A round that calls tools returns them and the loop's state; the next round sends that state back
   * as it came, every field the app doesn't read kept, nulls and fractions too. */
  test("a round returns its tool calls, and the next sends the state back", async () => {
    const state = { ...Fixtures.loopState(), nothing: null, ratio: 0.25, nested: { list: [1, "two", null, 3.5] } };
    const stub = new StubTransport();
    stub.enqueue(200, Fixtures.toolCalls([{ id: "call_1", name: "example_read", arguments: '{"day":"friday"}' }], state));
    stub.enqueue(200, Fixtures.reply("Done."));
    const client = makeClient(stub);

    const round = await client.round(message, privacyLoop(), tools, undefined, "t");
    expect(round).toEqual({ kind: "toolCalls", calls: [{ id: "call_1", type: "function", function: { name: "example_read", arguments: '{"day":"friday"}' } }], state });
    if (round.kind !== "toolCalls") return;

    await client.round(message, privacyLoop(), tools, round.state, "t");
    expect(stub.body(1).conversation_state).toEqual(state);
    expect(stub.body(1).disable_tools).toBe(false);
    expect(stub.requests[1]?.headers["X-Client-Protocol"]).toBe("1.11.4");
    expect(stub.requests[1]?.headers["X-Client-Version"]).toBe("test-version");
  });

  /** Tool calls without the loop's state can't be continued: the request fails. */
  test.each([undefined, null])("tool calls with the state %s fail", async (state) => {
    const stub = new StubTransport();
    stub.enqueue(200, Fixtures.completionsStream(JSON.stringify({ tool_calls: [{ id: "call_1", function: { name: "example_read", arguments: "{}" } }], conversation_state: state })));
    expect((await backendError(makeClient(stub).round(message, privacyLoop(), tools, undefined, "t"))).kind).toBe("invalidResponse");
  });

  /** Tool calls the app can't read (an id, name or arguments missing or not a string) fail. */
  test.each([
    `{"tool_calls":{"id":"call_1"}}`,
    `{"tool_calls":[{"function":{"name":"example_read","arguments":"{}"}}]}`,
    `{"tool_calls":[{"id":"call_1","function":{"name":7,"arguments":"{}"}}]}`,
    `{"tool_calls":[{"id":"call_1","function":{"name":"example_read","arguments":{}}}]}`,
    `{"tool_calls":[{"id":"call_1"}]}`,
    `{"tool_calls":[null]}`,
  ])("a round calling %s fails", async (payload) => {
    const stub = new StubTransport();
    stub.enqueue(200, Fixtures.completionsStream(payload.replace(/}$/, `,"conversation_state":{"harmony_messages":[]}}`)));
    expect((await backendError(makeClient(stub).round(message, privacyLoop(), tools, undefined, "t"))).kind).toBe("invalidResponse");
  });

  /** No tool calls: the reply is the round's, and without one it fails as a prompt without tools
   * does. */
  test.each([
    [`{"tool_calls":[],"assistant":"Done."}`, "Done."],
    [`{"tool_calls":null,"assistant":"Done."}`, "Done."],
  ])("a round with %s replies", async (payload, text) => {
    const stub = new StubTransport();
    stub.enqueue(200, Fixtures.completionsStream(payload));
    expect(await makeClient(stub).round(message, privacyLoop(), tools, undefined, "t")).toEqual({ kind: "reply", text });
  });

  test.each([`{}`, `{"tool_calls":[]}`])("a round of %s without a reply fails", async (payload) => {
    const stub = new StubTransport();
    stub.enqueue(200, Fixtures.completionsStream(payload));
    const error = await backendError(makeClient(stub).round(message, privacyLoop(), tools, undefined, "t"));
    expect([error.kind, error.status]).toEqual(["failed", 200]);
  });

  /** An error in `final`, even beside tool calls, fails the round. */
  test("a round carrying an error fails", async () => {
    const stub = new StubTransport();
    stub.enqueue(200, Fixtures.completionsStream(`{"error":"Tool loop limit reached.","tool_calls":[{"id":"call_1","function":{"name":"example_read","arguments":"{}"}}],"conversation_state":{}}`));
    const error = await backendError(makeClient(stub).round(message, privacyLoop(), tools, undefined, "t"));
    expect([error.kind, error.status]).toEqual(["failed", 200]);
  });
});

describe("server-sent events", () => {
  test("events end at blank lines and skip comments", () => {
    const events = CompletionsClient.events(': primer\n\nevent: keepalive\n: comment inside the event\ndata: {}\n\ndata: outside an event\n\nevent: final\ndata: {"a":1}\n\n');
    expect(events).toEqual([{ name: "keepalive", data: "{}" }, { name: "final", data: '{"a":1}' }]);
  });

  /** Consecutive events without a blank line between them, and a last event without a trailing one. */
  test("events also end at the next event and at the end", () => {
    const events = CompletionsClient.events("event: \tkeepalive\t\ndata: first\nevent: final\ndata: last");
    expect(events).toEqual([{ name: "keepalive", data: "first" }, { name: "final", data: "last" }]);
  });

  /** A body read as it arrives, cut in two anywhere (mid-line, between a CRLF's characters), gives the
   * events the whole body does, each as soon as it is complete. */
  test.each(["\n", "\r\n", "\r"])("a body cut anywhere parses as the whole does (%j)", (lineEnd) => {
    const body = [": primer", "", "event: keepalive", "data: {}", "", "event: tool_started", "data: one", "data: two", "event: final", "data: last", ""].join(lineEnd);
    const whole = CompletionsClient.events(body);
    for (let cut = 0; cut <= body.length; cut += 1) {
      const parser = new SSEParser();
      expect([...parser.push(body.slice(0, cut)), ...parser.push(body.slice(cut)), ...parser.end()]).toEqual(whole);
    }
    const parser = new SSEParser();
    expect(parser.push(body.slice(0, body.indexOf("data: last") + 1))).toEqual(whole.slice(0, 2));
  });

  test.each(["\n", "\r\n", "\r"])("events join data lines at every line end (%j)", (lineEnd) => {
    const body = ["event: final", "data: first", "data: second third", "", ""].join(lineEnd);
    expect(CompletionsClient.events(body)).toEqual([{ name: "final", data: "first\nsecond third" }]);
  });
});

/** An agent round, as the agent sends it (the hold's signal, and a listener for the backend's own
 * tools), over the real transport on the loopback interface, against a backend answering with a
 * redirect whose body is a stream naming a tool: the round fails as a network error, the redirect's
 * target sees nothing and the listener hears nothing. The control: the same stream from a server
 * that answers it reaches the listener. */
describe("an agent round answered with a redirect", () => {
  const stream = `event: tool_started\ndata: {"tool_name":"search_web","display_label":"Searching the web"}\n\n${Fixtures.reply("Done.")}`;
  const tools = ["search_web"];

  async function round(origin: string, heard: ServerToolEvent[]) {
    const client = new CompletionsClient(origin, "test-version", liveTransport, () => "Europe/Example");
    return client.round(message, privacyLoop(), tools, undefined, "synthetic-access", new AbortController().signal, (event) => heard.push(event));
  }

  describe.each([301, 302, 303, 307, 308])("%i", (status) => {
    test.each([
      ["to another server", false],
      ["on the same server", true],
    ])("%s: fails as a network error, and nothing hears the redirect's stream", async (_, sameOrigin) => {
      const servers = await redirectServers(status, { sameOrigin, body: stream });
      onTestFinished(() => servers.close());
      const heard: ServerToolEvent[] = [];

      const failure = await round(servers.firstOrigin, heard).then(() => null, (error: unknown) => (error instanceof TransportError ? error.reason : error));

      expect(failure).toBe("network");
      expect(servers.asked.map((r) => [r.method, r.url, r.authorization, JSON.parse(r.body).available_tools])).toEqual([
        ["POST", `/${config.completionsPath}`, "Bearer synthetic-access", tools],
      ]);
      expect(servers.reached).toEqual([]);
      expect(heard).toEqual([]);
    });
  });

  test("control: the same stream from a server that answers it reaches the listener", async () => {
    const servers = await redirectServers(307, { body: stream });
    onTestFinished(() => servers.close());
    const heard: ServerToolEvent[] = [];

    expect(await round(servers.secondOrigin, heard)).toEqual({ kind: "reply", text: "Done." });

    expect(heard).toEqual([{ tool: "search_web", running: true, label: "Searching the web" }]);
    expect(servers.reached).toHaveLength(1);
  });
});
