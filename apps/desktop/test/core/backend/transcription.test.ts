// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { afterEach, describe, expect, test } from "vitest";
import { withFreshToken } from "../../../src/core/backend/account.js";
import { BackendError } from "../../../src/core/backend/errors.js";
import { type CleanupVariables, TranscriptionClient } from "../../../src/core/backend/transcription.js";
import { configureLog, type LogLevel, setDebugMode } from "../../../src/core/log.js";
import { base64 } from "../../../src/core/util/text.js";
import { Fixtures, loggedContent, signedIn, StubTransport } from "../../support/stubs.js";

const baseURL = "https://api.example.com";
const flac = new TextEncoder().encode("fLaC-test-audio");
const cleanup: CleanupVariables = {
  app_name: "Example Notes",
  web_host: "",
  terminal_program: "",
  window_title: "Weekly sync",
  screen_text: "» We agreed that ‸",
  dictionary: "Xyvora",
};

function makeClient(stub: StubTransport, version = "0.1.0"): TranscriptionClient {
  return new TranscriptionClient(baseURL, version, stub.transport);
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

describe("TranscriptionClient", () => {
  test("sends the recording to the transcribe endpoint", async () => {
    const stub = new StubTransport();
    stub.enqueue(200, { text: "Hello there.", duration_seconds: 1.2 });

    const transcription = await makeClient(stub).transcribe(flac, null, [], "token-abc");

    // No cleanup asked for, none returned.
    expect(transcription).toEqual({ text: "Hello there.", cleanedText: null });
    const request = stub.requests[0];
    expect(request?.url).toBe("https://api.example.com/dictation/transcribe");
    expect(request?.method).toBe("POST");
    expect(request?.headers.Authorization).toBe("Bearer token-abc");
    expect(request?.headers["X-Client-Type"]).toBe("voice");
    expect(request?.headers["X-Client-Version"]).toBe("0.1.0");
    expect(request?.headers["X-Client-Protocol"]).toBe("2.0.0");
    expect(stub.body(0)).toEqual({ format: "flac", audio: Buffer.from(flac).toString("base64") });
  });

  /** The key-down warm-up: the sign-in's `GET /whoami`, its reply unread. */
  test("warms up with the sign-in's whoami", async () => {
    const stub = new StubTransport();
    stub.enqueue(200, { logged_in: true, email: "someone@example.com" });

    await makeClient(stub).warmUp("token-abc");

    const request = stub.requests[0];
    expect(request?.method).toBe("GET");
    expect(request?.url).toBe("https://api.example.com/whoami");
    expect(request?.headers.Authorization).toBe("Bearer token-abc");
    expect(request?.headers["X-Client-Type"]).toBe("voice");
    expect(request?.headers["X-Client-Version"]).toBe("0.1.0");
    expect(request?.headers["X-Client-Protocol"]).toBe("2.0.0");
    expect(request?.body).toBe("");
  });

  /** A refused sign-in fails as the other requests do, so `withFreshToken` refreshes it. */
  test("a warm-up the backend refuses fails with its error", async () => {
    const stub = new StubTransport();
    stub.enqueue(401, { error: "unauthorized" });
    expect((await backendError(makeClient(stub).warmUp("t"))).kind).toBe("unauthorized");
  });

  /** The language picks the backend's model; without one, the body has no `language` at all. */
  test("sends the language when there is one", async () => {
    const stub = new StubTransport();
    stub.enqueue(200, { text: "안녕하세요." });
    stub.enqueue(200, { text: "Hello." });
    const client = makeClient(stub);

    await client.transcribe(flac, "ko", [], "t");
    await client.transcribe(flac, null, [], "t");

    expect(stub.body(0).language).toBe("ko");
    expect(Object.keys(stub.body(1)).sort()).toEqual(["audio", "format"]);
  });

  /** The dictionary's words go as `vocabulary`, which the backend hands the speech model
   * (ADR-DESK-038); without words, the body has no `vocabulary` at all. */
  test("sends the dictionary's words when there are some", async () => {
    const stub = new StubTransport();
    stub.enqueue(200, { text: "Xyvora." });
    stub.enqueue(200, { text: "Hello." });
    const client = makeClient(stub);

    await client.transcribe(flac, "en", ["Xyvora", "Kaelthorne Draszek"], "t");
    await client.transcribe(flac, "en", [], "t");

    expect(stub.body(0).vocabulary).toEqual(["Xyvora", "Kaelthorne Draszek"]);
    expect(Object.keys(stub.body(1)).sort()).toEqual(["audio", "format", "language"]);
  });

  /** A dictation's cleanup variables go as `cleanup`, and the backend cleans up the transcript in
   * the same request (backend ADR-027); without them, the body has no `cleanup` at all. */
  test("sends the cleanup's variables and returns the cleaned-up text", async () => {
    const stub = new StubTransport();
    stub.enqueue(200, { text: "ask jordan", cleaned_text: "Ask Jordan.", duration_seconds: 1 });
    stub.enqueue(200, { text: "ask jordan", cleaned_text: "", duration_seconds: 1 });

    const client = makeClient(stub);
    expect(await client.transcribe(flac, null, [], "t", undefined, cleanup)).toEqual({ text: "ask jordan", cleanedText: "Ask Jordan." });
    // A failed cleanup: empty, not null.
    expect(await client.transcribe(flac, null, [], "t", undefined, cleanup)).toEqual({ text: "ask jordan", cleanedText: "" });

    expect(stub.body(0).cleanup).toEqual(cleanup);
    expect(Object.keys(stub.body(0)).sort()).toEqual(["audio", "cleanup", "format"]);
  });

  /** A filtered upload: the body is flagged only when it carries a placeholder, and a cleaned-up text
   * holding one is no cleanup (the transcript is pasted as heard, the dictation does not fail). */
  test("flags an upload carrying a placeholder, and drops a cleaned text holding one", async () => {
    const stub = new StubTransport();
    stub.enqueue(200, { text: "send it", cleaned_text: "Send [CODE_abcde]." });
    stub.enqueue(200, { text: "send it", cleaned_text: "Send it." });
    const client = makeClient(stub);
    const privacy = (flagged: boolean) => ({ flagged, holdsPlaceholder: (text: string) => text.includes("[CODE_") });
    expect(await client.transcribe(flac, null, [], "t", undefined, cleanup, privacy(true))).toEqual({ text: "send it", cleanedText: null });
    expect(await client.transcribe(flac, null, [], "t", undefined, cleanup, privacy(false))).toEqual({ text: "send it", cleanedText: "Send it." });
    expect(stub.body(0).redacted_placeholders).toBe(true);
    expect(Object.keys(stub.body(1)).sort()).toEqual(["audio", "cleanup", "format"]);
    expect(TranscriptionClient.loggedBody(12, null, [], cleanup, true)).toContain(`"redacted_placeholders":true`);
  });

  /** The debug log's content entry shows the fields as built, real values in them; the body sent is filtered. */
  test("logs the real fields of a filtered upload and sends the filtered ones", async () => {
    const stub = new StubTransport();
    stub.enqueue(200, { text: "send it" });
    const client = makeClient(stub);
    const real = { vocabulary: ["Xyvora", "Kxm9QpLz"], cleanup: { ...cleanup, screen_text: "Password: Kxm9QpLz" } };
    const privacy = { flagged: true, holdsPlaceholder: () => false, real };
    const entries = await loggedContent(() => client.transcribe(flac, null, ["Xyvora"], "t", undefined, { ...cleanup, screen_text: "Password: [PASSWORD_abcde]" }, privacy).then(() => undefined));
    const logged = entries.filter((entry) => entry.label === "Transcription request").map((entry) => entry.text).join("\n");
    expect(logged).toContain("Kxm9QpLz");
    expect(logged).not.toContain("[PASSWORD_abcde]");
    expect(stub.body(0).vocabulary).toEqual(["Xyvora"]);
    expect(JSON.stringify(stub.body(0))).not.toContain("Kxm9QpLz");
  });

  test("rejects a cleaned text that is not a string", async () => {
    const stub = new StubTransport();
    stub.enqueue(200, { text: "ask jordan", cleaned_text: 7 });
    expect((await backendError(makeClient(stub).transcribe(flac, null, [], "t", undefined, cleanup))).kind).toBe("invalidResponse");
  });

  /** The debug log's copy of the body shows the language, words and cleanup variables sent, beside
   * the audio's size. */
  test("the logged body shows the language, the words and the cleanup", () => {
    expect(TranscriptionClient.loggedBody(12, "ko", [])).toContain(`"language":"ko"`);
    expect(TranscriptionClient.loggedBody(12, null, [])).not.toContain("language");
    expect(TranscriptionClient.loggedBody(12, null, ["Xyvora"])).toContain(`"vocabulary":["Xyvora"]`);
    expect(TranscriptionClient.loggedBody(12, null, [])).not.toContain("vocabulary");
    expect(TranscriptionClient.loggedBody(12, null, [], cleanup)).toContain(`"window_title":"Weekly sync"`);
    expect(TranscriptionClient.loggedBody(12, null, [])).not.toContain("cleanup");
  });

  test.each([
    [401, "invalid_token", "unauthorized", undefined],
    [402, "no_active_subscription", "subscriptionRequired", undefined],
    [403, "consent_required", "accountSetupRequired", undefined],
    [403, "Access denied", "accessDenied", undefined],
    [429, "rate_limited", "rateLimited", undefined],
    // The speech model's rate limit outlasting the backend's retries: not this account's limit.
    [429, "transcription_rate_limited", "failed", 429],
    [400, "audio_too_large", "recordingTooLong", undefined],
    [502, "transcription_failed", "failed", 502],
  ])("maps HTTP %i %s", async (status, code, kind, failedStatus) => {
    const stub = new StubTransport();
    stub.enqueue(status, { error: code });
    const error = await backendError(makeClient(stub).transcribe(flac, null, [], "t"));
    expect([error.kind, error.status]).toEqual([kind, failedStatus]);
  });

  /** #307: the debug log names the speech model that answered, a hedge, the models skipped, and how
   * many terms went: names and a count, never the transcript or a term. The development backend alone
   * reports them; without them, or in a build that doesn't log, nothing is logged, and a malformed field
   * never fails the dictation. Never the error log either: launch sends that to stderr in every build. */
  describe("the model that answered", () => {
    const errors: string[] = [];
    afterEach(() => {
      errors.length = 0;
      configureLog({ isDebugBuild: false, sinks: { error: () => {} } });
    });
    /** `debugMode`: a packaged build's debug mode, on or off. */
    const debugLines = (isDebugBuild: boolean, debugMode = false) => {
      const lines: string[] = [];
      configureLog({ isDebugBuild, sinks: { file: (level: LogLevel, text: string) => (level === "debug" ? lines.push(text) : 0), error: (text) => errors.push(text) } });
      setDebugMode(debugMode);
      return lines;
    };
    const served = (lines: string[]) => lines.filter((line) => line.startsWith("Transcription: answered by"));

    test("is logged, debug only, with the hedge, the models skipped and the terms sent", async () => {
      const lines = debugLines(true);
      const stub = new StubTransport();
      stub.enqueue(200, { text: "ask xyvora", duration_seconds: 1, model: "example/stt-two", hedge_started: true, skipped_models: ["example/stt-one"] });
      stub.enqueue(200, { text: "ask xyvora", duration_seconds: 1, model: "example/stt-one", hedge_started: false, skipped_models: [] });
      const client = makeClient(stub);

      expect(await client.transcribe(flac, null, ["Xyvora", "Brevalle"], "t")).toEqual({ text: "ask xyvora", cleanedText: null });
      await client.transcribe(flac, null, [], "t");

      expect(served(lines)).toEqual([
        'Transcription: answered by "example/stt-two" (a second model was started), skipped ["example/stt-one"]; 2 vocabulary term(s) sent',
        'Transcription: answered by "example/stt-one"; 0 vocabulary term(s) sent',
      ]);
      expect(lines.join("\n")).not.toMatch(/xyvora|Brevalle/i);
      expect(errors).toEqual([]);
    });

    test("is not logged without a model, nor in a build that doesn't log, and never fails the dictation", async () => {
      const stub = new StubTransport();
      const replies = [
        { text: "ok" },
        { text: "ok", model: 7, hedge_started: true, skipped_models: ["example/stt-one"] },
        { text: "ok", model: "example/stt-one", hedge_started: "yes", skipped_models: "example/stt-two" },
        { text: "ok", model: "example/stt-one", skipped_models: [3, "example/stt-two", null] },
      ];
      for (const reply of replies) stub.enqueue(200, reply);
      const lines = debugLines(true);
      const client = makeClient(stub);
      for (const _ of replies) expect(await client.transcribe(flac, null, [], "t")).toEqual({ text: "ok", cleanedText: null });
      expect(served(lines)).toEqual([
        'Transcription: answered by "example/stt-one"; 0 vocabulary term(s) sent',
        'Transcription: answered by "example/stt-one", skipped ["example/stt-two"]; 0 vocabulary term(s) sent',
      ]);

      // A packaged build logs it while debug mode is on, and not while it is off.
      const packaged = debugLines(false, true);
      stub.enqueue(200, { text: "ok", model: "example/stt-one" });
      await client.transcribe(flac, null, [], "t");
      expect(served(packaged)).toEqual(['Transcription: answered by "example/stt-one"; 0 vocabulary term(s) sent']);

      const quiet = debugLines(false);
      stub.enqueue(200, { text: "ok", model: "example/stt-one" });
      await client.transcribe(flac, null, [], "t");
      expect(quiet).toEqual([]);
      expect(errors).toEqual([]);
    });
  });

  test("rejects a response without text", async () => {
    const stub = new StubTransport();
    stub.enqueue(200, { unexpected: true });
    expect((await backendError(makeClient(stub).transcribe(flac, null, [], "t"))).kind).toBe("invalidResponse");
  });

  /** A long recording in one piece: base64 in chunks matches Node's own encoder. */
  test("encodes a long recording whole", () => {
    const bytes = new Uint8Array(100_003).map((_, index) => (index * 7) % 256);
    expect(base64(bytes)).toBe(Buffer.from(bytes).toString("base64"));
  });
});

describe("withFreshToken", () => {
  /** An expired token gets exactly one retry, with a force-refreshed token. */
  test("retries once with a refreshed token after a 401", async () => {
    const backend = new StubTransport();
    backend.enqueue(401, { error: "invalid_token" });
    backend.enqueue(200, { text: "Retried." });
    const auth = new StubTransport();
    auth.enqueue(200, Fixtures.sessionJSON({ access: "access-2", refresh: "refresh-2" }));
    const account = signedIn(auth);
    const client = makeClient(backend);

    const transcription = await withFreshToken(account, Fixtures.userID, (token) => client.transcribe(flac, null, [], token));

    expect(transcription.text).toBe("Retried.");
    expect(backend.authorizations).toEqual(["Bearer access-1", "Bearer access-2"]);
    expect(auth.requests).toHaveLength(1);
  });

  test("does not retry other failures", async () => {
    const backend = new StubTransport();
    backend.enqueue(402, { error: "no_active_subscription" });
    const auth = new StubTransport();
    const account = signedIn(auth);
    const client = makeClient(backend);

    const error = await backendError(withFreshToken(account, Fixtures.userID, (token) => client.transcribe(flac, null, [], token)));

    expect(error.kind).toBe("subscriptionRequired");
    expect(backend.requests).toHaveLength(1);
    expect(auth.requests).toHaveLength(0);
  });

  test("signed out fails without calling the backend", async () => {
    const backend = new StubTransport();
    const account = signedIn(new StubTransport(), null);
    const client = makeClient(backend);

    const error = await backendError(withFreshToken(account, Fixtures.userID, (token) => client.transcribe(flac, null, [], token)));

    expect(error.kind).toBe("unauthorized");
    expect(backend.requests).toHaveLength(0);
  });

  /** A refused request can finish after sign-out or an account switch. The retry must report an
   * ended session, not another backend failure, and must never send the recording again. */
  test.each([false, true])("a session change during the request rejects the retry as unauthorized (switch account: %s)", async (switchAccount) => {
    const backend = new StubTransport();
    backend.enqueue(401, { error: "invalid_token" });
    backend.enqueue(200, { text: "Retried." });
    const auth = new StubTransport();
    // The sign-out ends its session.
    auth.enqueue(204, "");
    if (switchAccount) {
      auth.enqueue(200, Fixtures.sessionJSON({ access: "access-b2", refresh: "refresh-b2", userID: "user-2" }));
    }
    const account = signedIn(auth);
    const client = makeClient(backend);
    backend.gate = async () => {
      account.signOut();
      if (switchAccount) account.adopt(Fixtures.session({ access: "access-b", refresh: "refresh-b", userID: "user-2" }));
    };

    const error = await backendError(withFreshToken(account, Fixtures.userID, (token) => client.transcribe(flac, null, [], token)));

    expect(error.kind).toBe("unauthorized");
    expect(backend.authorizations).toEqual(["Bearer access-1"]);
    expect(account.session?.userID ?? null).toBe(switchAccount ? "user-2" : null);
  });
});
