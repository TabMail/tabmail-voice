// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

// Sign-in through the website (ADR-DESK-070): the envelope, the loopback listener, the project check and every exit.
// The website's side is simulated here with node:crypto, written independently of the app's decryption; the shared
// vector (test/fixtures/voice-signin-vector.json, produced by the website's js/voice-signin.js) ties the two.

import { createECDH } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { request, Agent, Server } from "node:http";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { TabMailSession } from "../../src/core/backend/account.js";
import * as config from "../../src/core/config.js";
import { configureLog, type LogLevel } from "../../src/core/log.js";
import { BrowserSignIn, openEnvelope, signInProblem, type BrowserSignInOutcome } from "../../src/main/browserSignIn.js";
import { seal } from "../support/browserSignIn.js";
import { InMemorySessionStore } from "../support/stubs.js";

const vector = JSON.parse(readFileSync(join(__dirname, "../fixtures/voice-signin-vector.json"), "utf8")) as {
  appPublicKey: string; appPrivateKeyJwk: { d: string }; session: Record<string, unknown>; envelope: string;
};

// Every wait here is on a local socket: a sign-in that never ends fails its test quickly instead of at the suite's limit.
vi.setConfig({ testTimeout: 5_000 });

const prod: config.AuthProject = { baseURL: "https://auth.example.com", publishableKey: "pk", siteURL: "https://site.example.com" };
const dev: config.AuthProject = { baseURL: "https://dev-auth.example.com", publishableKey: "dk", siteURL: "https://dev-site.example.com" };
const WIRE = { access_token: "synthetic-access", refresh_token: "synthetic-refresh", expires_at: 2_000_000_000, user: { id: "user-1", email: "person@example.com" } };

/** The website's side: encrypt `payload` to the app's public key (section 2a of the design). */
interface Harness {
  signIn: BrowserSignIn;
  opened: string[];
  adopted: TabMailSession[];
  store: InMemorySessionStore;
  outcome: Promise<BrowserSignInOutcome>;
  /** The opened address's parts, once the browser was opened. */
  url(): URL;
}

const agents: Agent[] = [];
afterEach(() => {
  for (const agent of agents.splice(0)) agent.destroy();
  configureLog({ isDebugBuild: false, sinks: { error: () => {} } });
});

function start(options: { project?: config.AuthProject; projectFor?: (email: string) => config.AuthProject; saveFails?: boolean; openFails?: boolean; timeout?: number } = {}): Harness {
  const opened: string[] = [];
  const adopted: TabMailSession[] = [];
  const store = new InMemorySessionStore();
  const signIn = new BrowserSignIn({
    openBrowser: async (url) => {
      opened.push(url);
      if (options.openFails) throw new Error("no browser");
    },
    projectFor: options.projectFor ?? (() => options.project ?? prod),
    adopt: (session) => {
      if (options.saveFails) throw new Error("store refused");
      store.save(session);
      adopted.push(session);
    },
    timeout: options.timeout,
  });
  const outcome = signIn.start(options.project ?? prod);
  return { signIn, opened, adopted, store, outcome, url: () => new URL(opened[0]!) };
}

async function opened(harness: Harness): Promise<URL> {
  for (let i = 0; i < 200 && harness.opened.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(harness.opened).toHaveLength(1);
  return harness.url();
}

/** A GET to the listener, as the browser makes it; `keepAlive` holds the connection open after the answer. */
function get(port: number, path: string, keepAlive = false, method = "GET"): Promise<{ status: number; location: string | undefined; body: string }> {
  const agent = new Agent({ keepAlive });
  agents.push(agent);
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, agent, method }, (response) => {
      let body = "";
      response.on("data", (chunk: Buffer) => (body += chunk.toString()));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, location: response.headers.location, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

function refused(port: number): Promise<boolean> {
  return get(port, "/callback").then(() => false, () => true);
}

describe("the envelope", () => {
  test("the shared vector opens to its session (the website's js/voice-signin.js made it)", () => {
    const key = createECDH("prime256v1");
    key.setPrivateKey(Buffer.from(vector.appPrivateKeyJwk.d, "base64url"));
    expect(key.getPublicKey().toString("base64url")).toBe(vector.appPublicKey);
    expect(openEnvelope(vector.envelope, key)).toEqual(vector.session);
  });

  test("anything that does not split or fails the tag check is null; a decrypted non-JSON is undefined", () => {
    const key = createECDH("prime256v1");
    key.setPrivateKey(Buffer.from(vector.appPrivateKeyJwk.d, "base64url"));
    const bytes = Buffer.from(vector.envelope, "base64url");
    const flipped = Buffer.from(bytes);
    flipped[flipped.length - 1]! ^= 1;
    const other = createECDH("prime256v1");
    other.generateKeys();
    for (const envelope of [
      "", "not base64!", bytes.subarray(0, 92).toString("base64url"), flipped.toString("base64url"),
      seal(JSON.stringify(WIRE), other.getPublicKey().toString("base64url")),
      seal(JSON.stringify(WIRE), vector.appPublicKey, other.getPublicKey().toString("base64url")),
      Buffer.concat([Buffer.alloc(65, 7), bytes.subarray(65)]).toString("base64url"),
    ]) {
      expect(openEnvelope(envelope, key)).toBeNull();
    }
    expect(openEnvelope(seal("not json", vector.appPublicKey), key)).toBeUndefined();
    expect(openEnvelope(seal(JSON.stringify(WIRE), vector.appPublicKey), key)).toEqual(WIRE);
  });
});

describe("a sign-in through the website", () => {
  test("opens the snapshotted project's sign-in page with the loopback port and a fresh P-256 key", async () => {
    const harness = start({ project: dev });
    const url = await opened(harness);
    expect(`${url.origin}${url.pathname}`).toBe("https://dev-site.example.com/signin.html");
    expect([...url.searchParams.keys()]).toEqual(["client", "port", "key"]);
    expect(url.searchParams.get("client")).toBe("voice");
    expect(Number(url.searchParams.get("port"))).toBeGreaterThanOrEqual(1024);
    const key = Buffer.from(url.searchParams.get("key")!, "base64url");
    expect(key).toHaveLength(65);
    expect(key[0]).toBe(4);
    harness.signIn.cancel();
    expect(await harness.outcome).toBe("cancelled");
  });

  test("a request elsewhere, without c, or with an envelope that does not open gets 404 and the right one after it is adopted", async () => {
    const harness = start();
    const url = await opened(harness);
    const port = Number(url.searchParams.get("port"));
    const key = url.searchParams.get("key")!;
    const other = createECDH("prime256v1");
    other.generateKeys();
    for (const path of ["/", "//", "/favicon.ico", "/callback", "/callback?c=", `/callback?c=${vector.envelope}`,
      `/callback?c=${seal(JSON.stringify(WIRE), other.getPublicKey().toString("base64url"))}`, `/other?c=${seal(JSON.stringify(WIRE), key)}`]) {
      expect((await get(port, path)).status, path).toBe(404);
    }
    expect(harness.adopted).toEqual([]);
    expect((await get(port, `/callback?c=${seal(JSON.stringify(WIRE), key)}`, false, "POST")).status, "POST").toBe(404);
    expect(harness.adopted).toEqual([]);
    const answer = await get(port, `/callback?c=${seal(JSON.stringify(WIRE), key)}`);
    expect(answer).toMatchObject({ status: 303, location: "https://site.example.com/auth/voice-done" });
    expect(await harness.outcome).toBe("adopted");
    expect(harness.adopted).toEqual([{
      accessToken: "synthetic-access", refreshToken: "synthetic-refresh", expiresAt: 2_000_000_000, userID: "user-1", userEmail: "person@example.com",
    }]);
    expect(harness.store.load()?.userID).toBe("user-1");
    expect(await refused(port), "the listener is closed after the adoption").toBe(true);
    expect(harness.signIn.isPending).toBe(false);
  });

  test("the listener is on 127.0.0.1 only", async () => {
    const listen = vi.spyOn(Server.prototype, "listen");
    const harness = start();
    expect(listen.mock.calls.map((call) => call.slice(0, 2))).toEqual([[0, "127.0.0.1"]]);
    listen.mockRestore();
    const port = Number((await opened(harness)).searchParams.get("port"));
    const answer = await new Promise<number | string>((resolve) => {
      const req = request({ host: "::1", family: 6, port, path: "/" }, (response) => resolve(response.statusCode ?? 0));
      req.on("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? "error"));
      req.end();
    });
    expect(typeof answer, "no answer over IPv6").toBe("string");
    harness.signIn.cancel();
  });

  test.each([
    ["bad JSON", "{"],
    ["a missing field", JSON.stringify({ ...WIRE, refresh_token: undefined })],
    ["expires_at not an integer", JSON.stringify({ ...WIRE, expires_at: 1.5 })],
    ["not an object", "42"],
  ])("a validly encrypted payload that is not a session (%s) is refused, the browser told so", async (_label, payload) => {
    const harness = start();
    const url = await opened(harness);
    const answer = await get(Number(url.searchParams.get("port")), `/callback?c=${seal(payload, url.searchParams.get("key")!)}`);
    expect(answer).toMatchObject({ status: 303, location: "https://site.example.com/auth/voice-done?failed=1" });
    expect(await harness.outcome).toBe("refused");
    expect(harness.adopted).toEqual([]);
    expect(await refused(Number(url.searchParams.get("port")))).toBe(true);
  });

  test("a session of another project is refused: started at production, the account now uses the dev project", async () => {
    const harness = start({ project: prod, projectFor: () => dev });
    const url = await opened(harness);
    const answer = await get(Number(url.searchParams.get("port")), `/callback?c=${seal(JSON.stringify(WIRE), url.searchParams.get("key")!)}`);
    expect(answer.location).toBe("https://site.example.com/auth/voice-done?failed=1");
    expect(await harness.outcome).toBe("otherProject");
    expect(harness.adopted).toEqual([]);
  });

  test("the project check reads the session's own email", async () => {
    const asked: string[] = [];
    const harness = start({ project: dev, projectFor: (email) => (asked.push(email), email === "person@example.com" ? dev : prod) });
    const url = await opened(harness);
    await get(Number(url.searchParams.get("port")), `/callback?c=${seal(JSON.stringify(WIRE), url.searchParams.get("key")!)}`);
    expect(await harness.outcome).toBe("adopted");
    expect(asked).toEqual(["person@example.com"]);
  });

  test("a session the store refuses is not adopted, and the browser is told so", async () => {
    const harness = start({ saveFails: true });
    const url = await opened(harness);
    const answer = await get(Number(url.searchParams.get("port")), `/callback?c=${seal(JSON.stringify(WIRE), url.searchParams.get("key")!)}`);
    expect(answer.location).toBe("https://site.example.com/auth/voice-done?failed=1");
    expect(await harness.outcome).toBe("saveFailed");
  });

  test("the same envelope sent twice at once is adopted once", async () => {
    const harness = start();
    const url = await opened(harness);
    const port = Number(url.searchParams.get("port"));
    const path = `/callback?c=${seal(JSON.stringify(WIRE), url.searchParams.get("key")!)}`;
    const answers = await Promise.allSettled([get(port, path), get(port, path)]);
    expect(answers.filter((answer) => answer.status === "fulfilled" && answer.value.status === 303)).toHaveLength(1);
    expect(harness.adopted).toHaveLength(1);
  });

  test("a request that reaches the listener after the sign-in ended is not adopted (the key is dropped)", async () => {
    const listen = vi.spyOn(Server.prototype, "listen");
    const harness = start();
    const server = listen.mock.contexts[0] as Server;
    listen.mockRestore();
    const url = await opened(harness);
    const path = `/callback?c=${seal(JSON.stringify(WIRE), url.searchParams.get("key")!)}`;
    await get(Number(url.searchParams.get("port")), path);
    expect(await harness.outcome).toBe("adopted");
    // The same request handed to the listener afterwards, as one already accepted on another connection would be.
    const answered: number[] = [];
    const response = { writeHead: (status: number) => (answered.push(status), response), end: () => response };
    server.emit("request", { method: "GET", url: `/callback?c=${seal(JSON.stringify(WIRE), url.searchParams.get("key")!)}` }, response);
    expect(answered).toEqual([404]);
    expect(harness.adopted).toHaveLength(1);
  });

  test("a listener that cannot open ends the sign-in, and the browser is not opened", async () => {
    const listen = vi.spyOn(Server.prototype, "listen").mockImplementationOnce(function (this: Server) {
      process.nextTick(() => this.emit("error", Object.assign(new Error("in use"), { code: "EADDRINUSE" })));
      return this;
    });
    const harness = start();
    expect(await harness.outcome).toBe("listenFailed");
    expect(harness.opened).toEqual([]);
    expect(harness.signIn.isPending).toBe(false);
    listen.mockRestore();
  });

  test("a replay of the accepted request is not adopted again", async () => {
    const harness = start();
    const url = await opened(harness);
    const port = Number(url.searchParams.get("port"));
    const path = `/callback?c=${seal(JSON.stringify(WIRE), url.searchParams.get("key")!)}`;
    await get(port, path);
    expect(await refused(port)).toBe(true);
    expect(harness.adopted).toHaveLength(1);
  });
});

describe("every exit closes the listener, open connections included", () => {
  async function heldOpen(harness: Harness): Promise<{ port: number; closed: Promise<void> }> {
    const port = Number((await opened(harness)).searchParams.get("port"));
    const agent = new Agent({ keepAlive: true });
    agents.push(agent);
    const closed = new Promise<void>((resolve) => {
      const req = request({ host: "127.0.0.1", port, path: "/", agent }, (response) => {
        response.resume();
        response.socket.once("close", () => resolve());
      });
      req.end();
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    return { port, closed };
  }

  test.each<[string, (harness: Harness) => void, BrowserSignInOutcome]>([
    ["cancel", (harness) => harness.signIn.cancel(), "cancelled"],
    ["a second start", (harness) => void harness.signIn.start(prod).then(() => {}), "cancelled"],
  ])("%s", async (_label, end, expected) => {
    const harness = start();
    const { port, closed } = await heldOpen(harness);
    end(harness);
    expect(await harness.outcome).toBe(expected);
    await closed;
    expect(await refused(port)).toBe(true);
    harness.signIn.cancel();
  });

  test("the time limit", async () => {
    const harness = start({ timeout: 150 });
    const { port, closed } = await heldOpen(harness);
    expect(await harness.outcome).toBe("timedOut");
    await closed;
    expect(await refused(port)).toBe(true);
    expect(harness.signIn.isPending).toBe(false);
  });

  test("the browser not opening", async () => {
    const harness = start({ openFails: true });
    expect(await harness.outcome).toBe("browserFailed");
    expect(await refused(Number(harness.url().searchParams.get("port")))).toBe(true);
  });

  test("a second start leaves the new sign-in pending with a new port and key", async () => {
    const first = start();
    const firstURL = await opened(first);
    const secondOutcome = first.signIn.start(prod);
    expect(await first.outcome).toBe("cancelled");
    for (let i = 0; i < 200 && first.opened.length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    const secondURL = new URL(first.opened[1]!);
    expect(secondURL.searchParams.get("key")).not.toBe(firstURL.searchParams.get("key"));
    expect(first.signIn.isPending).toBe(true);
    const answer = await get(Number(secondURL.searchParams.get("port")), `/callback?c=${seal(JSON.stringify(WIRE), firstURL.searchParams.get("key")!)}`);
    expect(answer.status, "an envelope for the first key does not open under the second").toBe(404);
    await get(Number(secondURL.searchParams.get("port")), `/callback?c=${seal(JSON.stringify(WIRE), secondURL.searchParams.get("key")!)}`);
    expect(await secondOutcome).toBe("adopted");
  });
});

test("the log says what happened and never holds the key or the envelope", async () => {
  const lines: [LogLevel | "stderr", string][] = [];
  configureLog({ isDebugBuild: true, sinks: { file: (level, text) => lines.push([level, text]), error: (text) => lines.push(["stderr", text]) } });
  const harness = start();
  const url = await opened(harness);
  const envelope = seal(JSON.stringify(WIRE), url.searchParams.get("key")!);
  await get(Number(url.searchParams.get("port")), `/callback?c=${envelope}`);
  expect(await harness.outcome).toBe("adopted");
  const text = lines.map(([, line]) => line).join("\n");
  expect(text).toContain("BrowserSignIn: signed in");
  for (const secret of [url.searchParams.get("key")!, envelope, "synthetic-access", "synthetic-refresh"]) {
    expect(text).not.toContain(secret);
  }
});

/** Settings says why a sign-in ended without signing in, in the app's words; a sign-in or a Cancel says nothing. */
test.each<[BrowserSignInOutcome, string | null]>([
  ["adopted", null],
  ["cancelled", null],
  ["refused", "Sign-in didn't finish. Try again."],
  ["otherProject", "That account can't sign in with debug mode set as it is now. Change debug mode, then try again."],
  ["saveFailed", "Signed in, but the sign-in couldn't be saved on this computer. Try again."],
  ["browserFailed", "Couldn't open your browser."],
  ["listenFailed", "Couldn't start signing in on this computer. Try again."],
  ["timedOut", "Sign-in took too long. Try again."],
])("a sign-in that ended %s shows %j", (outcome, problem) => {
  expect(signInProblem(outcome)).toBe(problem);
});
