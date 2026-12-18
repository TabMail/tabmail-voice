// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { describe, expect, test } from "vitest";
import type { CompletionsMessage, ToolCall } from "../../../src/core/backend/completions.js";
import configFile from "../../../src/core/privacyFilter/module/privacyFilter/privacy-filter-config.json";
import { decodeConfig } from "../../../src/core/privacyFilter/module/privacyFilter/config.js";
import { PrivacyEngine } from "../../../src/core/privacyFilter/module/privacyFilter/exchange.js";
import {
  bundledEngine,
  PrivacyFilterError,
  PrivacyLoopScope,
  PrivacyPreparedRequest,
  PrivacySessionContext,
  PrivacyToolLoop,
} from "../../../src/core/privacyFilter/loop.js";

const CODE = "482193";
const CUED = `Your verification code is ${CODE}.`;
const PLACEHOLDER = /\[CODE_[^\]\s]+\]/;

const message = (vars: Record<string, string>): CompletionsMessage => ({ role: "system", content: "desktop_agent", vars });
const call = (name: string, args: unknown): ToolCall => ({ id: "call-1", function: { name, arguments: JSON.stringify(args) } });
const errorCode = (run: () => unknown): string | undefined => {
  try {
    run();
  } catch (error) {
    return error instanceof PrivacyFilterError ? error.code : `not a PrivacyFilterError: ${String(error)}`;
  }
  return undefined;
};

/** A tool loop on a new chat's context. */
const chatLoop = (engine: PrivacyEngine = bundledEngine()) => new PrivacyToolLoop(PrivacyLoopScope.session(new PrivacySessionContext(engine)));

/** An engine on the bundled config with `change` applied, for a bound or rule the bundled one does not reach. */
function engineWith(change: (config: typeof configFile) => void): PrivacyEngine {
  const copy = structuredClone(configFile);
  change(copy);
  const decoded = decodeConfig(JSON.stringify(copy));
  if (!decoded.ok) throw decoded.error;
  return new PrivacyEngine(decoded.config);
}

describe("bundledEngine", () => {
  test("decodes the bundled config once", () => {
    expect(bundledEngine()).toBe(bundledEngine());
    expect(bundledEngine().config.version).toBe(configFile.version);
  });
});

describe("PrivacyToolLoop.prepare", () => {
  test("filters every variable, keeps the prompt's role and name, and leaves the message as given", () => {
    const given = message({ request: CUED, screen_text: `Copy ${CODE} into the field`, app_name: "Notes" });
    const before = JSON.stringify(given);
    const loop = chatLoop();
    const sent = loop.prepare(given);
    expect(JSON.stringify(given)).toBe(before);
    expect(sent.role).toBe("system");
    expect(sent.content).toBe("desktop_agent");
    expect(Object.keys(sent.vars).sort()).toEqual(["app_name", "request", "screen_text"]);
    expect(JSON.stringify(sent)).not.toContain(CODE);
    expect(sent.vars.request).toMatch(PLACEHOLDER);
    // The value the request cued is hidden where it stands bare too, with the same placeholder.
    expect(sent.vars.screen_text).toBe(`Copy ${PLACEHOLDER.exec(sent.vars.request ?? "")?.[0]} into the field`);
    expect(sent.vars.app_name).toBe("Notes");
  });

  test("hides a value cued only in a scan-only read", () => {
    const loop = chatLoop();
    const sent = loop.prepare(message({ screen_text: `Copy ${CODE} into the field` }), [CUED]);
    expect(sent.vars.screen_text).not.toContain(CODE);
    expect(sent.vars.screen_text).toMatch(PLACEHOLDER);
  });

  test("a message with no value is sent unchanged, and a chat's every request is flagged", () => {
    const loop = chatLoop();
    const given = message({ request: "Reply that I will be late.", app_name: "Mail" });
    expect(loop.prepare(given)).toEqual(given);
    expect(loop.flagged).toBe(true);
  });

  test("resends the held filtered message, byte-identical, and refuses a changed one", () => {
    const loop = chatLoop();
    const given = message({ request: CUED });
    const first = loop.prepare(given);
    expect(loop.started).toBe(true);
    expect(JSON.stringify(loop.prepare(structuredClone(given)))).toBe(JSON.stringify(first));
    expect(errorCode(() => loop.prepare(message({ request: `${CUED} ` })))).toBe("startedChainChanged");
  });

  test("a resend fails when the context has since learned a value the held message sent bare", () => {
    const session = new PrivacySessionContext(bundledEngine());
    const loop = new PrivacyToolLoop(PrivacyLoopScope.session(session));
    const given = message({ request: `Is ${CODE} right?` });
    expect(loop.prepare(given).vars.request).toContain(CODE);
    new PrivacyToolLoop(PrivacyLoopScope.session(session)).prepare(message({ request: CUED }));
    expect(errorCode(() => loop.prepare(given))).toBe("frozenPrefix");
  });

  test("a chat keeps one placeholder for a value across its requests; a new chat draws a new one", () => {
    const session = new PrivacySessionContext(bundledEngine());
    const first = new PrivacyToolLoop(PrivacyLoopScope.session(session)).prepare(message({ request: CUED }));
    const tag = PLACEHOLDER.exec(first.vars.request ?? "")?.[0];
    expect(tag).toBeDefined();
    const followUp = new PrivacyToolLoop(PrivacyLoopScope.session(session)).prepare(message({ conversation: `It said ${CODE}.` }));
    expect(followUp.vars.conversation).toBe(`It said ${tag}.`);
    const other = new PrivacyToolLoop(PrivacyLoopScope.session(new PrivacySessionContext(bundledEngine())))
      .prepare(message({ conversation: `It said ${CODE}.` }));
    expect(other.vars.conversation).toBe(`It said ${CODE}.`);
  });

  /** The chat's transcript holds replies restored on the old context, with values a fresh one cannot see (a bare
   * code): a request that renews the context sends the masked transcript it was given instead. */
  test("a request that renews the context sends the variables given for a renewed one", () => {
    const engine = engineWith((config) => { config.context.maximumEntries = 1; });
    const session = new PrivacySessionContext(engine);
    new PrivacyToolLoop(PrivacyLoopScope.session(session)).prepare(message({ request: CUED }));
    const before = session.generation;
    const asked = message({ request: "Your code is 771904.", conversation: `It is ${CODE}.` });
    const loop = new PrivacyToolLoop(PrivacyLoopScope.session(session));
    const sent = loop.prepare(asked, [], [], [], { conversation: "It is [CODE]." });
    expect(session.generation).not.toBe(before);
    expect(sent.vars.conversation).toBe("It is [CODE].");
    expect(JSON.stringify(sent)).not.toContain(CODE);
    // Every later send of the chain is given the message as built, and gets the same filtered one.
    expect(loop.prepare(asked)).toBe(sent);
    // The chain's answer is answered on the renewed context: a later request there sends it as shown.
    const tag = PLACEHOLDER.exec(sent.vars.request ?? "")?.[0] ?? "";
    loop.restoredReply(`It is ${tag}.`);
    expect(loop.maskedReply).toEqual({ masked: "It is [CODE].", generation: session.generation });
  });

  test("a request on the chat's own context sends its variables as given, filtered", () => {
    const session = new PrivacySessionContext(bundledEngine());
    const tag = PLACEHOLDER.exec(new PrivacyToolLoop(PrivacyLoopScope.session(session)).prepare(message({ request: CUED })).vars.request ?? "")?.[0];
    const sent = new PrivacyToolLoop(PrivacyLoopScope.session(session)).prepare(message({ conversation: `It is ${CODE}.` }), [], [], [], { conversation: "It is [CODE]." });
    expect(sent.vars.conversation).toBe(`It is ${tag}.`);
  });

  test("a chat's first round past the context's bound renews the context and is filtered again", () => {
    const engine = engineWith((config) => { config.context.maximumEntries = 1; });
    const session = new PrivacySessionContext(engine);
    new PrivacyToolLoop(PrivacyLoopScope.session(session)).prepare(message({ request: CUED }));
    const full = session.context;
    const sent = new PrivacyToolLoop(PrivacyLoopScope.session(session)).prepare(message({ request: "Your code is 771904." }));
    expect(session.context).not.toBe(full);
    expect(sent.vars.request).not.toContain("771904");
  });
});

describe("PrivacyToolLoop kept scan", () => {
  /** A kept scan (the read a screen text was cut from) is read on every try, the one after the context is renewed
   * too: a value it alone cues is hidden where the message repeats it. */
  test("a kept scan is still read after a full context is renewed", () => {
    const engine = engineWith((config) => { config.context.maximumEntries = 1; });
    const session = new PrivacySessionContext(engine);
    new PrivacyToolLoop(PrivacyLoopScope.session(session)).prepare(message({ request: CUED }));
    const full = session.context;
    const sent = new PrivacyToolLoop(PrivacyLoopScope.session(session)).prepare(message({ request: "Is 771904 right" }), [], [], ["Your code is 771904."]);
    expect(session.context).not.toBe(full);
    expect(sent.vars.request).not.toContain("771904");
  });
});

describe("PrivacyPreparedRequest", () => {
  test("sends its filtered message for the message it was built from, every time, and nothing for another", () => {
    const built = message({ request: CUED });
    const filtered = message({ request: "Your verification code is [CODE_abcde]." });
    const prepared = new PrivacyPreparedRequest(built, filtered, { flagged: true, restored: (text) => text.replace("[CODE_abcde]", CODE) });
    expect(prepared.prepare(built)).toBe(filtered);
    expect(prepared.prepare(structuredClone(built))).toBe(filtered);
    expect(prepared.flagged).toBe(true);
    expect(prepared.restoredReply("Code [CODE_abcde]")).toBe(`Code ${CODE}`);
    expect(errorCode(() => prepared.prepare(message({ request: `${CUED} ` })))).toBe("startedChainChanged");
  });
});

describe("PrivacyToolLoop.round", () => {
  test("filters a round's outputs together, a JSON output in its decoded values", () => {
    const loop = chatLoop();
    loop.prepare(message({ request: "Find my sign-in code." }));
    const outputs = loop.round([CUED, JSON.stringify({ body: `Your login code: ${CODE}`, count: 2 }), "42"], loop.recorder());
    expect(outputs.join("\n")).not.toContain(CODE);
    expect(outputs[0]).toMatch(PLACEHOLDER);
    const decoded = JSON.parse(outputs[1] ?? "") as { body: string; count: number };
    expect(decoded.body).toMatch(PLACEHOLDER);
    expect(decoded.count).toBe(2);
    expect(outputs[2]).toBe("42");
    expect(loop.flagged).toBe(true);
  });

  test("fails a round whose output reveals a value an earlier text sent bare", () => {
    const loop = chatLoop();
    loop.prepare(message({ request: `Is ${CODE} right?` }));
    expect(errorCode(() => loop.round([CUED], loop.recorder()))).toBe("frozenPrefix");
  });

  test("refuses a round before the first one", () => {
    const loop = chatLoop();
    expect(errorCode(() => loop.round([CUED], loop.recorder()))).toBe("startedChainChanged");
  });

  test("resolves a recorded cut's handle and refuses a missing one", () => {
    const loop = chatLoop();
    loop.prepare(message({ request: "Read the page." }));
    const recorder = loop.recorder();
    const handle = recorder.cut(`${CUED} More text after it.`, 20);
    const [output] = loop.round([`Page: ${handle}`], recorder);
    expect(output).not.toContain(CODE);
    expect(output?.startsWith("Page: ")).toBe(true);
    const missing = loop.recorder();
    missing.cut("Some page text.", 5);
    expect(errorCode(() => loop.round(["Page: none"], missing))).toBe("toolRoundHandles");
  });

  test("a round past the bound renews a chat's context and still fails", () => {
    const engine = engineWith((config) => { config.context.maximumEntries = 1; });
    const session = new PrivacySessionContext(engine);
    const loop = new PrivacyToolLoop(PrivacyLoopScope.session(session));
    loop.prepare(message({ request: CUED }));
    const full = session.context;
    expect(errorCode(() => loop.round(["Your code is 771904."], loop.recorder()))).toBe("contextBound");
    expect(session.context).not.toBe(full);
  });
});

describe("PrivacyToolLoop restore", () => {
  const carryingLoop = () => {
    const loop = chatLoop();
    const sent = loop.prepare(message({ request: CUED }));
    const tag = PLACEHOLDER.exec(sent.vars.request ?? "")?.[0] ?? "";
    return { loop, tag };
  };

  /** The answer as a later context is sent it: each carried value its bare kind, on the context it was answered on. */
  test("keeps the restored reply's masked form, with its context's generation", () => {
    const session = new PrivacySessionContext(bundledEngine());
    const loop = new PrivacyToolLoop(PrivacyLoopScope.session(session));
    const tag = PLACEHOLDER.exec(loop.prepare(message({ request: CUED })).vars.request ?? "")?.[0] ?? "";
    expect(loop.maskedReply).toBeNull();
    expect(loop.restoredReply(`It is ${tag}.`)).toBe(`It is ${CODE}.`);
    expect(loop.maskedReply).toEqual({ masked: "It is [CODE].", generation: session.generation });
    // Trimmed as the shown reply is.
    loop.restoredReply(`\n It is ${tag}. \n`);
    expect(loop.maskedReply?.masked).toBe("It is [CODE].");
    expect(new PrivacySessionContext(bundledEngine()).generation).not.toBe(session.generation);
  });

  /** A variable of the sent message as a later context is sent it: each carried value its bare kind. */
  test("masks a variable of the message it sent", () => {
    const loop = chatLoop();
    expect(loop.maskedVariable("user_request")).toBeNull();
    loop.prepare(message({ request: CUED, user_request: `is ${CODE} the one` }));
    expect(loop.maskedVariable("user_request")).toBe("is [CODE] the one");
    expect(loop.maskedVariable("request")).toBe("Your verification code is [CODE].");
    expect(loop.maskedVariable("missing")).toBeNull();
  });

  test("restores the reply, and refuses one holding a placeholder the chain did not carry", () => {
    const { loop, tag } = carryingLoop();
    expect(loop.restoredReply(`The code is ${tag}.`)).toBe(`The code is ${CODE}.`);
    expect(errorCode(() => loop.restoredReply("The code is [CODE_zz9zz].")) ?? "").toBe("unresolvedAnswer");
  });

  test("a shown label is restored, or dropped when it does not resolve", () => {
    const { loop, tag } = carryingLoop();
    expect(loop.shown(`Searching the web: ${tag}`)).toBe(`Searching the web: ${CODE}`);
    expect(loop.shown("Searching the web: [CODE_zz9zz]")).toBeNull();
  });

  test("a call runs with restored arguments; its model form stays as written", () => {
    const { loop, tag } = carryingLoop();
    const given = call("compose", { text: `Your code is ${tag}.` });
    const prepared = loop.preparedCall(given);
    expect("call" in prepared).toBe(true);
    if (!("call" in prepared)) return;
    expect(JSON.parse(prepared.call.function.arguments)).toEqual({ text: `Your code is ${CODE}.` });
    expect(prepared.call.id).toBe("call-1");
    expect(given.function.arguments).toContain(tag);
  });

  test("an argument the tool forwards to a third party keeps the model's form beside the restored one", () => {
    const { loop, tag } = carryingLoop();
    const prepared = loop.preparedCall(call("template_search", { query: `code ${tag}`, category: "work" }));
    expect("call" in prepared).toBe(true);
    if (!("call" in prepared)) return;
    expect(JSON.parse(prepared.call.function.arguments)).toEqual({ query: `code ${CODE}`, category: `work` });
    expect(prepared.call.forwardedArguments).toEqual({ query: `code ${tag}`, category: "work" });
  });

  test("empty argument text is the empty object", () => {
    const { loop } = carryingLoop();
    const prepared = loop.preparedCall({ id: "call-2", function: { name: "calendar_today", arguments: "  " } });
    expect("call" in prepared && JSON.parse(prepared.call.function.arguments)).toEqual({});
  });

  test("a device URL holding a placeholder is refused before restore; a plain one runs", () => {
    const { loop, tag } = carryingLoop();
    const refused = loop.preparedCall(call("web_open", { url: `https://example.com/reset?code=${tag}` }));
    expect(refused).toEqual({ refused: bundledEngine().config.toolCalls.results.privateLink, code: "privateLink" });
    const plain = loop.preparedCall(call("web_open", { url: "https://example.com/help" }));
    expect("call" in plain && JSON.parse(plain.call.function.arguments)).toEqual({ url: "https://example.com/help" });
  });

  test("an argument with an unknown placeholder is refused as unavailable", () => {
    const { loop } = carryingLoop();
    const refused = loop.preparedCall(call("compose", { text: "Your code is [CODE_zz9zz]." }));
    expect(refused).toEqual({ refused: bundledEngine().config.toolCalls.results.unavailable, code: "unavailable" });
  });
});
