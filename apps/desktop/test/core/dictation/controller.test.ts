// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { createServer } from "node:http";
import { PrivacyExchange } from "../../../src/core/privacyFilter/module/privacyFilter/exchange.js";
import { PrivacyFilterError } from "../../../src/core/privacyFilter/module/privacyFilter/config.js";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { AccountModel, AuthClient } from "../../../src/core/backend/account.js";
import { type AgentChat, emptyChat, type EventQuestion } from "../../../src/core/agent/chat.js";
import { type ConnectorID, connectorIDs } from "../../../src/core/agent/connectors/index.js";
import type { ConnectorTool, ToolQuestion, ToolSettings } from "../../../src/core/agent/connectors/contract.js";
import { AgentError, type AgentToolID, screenHiddenNote } from "../../../src/core/agent/tools.js";
import { aiOffLine } from "../../../src/core/ui/fileProblems.js";
import { AudioRecorder } from "../../../src/core/audio/recorder.js";
import { BackendError } from "../../../src/core/backend/errors.js";
import { CompletionsClient } from "../../../src/core/backend/completions.js";
import { TranscriptionClient } from "../../../src/core/backend/transcription.js";
import * as config from "../../../src/core/config.js";
import { PasteTargetError } from "../../../src/core/dictation/targetWindow.js";
import { DictationController, type DictationDependencies, isResting, nothingHeardMessage, notCopiedMessage, notPastedMessage, type Phase, retryingMessage, silentMicrophoneMessage } from "../../../src/core/dictation/controller.js";
import type { ScreenExclusions } from "../../../src/core/dictation/excludedSites.js";
import { CorrectionWatch } from "../../../src/core/dictionary/correctionWatch.js";
import type { WordFrequencies } from "../../../src/core/dictionary/contextTerms.js";
import { PasteHistory } from "../../../src/core/dictation/pasteHistory.js";
import type { DictationMode } from "../../../src/core/hotkey/bindings.js";
import { MemoryStore } from "../../../src/core/util/keyValueStore.js";
import { UserPrompts } from "../../../src/core/personalization/prompts.js";
import { defaultCatalog } from "../../../src/core/sync/bullets.js";
import { configureLog, type LogLevel } from "../../../src/core/log.js";
import { type MicrophoneStatus, PermissionsModel } from "../../../src/core/onboarding/permissions.js";
import type { ScreenContext, ScreenCut, ScreenRead } from "../../../src/core/dictation/screenContext.js";
import { cutEdgeReach } from "../../../src/core/dictation/cleanupPrivacy.js";
import { AppSettings, type DictationSettings, optedOutOfAILine } from "../../../src/core/settings.js";
import { TipBook, tipDetails } from "../../../src/core/onboarding/tips.js";
import { CancellationError, sleep } from "../../../src/core/util/timeout.js";
import { aiGatedTransport, type HTTPTransport, liveTransport, TransportError } from "../../../src/core/backend/http.js";
import { FakeThunderbird } from "../../support/fakeThunderbird.js";
import { memoryDate, memoryRow } from "../../../src/core/memory/store.js";
import { FakeMemory } from "../../support/fakeMemory.js";
import { screen as blankScreen } from "../../support/screens.js";
import { decodeFLAC } from "../../support/flacDecoder.js";
import { keyedId } from "../../../src/core/privacyFilter/module/privacyFilter/keyedId.js";
import { CountingCapture, deferred, eventually, Fixtures, InMemorySessionStore, loggedContent, passesLuhn, signedIn, StubTransport, testPrivacyKey, tone, withoutClock } from "../../support/stubs.js";
import { concat, random, room, speech } from "../../support/speech.js";
import { bundledEngine, type PrivacySessionContext, type PrivacyToolRound } from "../../../src/core/privacyFilter/loop.js";
import { leaks, placeholderOf, ROUND_TRIP_KINDS } from "../../support/privacyRoundTripKinds.js";

/** The knowledge base a new install holds: the catalog's defaults (DS-DEFAULT). */
const defaultKnowledgeBase = defaultCatalog.defaults
  .filter((entry) => entry.field === "kb")
  .map((entry) => `- ${entry.text}`)
  .join("\n");

vi.mock("electron", () => ({ screen: {} }));
// These tests use short dictations cut at their pauses, to exercise a long dictation's chunks; the pause cut itself is
// off as shipped (owner, 2026-10-07) and kept for a later look, tested on in `chunker.test.ts`.
vi.mock("../../../src/core/config.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../../src/core/config.js")>()), chunkCutsAtPauses: true }));

const transcript = "ask jordan about the road map";
const cleaned = "Ask Jordan about the roadmap.";
const request = "make this friendlier";
const cleanedStream = Fixtures.reply(cleaned);
/** A dictation's transcription, cleaned up by the backend in the same request (backend ADR-027). */
const cleanedReply = { text: transcript, cleaned_text: cleaned };
/** A made-up name, `stem` and letters from `index` (up to 676): a name holding a digit is no screen
 * term (ADR-DESK-038, amended 2026-11-04). */
const lettered = (stem: string, index: number) => stem + [Math.floor(index / 26) % 26, index % 26].map((digit) => String.fromCharCode(97 + digit)).join("");
/** The everyday words of these tests' screens (ADR-DESK-038, amended 2026-11-05): the word list sees
 * them, and every lowercase word, often; every other word, none (`seenIn`). */
const everydayWords = new Set(["the", "launch", "earlier", "meet", "weekly", "note", "and", "ask", "then", "hello", "hi", "thanks", "from", "to", "re", "subject", "inbox", "draft", "new", "message", "send", "reply", "meeting", "notes", "today", "tomorrow", "please", "see", "we", "it", "this", "that"]);
/** How often the word list sees `words`, as the main helper answers (`NativeWordFrequencies`). */
const seenIn = (words: readonly string[]): WordFrequencies =>
  new Map(words.map((word) => [word, everydayWords.has(word.toLowerCase()) || (!/\p{Lu}|\p{Lt}/u.test(word) && word.toUpperCase() !== word) ? 60 : 0]));
const reply = Fixtures.reply;
/** The loop's round that pastes `text` with the writing tool `tool`, ending the request. */
const writes = (tool: "compose" | "edit", text: string) => Fixtures.toolCalls([{ id: "call_write", name: tool, arguments: JSON.stringify({ text }) }]);

const idle: Phase = { kind: "idle" };
const arming: Phase = { kind: "arming" };
const listening: Phase = { kind: "listening" };
const transcribing: Phase = { kind: "transcribing" };
const running = (tool: AgentToolID | null): Phase => ({ kind: "running", tool });
const failed = (message: string): Phase => ({ kind: "failed", message });
/** The note for a text not pasted, showing the text its click copies. */
const notPasted = (text: string): Phase => ({ kind: "notPasted", message: notPastedMessage, text });
const microphoneFailed = failed("Couldn't start the microphone.");

function defaultSettings(): DictationSettings {
  return { aiOffLine: null, hasConsented: true, hotkey: "rightOption", backendURL: "https://api.example.com", keepsRecording: false, readsScreen: true, enabledConnectors: [...connectorIDs], emailClient: FakeThunderbird.app, hasTabMail: true, userName: "Alex Example", dictionary: { typed: [], learned: [] }, learnsWords: true, excludedApps: [], excludedSites: [], smartDictation: true, memorySizeLimit: config.memorySizeLimitDefault, eventDuration: config.eventDurationDefault };
}

/** The user's settings with AI on, Opt Out of AI switched as a test goes; `live` reads them at each
 * hold's start as the app does (`AppSettings.dictation`), with the test's server and tools. */
function switchableAI(): { settings: AppSettings; live: { readonly value: DictationSettings } } {
  const settings = new AppSettings(new MemoryStore(), () => true);
  settings.hasConsented = true;
  return { settings, live: { get value() { return { ...defaultSettings(), aiOffLine: settings.aiOffLine }; } } };
}

/** `settings`' AI-off line as the app's AI transport asks it (`aiGatedTransport`), each answer kept: one
 * per AI request that reached the transport, null when it went out, the line when it was refused. */
function countingGate(settings: AppSettings): { readonly aiOffLine: string | null; readonly answers: (string | null)[] } {
  const answers: (string | null)[] = [];
  return {
    answers,
    get aiOffLine() {
      const line = settings.aiOffLine;
      answers.push(line);
      return line;
    },
  };
}

/** What production's error log (`log.error`) reports until `stop`. */
function errorLog(): { errors: string[]; stop: () => void } {
  const errors: string[] = [];
  configureLog({ isDebugBuild: false, sinks: { error: (text) => errors.push(text) } });
  return { errors, stop: () => configureLog({ isDebugBuild: false, sinks: { error: () => {} } }) };
}

/** A screen with `sentinel` in its app name and in the focused field, before the caret. */
function screen(sentinel: string): ScreenContext {
  return blankScreen({ appName: `Example Notes ${sentinel}`, windowTitle: "Weekly sync", renderedText: `» Agenda ${sentinel} ‸` });
}

/** A screen whose focused field has `selected` selected. */
function selectionScreen(selected: string): ScreenContext {
  return blankScreen({ appName: "Example Notes", windowTitle: "Weekly sync", textBeforeCaret: "Note: ", selectedText: selected, renderedText: `Note: ‸${selected}‸` });
}

/** Polls for `ms`: whether `condition` held at every look. */
async function throughout(ms: number, condition: () => boolean): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!condition()) return false;
    await sleep(10);
  }
  return condition();
}

/** Done: idle, failed, or not pasted (the note showing). */
function settled(controller: DictationController): boolean {
  return controller.phase.kind === "idle" || controller.phase.kind === "failed" || controller.phase.kind === "notPasted";
}

/** The content-log steps of the controller and the agent, without the backend clients' own entries. */
function steps(entries: { label: string; text: string }[]): { label: string; text: string }[] {
  return entries.filter((entry) => !entry.label.startsWith("Transcription ") && !entry.label.startsWith("Completions ") && !entry.label.startsWith("Warm-up "));
}

/** A finished recording through the controller: transcription, cleanup with the screen context, and
 * what gets pasted. A stub paste and never the network. */
describe("DictationController", { timeout: 20_000 }, () => {
  let transcription: StubTransport;
  /** The key-down warm-up's backend: with nothing queued it fails, as an unreachable server does. */
  let warmUps: StubTransport;
  let completions: StubTransport;
  let auth: StubTransport;
  /** The app in front, as the controller sees it: a process id the test changes. */
  let front: { pid: number | null };
  /** The keyboard's language, and what the controller showed as its language when each hold was
   * revealed. */
  let keyboard: { language: string | null; atReveal: (string | null)[] };
  /** Whether the microphone said, when it last prepared, that the next input is a Bluetooth one. */
  let input: { bluetooth: boolean };
  let prefs: { value: DictationSettings };
  /** Which tips were shown and learned, as `TipBook` keeps them. */
  let tipStore: MemoryStore;
  /** The texts each dictation marked its dictionary words used in (`useWords`). */
  let used: string[][];
  /** What agent mode kept, and what its memory tools read. */
  let memory: FakeMemory;
  /** The writing style and knowledge base. */
  let prompts: UserPrompts;

  beforeEach(() => {
    transcription = new StubTransport();
    warmUps = new StubTransport();
    completions = new StubTransport();
    auth = new StubTransport();
    front = { pid: 101 };
    keyboard = { language: null, atReveal: [] };
    input = { bluetooth: false };
    prefs = { value: defaultSettings() };
    tipStore = new MemoryStore();
    // Told what's new already, unless a test starts afresh: it would take the first tip's turn.
    new TipBook(tipStore).dismiss("agentKnowledgeBase");
    used = [];
    memory = new FakeMemory();
    prompts = new UserPrompts(new MemoryStore());
  });

  /** A controller with both grants and the user's consent, signed in to `account`, on the stub
   * backend. Thunderbird is not installed unless a test passes one. */
  function makeController(
    options: { account?: AccountModel; capture?: CountingCapture; thunderbird?: FakeThunderbird; microphone?: MicrophoneStatus; accessibility?: boolean; transcriptionTransport?: HTTPTransport; frontmostApp?: () => Promise<number | null>; paste?: DictationDependencies["paste"]; copy?: DictationDependencies["copy"]; connectorTools?: ConnectorTool[]; corrections?: DictationDependencies["corrections"]; keepRecording?: DictationDependencies["keepRecording"]; wordFrequencies?: DictationDependencies["wordFrequencies"]; aiSettings?: { readonly aiOffLine: string | null }; privacyKeys?: DictationDependencies["privacyKeys"] } = {},
  ): { controller: DictationController; pastes: string[]; copies: string[]; history: PasteHistory; clipboardSaves: () => number } {
    // With `aiSettings`, the AI requests go through the app's transport that refuses them while AI
    // features are off (`aiGatedTransport`), as the app wires them.
    const ai = (transport: HTTPTransport): HTTPTransport => (options.aiSettings ? aiGatedTransport(transport, options.aiSettings) : transport);
    const pastes: string[] = [];
    const copies: string[] = [];
    let clipboardSaves = 0;
    const history = new PasteHistory();
    const thunderbird = options.thunderbird ?? Object.assign(new FakeThunderbird(), { installed: false });
    const controller = new DictationController({
      privacyKeys: options.privacyKeys ?? { key: () => testPrivacyKey },
      permissions: new PermissionsModel({
        readMicrophone: () => options.microphone ?? "granted",
        readAccessibility: () => options.accessibility ?? true,
        askForMicrophone: async () => {},
        askForAccessibility: () => true,
        openSettings: () => {},
      }),
      settings: () => prefs.value,
      account: options.account ?? signedIn(auth),
      tips: new TipBook(tipStore),
      // A moved-away synthetic target refuses activation in this fixture. Native restore success
      // is covered by the target-window fixtures; cancellation always prevents its paste.
      paste:
        options.paste ??
        (async (text, signal, target) => {
          if (target !== front.pid) throw new PasteTargetError();
          if (signal.aborted) throw new CancellationError();
          pastes.push(text);
        }),
      // As `launch.copyText` writes: true once the clipboard has the text, false when it refused it.
      copy: async (text) => {
        copies.push(text);
        return options.copy ? options.copy(text) : true;
      },
      saveClipboard: () => {
        clipboardSaves += 1;
      },
      history,
      thunderbird: thunderbird.relay(),
      capture: options.capture ?? new CountingCapture(),
      frontmostApp: options.frontmostApp ?? (async () => front.pid),
      keyboardLanguage: async () => keyboard.language,
      inputIsBluetooth: () => input.bluetooth,
      systemEmailApp: async () => null,
      makeTranscriptionClient: (url) => new TranscriptionClient(url, "test", ai(options.transcriptionTransport ?? transcription.transport)),
      warmUp: (url, token) => new TranscriptionClient(url, "test", ai(warmUps.transport)).warmUp(token),
      makeCompletionsClient: (url) => new CompletionsClient(url, "test", ai(completions.transport)),
      connectorTools: options.connectorTools ?? [],
      corrections: options.corrections,
      keepRecording: options.keepRecording,
      wordFrequencies: options.wordFrequencies ?? (async (words) => seenIn(words)),
      useWords: (texts) => used.push([...texts]),
      memory,
      prompts,
    });
    return { controller, pastes, copies, history, clipboardSaves: () => clipboardSaves };
  }

  /** Runs one recording through the controller; returns what was pasted. */
  async function dictate(account?: AccountModel): Promise<{ pasted: string[]; controller: DictationController }> {
    const { controller, pastes } = makeController({ account, capture: new CountingCapture(true) });
    await holdAndRelease(controller);
    expect(await eventually(() => controller.phase.kind !== "listening" && controller.phase.kind !== "arming" && controller.phase.kind !== "transcribing" && controller.phase.kind !== "retrying" && controller.phase.kind !== "running")).toBe(true);
    return { pasted: pastes, controller };
  }

  /** Holds the dictation key past the reveal delay (pressing Space once for agent mode), then
   * releases it. */
  /** An account whose sign-in is renewed when first asked for (its token about to run out), that renewal
   * answered only once `resolve` is called: a slow sign-in, which every request of a hold waits for. */
  function slowSignIn(): { account: AccountModel; resolve: () => void } {
    const account = signedIn(auth, Fixtures.session({ expiresIn: config.tokenRefreshLeewaySeconds / 2 }));
    auth.enqueue(200, Fixtures.sessionJSON({ access: "access-2", refresh: "refresh-2" }));
    const renewed = deferred<void>();
    auth.gate = () => renewed.promise;
    return { account, resolve: () => renewed.resolve() };
  }

  async function holdAndRelease(controller: DictationController, mode: DictationMode = "dictation"): Promise<void> {
    controller.handle("start");
    if (mode === "agent") controller.handle("toggleMode");
    expect(await eventually(() => controller.phase.kind === "listening")).toBe(true);
    controller.handle("finish");
  }

  /** The cleanup variables of the `index`th transcription request. */
  function cleanupVars(index: number): Record<string, unknown> | undefined {
    return transcription.body(index).cleanup as Record<string, unknown> | undefined;
  }

  /** The variables of the `index`th completions request. */
  function completionsVars(index: number): Record<string, unknown> | undefined {
    return completions.message(index);
  }

  function hosts(stub: StubTransport): string[] {
    return stub.requests.map((request) => new URL(request.url).host);
  }

  /** The `language` of each transcription request (null: none sent). */
  function transcriptionLanguages(): (string | null)[] {
    return transcription.requests.map((_, index) => (transcription.body(index).language as string | undefined) ?? null);
  }

  /** One request: the recording with the cleanup's variables, and the backend's cleanup back with the
   * transcript (backend ADR-027). */
  test("the original window reaches the Windows insertion boundary without copy fallback", async () => {
    transcription.enqueue(200, cleanedReply);
    const inserts: { text: string; window: number }[] = [];
    const { WindowsSystem } = await import("../../../src/main/native/windows/system.js");
    const system = new WindowsSystem({ request: async (_method: string, params: { text: string; window: number }) => { inserts.push(params); } } as never);
    const { controller, copies } = makeController({ capture: new CountingCapture(true), paste: system.paste.bind(system) });
    await holdAndRelease(controller);
    expect(await eventually(() => settled(controller))).toBe(true);
    expect(inserts.map(({ text, window }) => ({ text, window }))).toEqual([{ text: cleaned, window: 101 }]);
    expect(copies).toEqual([]);
    expect(controller.phase).toEqual(idle);
  });

  /** Arming is announced only once the microphone was asked to start: the caret lookup it sets off
   * (on Linux, in the helper the microphone starts in, ahead of it) and the screen read never hold
   * up the recording's start. */
  test("the microphone starts before arming sets off any accessibility read", async () => {
    const events: string[] = [];
    const capture = new CountingCapture(true);
    const start = capture.start.bind(capture);
    capture.start = (...args) => { events.push("microphone"); start(...args); };
    const { controller } = makeController({ capture });
    controller.captureContext = async () => { events.push("screen"); return null; };
    controller.onPhaseChange = (phase) => { if (phase.kind === "arming") events.push("arming"); };
    controller.handle("start");
    try {
      expect(await eventually(() => events.includes("screen"))).toBe(true);
      expect(events).toEqual(["microphone", "arming", "screen"]);
    } finally {
      controller.handle("cancel");
    }
  });

  test("pastes the cleaned-up transcript", async () => {
    transcription.enqueue(200, cleanedReply);

    const { pasted, controller } = await dictate();

    expect(pasted).toEqual([cleaned]);
    expect(controller.phase).toEqual(idle);
    expect(transcription.requests).toHaveLength(1);
    expect(cleanupVars(0)).toEqual({ app_name: "", web_host: "", terminal_program: "", window_title: "", screen_text: "", dictionary: "" });
    expect(completions.requests).toHaveLength(0);
    expect(transcription.authorizations).toEqual(["Bearer access-1"]);
  });

  /** Smart dictation off (Settings): the recording goes with no cleanup, and the
   * transcript is pasted as heard, whatever the backend answers as `cleaned_text`. */
  test("pastes the transcript as heard, with no cleanup sent, when smart dictation is off", async () => {
    prefs.value = { ...defaultSettings(), smartDictation: false };
    transcription.enqueue(200, cleanedReply);

    const { pasted, controller } = await dictate();

    expect(pasted).toEqual([transcript]);
    expect(controller.phase).toEqual(idle);
    expect(transcription.requests).toHaveLength(1);
    expect(cleanupVars(0)).toBeUndefined();
    expect(completions.requests).toHaveLength(0);
  });

  /** The debug-level lines `run` logs, with debug logging on. */
  async function debugLines(run: () => Promise<void>): Promise<string[]> {
    const file: [LogLevel, string][] = [];
    configureLog({ isDebugBuild: true, sinks: { file: (level, text) => file.push([level, text]), error: () => {} } });
    try {
      await run();
    } finally {
      configureLog({ isDebugBuild: false, sinks: { error: () => {} } });
    }
    return file.filter(([level]) => level === "debug").map(([, text]) => text);
  }

  /** Whether each of `steps` matches a line of `debug`, in that order. */
  function expectSteps(debug: string[], steps: RegExp[]): void {
    const found = steps.map((step) => debug.findIndex((line) => step.test(line)));
    expect(found.every((index) => index >= 0), `${debug.join("\n")}`).toBe(true);
    expect([...found].sort((a, b) => a - b)).toEqual(found);
  }

  /** The debug log times every step from the release to the paste, a failed try included, so a slow
   * dictation shows where its time went (owner, 2026-10-05); no debug line carries the text. */
  test("the debug log times each step of a dictation, without its text", async () => {
    transcription.enqueue(503, { error: "transcription_unavailable" });
    transcription.enqueue(200, cleanedReply);
    const debug = await debugLines(async () => {
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      controller.transcriptionRetryDelays = [1];
      controller.transcriptionRetryNoticeDelay = 0;
      controller.captureContext = async () => null;
      await holdAndRelease(controller);
      expect(await eventually(() => settled(controller))).toBe(true);
      expect(pastes).toEqual([cleaned]);
    });
    expectSteps(debug, [
      /^DictationController: screen read answered in \d+ms$/,
      /^DictationController: released after \d+ms; recording \d+ms more$/,
      /^DictationController: recording encoded in \d+ms, \d+ms after the release$/,
      /^DictationController: keyboard language read after \d+ms$/,
      /^DictationController: waited \d+ms for the screen read$/,
      /^Transcription: HTTP 503 in \d+ms$/,
      /^DictationController: transcription failed \(.+\) after \d+ms; retrying in 1ms$/,
      /^Transcription: HTTP 200 in \d+ms$/,
      /^DictationController: transcription answered in \d+ms$/,
      /^DictationController: transcript ready in \d+ms, \d+ms after the release \(/,
      /^DictationController: target window resolved in \d+ms$/,
      /^DictationController: pasted in \d+ms, \d+ms after the release$/,
    ]);
    expect(debug.filter((line) => line.includes(transcript) || line.includes(cleaned))).toEqual([]);
  });

  /** Each dictation's step times count from its own release: a step of the next dictation before its
   * release (its screen read answered during the hold) is not timed from the last one's. */
  test("the debug log times a dictation's steps from its own release, not the last one's", async () => {
    transcription.enqueue(200, cleanedReply);
    transcription.enqueue(200, cleanedReply);
    const debug = await debugLines(async () => {
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      controller.captureContext = async () => null;
      await holdAndRelease(controller);
      expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
      await holdAndRelease(controller);
      expect(await eventually(() => pastes.length === 2 && settled(controller))).toBe(true);
    });
    const answered = debug.filter((line) => line.startsWith("DictationController: screen read answered"));
    expect(answered).toEqual([
      expect.stringMatching(/^DictationController: screen read answered in \d+ms$/),
      expect.stringMatching(/^DictationController: screen read answered in \d+ms$/),
    ]);
  });

  /** A screen read not done in time: the log says how long the dictation waited for it. */
  test("the debug log says how long a dictation waited for a screen read not done in time", async () => {
    transcription.enqueue(200, cleanedReply);
    const read = deferred<ScreenContext | null>();
    const debug = await debugLines(async () => {
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      controller.captureContext = () => read.promise;
      controller.contextWait = 50;
      await holdAndRelease(controller);
      expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
    });
    read.resolve(null);
    expect(debug.filter((line) => /^DictationController: screen read not done in time \(waited \d+ms\); continuing without it$/.test(line))).toHaveLength(1);
    expect(debug.filter((line) => line.includes("for the screen read"))).toEqual([]);
  });

  /** The backend answers an empty cleanup when it failed or ran past its deadline; a backend from
   * before the cleanup moved into the transcription request answers none. */
  test.each([
    ["failed", { text: transcript, cleaned_text: "" }],
    ["not returned", { text: transcript }],
  ])("pastes the transcript as heard when the cleanup is %s", async (_name, body) => {
    transcription.enqueue(200, body);

    const { pasted, controller } = await dictate();

    expect(pasted).toEqual([transcript]);
    expect(controller.phase).toEqual(idle);
    expect(completions.requests).toHaveLength(0);
  });

  /** The dictionary's words go with the transcription, for the speech model, and with the cleanup, one
   * per line (ADR-DESK-038). */
  test("sends the dictionary with the transcription and the cleanup", async () => {
    prefs.value = { ...defaultSettings(), dictionary: { typed: ["Xyvora", "Kaelthorne Draszek"], learned: [] } };
    transcription.enqueue(200, cleanedReply);

    const { pasted } = await dictate();

    expect(pasted).toEqual([cleaned]);
    expect(transcription.body(0).vocabulary).toEqual(["Xyvora", "Kaelthorne Draszek"]);
    expect(cleanupVars(0)?.dictionary).toBe("Xyvora\nKaelthorne Draszek");
  });

  /** The words the dictation came out with, as heard and as cleaned up, mark the dictionary's words in
   * them used, so a full dictionary keeps them (ADR-DESK-038). */
  test("marks the dictionary's words used in the transcript and the cleanup", async () => {
    transcription.enqueue(200, cleanedReply);

    await dictate();

    expect(used).toEqual([[transcript, cleaned]]);
  });

  test("marks only the transcript when no cleanup came back", async () => {
    transcription.enqueue(200, { text: transcript });

    await dictate();

    expect(used).toEqual([[transcript]]);
  });

  test("an empty dictionary sends no words and an empty cleanup dictionary", async () => {
    transcription.enqueue(200, cleanedReply);

    await dictate();

    expect(transcription.body(0).vocabulary).toBeUndefined();
    expect(cleanupVars(0)?.dictionary).toBe("");
  });

  /** The names and terms on the screen read at key-down go with the recording after the dictionary's
   * words, none of them twice; the cleanup gets the dictionary alone (it reads the screen itself). */
  /** The recording goes up as FLAC, losslessly and peak-normalized (the capture's −6 dBFS tone
   * raised to −3 dBFS): the backend hears exactly what the recorder made of it. */
  test("uploads the recording as FLAC", async () => {
    transcription.enqueue(200, cleanedReply);
    const { controller, pastes } = makeController({ capture: new CountingCapture(true) });

    await holdAndRelease(controller);

    expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
    const recorder = new AudioRecorder();
    recorder.append(tone(0.1));
    const body = transcription.body(0);
    expect(body.format).toBe("flac");
    const uploaded = decodeFLAC(new Uint8Array(Buffer.from(String(body.audio), "base64"))).pcm;
    expect(uploaded).toEqual(recorder.finish().pcm);
    const view = new DataView(uploaded.buffer, uploaded.byteOffset, uploaded.byteLength);
    const peak = Math.max(...Array.from({ length: uploaded.length / 2 }, (_, index) => Math.abs(view.getInt16(index * 2, true))));
    expect(peak).toBe(Math.round(0x7fff * 10 ** (config.normalizedPeakDecibels / 20)));
  });

  test("microphone starts before optional screen context and does not wait for it", async () => {
    const capture = new CountingCapture();
    const { controller } = makeController({ capture });
    const context = deferred<ScreenRead | null>();
    let startsWhenRead = -1;
    controller.captureContext = () => { startsWhenRead = capture.starts; return context.promise; };
    controller.handle("start");
    expect(startsWhenRead).toBe(1);
    expect(await eventually(() => controller.phase.kind === "listening")).toBe(true);
    controller.handle("cancel");
    context.resolve(null);
  });

  /** The screen read is asked with the apps excluded at key-down; when the app in front is one of
   * them the read is null, and the dictation goes through with no screen context and no terms. */
  test("a dictation in an excluded app is pasted with no screen context and no screen terms", async () => {
    prefs.value = { ...defaultSettings(), dictionary: { typed: ["Xyvora"], learned: [] }, excludedApps: ["org.example.vault"], excludedSites: ["example.com"] };
    transcription.enqueue(200, cleanedReply);
    const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
    const asked: ScreenExclusions[] = [];
    const inFront = "org.example.vault";
    controller.captureContext = async (exclusions) => {
      asked.push(exclusions);
      return exclusions.apps.includes(inFront) ? null : blankScreen({ appName: "Example Vault", windowTitle: "Brevalle Labs", renderedText: "Kaelthorne Drake" });
    };

    await holdAndRelease(controller);

    expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
    expect(asked).toEqual([{ apps: ["org.example.vault"], sites: ["example.com"] }]);
    expect(pastes).toEqual([cleaned]);
    expect(transcription.body(0).vocabulary).toEqual(["Xyvora"]);
    expect(JSON.stringify(transcription.body(0))).not.toMatch(/Example Vault|Brevalle|Kaelthorne/);
  });

  /** A screen the helper hides for privacy is, to a dictation, no screen: its cleanup gets none,
   * and nothing is said of it (the note is for agent mode's tools). */
  test("a dictation with the screen hidden for privacy is pasted with no screen context", async () => {
    prefs.value = { ...defaultSettings(), dictionary: { typed: ["Xyvora"], learned: [] } };
    transcription.enqueue(200, cleanedReply);
    const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
    controller.captureContext = async () => ({ hidden: true });

    await holdAndRelease(controller);

    expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
    expect(pastes).toEqual([cleaned]);
    expect(transcription.body(0).vocabulary).toEqual(["Xyvora"]);
    expect(cleanupVars(0)).toEqual({ app_name: "", web_host: "", terminal_program: "", window_title: "", screen_text: "", dictionary: "Xyvora" });
  });

  /** Every upload is filtered (ADR-DESK-008, amended 2026-12-14): a value cued on the screen goes as a
   * placeholder in the cleanup and the request is flagged; a cleaned text holding a placeholder is no
   * cleanup, so the transcript is pasted as heard and the dictation does not fail. */
  test.each([
    { cleanedHolds: false, expected: cleaned },
    { cleanedHolds: true, expected: transcript },
  ])("a dictation with a secret on screen sends it as a placeholder (cleaned text holds one: $cleanedHolds)", async ({ cleanedHolds, expected }) => {
    prefs.value = { ...defaultSettings(), dictionary: { typed: ["482193", "Xyvora"], learned: [] } };
    let placeholder = "";
    transcription.gate = () => {
      placeholder = /\[CODE_[^\]\s]+\]/.exec(String(cleanupVars(0)?.screen_text))?.[0] ?? "";
      transcription.enqueue(200, { text: transcript, cleaned_text: cleanedHolds ? `${cleaned} ${placeholder}` : cleaned });
      return Promise.resolve();
    };
    const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
    controller.captureContext = async () => blankScreen({ appName: "Example Chat", windowTitle: "Code 482193", renderedText: "Your verification code is 482193.\n» Reply: ‸" });

    await holdAndRelease(controller);

    expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
    expect(pastes).toEqual([expected]);
    expect(transcription.requests[0]?.body).not.toContain("482193");
    expect(placeholder).not.toBe("");
    expect(cleanupVars(0)?.window_title).toBe(`Code ${placeholder}`);
    expect(cleanupVars(0)?.dictionary).toBe("Xyvora");
    expect(transcription.body(0).redacted_placeholders).toBe(true);
  });

  /** A random-looking id the helper's redactors leave on screen (no cue word, shorter than their key
   * rule) goes in the cleanup as an ID placeholder, never as written, and the request is flagged. */
  test("a dictation with a random-looking id on screen sends it as an ID placeholder", async () => {
    const id = "q7Zx9Lm2Pw8Rt4Kv";
    transcription.enqueue(200, cleanedReply);
    const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
    controller.captureContext = async () => blankScreen({ appName: "Example Chat", renderedText: `Order ref ${id} is ready.\n» Reply: ‸` });

    await holdAndRelease(controller);

    expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
    expect(pastes).toEqual([cleaned]);
    expect(leaks(id, [String(transcription.requests[0]?.body)])).toBe(false);
    expect(String(cleanupVars(0)?.screen_text)).toContain(`Order ref ${placeholderOf("ID", String(cleanupVars(0)?.screen_text))} is ready.`);
    expect(placeholderOf("ID", String(cleanupVars(0)?.screen_text))).not.toBe("");
    expect(transcription.body(0).redacted_placeholders).toBe(true);
  });

  /** A filter failure fails the upload like any failed upload: nothing is sent. */
  test("a dictation whose upload cannot be filtered sends nothing and fails", async () => {
    const original = PrivacyExchange.prototype.filtered;
    PrivacyExchange.prototype.filtered = () => {
      throw new PrivacyFilterError("contextBound");
    };
    try {
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      controller.captureContext = async () => blankScreen({ appName: "Example Chat", renderedText: "» ‸" });
      await holdAndRelease(controller);
      expect(await eventually(() => controller.phase.kind === "failed")).toBe(true);
      // The plain failed line, never the filter's code.
      expect(controller.phase).toEqual(failed("Dictation failed. Please try again."));
      expect(transcription.requests).toHaveLength(0);
      expect(pastes).toEqual([]);
    } finally {
      PrivacyExchange.prototype.filtered = original;
    }
  });

  /** No privacy key (the credential store refused it, at the hold's first read or a later one): the request ends
   * with the plain failed line, never the filter's code, nothing more is sent and nothing is pasted. */
  test.each([
    ["a dictation's upload", "dictation", 1],
    ["an agent request's chat, after its upload", "agent", 2],
  ] as const)("no privacy key at %s fails with the plain line and sends nothing more", async (_path, mode, failingRead) => {
    let reads = 0;
    const privacyKeys = {
      key: () => {
        reads += 1;
        if (reads >= failingRead) throw new PrivacyFilterError("noKey");
        return testPrivacyKey;
      },
    };
    if (mode === "agent") transcription.enqueue(200, { text: request });
    const log = errorLog();
    try {
      const { controller, pastes } = makeController({ capture: new CountingCapture(true), privacyKeys });
      controller.captureContext = () => Promise.resolve(selectionScreen(""));
      await holdAndRelease(controller, mode);
      expect(await eventually(() => settled(controller))).toBe(true);
      expect(controller.phase).toEqual(failed("Dictation failed. Please try again."));
      expect(reads).toBe(failingRead);
      expect(transcription.requests).toHaveLength(failingRead - 1);
      expect(completions.requests).toHaveLength(0);
      expect(pastes).toEqual([]);
      expect(log.errors.filter((line) => line.startsWith("DictationController: no privacy key (noKey)"))).toHaveLength(1);
    } finally {
      log.stop();
    }
  });

  test("sends the screen's names and terms after the dictionary", async () => {
    prefs.value = { ...defaultSettings(), dictionary: { typed: ["Xyvora"], learned: [] } };
    transcription.enqueue(200, cleanedReply);
    const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
    controller.captureContext = async () =>
      blankScreen({ appName: "Example Mail", windowTitle: "Launch with Brevalle Labs", renderedText: "From: Kaelthorne Drake\nAsk Xyvora and Brevalle Labs about TabMail." });

    await holdAndRelease(controller);

    expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
    expect(transcription.body(0).vocabulary).toEqual(["Xyvora", "Brevalle", "Labs", "Kaelthorne", "Drake", "TabMail"]);
    expect(cleanupVars(0)?.dictionary).toBe("Xyvora");
  });

  /** #333: a chat's author line starts with the author's full name; each of its words goes, the first
   * name included, since the word list doesn't see them (ADR-DESK-038, amended 2026-11-05). It is
   * asked once, about every word of the screen. */
  test("sends a name that starts a line, asking once how often the words are seen", async () => {
    transcription.enqueue(200, cleanedReply);
    const asked: string[][] = [];
    const { controller, pastes } = makeController({
      capture: new CountingCapture(true),
      wordFrequencies: async (words) => {
        asked.push([...words]);
        return seenIn(words);
      },
    });
    controller.captureContext = async () => blankScreen({ appName: "Example Chat", windowTitle: "Launch", renderedText: "Xyvora Brevalle  [Today at 4:12 PM]\nwe ship it, Xyvora" });

    await holdAndRelease(controller);

    expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
    expect(transcription.body(0).vocabulary).toEqual(["Xyvora", "Brevalle"]);
    expect(asked).toEqual([["Launch", "Xyvora", "Brevalle", "Today", "at", "PM", "we", "ship", "it"]]);
  });

  /** A word the lists give no answer for (in a script none is written in) is never a term, and a
   * screen with no word to judge is asked about too, with none. */
  test.each<[string, string, string[][], string[] | undefined]>([
    ["a word in a script no list is written in", "ask สวัสดีครับ and Brevalle", [["ask", "สวัสดีครับ", "and", "Brevalle"]], ["Brevalle"]],
    // An empty vocabulary is left out of the request.
    ["no word to judge", "2026 Xyvora4 ###", [[]], undefined],
  ])("a screen with %s", async (_, renderedText, expectedAsks, terms) => {
    transcription.enqueue(200, cleanedReply);
    const asked: (readonly string[])[] = [];
    const { controller, pastes } = makeController({
      capture: new CountingCapture(true),
      wordFrequencies: async (words) => {
        asked.push([...words]);
        const seen = seenIn(words);
        return new Map(words.map((word) => [word, /\p{Script=Thai}/u.test(word) ? null : seen.get(word)!]));
      },
    });
    controller.captureContext = async () => blankScreen({ appName: "Example Chat", windowTitle: "", renderedText });

    await holdAndRelease(controller);

    expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
    expect(pastes).toEqual([cleaned]);
    expect(asked).toEqual(expectedAsks);
    expect(transcription.body(0).vocabulary).toEqual(terms);
  });

  /** Every way a dictation reads the screen picks its terms by how often the lists see them: with the
   * cleanup or without, in agent mode, from what the window shows and from the whole window. */
  describe.each<[string, DictationMode, boolean]>([
    ["dictation with the cleanup", "dictation", true],
    ["dictation without the cleanup", "dictation", false],
    ["agent mode", "agent", true],
  ])("%s", (_, mode, smartDictation) => {
    const text = "Xyvora Brevalle said hi 회의는\nThe report: ask Kaelthorne about TabMail";
    test.each<[string, string, string | null]>([
      ["what the window shows", text, null],
      ["the whole window", "notes", text],
    ])("picks screen terms by word frequencies from %s", async (_, shown, whole) => {
      prefs.value = { ...defaultSettings(), smartDictation };
      transcription.enqueue(200, mode === "dictation" && smartDictation ? cleanedReply : { text: request });
      if (mode === "agent") completions.enqueue(200, writes("compose", "Synthetic composed result."));
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      controller.captureContext = async () => blankScreen({ appName: "Example Chat", windowTitle: "notes", renderedText: shown });
      const windows: string[] = [];
      controller.captureWindow = whole === null ? undefined : async () => {
        windows.push(whole);
        return blankScreen({ appName: "Example Chat", windowTitle: "notes", renderedText: whole });
      };

      await holdAndRelease(controller, mode);

      expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
      expect(windows).toEqual(whole === null ? [] : [whole]);
      expect(transcription.body(0).vocabulary).toEqual(["Xyvora", "Brevalle", "회의는", "Kaelthorne", "TabMail"]);
    });
  });

  /** Every read the dictation took text from is scanned for values to hide (ADR-DESK-008, amended 2026-12-14), in
   * every mode: a term that is a value cued on the screen, in the whole window or the window title is never sent, nor
   * one the caret marker splits; other terms still go. */
  describe.each<[string, DictationMode, boolean]>([
    ["dictation with the cleanup", "dictation", true],
    ["dictation without the cleanup", "dictation", false],
    ["agent mode", "agent", true],
  ])("%s", (_, mode, smartDictation) => {
    test.each<[string, { title: string; shown: string; whole: string | null }]>([
      ["cued on the screen", { title: "notes", shown: "Password: KxmQpLzwRtYv\nask Xyvora", whole: null }],
      ["cued only in the whole window", { title: "notes", shown: "KxmQpLzwRtYv\nask Xyvora", whole: "Password: KxmQpLzwRtYv" }],
      ["cued only in the window title", { title: "Password: KxmQpLzwRtYv", shown: "ask Xyvora", whole: null }],
      ["split by the caret on the focused line", { title: "notes", shown: "ask Xyvora\n» Password: Kxm‸QpLzwRtYv", whole: null }],
    ])("sends no term that is a value %s", async (_, { title, shown, whole }) => {
      prefs.value = { ...defaultSettings(), smartDictation };
      transcription.enqueue(200, mode === "dictation" && smartDictation ? cleanedReply : { text: request });
      if (mode === "agent") completions.enqueue(200, writes("compose", "Synthetic composed result."));
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      controller.captureContext = async () => blankScreen({ appName: "Example Chat", windowTitle: title, renderedText: shown });
      controller.captureWindow = whole === null ? undefined : async () => blankScreen({ appName: "Example Chat", windowTitle: title, renderedText: whole });

      await holdAndRelease(controller, mode);

      expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
      const vocabulary = transcription.body(0).vocabulary as string[];
      expect(vocabulary).toContain("Xyvora");
      expect(vocabulary.filter((term) => /Kxm|QpLz/.test(term))).toEqual([]);
      expect(transcription.requests[0]?.body).not.toContain("QpLzwRtYv");
      // The agent's message too: the screen it sends holds the password bare where its cue is elsewhere.
      expect(completions.requests).toHaveLength(mode === "agent" ? 1 : 0);
      for (const sent of completions.requests) expect(sent.body).not.toContain("QpLzwRtYv");
    });
  });

  /** A terminal is scanned whole, its caret its cursor (usually at the bottom of a long viewport): a cued password beside the
   * cursor is never a term, in every mode; a term far above it, which is no value, still goes (control). */
  describe.each<[string, DictationMode, boolean]>([
    ["dictation with the cleanup", "dictation", true],
    ["dictation without the cleanup", "dictation", false],
    ["agent mode", "agent", true],
  ])("%s in a terminal", (_, mode, smartDictation) => {
    test("sends no term that is a value cued beside the cursor", async () => {
      prefs.value = { ...defaultSettings(), smartDictation };
      transcription.enqueue(200, mode === "dictation" && smartDictation ? cleanedReply : { text: request });
      if (mode === "agent") completions.enqueue(200, writes("compose", "Synthetic composed result."));
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      const rendered = `ask Quillon ${"word ".repeat(2 * config.cleanupContextBefore)}\nPassword: KxmQpLzwRtYv\n$ `;
      const run = { id: 1, text: rendered, connected: false, complete: true, renderedOffset: 0 };
      controller.captureContext = async () => blankScreen({
        appName: "Example Terminal",
        windowTitle: "shell",
        renderedText: rendered,
        terminalViewport: {
          renderedText: rendered,
          complete: true,
          caret: { status: "exact", surface: 1, run: 1, offset: rendered.length, renderedOffset: rendered.length },
          selectedText: "",
          selectionComplete: true,
          surfaces: [{ id: 1, frame: [0, 0, 100, 20], runs: [run], selection: { complete: true, ranges: [] } }],
        },
      } as Partial<ScreenContext>);

      await holdAndRelease(controller, mode);

      expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
      const vocabulary = transcription.body(0).vocabulary as string[];
      expect(vocabulary).toContain("Quillon");
      expect(vocabulary.filter((term) => /Kxm|QpLz/.test(term))).toEqual([]);
      for (const sent of [...transcription.requests, ...completions.requests]) expect(sent.body).not.toContain("QpLzwRtYv");
    });
  });

  /** Each dictation filters with a context of its own, and a value's id is keyed to the account, not drawn per context:
   * the next dictation hides the same value under the same id, the account key's id for it. */
  test("the next dictation hides the same value under the same keyed id", async () => {
    prefs.value = { ...defaultSettings(), smartDictation: true };
    transcription.enqueue(200, cleanedReply);
    transcription.enqueue(200, cleanedReply);
    const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
    controller.captureContext = async () => blankScreen({ appName: "Example Notes", windowTitle: "notes", renderedText: "» Your verification code is 482193. ‸" });

    await holdAndRelease(controller);
    expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
    await holdAndRelease(controller);
    expect(await eventually(() => pastes.length === 2 && settled(controller))).toBe(true);

    const placeholderOf = (index: number) => {
      const found = String((transcription.body(index).cleanup as Record<string, unknown> | undefined)?.screen_text).match(/\[CODE_[^\]\s]+\]/g) ?? [];
      expect(found).toHaveLength(1);
      return found[0];
    };
    expect(placeholderOf(1)).toBe(placeholderOf(0));
    expect(placeholderOf(0)).toBe(`[CODE_${keyedId(testPrivacyKey, "CODE", "482193", bundledEngine().config.id)}]`);
  });

  /** A value right beside an edge where the helper's own limits cut a read may have lost its cue to the cut, so the
   * filter cannot know it: the screen's terms are never taken from the text near such an edge, in what the window shows
   * or in the whole window (ADR-DESK-008). The same read without the cut gives the term (the control). */
  test.each<[string, boolean, boolean]>([
    ["what the window shows, cut", false, true],
    ["what the window shows, not cut", false, false],
    ["the whole window, cut", true, true],
    ["the whole window, not cut", true, false],
  ])("a screen term near a cut edge of %s is not sent", async (_, inWhole, cut) => {
    const value = "KxmQpLzwRtYvBn";
    const read = `${value} ${"w".repeat(cutEdgeReach(bundledEngine()))}\nask Xyvora`;
    const cuts: ScreenCut[] = cut ? [{ at: 0, side: "start", kind: "window" }] : [];
    prefs.value = { ...defaultSettings(), smartDictation: true };
    transcription.enqueue(200, cleanedReply);
    const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
    controller.captureContext = async () => blankScreen({ appName: "Example Chat", windowTitle: "notes", renderedText: inWhole ? "notes" : read, cuts: inWhole ? [] : cuts });
    controller.captureWindow = inWhole ? async () => blankScreen({ appName: "Example Chat", windowTitle: "notes", renderedText: read, cuts }) : undefined;

    await holdAndRelease(controller, "dictation");

    expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
    const vocabulary = transcription.body(0).vocabulary as string[];
    expect(vocabulary).toContain("Xyvora");
    if (cut) expect(vocabulary).not.toContain(value);
    else expect(vocabulary).toContain(value);
  });

  /** Agent mode is sent the screen without the text near where the helper cut the read short, its caret marker kept: a
   * value there may have lost its cue to the cut (ADR-DESK-008). The same read without the cut sends it (the control). */
  test.each<[string, boolean]>([["cut", true], ["not cut", false]])("an agent request's screen leaves out the text near a cut edge (%s)", async (_, cut) => {
    const value = "K7#X".repeat(10).slice(0, 39) + "Q";
    const renderedText = `${value} ${"w".repeat(cutEdgeReach(bundledEngine()))}\nnotes\n» ask ‸`;
    transcription.enqueue(200, { text: request });
    completions.enqueue(200, writes("compose", "Synthetic composed result."));
    const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
    controller.captureContext = async () => blankScreen({ appName: "Example Chat", windowTitle: "notes", renderedText, cuts: cut ? [{ at: 0, side: "start", kind: "window" }] : [] });

    await holdAndRelease(controller, "agent");

    expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
    const sent = completionsVars(0)?.screen_text ?? "";
    expect(sent).toContain("notes\n» ask ‸");
    if (cut) expect(sent).not.toMatch(/[K7#XQ]/);
    else expect(sent).toContain(value);
  });

  /** The screen's terms near a cut never split a word: a password the filter knows that runs across the reach's end
   * gives no term that is part of it; a caret marker on a cut caret line is never inside a term; and cuts given in any
   * order leave out the whole of every reach. A rare word past every reach is still a term. */
  test.each<[string, (reach: number) => { renderedText: string; cuts: ScreenCut[]; secret: string; kept: string }]>([
    ["a known password across the reach's end", (reach) => ({ renderedText: `${"w".repeat(reach - 20)} Password: CorrectHorseBatteryStaple ask Xyvora`, cuts: [{ at: 0, side: "start", kind: "field" }], secret: "CorrectHorseBatteryStaple", kept: "Xyvora" })],
    ["a caret marker past the reach on a cut caret line", (reach) => ({ renderedText: `» ${"a".repeat(reach)} Kubern‸etes Xyvora`, cuts: [{ at: 2, side: "start", kind: "caretSide" }], secret: "‸", kept: "Kubernetes" })],
    ["cuts given out of order", (reach) => ({ renderedText: `ab QwzxkvbnmplkjR ${"w".repeat(reach + 200)} Xyvora`, cuts: [{ at: 100, side: "start", kind: "field" }, { at: 500, side: "end", kind: "field" }], secret: "QwzxkvbnmplkjR", kept: "Xyvora" })],
    ["a known password across the reach's start, before an end cut", (reach) => {
      const head = "ask Xyvora Password: ";
      const renderedText = `${head}CorrectHorseBatteryStaple ${"w".repeat(reach)}`;
      return { renderedText, cuts: [{ at: head.length + 5 + reach, side: "end", kind: "field" }], secret: "CorrectHorseBatteryStaple", kept: "Xyvora" };
    }],
    ["a word just past the reach before an end cut", (reach) => {
      const renderedText = `ask Xyvora ${"w".repeat(reach)}`;
      return { renderedText, cuts: [{ at: renderedText.length, side: "end", kind: "field" }], secret: "‸", kept: "Xyvora" };
    }],
  ])("screen terms near a cut: %s", async (_, shape) => {
    const { renderedText, cuts, secret, kept } = shape(cutEdgeReach(bundledEngine()));
    prefs.value = { ...defaultSettings(), smartDictation: true };
    transcription.enqueue(200, cleanedReply);
    const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
    controller.captureContext = async () => blankScreen({ appName: "Example Chat", windowTitle: "notes", renderedText, cuts });

    await holdAndRelease(controller, "dictation");

    expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
    const vocabulary = transcription.body(0).vocabulary as string[];
    expect(vocabulary).toContain(kept);
    expect(vocabulary.filter((term) => term.includes(secret) || (term.length >= 3 && secret.includes(term)))).toEqual([]);
  });

  /** A huge whole window past the filter's bound still dictates, as one whose read was not done in time: no screen
   * term goes, not even one from the screen that fits, since the window's terms could not be scanned. */
  test("a dictation over a huge window with Smart Dictation off still dictates, with no screen terms", async () => {
    prefs.value = { ...defaultSettings(), smartDictation: false, dictionary: { typed: ["Brevalle"], learned: [] } };
    transcription.enqueue(200, { text: transcript });
    const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
    controller.captureContext = async () => blankScreen({ appName: "Example Chat", windowTitle: "notes", renderedText: "ask Xyvora" });
    controller.captureWindow = async () => blankScreen({ appName: "Example Chat", windowTitle: "notes", renderedText: Array.from({ length: 5000 }, (_, i) => `Your verification code is ${100000 + i}.`).join("\n") });

    await holdAndRelease(controller);

    expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
    expect(pastes).toEqual([transcript]);
    expect(transcription.requests).toHaveLength(1);
    expect(transcription.body(0).vocabulary).toEqual(["Brevalle"]);
  });

  /** Reads the filter refuses at its bound are scanned once, all together; the dictation then sends without them,
   * filtered, with no screen term. */
  test("an upload over the filter's bound scans its reads once and sends without the screen", async () => {
    prefs.value = { ...defaultSettings(), smartDictation: false };
    transcription.enqueue(200, { text: transcript });
    const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
    controller.captureContext = async () => blankScreen({ appName: "Example Chat", windowTitle: "notes", renderedText: "Password: KxmQpLzwRtYv\nask Xyvora" });
    controller.captureWindow = async () => blankScreen({ appName: "Example Chat", windowTitle: "notes", renderedText: "the whole window" });
    const scans: number[] = [];
    const original = PrivacyExchange.prototype.filtered;
    try {
      PrivacyExchange.prototype.filtered = function (this: PrivacyExchange, texts: string[]) {
        scans.push(this.scanOnly.length);
        if (scans.length === 1) throw new PrivacyFilterError("contextBound");
        return original.call(this, texts);
      };
      await holdAndRelease(controller);
      expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
    } finally {
      PrivacyExchange.prototype.filtered = original;
    }
    expect(scans).toEqual([2, 0]);
    expect(pastes).toEqual([transcript]);
    // No dictionary words and no screen terms: the upload carries no vocabulary at all.
    const vocabulary = (transcription.body(0).vocabulary as string[] | undefined) ?? [];
    expect(vocabulary.filter((term) => /Xyvora|Kxm|QpLz/.test(term))).toEqual([]);
  });

  /** A screen holding more values than the filter's bound: the dictation goes as one whose read was not done in time,
   * with no screen context and no screen terms, and still dictates. */
  test("a dictation whose screen passes the filter's bound goes with no screen context and no screen terms", async () => {
    prefs.value = { ...defaultSettings(), dictionary: { typed: ["Brevalle"], learned: [] } };
    transcription.enqueue(200, cleanedReply);
    const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
    const huge = Array.from({ length: 5000 }, (_, i) => `Your verification code is ${100000 + i}.`).join("\n");
    controller.captureContext = async () => blankScreen({ appName: "Example Chat", windowTitle: "notes", renderedText: `Password: KxmQpLzwRtYv\nask Xyvora\n${huge}` });

    await holdAndRelease(controller);

    expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
    expect(transcription.body(0).cleanup).toMatchObject({ app_name: "", window_title: "", screen_text: "", dictionary: "Brevalle" });
    const vocabulary = transcription.body(0).vocabulary as string[];
    expect(vocabulary).toContain("Brevalle");
    expect(vocabulary.filter((term) => /Xyvora|Kxm|QpLz/.test(term))).toEqual([]);
    expect(transcription.requests[0]?.body).not.toContain("QpLzwRtYv");
  });

  /** With no cleanup (Smart Dictation off, or agent mode's transcription), a shown read past the filter's bound still
   * sends no screen term: the dictation goes with the dictionary's words alone. */
  test.each<[string, DictationMode, boolean]>([
    ["dictation without the cleanup", "dictation", false],
    ["agent mode", "agent", true],
  ])("%s over a screen past the filter's bound sends no screen terms", async (_, mode, smartDictation) => {
    prefs.value = { ...defaultSettings(), smartDictation, dictionary: { typed: ["Brevalle"], learned: [] } };
    transcription.enqueue(200, { text: request });
    if (mode === "agent") completions.enqueue(200, writes("compose", "Synthetic composed result."));
    const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
    const huge = Array.from({ length: 5000 }, (_, i) => `Your verification code is ${100000 + i}.`).join("\n");
    controller.captureContext = async () => blankScreen({ appName: "Example Chat", windowTitle: "notes", renderedText: `Password: KxmQpLzwRtYv\nask Xyvora\n${huge}` });

    await holdAndRelease(controller, mode);

    // Agent mode's own message carries the whole screen, which itself passes the bound: that request is refused, as
    // before; its transcription is what this pins.
    expect(await eventually(() => transcription.requests.length === 1 && settled(controller))).toBe(true);
    expect(pastes).toHaveLength(mode === "dictation" ? 1 : 0);
    expect(transcription.body(0).cleanup).toBeUndefined();
    const vocabulary = transcription.body(0).vocabulary as string[];
    expect(vocabulary).toContain("Brevalle");
    expect(vocabulary.filter((term) => /Xyvora|Kxm|QpLz/.test(term))).toEqual([]);
    expect(transcription.requests[0]?.body).not.toContain("QpLzwRtYv");
  });

  /** A whole window past the filter's bound, holding a value cued only there: none of the window's terms goes
   * unscanned, so the dictation goes with no screen and no screen terms, in every mode. */
  test.each<[string, DictationMode, boolean]>([
    ["dictation with the cleanup", "dictation", true],
    ["dictation without the cleanup", "dictation", false],
    ["agent mode", "agent", true],
  ])("%s over a whole window past the filter's bound sends no term of the window", async (_, mode, smartDictation) => {
    prefs.value = { ...defaultSettings(), smartDictation, dictionary: { typed: ["Brevalle"], learned: [] } };
    transcription.enqueue(200, mode === "dictation" && smartDictation ? cleanedReply : { text: request });
    if (mode === "agent") completions.enqueue(200, writes("compose", "Synthetic composed result."));
    const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
    const huge = Array.from({ length: 5000 }, (_, i) => `Your verification code is ${100000 + i}.`).join("\n");
    controller.captureContext = async () => blankScreen({ appName: "Example Chat", windowTitle: "notes", renderedText: "» ask Xyvora ‸" });
    controller.captureWindow = async () => blankScreen({ appName: "Example Chat", windowTitle: "notes", renderedText: `Password: KxmQpLzwRtYv\n${huge}` });

    await holdAndRelease(controller, mode);

    expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
    const vocabulary = transcription.body(0).vocabulary as string[];
    expect(vocabulary).toContain("Brevalle");
    expect(vocabulary.filter((term) => /Xyvora|Kxm|QpLz/.test(term))).toEqual([]);
    for (const sent of [...transcription.requests, ...completions.requests]) expect(sent.body).not.toContain("QpLzwRtYv");
  });

  /** The read the agent's screen was cut from is still scanned whole: a code cued only inside a band, repeated bare
   * past it, is hidden in the repeat too (ADR-DESK-008). */
  test("an agent request's screen hides a value cued only near a cut edge where it repeats", async () => {
    const renderedText = `Your verification code is 482193. ${"w".repeat(cutEdgeReach(bundledEngine()))}\nnotes 482193\n» ask ‸`;
    transcription.enqueue(200, { text: request });
    completions.enqueue(200, writes("compose", "Synthetic composed result."));
    const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
    controller.captureContext = async () => blankScreen({ appName: "Example Chat", windowTitle: "notes", renderedText, cuts: [{ at: 0, side: "start", kind: "window" }] });

    await holdAndRelease(controller, "agent");

    expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
    const sent = completionsVars(0)?.screen_text ?? "";
    expect(sent).toContain("» ask ‸");
    expect(sent).not.toContain("482193");
  });

  /** A band never splits a value the request's filter would hide whole though the shown read does not cue it: one the
   * whole window, the spoken request or the knowledge base (stored with its entry) cues goes in no part across the
   * reach's end (ADR-DESK-008). */
  test.each<[string, "window" | "request" | "kb"]>([["the whole window", "window"], ["the spoken request", "request"], ["the knowledge base", "kb"]])("an agent request's screen leaves out whole a value %s cues across a band's end", async (_, cue) => {
    const inWindow = cue === "window";
    const renderedText = `${"w".repeat(cutEdgeReach(bundledEngine()) - 3)} 482193 tail\nnotes\n» ask ‸`;
    if (cue === "kb") {
      const id = keyedId(testPrivacyKey, "CODE", "482193", bundledEngine().config.id) as string;
      expect(prompts.addKnowledge(`Verification code is [CODE_${id}].`, [{ kind: "CODE", id, value: "482193" }]).outcome).toBe("saved");
    }
    transcription.enqueue(200, { text: cue === "request" ? `${request} Your verification code is 482193.` : request });
    completions.enqueue(200, writes("compose", "Synthetic composed result."));
    const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
    controller.captureContext = async () => blankScreen({ appName: "Example Chat", windowTitle: "notes", renderedText, cuts: [{ at: 0, side: "start", kind: "window" }] });
    controller.captureWindow = async () => blankScreen({ appName: "Example Chat", windowTitle: "notes", renderedText: inWindow ? `Your verification code is 482193.\n${renderedText}` : renderedText });

    await holdAndRelease(controller, "agent");

    expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
    const sent = completionsVars(0)?.screen_text ?? "";
    expect(sent).toContain(" tail\nnotes\n» ask ‸");
    expect(sent).not.toMatch(/482|193/);
  });

  /** Agent mode leaves a whole window past the filter's bound out of its scan, rather than refusing the request, with
   * a cut shown read too: the read the screen was cut from is still scanned, so a code cued only near the cut stays
   * hidden where it repeats. */
  test.each<[string, boolean]>([["no cut", false], ["a cut", true]])("an agent request over a whole window past the filter's bound is still sent (shown read with %s)", async (_, cut) => {
    transcription.enqueue(200, { text: request });
    completions.enqueue(200, writes("compose", "Synthetic composed result."));
    const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
    controller.captureContext = async () => blankScreen({ appName: "Example Chat", windowTitle: "notes", renderedText: `Password: KxmQpLzwRtYv\nPlumbrook\nYour verification code is 482193. ${"w".repeat(cutEdgeReach(bundledEngine()))}\nnotes 482193\nask Xyvora`, cuts: cut ? [{ at: 0, side: "start", kind: "window" }] : [] });
    controller.captureWindow = async () => blankScreen({ appName: "Example Chat", windowTitle: "notes", renderedText: Array.from({ length: 5000 }, (_, i) => `Your verification code is ${100000 + i}.`).join("\n") });

    await holdAndRelease(controller, "agent");

    expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
    expect(completions.requests).toHaveLength(1);
    expect(completions.requests[0]?.body).not.toContain("QpLzwRtYv");
    expect(withoutClock(completions.requests[0]?.body ?? "{}")).not.toContain("482193");
    // The band is still left out, and only the band: an uncued word in it is not sent, the text past it is.
    const sent = completionsVars(0)?.screen_text ?? "";
    expect(sent).toContain("ask Xyvora");
    if (cut) expect(sent).not.toContain("Plumbrook");
    else expect(sent).toContain("Plumbrook");
  });

  /** With the screen not read, the word list is not asked about it: the dictation sends the user's
   * dictionary alone, without waiting on the helper. */
  test("a dictation with screen reading off asks no word frequencies", async () => {
    prefs.value = { ...defaultSettings(), readsScreen: false, dictionary: { typed: ["Zephrin"], learned: [] } };
    transcription.enqueue(200, cleanedReply);
    let asks = 0;
    const { controller, pastes } = makeController({ capture: new CountingCapture(true), wordFrequencies: async () => { asks += 1; return new Map(); } });
    controller.captureContext = async () => blankScreen({ appName: "Example Chat", renderedText: "ask Xyvora4 and Brevalle" });

    await holdAndRelease(controller);

    expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
    expect(pastes).toEqual([cleaned]);
    expect(asks).toBe(0);
    expect(transcription.body(0).vocabulary).toEqual(["Zephrin"]);
  });

  /** The word list's answer is best effort, like the screen read: one that fails, or doesn't come
   * within `wordFrequenciesTimeout`, sends no screen terms; the dictation goes on with the dictionary's. */
  test.each<[string, DictationDependencies["wordFrequencies"]]>([
    ["fails", async () => { throw new Error("helper exited"); }],
    ["doesn't come in time", () => new Promise(() => {})],
  ])("a dictation whose word-frequency answer %s sends no screen terms", async (_, wordFrequencies) => {
    prefs.value = { ...defaultSettings(), dictionary: { typed: ["Zephrin"], learned: [] } };
    transcription.enqueue(200, cleanedReply);
    const { controller, pastes } = makeController({ capture: new CountingCapture(true), wordFrequencies });
    controller.captureContext = async () => blankScreen({ appName: "Example Chat", renderedText: "ask Xyvora Brevalle about TabMail" });

    await holdAndRelease(controller);

    expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
    expect(pastes).toEqual([cleaned]);
    expect(transcription.body(0).vocabulary).toEqual(["Zephrin"]);
  });

  /** #309 (owner, 2026-10-28): the speech model takes only the first 100 terms, so those are the most
   * important (50 typed, 30 from the screen, 20 learned here). With the cleanup the rest of the
   * screen's terms follow, and its own dictionary gets 500 of the user's words, typed first, then the
   * learned used most recently (#310); the dictionary's words past the first 100 go only there.
   * Without the cleanup (Smart Dictation off, or agent mode), only the first 100 go. */
  test.each<[string, DictationMode, boolean]>([
    ["dictation with the cleanup", "dictation", true],
    ["dictation without the cleanup", "dictation", false],
    ["agent mode", "agent", true],
  ])("%s sends the most important terms first", async (_, mode, smartDictation) => {
    const typed = Array.from({ length: 100 }, (_, index) => `Xyvora${index}`);
    const learned = Array.from({ length: 600 }, (_, index) => `Zephrin${index}`);
    const names = Array.from({ length: 80 }, (_, index) => lettered("Brevalle", index));
    prefs.value = { ...defaultSettings(), dictionary: { typed, learned }, smartDictation };
    const written = "Synthetic composed result.";
    transcription.enqueue(200, mode === "dictation" && smartDictation ? cleanedReply : { text: request });
    if (mode === "agent") completions.enqueue(200, writes("compose", written));
    const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
    controller.captureContext = async () => blankScreen({ appName: "Example Mail", renderedText: `ask ${names.join(", ")}` });

    await holdAndRelease(controller, mode);

    expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
    const first = [...typed.slice(0, 50), ...names.slice(0, 30), ...learned.slice(0, 20)];
    const cleans = mode === "dictation" && smartDictation;
    expect(transcription.body(0).vocabulary).toEqual(cleans ? [...first, ...names.slice(30)] : first);
    expect(cleanupVars(0)?.dictionary).toBe(cleans ? [...typed, ...learned.slice(0, config.cleanupDictionaryMaxWords - typed.length)].join("\n") : undefined);
  });

  /** With no dictionary the screen's terms take all the room: the first 100 and 500 more with the
   * cleanup (#310; owner, 2026-10-29), the first 100 without it. */
  test.each<[string, DictationMode, boolean]>([
    ["dictation with the cleanup", "dictation", true],
    ["dictation without the cleanup", "dictation", false],
    ["agent mode", "agent", true],
  ])("%s with no dictionary sends as many screen terms as there is room for", async (_, mode, smartDictation) => {
    const names = Array.from({ length: config.vocabularyModelMaxTerms + config.cleanupScreenMaxTerms + 1 }, (_, index) => lettered("Brevalle", index));
    prefs.value = { ...defaultSettings(), smartDictation };
    transcription.enqueue(200, mode === "dictation" && smartDictation ? cleanedReply : { text: request });
    if (mode === "agent") completions.enqueue(200, writes("compose", "Synthetic composed result."));
    const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
    controller.captureContext = async () => blankScreen({ appName: "Example Mail", renderedText: `ask ${names.join(", ")}` });

    await holdAndRelease(controller, mode);

    expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
    const cleans = mode === "dictation" && smartDictation;
    expect(transcription.body(0).vocabulary).toEqual(names.slice(0, cleans ? config.vocabularyModelMaxTerms + config.cleanupScreenMaxTerms : config.vocabularyModelMaxTerms));
  });

  /** The user's words on screen (the cleanup's 500), however often shown, take none of the screen terms'
   * room (#310): after the first 100, the cleanup still gets 500 more terms from the screen that aren't
   * dictionary words. */
  test("dictionary words on screen take none of the screen terms' room", async () => {
    const learned = Array.from({ length: config.cleanupDictionaryMaxWords }, (_, index) => lettered("Zephrin", index));
    const names = Array.from({ length: config.vocabularyModelMaxTerms + config.cleanupScreenMaxTerms + 1 }, (_, index) => lettered("Brevalle", index));
    prefs.value = { ...defaultSettings(), dictionary: { typed: [], learned } };
    transcription.enqueue(200, cleanedReply);
    const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
    // Each dictionary word shown twice, so it is more frequent on screen than any name.
    controller.captureContext = async () => blankScreen({ appName: "Example Mail", renderedText: `ask ${[...learned, ...learned, ...names].join(", ")}` });

    await holdAndRelease(controller);

    expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
    expect(transcription.body(0).vocabulary).toEqual([...names.slice(0, config.vocabularyScreenShare), ...learned.slice(0, config.vocabularyModelMaxTerms - config.vocabularyScreenShare), ...names.slice(config.vocabularyScreenShare, config.vocabularyScreenShare + config.cleanupScreenMaxTerms)]);
  });

  /** The recording waits at most `contextWait` for the screen read: one not done by then adds no terms. */
  test("a screen read not done yet adds no terms", async () => {
    prefs.value = { ...defaultSettings(), dictionary: { typed: ["Xyvora"], learned: [] } };
    transcription.enqueue(200, cleanedReply);
    const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
    const read = deferred<ScreenContext | null>();
    controller.captureContext = () => read.promise;

    await holdAndRelease(controller);

    expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
    expect(transcription.body(0).vocabulary).toEqual(["Xyvora"]);
    read.resolve(null);
  });

  /** Terms come from what the window shows first; the whole window, read after it (ADR-DESK-016,
   * 2026-10-25), adds its own in the room left, only if it is done by the upload: it is never waited
   * for. Neither repeats a word of the dictionary or of the other. */
  describe("terms from the whole window", () => {
    const shown = blankScreen({ appName: "Example Mail", renderedText: "Ask Kaelthorne Drake" });
    const whole = blankScreen({ appName: "Example Mail", renderedText: "Earlier from Brevalle Labs\nAsk Kaelthorne Drake about Xyvora and Quillon" });

    test("fill the room the window's shown terms leave", async () => {
      prefs.value = { ...defaultSettings(), dictionary: { typed: ["Xyvora"], learned: [] } };
      transcription.enqueue(200, cleanedReply);
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      const captured: Promise<ScreenRead | null>[] = [];
      controller.captureContext = () => {
        const read = Promise.resolve(shown);
        captured.push(read);
        return read;
      };
      const windows: Promise<ScreenRead | null>[] = [];
      controller.captureWindow = (capture) => {
        windows.push(capture);
        return Promise.resolve(whole);
      };

      await holdAndRelease(controller);

      expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
      expect(windows).toEqual(captured);
      expect(transcription.body(0).vocabulary).toEqual(["Xyvora", "Kaelthorne", "Drake", "Brevalle", "Labs", "Quillon"]);
    });

    /** The window's terms are the words the lists were asked about: a window read that lands while
     * the answer is awaited brings no word that answer didn't judge. */
    test("a window read landing while the word-frequency answer is awaited adds no word it didn't judge", async () => {
      transcription.enqueue(200, cleanedReply);
      const reply = deferred<WordFrequencies>();
      let asked: readonly string[] = [];
      const { controller, pastes } = makeController({ capture: new CountingCapture(true), wordFrequencies: (words) => { asked = [...words]; return reply.promise; } });
      controller.captureContext = async () => blankScreen({ appName: "Example Chat", renderedText: "Xyvora Brevalle" });
      const window = deferred<ScreenRead | null>();
      controller.captureWindow = () => window.promise;

      await holdAndRelease(controller);
      expect(await eventually(() => asked.includes("Xyvora"))).toBe(true);
      window.resolve(blankScreen({ appName: "Example Chat", renderedText: "Today met Dravennas" }));
      await sleep(10);
      reply.resolve(seenIn(asked));

      expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
      expect(pastes).toEqual([cleaned]);
      expect(transcription.body(0).vocabulary).toEqual(["Xyvora", "Brevalle"]);
    });

    test("only as many as there is room for in the first 100, the rest for the cleanup", async () => {
      const dictionary = Array.from({ length: config.vocabularyModelMaxTerms - 3 }, (_, index) => `Zephrin${index}`);
      prefs.value = { ...defaultSettings(), dictionary: { typed: dictionary, learned: [] } };
      transcription.enqueue(200, cleanedReply);
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      controller.captureContext = async () => shown;
      controller.captureWindow = async () => whole;

      await holdAndRelease(controller);

      expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
      // The first 100: the dictionary, the shown terms, one from the whole window; the cleanup gets the rest.
      expect(transcription.body(0).vocabulary).toEqual([...dictionary, "Kaelthorne", "Drake", "Brevalle", "Labs", "Xyvora", "Quillon"]);
    });

    test.each<[string, Promise<ScreenRead | null>]>([
      ["not done", new Promise<ScreenRead | null>(() => {})],
      ["hidden", Promise.resolve({ hidden: true })],
      ["not read", Promise.resolve(null)],
    ])("none from a whole window %s", async (_, window) => {
      prefs.value = { ...defaultSettings(), dictionary: { typed: ["Xyvora"], learned: [] } };
      transcription.enqueue(200, cleanedReply);
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      controller.captureContext = async () => shown;
      controller.captureWindow = () => window;

      await holdAndRelease(controller);

      expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
      expect(transcription.body(0).vocabulary).toEqual(["Xyvora", "Kaelthorne", "Drake"]);
    });

    /** An earlier dictation's whole window answering once a newer one has started and read its own
     * gives the newer one none of its terms: only the newer whole window's are sent. */
    test("an earlier dictation's whole window answering late gives a newer one none of its terms", async () => {
      prefs.value = { ...defaultSettings(), dictionary: { typed: ["Xyvora"], learned: [] } };
      transcription.enqueue(200, cleanedReply);
      transcription.enqueue(200, cleanedReply);
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      const earlier = deferred<ScreenRead | null>();
      controller.captureContext = async () => shown;
      controller.captureWindow = () => earlier.promise;
      await holdAndRelease(controller);
      expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);

      const newer = deferred<ScreenRead | null>();
      controller.captureContext = async () => blankScreen({ appName: "Example Notes", renderedText: "Meet Ondrava Quist" });
      controller.captureWindow = () => newer.promise;
      controller.handle("start");
      expect(await eventually(() => controller.phase.kind === "listening")).toBe(true);
      newer.resolve(blankScreen({ appName: "Example Notes", renderedText: "Meet Ondrava Quist\nThanks from Talvenor Group" }));
      await sleep(10);
      earlier.resolve(whole);
      await sleep(10);
      controller.handle("finish");

      expect(await eventually(() => pastes.length === 2 && settled(controller))).toBe(true);
      expect(transcription.body(1).vocabulary).toEqual(["Xyvora", "Ondrava", "Quist", "Talvenor", "Group"]);
    });
  });

  /** With screen reading off (or no settings file to read the user's exclusions from), nothing on
   * screen is read: neither the field nor the window, in dictation or agent mode. */
  test.each(["dictation", "agent"] as const)("with screen reading off the screen is never read (%s)", async (mode) => {
    prefs.value = { ...defaultSettings(), readsScreen: false };
    transcription.enqueue(200, mode === "agent" ? { text: "what is this" } : cleanedReply);
    if (mode === "agent") completions.enqueue(200, Fixtures.completionsStream(JSON.stringify({ assistant: "It's a note." })));
    const { controller } = makeController({ capture: new CountingCapture(true) });
    let reads = 0;
    controller.captureContext = async () => {
      reads += 1;
      return blankScreen({ appName: "Example Mail" });
    };
    controller.captureWindow = async () => {
      reads += 1;
      return blankScreen({ appName: "Example Mail" });
    };

    await holdAndRelease(controller, mode);

    expect(await eventually(() => settled(controller))).toBe(true);
    expect(reads).toBe(0);
  });

  /** While the settings file can't be read its AI features are off (owner, 2026-10-27): whether the user
   * consented, and what they excluded, are unknown. A hold, in dictation or agent mode, is refused
   * with the line that says so: the microphone never starts, nothing is read (the screen, the window,
   * the field pasted into), nothing is sent and nothing is pasted, consent stored or not. */
  // Consent as this session holds it, and as the file left unread holds it (not given): the app is
  // off either way, and says so before anything else.
  test.each([
    ["dictation", true],
    ["agent", true],
    ["dictation", false],
    ["agent", false],
  ] as const)("with the settings file unreadable a %s hold (consent %s) does nothing but say AI features are off", async (mode, hasConsented) => {
    const store = new (class extends MemoryStore {
      readonly problem = { kind: "damaged" as const, path: "/example/settings.json", code: "invalid" };
    })();
    const app = new AppSettings(store, () => true);
    app.readsScreen = true;
    app.learnsWords = true;
    // The server isn't what is checked: it is the test's.
    prefs.value = { ...app.dictation(null), hasConsented, backendURL: defaultSettings().backendURL };
    transcription.enqueue(200, cleanedReply);
    completions.enqueue(200, writes("compose", "Written."));
    const capture = new CountingCapture(true);
    const watches: number[] = [];
    const { controller, pastes } = makeController({ capture, corrections: { watch: (target) => watches.push(target), stop: () => {} } });
    let reads = 0;
    controller.captureContext = async () => {
      reads += 1;
      return blankScreen({ appName: "Example Mail" });
    };
    controller.captureWindow = async () => {
      reads += 1;
      return blankScreen({ appName: "Example Mail" });
    };

    controller.handle(mode === "agent" ? "startAgent" : "start");
    controller.handle("finish");
    await sleep(100);

    expect(controller.phase).toEqual(failed(`${aiOffLine}.`));
    expect(capture.starts).toBe(0);
    expect(reads).toBe(0);
    expect(transcription.requests).toHaveLength(0);
    expect(completions.requests).toHaveLength(0);
    expect(pastes).toEqual([]);
    expect(watches).toEqual([]);
    expect(warmUps.requests).toHaveLength(0);
    expect(memory.prepared).toBe(0);
  });

  /** Opt Out of AI (owner, 2026-10-28): a hold, in dictation or agent mode, is refused with the line
   * that says how to turn AI back on, before anything else: the microphone never starts, nothing is
   * read, sent, warmed up, remembered or pasted. */
  test.each(["dictation", "agent"] as const)("with Opt Out of AI on a %s hold does nothing but say AI features are off", async (mode) => {
    const app = new AppSettings(new MemoryStore(), () => true);
    app.hasConsented = true;
    app.readsScreen = true;
    app.learnsWords = true;
    app.setOptsOutOfAI(true);
    prefs.value = { ...app.dictation(null), backendURL: defaultSettings().backendURL };
    transcription.enqueue(200, cleanedReply);
    completions.enqueue(200, writes("compose", "Written."));
    const capture = new CountingCapture(true);
    const watches: number[] = [];
    const { controller, pastes } = makeController({ capture, corrections: { watch: (target) => watches.push(target), stop: () => {} } });
    let reads = 0;
    controller.captureContext = async () => {
      reads += 1;
      return blankScreen({ appName: "Example Mail" });
    };
    controller.captureWindow = async () => {
      reads += 1;
      return blankScreen({ appName: "Example Mail" });
    };

    controller.handle(mode === "agent" ? "startAgent" : "start");
    controller.handle("finish");
    await sleep(100);

    expect(controller.phase).toEqual(failed(`${optedOutOfAILine}.`));
    expect([capture.starts, reads, transcription.requests.length, completions.requests.length, warmUps.requests.length, memory.prepared]).toEqual([0, 0, 0, 0, 0, 0]);
    expect(pastes).toEqual([]);
    expect(watches).toEqual([]);
  });

  /** Opt Out of AI applies at every AI request (ADR-DESK-010, amended 2026-11-18): switched on while
   * an agent request's tool round is on its way, that round is not recalled, its tool runs, and the
   * next round never goes out: the request ends as a hold refused at its start does, saying AI
   * features are off, nothing pasted or remembered, a text the round wrote beside its tool and held
   * for the loop's end included. Switched off again, the next request sends. */
  test.each([{ holds: false }, { holds: true }])("Opt Out of AI switched on while an agent round is on its way sends no round after it, and switched off the next request sends (a text held: $holds)", async ({ holds }) => {
    const { settings, live } = switchableAI();
    prefs = live;
    const gate = countingGate(settings);
    const log = errorLog();
    try {
      transcription.enqueue(200, { text: request });
      const search = { id: "search", name: "memory_search", arguments: JSON.stringify({ query: "launch budget" }) };
      completions.enqueue(200, Fixtures.toolCalls(holds ? [search, { id: "write", name: "compose", arguments: JSON.stringify({ text: "Held." }) }] : [search]));
      completions.enqueue(200, writes("compose", "Written."));
      const roundAnswered = deferred<void>();
      completions.gate = () => roundAnswered.promise;
      const { controller, pastes } = makeController({ capture: new CountingCapture(true), aiSettings: gate });
      controller.captureContext = () => Promise.resolve(selectionScreen(""));
      await holdAndRelease(controller, "agent");
      expect(await eventually(() => completions.requests.length === 1)).toBe(true);

      expect(settings.setOptsOutOfAI(true)).toBe(true);
      roundAnswered.resolve();
      expect(await eventually(() => settled(controller))).toBe(true);
      await sleep(50);
      expect(controller.phase).toEqual(failed(`${optedOutOfAILine}.`));
      expect([completions.requests.length, transcription.requests.length, warmUps.requests.length]).toEqual([1, 1, 1]);
      // The warm-up, the transcription and the round went out; the round after the tool's was refused
      // by the transport as it went out, and is not reported as a failure.
      expect(gate.answers).toEqual([null, null, null, optedOutOfAILine]);
      expect(memory.searches.map((search) => search.query)).toEqual(["launch budget"]);
      expect(log.errors).toEqual([]);
      expect(pastes).toEqual([]);
      expect(memory.rows).toEqual([]);

      expect(settings.setOptsOutOfAI(false)).toBe(true);
      completions.gate = undefined;
      transcription.enqueue(200, { text: request });
      await holdAndRelease(controller, "agent");
      expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
      expect(pastes).toEqual(["Written."]);
      expect([completions.requests.length, transcription.requests.length]).toEqual([2, 2]);
    } finally {
      log.stop();
    }
  });

  /** The same while the transcription is on its way: it is not recalled, and agent mode's first round
   * is refused as it goes out. */
  test("Opt Out of AI switched on while an agent request's transcription is on its way sends no round", async () => {
    const { settings, live } = switchableAI();
    prefs = live;
    const gate = countingGate(settings);
    const log = errorLog();
    try {
      transcription.enqueue(200, { text: request });
      completions.enqueue(200, writes("compose", "Written."));
      const heard = deferred<void>();
      transcription.gate = () => heard.promise;
      const { controller, pastes } = makeController({ capture: new CountingCapture(true), aiSettings: gate });
      controller.captureContext = () => Promise.resolve(selectionScreen(""));
      await holdAndRelease(controller, "agent");
      expect(await eventually(() => transcription.requests.length === 1)).toBe(true);

      expect(settings.setOptsOutOfAI(true)).toBe(true);
      const asked = gate.answers.length;
      heard.resolve();
      expect(await eventually(() => settled(controller))).toBe(true);
      await sleep(50);
      expect(controller.phase).toEqual(failed(`${optedOutOfAILine}.`));
      expect([completions.requests.length, pastes.length]).toEqual([0, 0]);
      expect(gate.answers.slice(asked)).toEqual([optedOutOfAILine]);
      expect(log.errors).toEqual([]);
    } finally {
      log.stop();
    }
  });

  /** Beside the refusals above: a real failure of an agent request is reported as one. */
  test("an agent request the server refuses is reported as a failure", async () => {
    const log = errorLog();
    try {
      transcription.enqueue(200, { text: request });
      completions.enqueue(400, { error: "bad_request" });
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      controller.captureContext = () => Promise.resolve(selectionScreen(""));
      await holdAndRelease(controller, "agent");
      expect(await eventually(() => settled(controller))).toBe(true);
      expect(controller.phase.kind).toBe("failed");
      expect(pastes).toEqual([]);
      expect(log.errors.some((line) => line.startsWith("DictationController: agent failed: "))).toBe(true);
    } finally {
      log.stop();
    }
  });

  /** A hold under way when Opt Out of AI is switched on sends no warm-up: refused like any AI request,
   * and the hold ends there as a hold refused at its start does. Its release sends nothing. */
  test("Opt Out of AI switched on before a hold's warm-up goes out refuses it and ends the hold", async () => {
    const { settings, live } = switchableAI();
    prefs = live;
    const gate = countingGate(settings);
    const capture = new CountingCapture(true);
    const log = errorLog();
    try {
      const { controller, pastes } = makeController({ capture, aiSettings: gate });
      // The account is asked for its token before the warm-up goes: switched on meanwhile.
      controller.handle("start");
      expect(settings.setOptsOutOfAI(true)).toBe(true);
      expect(await eventually(() => settled(controller))).toBe(true);
      expect(controller.phase).toEqual(failed(`${optedOutOfAILine}.`));
      expect(gate.answers).toEqual([optedOutOfAILine]);
      expect(warmUps.requests).toHaveLength(0);
      expect(capture.events.at(-1)).toBe("stop");

      controller.handle("finish");
      await sleep(50);
      expect(controller.phase).toEqual(failed(`${optedOutOfAILine}.`));
      expect([transcription.requests.length, completions.requests.length, pastes.length]).toEqual([0, 0, 0]);
      expect(gate.answers).toEqual([optedOutOfAILine]);
      expect(log.errors).toEqual([]);
    } finally {
      log.stop();
    }
  });

  /** The same once the hold is under way (its warm-up behind a slow sign-in): still recording, with no
   * part of it sent yet, the hold ends there, as one refused at its start, without being released. */
  test("Opt Out of AI switched on while a hold listens refuses its late warm-up and ends the hold", async () => {
    const { settings, live } = switchableAI();
    prefs = live;
    const gate = countingGate(settings);
    const capture = new CountingCapture(true);
    const log = errorLog();
    try {
      const signedInLate = slowSignIn();
      const { controller, pastes } = makeController({ account: signedInLate.account, capture, aiSettings: gate });
      const phases: Phase["kind"][] = [];
      controller.onPhaseChange = (phase) => phases.push(phase.kind);
      controller.handle("start");
      expect(await eventually(() => controller.phase.kind === "listening" && auth.requests.length === 1)).toBe(true);
      expect(settings.setOptsOutOfAI(true)).toBe(true);
      signedInLate.resolve();

      // Not released: the refused warm-up ends the hold, which was never transcribed.
      expect(await eventually(() => settled(controller))).toBe(true);
      expect(controller.phase).toEqual(failed(`${optedOutOfAILine}.`));
      expect(phases).not.toContain("transcribing");
      expect(gate.answers).toEqual([optedOutOfAILine]);
      expect(warmUps.requests).toHaveLength(0);
      expect(capture.events.at(-1)).toBe("stop");

      controller.handle("finish");
      await sleep(50);
      expect(controller.phase).toEqual(failed(`${optedOutOfAILine}.`));
      expect([transcription.requests.length, completions.requests.length, pastes.length]).toEqual([0, 0, 0]);
      expect(log.errors).toEqual([]);
    } finally {
      log.stop();
    }
  });

  /** A warm-up goes out only while its hold records: one still waiting for the sign-in when its hold
   * ends is not sent, and a newer hold, waiting for the same sign-in, sends its own and is left alone. */
  test("a warm-up still waiting for the sign-in when its hold ends is not sent, and a newer hold sends its own", async () => {
    const { settings, live } = switchableAI();
    prefs = live;
    const gate = countingGate(settings);
    const capture = new CountingCapture(true);
    const log = errorLog();
    try {
      const signedInLate = slowSignIn();
      const { controller } = makeController({ account: signedInLate.account, capture, aiSettings: gate });
      controller.handle("start");
      expect(await eventually(() => controller.phase.kind === "listening" && auth.requests.length === 1)).toBe(true);
      controller.handle("cancel");
      expect(controller.phase).toEqual(idle);

      controller.handle("start");
      expect(await eventually(() => controller.phase.kind === "listening")).toBe(true);
      const starts = capture.starts;
      signedInLate.resolve();

      // The newer hold's warm-up went out; the earlier hold's did not.
      expect(await eventually(() => warmUps.requests.length === 1)).toBe(true);
      await sleep(50);
      expect(warmUps.requests).toHaveLength(1);
      expect(gate.answers).toEqual([null]);
      expect(auth.requests).toHaveLength(1);
      expect(controller.phase).toEqual({ kind: "listening" });
      expect(capture.starts).toBe(starts);
      expect(log.errors).toEqual([]);
      controller.handle("cancel");
    } finally {
      log.stop();
    }
  });

  /** Nor once its hold is released: a warm-up still waiting for the sign-in at the release is not sent,
   * as the hold's transcription is on its way. So a warm-up is never refused after its hold's release. */
  test("a warm-up still waiting for the sign-in at the release is not sent", async () => {
    const { settings, live } = switchableAI();
    prefs = live;
    const gate = countingGate(settings);
    const log = errorLog();
    try {
      const signedInLate = slowSignIn();
      transcription.enqueue(200, cleanedReply);
      const { controller, pastes } = makeController({ account: signedInLate.account, capture: new CountingCapture(true), aiSettings: gate });
      await holdAndRelease(controller);
      expect(auth.requests).toHaveLength(1);
      signedInLate.resolve();

      expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
      await sleep(50);
      expect(pastes).toEqual([cleaned]);
      expect(controller.phase).toEqual(idle);
      expect(warmUps.requests).toHaveLength(0);
      expect(transcription.requests).toHaveLength(1);
      expect(gate.answers).toEqual([null]);
      expect(log.errors).toEqual([]);
    } finally {
      log.stop();
    }
  });

  /** Nor sent again: a warm-up gone out while its hold recorded, answered "signed out" only after the
   * release, is not sent again after the new sign-in (AI features on throughout). */
  test("a warm-up answered 'signed out' after its hold's release is not sent again after the new sign-in", async () => {
    const log = errorLog();
    try {
      const signedOut = deferred<void>();
      warmUps.gate = () => signedOut.promise;
      transcription.enqueue(200, cleanedReply);
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      controller.handle("start");
      expect(await eventually(() => controller.phase.kind === "listening" && warmUps.requests.length === 1)).toBe(true);
      controller.handle("finish");
      expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);

      const refreshes = auth.requests.length;
      warmUps.enqueue(401, { error: "unauthorized" });
      auth.enqueue(200, Fixtures.sessionJSON({ access: "access-2", refresh: "refresh-2" }));
      signedOut.resolve();
      expect(await eventually(() => auth.requests.length - refreshes === 1)).toBe(true);
      await sleep(50);
      expect(warmUps.requests).toHaveLength(1);
      expect(pastes).toEqual([cleaned]);
      expect(controller.phase).toEqual(idle);
      expect(log.errors).toEqual([]);
    } finally {
      log.stop();
    }
  });

  /** The same when its hold ended and a newer one records: the earlier hold's warm-up, answered "signed
   * out" then, is not sent again after the new sign-in, and the newer hold, its own warm-up sent, is left
   * alone. */
  test("a warm-up answered 'signed out' after its hold ended is not sent again while a newer hold records", async () => {
    const capture = new CountingCapture(true);
    const log = errorLog();
    try {
      // Only the earlier hold's warm-up waits for its answer.
      const signedOut = deferred<void>();
      let held = true;
      warmUps.gate = () => {
        if (!held) return Promise.resolve();
        held = false;
        return signedOut.promise;
      };
      const { controller } = makeController({ capture });
      controller.handle("start");
      expect(await eventually(() => controller.phase.kind === "listening" && warmUps.requests.length === 1)).toBe(true);
      controller.handle("cancel");
      expect(controller.phase).toEqual(idle);

      warmUps.enqueue(200, { logged_in: true });
      controller.handle("start");
      expect(await eventually(() => controller.phase.kind === "listening" && warmUps.requests.length === 2)).toBe(true);
      const starts = capture.starts;
      const refreshes = auth.requests.length;
      warmUps.enqueue(401, { error: "unauthorized" });
      auth.enqueue(200, Fixtures.sessionJSON({ access: "access-2", refresh: "refresh-2" }));
      signedOut.resolve();

      expect(await eventually(() => auth.requests.length - refreshes === 1)).toBe(true);
      await sleep(50);
      expect(warmUps.requests).toHaveLength(2);
      expect(controller.phase).toEqual({ kind: "listening" });
      expect(capture.starts).toBe(starts);
      expect(log.errors).toEqual([]);
      controller.handle("cancel");
    } finally {
      log.stop();
    }
  });

  /** With screen reading off, the screen is not read, so no terms are sent from it. */
  test("with screen reading off no terms are sent", async () => {
    prefs.value = { ...defaultSettings(), readsScreen: false };
    transcription.enqueue(200, cleanedReply);
    const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
    controller.captureContext = async () => blankScreen({ appName: "Example Mail", windowTitle: "Brevalle Labs", renderedText: "Ask Kaelthorne Drake" });

    await holdAndRelease(controller);

    expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
    expect(transcription.body(0).vocabulary).toBeUndefined();
  });

  /** After a dictation's paste, the field in front (the paste's, as it landed) is watched for the user's
   * corrections (`CorrectionWatch`), with the text pasted; the next key-down stops the watch first. */
  /** Where the text goes (ADR-DESK-042): into the app in front at key-down only. When the user has
   * gone to another app, nothing is pasted anywhere; the text goes on the clipboard and into the paste
   * history, and the note says so. */
  describe("pasting into the captured window", () => {
    test("pastes into the app still in front, into the history too", async () => {
      transcription.enqueue(200, cleanedReply);
      const { controller, pastes, copies, history } = makeController({ capture: new CountingCapture(true) });

      await holdAndRelease(controller);
      expect(await eventually(() => controller.phase.kind === "idle" && pastes.length === 1)).toBe(true);

      expect(pastes).toEqual([cleaned]);
      expect(copies).toEqual([]);
      expect(history.entries.map((entry) => entry.text)).toEqual([cleaned]);
    });

    /** The caret right after a delimiter in the focused field at key-down: the dictation is pasted a
     * space after it (owner, 2026-10-05). The paste history keeps the text as it is. */
    test.each<[string, string]>([
      ["Note:", ` ${cleaned}`],
      ["Milk, eggs;", ` ${cleaned}`],
      ["Note: ", cleaned],
      ["Note", cleaned],
      ["", cleaned],
    ])("after %j in the field, pastes %j", async (before, expected) => {
      transcription.enqueue(200, cleanedReply);
      const { controller, pastes, history } = makeController({ capture: new CountingCapture(true) });
      controller.captureContext = async () => blankScreen({ appName: "Example Notes", textBeforeCaret: before, renderedText: `» ${before}‸` });

      await holdAndRelease(controller);
      expect(await eventually(() => controller.phase.kind === "idle" && pastes.length === 1)).toBe(true);

      expect(pastes).toEqual([expected]);
      expect(history.entries.map((entry) => entry.text)).toEqual([cleaned]);
    });

    /** A word right after the caret: the dictation, which ends with a full stop, is pasted a space
     * before it (owner, 2026-10-06), on both sides with a delimiter before the caret too. */
    test.each<[string, string, string]>([
      ["Note:", "Then more", ` ${cleaned} `],
      ["", "Then more", `${cleaned} `],
      ["Note:", " Then more", ` ${cleaned}`],
      ["Note:", "\nThen more", ` ${cleaned}`],
    ])("between %j and %j in the field, pastes %j", async (before, after, expected) => {
      transcription.enqueue(200, cleanedReply);
      const { controller, pastes, history } = makeController({ capture: new CountingCapture(true) });
      controller.captureContext = async () => blankScreen({ appName: "Example Notes", textBeforeCaret: before, textAfterCaret: after, renderedText: `» ${before}‸${after}` });

      await holdAndRelease(controller);
      expect(await eventually(() => controller.phase.kind === "idle" && pastes.length === 1)).toBe(true);

      expect(pastes).toEqual([expected]);
      expect(history.entries.map((entry) => entry.text)).toEqual([cleaned]);
    });

    /** Smart dictation off: the transcript as heard is spaced the same way, the screen
     * read still taken at key-down though nothing waits for it. */
    test("with Smart dictation off, the transcript after a delimiter is pasted a space after it", async () => {
      prefs.value = { ...defaultSettings(), smartDictation: false };
      transcription.enqueue(200, { text: transcript });
      const { controller, pastes, history } = makeController({ capture: new CountingCapture(true) });
      controller.captureContext = async () => blankScreen({ appName: "Example Notes", textBeforeCaret: "Note:", renderedText: "» Note:‸" });

      await holdAndRelease(controller);
      expect(await eventually(() => controller.phase.kind === "idle" && pastes.length === 1)).toBe(true);

      expect(pastes).toEqual([` ${transcript}`]);
      expect(history.entries.map((entry) => entry.text)).toEqual([transcript]);
    });

    /** A dictation is spaced from its own field only: the screen read of the dictation before it never
     * stands in for one that is off or not done by the paste. */
    test.each<[string, (controller: DictationController) => void]>([
      ["screen reading off", () => {
        prefs.value = { ...defaultSettings(), readsScreen: false };
      }],
      ["a read not done by the paste", (controller) => {
        controller.captureContext = () => deferred<ScreenRead | null>().promise;
      }],
    ])("the next dictation with %s is not spaced from the field before", async (_name, second) => {
      transcription.enqueue(200, cleanedReply);
      transcription.enqueue(200, cleanedReply);
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      controller.captureContext = async () => blankScreen({ appName: "Example Notes", textBeforeCaret: "Note:", renderedText: "» Note:‸" });

      await holdAndRelease(controller);
      expect(await eventually(() => controller.phase.kind === "idle" && pastes.length === 1)).toBe(true);
      second(controller);
      await holdAndRelease(controller);
      expect(await eventually(() => controller.phase.kind === "idle" && pastes.length === 2)).toBe(true);

      expect(pastes).toEqual([` ${cleaned}`, cleaned]);
    });

    /** The paste never waits for the screen read: one not done by then adds no space, and its
     * finishing later pastes nothing more. */
    test("a screen read not done by the paste adds no space and is not waited for", async () => {
      prefs.value = { ...defaultSettings(), smartDictation: false };
      transcription.enqueue(200, { text: transcript });
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      const read = deferred<ScreenRead | null>();
      controller.captureContext = () => read.promise;

      await holdAndRelease(controller);
      expect(await eventually(() => controller.phase.kind === "idle" && pastes.length === 1)).toBe(true);
      expect(pastes).toEqual([transcript]);

      read.resolve(blankScreen({ appName: "Example Notes", textBeforeCaret: "Note:", renderedText: "» Note:‸" }));
      expect(await throughout(100, () => pastes.length === 1)).toBe(true);
      expect(pastes).toEqual([transcript]);
    });

    /** Text copied from an unpasted note keeps the written text, without caret spacing. */
    test.each<["dictation" | "agent"]>([["dictation"], ["agent"]])("%s text after a delimiter is not spaced when copied", async (mode) => {
      const written = "Synthetic composed result.";
      transcription.enqueue(200, mode === "agent" ? { text: request } : cleanedReply);
      if (mode === "agent") completions.enqueue(200, writes("compose", written));
      const { controller, pastes, copies } = makeController({
        capture: new CountingCapture(true),
        frontmostApp: async () => 101,
        paste: async () => { throw new PasteTargetError(); },
      });
      controller.captureContext = async () => blankScreen({ appName: "Example Notes", textBeforeCaret: "Note:", renderedText: "» Note:‸" });

      await holdAndRelease(controller, mode);
      expect(await eventually(() => settled(controller) && (pastes.length === 1 || controller.phase.kind === "notPasted"))).toBe(true);
      await controller.copyNotPasted();

      expect(copies).toEqual([mode === "dictation" ? cleaned : written]);
    });

    test.each([
      { tool: "compose", selectedText: "", before: "Previous.", after: "Next", expected: " Written. " },
      { tool: "edit", selectedText: "Old text", before: "Previous.", after: "Next", expected: " Written. " },
      { tool: "edit", selectedText: " Old text\n", before: "Previous.", after: "Next", expected: " Written.\n" },
      { tool: "compose", selectedText: "", before: "Previous. ", after: " Next", expected: "Written." },
      { tool: "edit", selectedText: "Old text", before: "(", after: ")", expected: "Written." },
    ] as const)("$tool uses dictation spacing with selection '$selectedText', before '$before', after '$after'", async ({ tool, selectedText, before, after, expected }) => {
      transcription.enqueue(200, { text: request });
      completions.enqueue(200, writes(tool, "Written."));
      const { controller, pastes, history } = makeController({ capture: new CountingCapture(true) });
      controller.captureContext = async () => blankScreen({ selectedText, textBeforeCaret: before, textAfterCaret: after });

      await holdAndRelease(controller, "agent");
      expect(await eventually(() => settled(controller) && pastes.length === 1)).toBe(true);
      expect(pastes).toEqual([expected]);
      expect(history.entries.map((entry) => entry.text)).toEqual([tool === "edit" && selectedText.startsWith(" ") ? " Written.\n" : "Written."]);
    });

    test.each(["dictation", "agent"] as const)("%s pastes into the captured target after another window takes focus", async (mode) => {
      transcription.enqueue(200, mode === "agent" ? { text: request } : cleanedReply);
      if (mode === "agent") completions.enqueue(200, writes("compose", cleaned));
      const targets: number[] = [];
      let frontWindow = 101;
      const { controller } = makeController({
        capture: new CountingCapture(true),
        frontmostApp: async () => frontWindow,
        paste: async (_text, signal, target) => {
          expect(signal.aborted).toBe(false);
          targets.push(target);
        },
      });
      controller.captureContext = async () => selectionScreen("");
      transcription.gate = async () => { frontWindow = 202; };
      await holdAndRelease(controller, mode);
      expect(await eventually(() => settled(controller))).toBe(true);
      expect(targets).toEqual([101]);
      expect(controller.phase).toEqual(idle);
    });

    test("the screen read receives the captured target even when its identity answers later", async () => {
      const target = deferred<number>();
      const reads: unknown[][] = [];
      const { controller } = makeController({ capture: new CountingCapture(true), frontmostApp: () => target.promise });
      controller.captureContext = async (...args: unknown[]) => { reads.push(args); return null; };
      controller.handle("start");
      target.resolve(101);
      expect(reads).toHaveLength(1);
      expect(await reads[0]![1]).toBe(101);
      controller.handle("cancel");
    });

    /** Another app in front, or one that can't be read then or at key-down: the paste goes only where
     * the user is known to be. */
    test.each<[string, (reads: number) => Promise<number | null>]>([
      ["the target activation is refused", async (reads) => (reads === 1 ? 101 : 202)],
      ["the field in the same window is unavailable", async () => 101],
      ["the native target identity is lost at paste", async (reads) => (reads === 1 ? 101 : Promise.reject(new Error("helper exited")))],
      ["the app in front couldn't be read at key-down", async (reads) => (reads === 1 ? Promise.reject(new Error("helper exited")) : 101)],
      ["no app was in front at key-down", async (reads) => (reads === 1 ? null : 101)],
      ["neither foreground read identifies an app", async () => null],
      ["the helper returns a zero target", async () => 0],
      ["the helper returns a negative target", async () => -1],
      ["the helper returns a fractional target", async () => 1.5],
    ])("when %s, nothing is pasted or copied until the note is clicked", async (_, frontmost) => {
      transcription.enqueue(200, cleanedReply);
      let reads = 0;
      const { controller, pastes, copies, history } = makeController({
        capture: new CountingCapture(true),
        frontmostApp: () => frontmost((reads += 1)),
        ...(_ === "the field in the same window is unavailable" || _ === "the target activation is refused" || _ === "the native target identity is lost at paste" ? { paste: async () => { throw new PasteTargetError(); } } : {}),
      });

      await holdAndRelease(controller);
      expect(await eventually(() => controller.phase.kind === "notPasted")).toBe(true);

      expect(controller.phase).toEqual({ kind: "notPasted", message: "Couldn't paste. Click to copy.", text: cleaned });
      expect(pastes).toEqual([]);
      // The clipboard is the user's until the note is clicked (owner, 2026-10-08).
      expect(copies).toEqual([]);
      expect(history.entries.map((entry) => entry.text)).toEqual([cleaned]);

      await controller.copyNotPasted();
      expect(copies).toEqual([cleaned]);
      // Copied, the note goes at once (owner, 2026-10-09), and a second click copies nothing more.
      expect(controller.phase).toEqual(idle);
      await controller.copyNotPasted();
      expect(copies).toEqual([cleaned]);
    });

    /** The note's text is held only while it shows: the next hold drops it. */
    test("a note the next hold replaced copies nothing", async () => {
      transcription.enqueue(200, cleanedReply);
      transcription.gate = async () => {
        front.pid = 202;
      };
      const { controller, copies } = makeController({ capture: new CountingCapture(true) });

      await holdAndRelease(controller);
      expect(await eventually(() => controller.phase.kind === "notPasted")).toBe(true);
      controller.handle("start");
      await controller.copyNotPasted();

      expect(copies).toEqual([]);
      controller.handle("cancel");
    });

    /** The clipboard is saved for the paste to put back from key-down, again and again through the
     * hold and the transcription, until the paste writes; never after, where it would be the paste's
     * own text, and never waited for (ADR-DESK-002, amended 2026-10-09). */
    test("the clipboard is saved from key-down until the paste writes", async () => {
      vi.useFakeTimers();
      transcription.enqueue(200, cleanedReply);
      const transcribed = deferred<void>();
      transcription.gate = () => transcribed.promise;
      let saves = (): number => 0;
      let savesAtThePaste: number | null = null;
      // The helper writes the clipboard and sends the keys while the paste is out.
      const written = deferred<void>();
      const { controller, clipboardSaves } = makeController({
        capture: new CountingCapture(true),
        paste: async () => {
          savesAtThePaste = saves();
          await written.promise;
        },
      });
      saves = clipboardSaves;
      try {
        controller.handle("start");
        expect(saves()).toBe(1);
        await vi.advanceTimersByTimeAsync(config.clipboardSaveInterval - 1);
        expect(saves()).toBe(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(saves()).toBe(2);
        await vi.advanceTimersByTimeAsync(config.minimumHoldDuration);
        controller.handle("finish");
        await vi.advanceTimersByTimeAsync(config.releaseTailDuration);
        expect(controller.phase.kind).toBe("transcribing");
        // A copy made while the words are transcribed is saved too.
        const transcribing = saves();
        await vi.advanceTimersByTimeAsync(2 * config.clipboardSaveInterval);
        expect(saves()).toBe(transcribing + 2);

        transcribed.resolve();
        for (let turn = 0; turn < 10 && savesAtThePaste === null; turn += 1) await vi.advanceTimersByTimeAsync(0);
        expect(savesAtThePaste).toBe(saves());
        await vi.advanceTimersByTimeAsync(4 * config.clipboardSaveInterval);
        expect(saves()).toBe(savesAtThePaste);
        written.resolve();
        await vi.advanceTimersByTimeAsync(4 * config.clipboardSaveInterval);
        expect(saves()).toBe(savesAtThePaste);
      } finally {
        controller.handle("cancel");
        vi.useRealTimers();
      }
    });

    /** Agent mode saves on through its run, the longest wait before a paste, until its Compose
     * writes: a copy made while the agent works goes back too. */
    test("agent mode saves the clipboard while it runs, until its paste writes", async () => {
      vi.useFakeTimers();
      transcription.enqueue(200, { text: request });
      completions.enqueue(200, writes("compose", "We ship on Friday."));
      const answered = deferred<void>();
      completions.gate = () => answered.promise;
      let saves = (): number => 0;
      let savesAtThePaste: number | null = null;
      const pasted: string[] = [];
      const written = deferred<void>();
      const { controller, clipboardSaves } = makeController({
        capture: new CountingCapture(true),
        paste: async (text) => {
          pasted.push(text);
          savesAtThePaste = saves();
          await written.promise;
        },
      });
      saves = clipboardSaves;
      controller.captureContext = async () => selectionScreen("");
      try {
        controller.handle("start");
        controller.handle("toggleMode");
        await vi.advanceTimersByTimeAsync(config.minimumHoldDuration);
        controller.handle("finish");
        await vi.advanceTimersByTimeAsync(config.releaseTailDuration);
        for (let turn = 0; turn < 10 && controller.phase.kind !== "running"; turn += 1) await vi.advanceTimersByTimeAsync(0);
        expect(controller.phase.kind).toBe("running");
        const running = saves();
        await vi.advanceTimersByTimeAsync(2 * config.clipboardSaveInterval);
        expect(saves()).toBe(running + 2);

        answered.resolve();
        for (let turn = 0; turn < 10 && savesAtThePaste === null; turn += 1) await vi.advanceTimersByTimeAsync(0);
        expect(savesAtThePaste).toBe(saves());
        await vi.advanceTimersByTimeAsync(4 * config.clipboardSaveInterval);
        expect(saves()).toBe(savesAtThePaste);
        written.resolve();
        await vi.advanceTimersByTimeAsync(4 * config.clipboardSaveInterval);
        expect(saves()).toBe(savesAtThePaste);
        expect(pasted).toEqual(["We ship on Friday."]);
      } finally {
        controller.handle("cancel");
        vi.useRealTimers();
      }
    });

    /** A dictation canceled, or ended with its note, asks for no more saves. */
    test.each(["canceled", "not pasted"])("a dictation %s stops saving the clipboard", async (ending) => {
      vi.useFakeTimers();
      transcription.enqueue(200, cleanedReply);
      transcription.gate = async () => {
        front.pid = 202;
      };
      const { controller, clipboardSaves } = makeController({ capture: new CountingCapture(true) });
      try {
        controller.handle("start");
        await vi.advanceTimersByTimeAsync(config.minimumHoldDuration);
        if (ending === "canceled") {
          controller.handle("cancel");
        } else {
          controller.handle("finish");
          await vi.advanceTimersByTimeAsync(config.releaseTailDuration);
          for (let turn = 0; turn < 10 && controller.phase.kind !== "notPasted"; turn += 1) await vi.advanceTimersByTimeAsync(0);
          expect(controller.phase).toEqual(notPasted(cleaned));
        }
        const ended = clipboardSaves();
        expect(ended).toBeGreaterThan(1);
        await vi.advanceTimersByTimeAsync(4 * config.clipboardSaveInterval);
        expect(clipboardSaves()).toBe(ended);
      } finally {
        controller.handle("cancel");
        vi.useRealTimers();
      }
    });

    test("after a text not pasted, the next hold pastes as ever", async () => {
      transcription.enqueue(200, cleanedReply);
      transcription.gate = async () => {
        front.pid = 202;
      };
      const { controller, pastes, copies } = makeController({ capture: new CountingCapture(true) });

      await holdAndRelease(controller);
      expect(await eventually(() => controller.phase.kind === "notPasted")).toBe(true);
      transcription.gate = undefined;
      transcription.enqueue(200, cleanedReply);
      await holdAndRelease(controller);

      expect(await eventually(() => pastes.length === 1)).toBe(true);
      expect(pastes).toEqual([cleaned]);
      expect(copies).toEqual([]);
    });

    /** A dictation canceled while the app in front is read wants its text nowhere: not pasted, not
     * copied (the user's clipboard stays theirs), not in the history. */
    test.each<["dictation" | "agent", number]>([
      ["dictation", 101],
      ["agent", 202],
    ])("a %s canceled while the app in front is read goes nowhere (app %i)", async (mode, pid) => {
      transcription.enqueue(200, mode === "agent" ? { text: request } : cleanedReply);
      if (mode === "agent") completions.enqueue(200, writes("compose", "We ship on Friday."));
      const reading = deferred<number>();
      let reads = 0;
      const { controller, pastes, copies, history } = makeController({
        capture: new CountingCapture(true),
        frontmostApp: () => { reads += 1; return reading.promise; },
      });
      if (mode === "agent") controller.captureContext = async () => selectionScreen("");

      await holdAndRelease(controller, mode);
      expect(await eventually(() => reads === 1)).toBe(true);
      controller.handle("cancel");
      reading.resolve(pid);
      expect(await eventually(() => controller.phase.kind === "idle")).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(pastes).toEqual([]);
      expect(copies).toEqual([]);
      expect(history.entries).toEqual([]);
    });

    /** The note shows for ten seconds (the owner's ask, held here rather than read from the config
     * under test), then the pill rests; clicked or dismissed, it goes at once. */
    const notPastedSeconds = 10_000;
    test("the not-pasted note goes after ten seconds", async () => {
      vi.useFakeTimers();
      transcription.enqueue(200, cleanedReply);
      transcription.gate = async () => {
        front.pid = 202;
      };
      const { controller, copies } = makeController({ capture: new CountingCapture(true) });
      try {
        controller.handle("start");
        await vi.advanceTimersByTimeAsync(config.minimumHoldDuration);
        controller.handle("finish");
        await vi.advanceTimersByTimeAsync(config.releaseTailDuration);
        for (let turn = 0; turn < 10 && controller.phase.kind !== "notPasted"; turn += 1) await vi.advanceTimersByTimeAsync(0);
        expect(controller.phase).toEqual(notPasted(cleaned));
        await vi.advanceTimersByTimeAsync(notPastedSeconds - 1);
        expect(controller.phase).toEqual(notPasted(cleaned));
        await vi.advanceTimersByTimeAsync(1);
        expect(controller.phase).toEqual(idle);
        // Gone, it copies nothing.
        await controller.copyNotPasted();
        expect(controller.phase).toEqual(idle);
        expect(copies).toEqual([]);
      } finally {
        controller.handle("cancel");
        vi.useRealTimers();
      }
    });

    /** Clicked, the note goes at once (owner, 2026-10-09), its time not run out. */
    test("the clicked note goes at once", async () => {
      vi.useFakeTimers();
      transcription.enqueue(200, cleanedReply);
      transcription.gate = async () => {
        front.pid = 202;
      };
      const { controller, copies } = makeController({ capture: new CountingCapture(true) });
      try {
        controller.handle("start");
        await vi.advanceTimersByTimeAsync(config.minimumHoldDuration);
        controller.handle("finish");
        await vi.advanceTimersByTimeAsync(config.releaseTailDuration);
        for (let turn = 0; turn < 10 && controller.phase.kind !== "notPasted"; turn += 1) await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(notPastedSeconds - 1);
        await controller.copyNotPasted();
        expect(copies).toEqual([cleaned]);
        expect(controller.phase).toEqual(idle);
        // Its own timer, run out later, shows nothing.
        await vi.advanceTimersByTimeAsync(notPastedSeconds);
        expect(controller.phase).toEqual(idle);
      } finally {
        controller.handle("cancel");
        vi.useRealTimers();
      }
    });

    /** The note's x dismisses it at once, copying nothing; the text stays in the paste history, and a
     * click after copies nothing. Dismissing what is not the note changes nothing. */
    test("the note's x dismisses it, copying nothing", async () => {
      vi.useFakeTimers();
      transcription.enqueue(200, cleanedReply);
      transcription.gate = async () => {
        front.pid = 202;
      };
      const { controller, copies, history } = makeController({ capture: new CountingCapture(true) });
      try {
        controller.handle("start");
        await vi.advanceTimersByTimeAsync(config.minimumHoldDuration);
        controller.dismissNotPasted();
        expect(controller.phase.kind).toBe("listening");
        controller.handle("finish");
        await vi.advanceTimersByTimeAsync(config.releaseTailDuration);
        for (let turn = 0; turn < 10 && controller.phase.kind !== "notPasted"; turn += 1) await vi.advanceTimersByTimeAsync(0);
        expect(controller.phase).toEqual(notPasted(cleaned));

        controller.dismissNotPasted();
        expect(controller.phase).toEqual(idle);
        await controller.copyNotPasted();
        expect(copies).toEqual([]);
        expect(history.entries.map((entry) => entry.text)).toEqual([cleaned]);
        await vi.advanceTimersByTimeAsync(notPastedSeconds);
        expect(controller.phase).toEqual(idle);
      } finally {
        controller.handle("cancel");
        vi.useRealTimers();
      }
    });

    /** Clicked, the note goes once the clipboard has the text, not before; a clipboard that refuses
     * it, and the note says so, while the paste history still has the text. */
    test.each([true, false])("a clicked note goes only when the clipboard took the text (taken: %s)", async (taken) => {
      transcription.enqueue(200, cleanedReply);
      transcription.gate = async () => {
        front.pid = 202;
      };
      const write = deferred<boolean>();
      const { controller, copies, history } = makeController({ capture: new CountingCapture(true), copy: () => write.promise });

      await holdAndRelease(controller);
      expect(await eventually(() => controller.phase.kind === "notPasted")).toBe(true);
      const click = controller.copyNotPasted();
      await sleep(0);
      expect(copies).toEqual([cleaned]);
      expect(controller.phase).toEqual(notPasted(cleaned));

      write.resolve(taken);
      await click;
      expect(controller.phase).toEqual(taken ? idle : { kind: "failed", message: notCopiedMessage });
      expect(history.entries.map((entry) => entry.text)).toEqual([cleaned]);
    });

    /** A newer hold while the clipboard is written wins: the write's end doesn't show over it. */
    test.each([true, false])("a hold while the clicked note's text is written isn't shown over (taken: %s)", async (taken) => {
      transcription.enqueue(200, cleanedReply);
      transcription.gate = async () => {
        front.pid = 202;
      };
      const write = deferred<boolean>();
      const { controller } = makeController({ capture: new CountingCapture(true), copy: () => write.promise });

      await holdAndRelease(controller);
      expect(await eventually(() => controller.phase.kind === "notPasted")).toBe(true);
      const click = controller.copyNotPasted();
      controller.handle("start");
      const holding = controller.phase;
      expect(isResting(holding)).toBe(false);

      write.resolve(taken);
      await click;
      expect(controller.phase).toBe(holding);
      controller.handle("cancel");
    });

    /** The note's end while its text is written wins too: the pill rests. */
    test("a note that ends while its text is written stays gone", async () => {
      vi.useFakeTimers();
      transcription.enqueue(200, cleanedReply);
      transcription.gate = async () => {
        front.pid = 202;
      };
      const write = deferred<boolean>();
      const { controller } = makeController({ capture: new CountingCapture(true), copy: () => write.promise });
      try {
        controller.handle("start");
        await vi.advanceTimersByTimeAsync(config.minimumHoldDuration);
        controller.handle("finish");
        await vi.advanceTimersByTimeAsync(config.releaseTailDuration);
        for (let turn = 0; turn < 10 && controller.phase.kind !== "notPasted"; turn += 1) await vi.advanceTimersByTimeAsync(0);
        expect(controller.phase).toEqual(notPasted(cleaned));
        await vi.advanceTimersByTimeAsync(notPastedSeconds - 1);
        const click = controller.copyNotPasted();
        await vi.advanceTimersByTimeAsync(1);
        expect(controller.phase).toEqual(idle);

        write.resolve(true);
        await click;
        expect(controller.phase).toEqual(idle);
      } finally {
        controller.handle("cancel");
        vi.useRealTimers();
      }
    });

    /** A later note while an earlier click's text is written wins: the earlier write's end leaves it
     * showing, and clicked, it copies its own text. Both texts stay in the history. */
    test.each([true, false])("a later note while an earlier note's text is written stays (taken: %s)", async (taken) => {
      vi.useFakeTimers();
      const later = "The later note's text.";
      transcription.enqueue(200, cleanedReply);
      transcription.enqueue(200, { text: "the later note's text", cleaned_text: later });
      transcription.gate = async () => {
        front.pid = front.pid === 101 ? 202 : 303;
      };
      const write = deferred<boolean>();
      let clipboard = "The user's own copy.";
      let writes = 0;
      const { controller, copies, pastes, history } = makeController({
        capture: new CountingCapture(true),
        copy: async (text) => {
          const taking = (writes += 1) === 1 ? await write.promise : true;
          if (taking) clipboard = text;
          return taking;
        },
      });
      const dictateToAnotherApp = async (text: string) => {
        controller.handle("start");
        await vi.advanceTimersByTimeAsync(config.minimumHoldDuration);
        controller.handle("finish");
        await vi.advanceTimersByTimeAsync(config.releaseTailDuration);
        for (let turn = 0; turn < 10 && controller.phase.kind !== "notPasted"; turn += 1) await vi.advanceTimersByTimeAsync(0);
        expect(controller.phase).toEqual(notPasted(text));
      };
      try {
        await dictateToAnotherApp(cleaned);
        const click = controller.copyNotPasted();
        await vi.advanceTimersByTimeAsync(0);
        expect(copies).toEqual([cleaned]);
        await dictateToAnotherApp(later);

        write.resolve(taken);
        await click;
        expect(controller.phase).toEqual(notPasted(later));
        expect(clipboard).toBe(taken ? cleaned : "The user's own copy.");
        await controller.copyNotPasted();
        expect(copies).toEqual([cleaned, later]);
        expect(clipboard).toBe(later);
        expect(controller.phase).toEqual(idle);
        expect(history.entries.map((entry) => entry.text)).toEqual([later, cleaned]);
        expect(pastes).toEqual([]);
      } finally {
        write.resolve(false);
        controller.handle("cancel");
        vi.useRealTimers();
      }
    });

    /** A refused copy says so for as long as a failure shows, then the pill rests; the text is still
     * in the history, and the next dictation pastes. */
    test("a refused copy's message goes after a failure's display time", async () => {
      vi.useFakeTimers();
      transcription.enqueue(200, cleanedReply);
      transcription.gate = async () => {
        front.pid = 202;
      };
      const { controller, copies, pastes, history } = makeController({ capture: new CountingCapture(true), copy: async () => false });
      try {
        controller.handle("start");
        await vi.advanceTimersByTimeAsync(config.minimumHoldDuration);
        controller.handle("finish");
        await vi.advanceTimersByTimeAsync(config.releaseTailDuration);
        for (let turn = 0; turn < 10 && controller.phase.kind !== "notPasted"; turn += 1) await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(notPastedSeconds - 1);
        await controller.copyNotPasted();
        expect(controller.phase).toEqual(failed(notCopiedMessage));
        await vi.advanceTimersByTimeAsync(config.overlayErrorDisplayDuration - 1);
        expect(controller.phase).toEqual(failed(notCopiedMessage));
        await vi.advanceTimersByTimeAsync(1);
        expect(controller.phase).toEqual(idle);
        expect(history.entries.map((entry) => entry.text)).toEqual([cleaned]);
        expect(copies).toEqual([cleaned]);

        transcription.gate = undefined;
        front.pid = 101;
        transcription.enqueue(200, cleanedReply);
        controller.handle("start");
        await vi.advanceTimersByTimeAsync(config.minimumHoldDuration);
        controller.handle("finish");
        await vi.advanceTimersByTimeAsync(config.releaseTailDuration);
        for (let turn = 0; turn < 10 && pastes.length === 0; turn += 1) await vi.advanceTimersByTimeAsync(0);
        expect(pastes).toEqual([cleaned]);
        expect(copies).toEqual([cleaned]);
      } finally {
        controller.handle("cancel");
        vi.useRealTimers();
      }
    });

    /** Agent mode's text goes the same way: Edit's and Compose's. */
    test("agent text for another app is not pasted, and copied when its note is clicked", async () => {
      transcription.enqueue(200, { text: request });
      completions.enqueue(200, writes("compose", "We ship on Friday."));
      completions.gate = async () => {
        front.pid = 202;
      };
      const { controller, pastes, copies, history } = makeController({ capture: new CountingCapture(true) });
      controller.captureContext = async () => selectionScreen("");

      await holdAndRelease(controller, "agent");
      expect(await eventually(() => controller.phase.kind === "notPasted")).toBe(true);

      expect(controller.phase).toEqual(notPasted("We ship on Friday."));
      expect(pastes).toEqual([]);
      expect(copies).toEqual([]);
      expect(history.entries.map((entry) => entry.text)).toEqual(["We ship on Friday."]);
      await controller.copyNotPasted();
      expect(copies).toEqual(["We ship on Friday."]);
    });
  });

  describe("learning the user's corrections", () => {
    function watcher(): { calls: string[]; corrections: NonNullable<DictationDependencies["corrections"]> } {
      const calls: string[] = [];
      return { calls, corrections: { watch: (target, pasted) => calls.push(`watch ${target} ${pasted}`), stop: () => calls.push("stop") } };
    }

    async function dictateHeld(corrections: NonNullable<DictationDependencies["corrections"]>, count = 1): Promise<string[]> {
      const { controller, pastes } = makeController({ capture: new CountingCapture(true), corrections });
      for (let index = 0; index < count; index += 1) {
        transcription.enqueue(200, cleanedReply);
        await holdAndRelease(controller);
        expect(await eventually(() => pastes.length === index + 1 && settled(controller))).toBe(true);
      }
      return pastes;
    }

    test("watches the app pasted into, with the text pasted", async () => {
      const { calls, corrections } = watcher();
      expect(await dictateHeld(corrections)).toEqual([cleaned]);
      expect(calls).toEqual(["stop", `watch 101 ${cleaned}`]);
    });

    test("each key-down stops the last watch before the next paste", async () => {
      const { calls, corrections } = watcher();
      await dictateHeld(corrections, 2);
      expect(calls).toEqual(["stop", `watch 101 ${cleaned}`, "stop", `watch 101 ${cleaned}`]);
    });

    /** The apps and websites excluded from screen reading at key-down go with the watch, which never
     * reads one. */
    test("the watch is told the apps and websites excluded as the dictation started", async () => {
      prefs.value = { ...defaultSettings(), excludedApps: ["org.example.vault"], excludedSites: ["example.com"] };
      const excluded: ScreenExclusions[] = [];
      const corrections: NonNullable<DictationDependencies["corrections"]> = { watch: (_target, _pasted, exclusions) => excluded.push(exclusions), stop: () => {} };
      const { controller, pastes } = makeController({ capture: new CountingCapture(true), corrections });
      controller.onPhaseChange = (phase) => {
        if (phase.kind === "listening") prefs.value = { ...defaultSettings(), excludedApps: ["org.example.other"], excludedSites: ["example.org"] };
      };
      transcription.enqueue(200, cleanedReply);
      await holdAndRelease(controller);
      expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
      expect(excluded).toEqual([{ apps: ["org.example.vault"], sites: ["example.com"] }]);
    });

    test("nothing is watched with learning switched off", async () => {
      prefs.value = { ...defaultSettings(), learnsWords: false };
      const { calls, corrections } = watcher();
      expect(await dictateHeld(corrections)).toEqual([cleaned]);
      expect(calls).toEqual(["stop"]);
    });

    /** Read at key-down with the other settings: switching learning off during the hold changes
     * nothing for this dictation. */
    test("the learning switch is the one at key-down", async () => {
      const { calls, corrections } = watcher();
      const { controller, pastes } = makeController({ capture: new CountingCapture(true), corrections });
      controller.onPhaseChange = (phase) => {
        if (phase.kind === "listening") prefs.value = { ...defaultSettings(), learnsWords: false };
      };
      transcription.enqueue(200, cleanedReply);
      await holdAndRelease(controller);
      expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
      expect(calls).toEqual(["stop", `watch 101 ${cleaned}`]);
    });

    /** A paste the helper finishes after the user canceled and pressed the key again belongs to the
     * dictation canceled: it is not watched, or its watch would outlive the new key-down's stop. */
    test("a paste finished after the next key-down is not watched", async () => {
      const { calls, corrections } = watcher();
      const pasting = deferred<void>();
      let pastes = 0;
      const { controller } = makeController({
        capture: new CountingCapture(true),
        corrections,
        paste: async () => {
          pastes += 1;
          await pasting.promise;
        },
      });
      transcription.enqueue(200, cleanedReply);
      await holdAndRelease(controller);
      expect(await eventually(() => pastes === 1)).toBe(true);

      controller.cancel();
      controller.handle("start");
      pasting.resolve();
      await sleep(50);

      expect(calls).toEqual(["stop", "stop"]);
      controller.cancel();
    });

    test("without an app in front at key-down, nothing is watched", async () => {
      front.pid = null;
      const { calls, corrections } = watcher();
      const { controller, pastes, copies } = makeController({ capture: new CountingCapture(true), corrections });
      transcription.enqueue(200, cleanedReply);
      await holdAndRelease(controller);
      expect(await eventually(() => settled(controller))).toBe(true);
      expect(pastes).toEqual([]);
      expect(copies).toEqual([]);
      expect(calls).toEqual(["stop"]);
    });

    /** With the real watch: the field learned from is the one pasted into. A switch to another window
     * right after the paste (before the watch's first read), where the same words show and are then
     * respelled, teaches nothing: that edit is not a correction of the dictation. The same edit in the
     * window pasted into is learned, so learning is not simply off. The reader can also say what it
     * finds in front, as a watch that asked it would. */
    describe("with the real watch", () => {
      const interval = 10;
      // Real timers, which run late on a busy machine: the watch ends by the clock, so it lasts long
      // enough for the edit to be read twice unless each poll runs about a third of the watch late.
      const duration = 1_000;
      const pasteTarget = 101;
      const otherWindow = 202;

      async function learnedAfter(switchAway: boolean): Promise<string[][]> {
        const fields = new Map<number, string>();
        let readerFront = pasteTarget;
        let reads = 0;
        const reader = {
          target: async () => readerFront,
          value: async (target: number) => {
            reads += 1;
            // The user respells the name in the window in front, once the watch has seen the paste.
            if (reads === 2) fields.set(readerFront, fields.get(readerFront)!.replace("Jordan", "Jordyn"));
            return fields.get(target) ?? null;
          },
        };
        const learned: string[][] = [];
        const corrections = new CorrectionWatch(reader, (words) => learned.push(words), interval, duration);
        const { controller } = makeController({
          capture: new CountingCapture(true),
          corrections,
          paste: async (text, _signal, target) => {
            fields.set(target, text);
            if (!switchAway) return;
            // Another window, showing the same words, comes to the front as the paste lands: both
            // helpers now find it in front.
            fields.set(otherWindow, text);
            readerFront = otherWindow;
            front.pid = otherWindow;
          },
        });
        transcription.enqueue(200, cleanedReply);
        await holdAndRelease(controller);
        expect(await eventually(() => reads >= 2 && settled(controller))).toBe(true);
        // The watch ends by the clock, its duration after the paste.
        await sleep(duration + interval * 3);
        return learned;
      }

      test("an edit in the window pasted into is learned", async () => {
        expect(await learnedAfter(false)).toEqual([["Jordyn"]]);
      });

      test("an edit in another window switched to as the paste lands is not", async () => {
        expect(await learnedAfter(true)).toEqual([]);
      });

      /** The watch runs beside the dictation, never in it: with its first read still unanswered, the
       * dictation has pasted and is over. */
      test("a watch whose read is still going holds nothing up", async () => {
        const reading = deferred<string | null>();
        let reads = 0;
        const reader = {
          value: () => {
            reads += 1;
            return reading.promise;
          },
        };
        const corrections = new CorrectionWatch(reader, () => {}, interval, duration);
        const { controller, pastes } = makeController({ capture: new CountingCapture(true), corrections });
        transcription.enqueue(200, cleanedReply);
        await holdAndRelease(controller);
        expect(await eventually(() => reads === 1 && pastes.length === 1 && settled(controller))).toBe(true);
        reading.resolve(null);
      });
    });

    /** Agent mode's text is the agent's, not a dictation to correct. */
    test("agent mode's paste is not watched", async () => {
      const { calls, corrections } = watcher();
      transcription.enqueue(200, { text: "make this friendlier" });
      completions.enqueue(200, writes("edit", "We ship on Friday."));
      const { controller, pastes } = makeController({ capture: new CountingCapture(true), corrections });
      controller.captureContext = async () => selectionScreen("We ship Friday.");
      await holdAndRelease(controller, "agent");
      expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
      expect(calls).toEqual(["stop"]);
    });
  });

  test("an empty transcript is neither cleaned up nor pasted", async () => {
    transcription.enqueue(200, { text: "  " });

    const { pasted, controller } = await dictate();

    expect(pasted).toEqual([]);
    expect(completions.requests).toHaveLength(0);
    expect(controller.phase).toEqual(failed(nothingHeardMessage));
    expect(used).toEqual([]);
  });

  /** The shared backend errors still explain the failure in the overlay, without a cleanup or paste. */
  test.each([
    [402, `{"error":"no_active_subscription"}`, "Dictation needs an active TabMail subscription."],
    [429, `{"error":"rate_limited"}`, new BackendError("rateLimited").message],
    [400, `{"error":"invalid_request"}`, "Dictation failed. Please try again."],
    // The backend's own timeout: it already waited for the speech model.
    [504, `{"error":"transcription_timeout"}`, "Dictation failed. Please try again."],
    [200, `{"unexpected":true}`, "TabMail returned an unexpected response."],
  ])("a failed transcription (%i %s) is neither cleaned up nor pasted, nor tried again", async (status, body, message) => {
    transcription.enqueue(status, body);

    const { pasted, controller } = await dictate();

    expect(pasted).toEqual([]);
    expect(completions.requests).toHaveLength(0);
    expect(transcription.requests).toHaveLength(1);
    expect(controller.phase).toEqual(failed(message));
  });

  /** At key-down the backend is warmed (`GET /whoami`) while the user speaks, so the transcription
   * after the release finds the connection open and the sign-in checked. */
  describe("the warm-up", () => {
    test("is sent at key-down, under the signed-in account, before the release", async () => {
      warmUps.enqueue(200, { logged_in: true });
      transcription.enqueue(200, cleanedReply);
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });

      controller.handle("start");
      expect(await eventually(() => warmUps.requests.length === 1)).toBe(true);
      expect(controller.phase.kind === "arming" || controller.phase.kind === "listening").toBe(true);
      expect(transcription.requests).toHaveLength(0);
      expect(await eventually(() => controller.phase.kind === "listening")).toBe(true);
      controller.handle("finish");

      expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
      const warmUp = warmUps.requests[0];
      expect(warmUp?.method).toBe("GET");
      expect(warmUp?.url).toBe(`${prefs.value.backendURL}/whoami`);
      expect(warmUp?.headers.Authorization).toBe(transcription.requests[0]?.headers.Authorization);
      expect(warmUps.requests).toHaveLength(1);
    });

    /** Best effort: a warm-up that fails, or has not answered, changes nothing for the dictation. */
    test.each([
      ["fails", () => warmUps.enqueue(500, "")],
      ["cannot connect", () => {}],
      ["never answers", () => {
        warmUps.gate = () => new Promise(() => {});
      }],
    ])("that %s leaves the dictation as it was", async (_, setUp) => {
      setUp();
      transcription.enqueue(200, cleanedReply);
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });

      await holdAndRelease(controller);

      expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
      expect(pastes).toEqual([cleaned]);
      expect(controller.phase).toEqual(idle);
      expect(warmUps.requests).toHaveLength(1);
    });
  });

  /** A server error (the speech model behind the backend rate limited or failed) or a dropped
   * connection is tried again, with a note on the pill, so the user need not say it again. */
  describe("a transcription that fails on the server's side", () => {
    const dropsConnection = () => {
      transcription.gate = async () => {
        if (transcription.requests.length === 1) throw new TransportError("network");
      };
    };

    test.each([
      ["a 500", () => transcription.enqueue(500, "")],
      ["a 502", () => transcription.enqueue(502, { error: "transcription_failed" })],
      ["a 503", () => transcription.enqueue(503, { error: "transcription_unavailable" })],
      // The speech model's rate limit outlasting the backend's own retries: answered as a 502, and
      // tried again, until the backend began retrying it itself (2026-10-03).
      ["the speech model's rate limit", () => transcription.enqueue(429, { error: "transcription_rate_limited" })],
      ["a dropped connection", dropsConnection],
    ])("is tried again after %s, and the retry's text pasted", async (_, fail) => {
      fail();
      transcription.enqueue(200, cleanedReply);
      const pastes: string[] = [];
      const pastedWhile: Phase["kind"][] = [];
      const { controller } = makeController({
        capture: new CountingCapture(true),
        paste: async (text) => {
          pastedWhile.push(controller.phase.kind);
          pastes.push(text);
        },
      });
      controller.transcriptionRetryDelays = [1, 1];
      controller.transcriptionRetryNoticeDelay = 0;
      const phases: Phase[] = [];
      controller.onPhaseChange = (phase) => phases.push(phase);

      await holdAndRelease(controller);

      expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
      expect(pastes).toEqual([cleaned]);
      // The note goes once the retry answers: nothing is being tried again while the text goes in.
      expect(pastedWhile).toEqual(["transcribing"]);
      expect(controller.phase).toEqual(idle);
      // The same recording, sent again as it was.
      expect(transcription.requests).toHaveLength(2);
      expect(transcription.requests[1]?.body).toBe(transcription.requests[0]?.body);
      expect(phases).toContainEqual({ kind: "retrying", message: retryingMessage });
    });

    test("fails with the server's error once every retry has failed", async () => {
      for (let attempt = 0; attempt < 3; attempt += 1) transcription.enqueue(502, { error: "transcription_failed" });
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      controller.transcriptionRetryDelays = [1, 1];

      await holdAndRelease(controller);

      expect(await eventually(() => settled(controller))).toBe(true);
      expect(transcription.requests).toHaveLength(3);
      expect(pastes).toEqual([]);
      expect(controller.phase).toEqual(failed("Dictation failed. Please try again."));
    });

    /** Waits `transcriptionRetryDelays` between tries. */
    test("waits before each retry", async () => {
      transcription.enqueue(502, { error: "transcription_failed" });
      transcription.enqueue(502, { error: "transcription_failed" });
      transcription.enqueue(200, cleanedReply);
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      controller.transcriptionRetryDelays = [100, 200];
      const sentAt: number[] = [];
      transcription.gate = async () => {
        sentAt.push(performance.now());
      };

      await holdAndRelease(controller);

      expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
      expect(sentAt).toHaveLength(3);
      expect(sentAt[1]! - sentAt[0]!).toBeGreaterThanOrEqual(100 - 5);
      expect(sentAt[2]! - sentAt[1]!).toBeGreaterThanOrEqual(200 - 5);
    });

    test("a request that timed out is not tried again", async () => {
      transcription.gate = async () => {
        throw new TransportError("timeout");
      };
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      controller.transcriptionRetryDelays = [1, 1];

      await holdAndRelease(controller);

      expect(await eventually(() => settled(controller))).toBe(true);
      expect(transcription.requests).toHaveLength(1);
      expect(pastes).toEqual([]);
      expect(controller.phase).toEqual(failed(new TransportError("timeout").message));
    });

    /** Owner, 2026-10-08: "nobody waits for dictation more than 10" seconds. From the release, the
     * dictation's whole wait for its text, every retry included, ends at `transcriptionDeadline`: a
     * server error on every try fails it then, as a request that timed out, retries left or not. */
    test("gives up at its deadline, however many retries are left", async () => {
      for (let attempt = 0; attempt < 100; attempt += 1) transcription.enqueue(502, { error: "transcription_failed" });
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      controller.transcriptionRetryDelays = Array.from({ length: 99 }, () => 50);
      controller.transcriptionDeadline = 400;

      await holdAndRelease(controller);
      const released = performance.now();

      expect(await eventually(() => settled(controller))).toBe(true);
      const waited = performance.now() - released;
      expect(waited).toBeGreaterThanOrEqual(400 - 5);
      expect(waited).toBeLessThan(400 + 300);
      expect(transcription.requests.length).toBeLessThan(20);
      expect(pastes).toEqual([]);
      expect(controller.phase).toEqual(failed(new TransportError("timeout").message));
    });

    /** A request still unanswered at the deadline is called off, and the dictation fails at once. */
    test("a request unanswered at the deadline is called off", async () => {
      transcription.honorsCancel = true;
      transcription.gate = () => new Promise(() => {});
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      controller.transcriptionDeadline = 300;

      await holdAndRelease(controller);

      expect(await eventually(() => settled(controller))).toBe(true);
      expect(transcription.requests).toHaveLength(1);
      expect(transcription.requests[0]?.signal?.aborted).toBe(true);
      expect(pastes).toEqual([]);
      expect(controller.phase).toEqual(failed(new TransportError("timeout").message));
    });

    /** A transcription the deadline gave up on may still be in a retry nothing can call off (the
     * sign-in refresh it waits on takes no signal; here a request that ignores the cancel). Its retry
     * note, due after the deadline or shown before it, and its late answer leave the failure alone,
     * and the next hold starts. */
    test.each([
      { note: "due after the deadline", noticeDelay: 300 },
      { note: "shown before the deadline", noticeDelay: 50 },
    ])("a retry still running past the deadline leaves the failure alone, and the next hold starts (note $note)", async ({ noticeDelay }) => {
      vi.useFakeTimers();
      transcription.enqueue(502, { error: "transcription_failed" });
      transcription.enqueue(200, cleanedReply);
      let tries = 0;
      transcription.gate = () => sleep((tries += 1) === 1 ? 300 : 1_000);
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      controller.transcriptionRetryDelays = [10];
      controller.transcriptionRetryNoticeDelay = noticeDelay;
      controller.transcriptionDeadline = 600;
      const phases: Phase[] = [];
      controller.onPhaseChange = (phase) => phases.push(phase);

      try {
        controller.handle("start");
        await vi.advanceTimersByTimeAsync(config.minimumHoldDuration);
        expect(controller.phase.kind).toBe("listening");
        controller.handle("finish");
        await vi.advanceTimersByTimeAsync(controller.transcriptionDeadline - 1);
        expect(settled(controller)).toBe(false);
        await vi.advanceTimersByTimeAsync(1);

        expect(settled(controller)).toBe(true);
        expect(controller.phase).toEqual(failed(new TransportError("timeout").message));
        expect(phases.some((phase) => phase.kind === "retrying")).toBe(noticeDelay === 50);
        // Past the note's time and the late answer.
        await vi.advanceTimersByTimeAsync(1_500);
        expect(transcription.requests).toHaveLength(2);
        expect(pastes).toEqual([]);
        expect(isResting(controller.phase)).toBe(true);
        controller.handle("start");
        await vi.advanceTimersByTimeAsync(config.minimumHoldDuration);
        expect(controller.phase.kind).toBe("listening");
      } finally {
        controller.handle("cancel");
        vi.useRealTimers();
      }
    });

    /** The deadline counts from the release, not from the upload after the release tail: one shorter
     * than the tail has run out before the answer, however soon after the upload it comes. */
    test("its deadline counts from the release", async () => {
      transcription.enqueue(200, cleanedReply);
      transcription.gate = () => sleep(config.releaseTailDuration / 5);
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      controller.transcriptionDeadline = (config.releaseTailDuration * 2) / 3;

      await holdAndRelease(controller);

      expect(await eventually(() => settled(controller))).toBe(true);
      expect(pastes).toEqual([]);
      expect(controller.phase).toEqual(failed(new TransportError("timeout").message));
    });

    /** Every retry wait fits in the deadline with room for the tries. */
    test("the retries fit in the dictation's deadline", () => {
      const waits = config.transcriptionRetryDelays.reduce((sum, delay) => sum + delay, 0);
      expect(waits).toBeLessThan(config.transcriptionDeadline);
      expect(config.transcriptionDeadline).toBeLessThanOrEqual(10_000);
    });

    test("canceled while it waits to try again, it sends nothing more", async () => {
      transcription.enqueue(502, { error: "transcription_failed" });
      transcription.enqueue(200, cleanedReply);
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      controller.transcriptionRetryDelays = [300];
      controller.transcriptionRetryNoticeDelay = 0;

      await holdAndRelease(controller);
      expect(await eventually(() => controller.phase.kind === "retrying")).toBe(true);
      controller.handle("cancel");
      await sleep(600);

      expect(transcription.requests).toHaveLength(1);
      expect(pastes).toEqual([]);
      expect(controller.phase).toEqual(idle);
    });

    /** A brief rate limit only makes the dictation take a moment longer: the pill says nothing of a
     * retry that answers before `transcriptionRetryNoticeDelay`. */
    test("a retry that answers before the notice delay never shows the note", async () => {
      transcription.enqueue(503, { error: "transcription_unavailable" });
      transcription.enqueue(503, { error: "transcription_unavailable" });
      transcription.enqueue(200, cleanedReply);
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      controller.transcriptionRetryDelays = [1, 1];
      controller.transcriptionRetryNoticeDelay = 10_000;
      const phases: Phase[] = [];
      controller.onPhaseChange = (phase) => phases.push(phase);

      await holdAndRelease(controller);

      expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
      expect(transcription.requests).toHaveLength(3);
      expect(pastes).toEqual([cleaned]);
      expect(phases.map((phase) => phase.kind)).not.toContain("retrying");
    });

    /** From the first server error until a retry answers, the controller says it is retrying, the note
     * or not, so the thinking circle can turn purple before the note shows (owner, 2026-10-02). */
    test("says it is retrying from the first server error until a retry answers", async () => {
      transcription.enqueue(503, { error: "transcription_unavailable" });
      transcription.enqueue(200, cleanedReply);
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      controller.transcriptionRetryDelays = [300];
      controller.transcriptionRetryNoticeDelay = 10_000;
      expect(controller.isRetrying).toBe(false);
      // What the overlay is told, as each change notifies it.
      const told: string[] = [];
      controller.observe(() => told.push(`${controller.phase.kind}:${controller.isRetrying}`));

      await holdAndRelease(controller);

      expect(await eventually(() => told.includes("transcribing:true"))).toBe(true);
      expect(controller.isRetrying).toBe(true);
      expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
      expect(controller.isRetrying).toBe(false);
      // Told when the retry answers, not only when the dictation ends.
      expect(told.slice(told.indexOf("transcribing:true"))).toContain("transcribing:false");
      expect(told.at(-1)?.endsWith(":false")).toBe(true);
    });

    /** A dictation that fails with no retry left stops saying it is retrying. */
    test("stops saying it is retrying when the retries run out", async () => {
      transcription.enqueue(503, { error: "transcription_unavailable" });
      transcription.enqueue(503, { error: "transcription_unavailable" });
      const { controller } = makeController({ capture: new CountingCapture(true) });
      controller.transcriptionRetryDelays = [1];
      controller.transcriptionRetryNoticeDelay = 10_000;

      await holdAndRelease(controller);

      expect(await eventually(() => controller.phase.kind === "failed")).toBe(true);
      expect(controller.isRetrying).toBe(false);
    });

    /** The circle is purple only while this dictation has hit a server error: a canceled dictation's
     * retry still in flight neither shows on the next dictation nor, answering late, clears the next
     * one's own retry (owner, 2026-10-02). */
    test("a canceled dictation's retry neither shows on nor clears the next dictation's", async () => {
      // Replies go in the order the requests pass the gate: the first dictation's retry (2) is held
      // while the second dictation's first request (3) fails and its retry (4) is held.
      transcription.enqueue(503, { error: "transcription_unavailable" });
      transcription.enqueue(503, { error: "transcription_unavailable" });
      transcription.enqueue(200, cleanedReply);
      transcription.enqueue(200, cleanedReply);
      const staleRetry = deferred<void>();
      const ownRetry = deferred<void>();
      transcription.gate = async () => {
        const sent = transcription.requests.length;
        if (sent === 2) await staleRetry.promise;
        if (sent === 4) await ownRetry.promise;
      };
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      controller.transcriptionRetryDelays = [1];
      controller.transcriptionRetryNoticeDelay = 10_000;

      await holdAndRelease(controller);
      expect(await eventually(() => transcription.requests.length === 2 && controller.isRetrying)).toBe(true);
      controller.handle("cancel");
      expect(controller.isRetrying).toBe(false);

      // What the overlay is told for the second dictation, as each change notifies it.
      const told: string[] = [];
      controller.observe(() => told.push(`${controller.phase.kind}:${controller.isRetrying}`));
      await holdAndRelease(controller);
      expect(await eventually(() => transcription.requests.length === 4)).toBe(true);
      expect(controller.isRetrying).toBe(true);
      const transcribing = told.filter((entry) => entry.startsWith("transcribing:"));
      expect(transcribing[0]).toBe("transcribing:false");
      expect(transcribing).toContain("transcribing:true");
      expect(told.every((entry) => entry.startsWith("transcribing:") || entry.endsWith(":false"))).toBe(true);
      staleRetry.resolve();
      await sleep(50);
      expect(controller.isRetrying).toBe(true);

      ownRetry.resolve();
      expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
      expect(controller.isRetrying).toBe(false);
    });

    /** The note comes up once the retries have gone on for `transcriptionRetryNoticeDelay` since the
     * first failure, not at the failure, and stays until a retry answers. */
    test("shows the note once the notice delay has passed since the first failure", async () => {
      transcription.enqueue(502, { error: "transcription_failed" });
      transcription.enqueue(502, { error: "transcription_failed" });
      transcription.enqueue(200, cleanedReply);
      const pastes: string[] = [];
      const pastedWhile: Phase["kind"][] = [];
      const { controller } = makeController({
        capture: new CountingCapture(true),
        paste: async (text) => {
          pastedWhile.push(controller.phase.kind);
          pastes.push(text);
        },
      });
      controller.transcriptionRetryDelays = [100, 300];
      controller.transcriptionRetryNoticeDelay = 200;
      const sentAt: number[] = [];
      transcription.gate = async () => {
        sentAt.push(performance.now());
      };
      const retryingAt: number[] = [];
      controller.onPhaseChange = (phase) => {
        if (phase.kind === "retrying") retryingAt.push(performance.now());
      };

      await holdAndRelease(controller);

      expect(await eventually(() => pastes.length === 1 && settled(controller))).toBe(true);
      expect(sentAt).toHaveLength(3);
      // Shown once, the notice delay after the first failure: during the second wait, not at either failure.
      expect(retryingAt).toHaveLength(1);
      expect(retryingAt[0]! - sentAt[0]!).toBeGreaterThanOrEqual(200 - 5);
      expect(retryingAt[0]!).toBeGreaterThan(sentAt[1]!);
      expect(retryingAt[0]!).toBeLessThan(sentAt[2]!);
      expect(pastedWhile).toEqual(["transcribing"]);
    });

    /** Answered, failed or canceled before the notice delay, the note never comes up over what follows. */
    test.each([
      ["every retry failed", "fails"],
      ["canceled while it waits", "cancel"],
    ] as const)("the note never comes up later once %s", async (_, ending) => {
      for (let attempt = 0; attempt < 3; attempt += 1) transcription.enqueue(502, { error: "transcription_failed" });
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      controller.transcriptionRetryDelays = ending === "fails" ? [1, 1] : [300];
      controller.transcriptionRetryNoticeDelay = 150;
      const phases: Phase[] = [];
      controller.onPhaseChange = (phase) => phases.push(phase);

      await holdAndRelease(controller);
      if (ending === "cancel") {
        expect(await eventually(() => transcription.requests.length === 1)).toBe(true);
        controller.handle("cancel");
      }
      expect(await eventually(() => settled(controller))).toBe(true);
      const ended = controller.phase;
      await sleep(300);

      expect(phases.map((phase) => phase.kind)).not.toContain("retrying");
      expect(controller.phase).toEqual(ended);
      expect(ended).toEqual(ending === "fails" ? failed("Dictation failed. Please try again.") : idle);
      expect(pastes).toEqual([]);
    });

    /** Canceled while a retry's request is still out (a token refresh, or a reply already on its way,
     * does not stop for the cancel), the note's time can come before that request settles: the note
     * never comes up, over the idle pill or over the next dictation's. */
    test("the note never comes up over what follows a cancel while a retry is still out", async () => {
      transcription.enqueue(502, { error: "transcription_failed" });
      transcription.enqueue(200, cleanedReply);
      const held = deferred<void>();
      transcription.gate = async () => {
        if (transcription.requests.length === 2) await held.promise;
      };
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      controller.transcriptionRetryDelays = [1];
      controller.transcriptionRetryNoticeDelay = 100;
      const phases: Phase[] = [];
      controller.onPhaseChange = (phase) => phases.push(phase);

      await holdAndRelease(controller);
      expect(await eventually(() => transcription.requests.length === 2)).toBe(true);
      controller.handle("cancel");
      expect(controller.phase).toEqual(idle);
      // The next dictation starts before the old note's time comes, and is still held when it does.
      controller.handle("start");
      await sleep(250);
      const next = controller.phase.kind;
      held.resolve();
      controller.handle("cancel");
      await sleep(50);

      expect(phases.map((phase) => phase.kind)).not.toContain("retrying");
      expect(["arming", "listening"]).toContain(next);
      expect(controller.phase).toEqual(idle);
      expect(pastes).toEqual([]);
    });

    /** A retry that answers after the dictation was canceled, the note already up, leaves the pill
     * as the cancel left it, not transcribing. */
    test("a retry that answers after a cancel leaves the pill as the cancel left it", async () => {
      transcription.enqueue(502, { error: "transcription_failed" });
      transcription.enqueue(200, cleanedReply);
      const held = deferred<void>();
      transcription.gate = async () => {
        if (transcription.requests.length === 2) await held.promise;
      };
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      controller.transcriptionRetryDelays = [1];
      controller.transcriptionRetryNoticeDelay = 0;

      await holdAndRelease(controller);
      expect(await eventually(() => transcription.requests.length === 2 && controller.phase.kind === "retrying")).toBe(true);
      controller.handle("cancel");
      held.resolve();
      await sleep(100);

      expect(controller.phase).toEqual(idle);
      expect(pastes).toEqual([]);
    });

    /** The server's error can still arrive after the dictation was canceled: it is not tried again,
     * and the pill never says it is. */
    test("a server error answered after a cancel is not tried again", async () => {
      transcription.enqueue(502, { error: "transcription_failed" });
      transcription.enqueue(200, cleanedReply);
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      controller.transcriptionRetryDelays = [1, 1];
      const phases: Phase[] = [];
      controller.onPhaseChange = (phase) => phases.push(phase);
      transcription.gate = async () => {
        if (transcription.requests.length === 1) controller.handle("cancel");
      };

      await holdAndRelease(controller);
      await sleep(200);

      expect(transcription.requests).toHaveLength(1);
      expect(pastes).toEqual([]);
      expect(phases.map((phase) => phase.kind)).not.toContain("retrying");
      expect(controller.phase).toEqual(idle);
    });
  });

  /** A transcript answered after a cancel is not the user's text: it pastes nothing and marks no
   * dictionary word used (ADR-DESK-038). */
  test("a transcript answered after a cancel marks no word used", async () => {
    transcription.enqueue(200, cleanedReply);
    const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
    transcription.gate = async () => {
      controller.handle("cancel");
    };

    await holdAndRelease(controller);
    expect(await eventually(() => transcription.requests.length === 1)).toBe(true);
    await sleep(50);

    expect(pastes).toEqual([]);
    expect(used).toEqual([]);
  });

  /** Canceled while the request runs, the cleanup with it (another key pressed while the hotkey is
   * held): the request is canceled right away and its result is not pasted. */
  test("a dictation canceled during its request pastes nothing", async () => {
    transcription.enqueue(200, cleanedReply);
    const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
    let canceledAfter: number | null = null;
    transcription.gate = async (asked) => {
      const started = performance.now();
      controller.handle("cancel");
      try {
        await sleep(5_000, asked.signal);
      } catch {
        canceledAfter = performance.now() - started;
      }
    };

    await holdAndRelease(controller);

    expect(await eventually(() => canceledAfter !== null)).toBe(true);
    await sleep(50);
    expect(transcription.requests).toHaveLength(1);
    expect(pastes).toEqual([]);
    expect(controller.phase).toEqual(idle);
    expect(canceledAfter ?? 60_000).toBeLessThan(1_000);
  });

  /** The user signed out and into another account while the request ran: the transcription and its
   * cleanup ran together under the account signed in at the upload, so the cleaned text is that
   * account's, and nothing goes out under the other one (ADR-DESK-008). */
  test("an account switch during the request sends nothing under the other account", async () => {
    const account = signedIn(auth);
    transcription.enqueue(200, cleanedReply);
    transcription.gate = async () => {
      account.signOut();
      account.adopt(Fixtures.session({ access: "access-b", refresh: "refresh-b", userID: "user-2" }));
    };
    const { controller, pastes } = makeController({ account, capture: new CountingCapture(true) });

    await holdAndRelease(controller);
    expect(await eventually(() => pastes.length > 0)).toBe(true);

    expect(account.session?.userID).toBe("user-2");
    expect(transcription.authorizations).toEqual(["Bearer access-1"]);
    expect(completions.requests).toHaveLength(0);
    expect(pastes).toEqual([cleaned]);
  });

  describe("key-down to paste", () => {
    /** Until the user consents in the welcome wizard, holding the key records nothing, reads no
     * screen and sends nothing; it says why. Consent is asked at every key-down. */
    test("without consent nothing is recorded, read or sent", async () => {
      prefs.value = { ...prefs.value, hasConsented: false };
      const capture = new CountingCapture();
      const { controller, pastes } = makeController({ capture });
      let reads = 0;
      controller.captureContext = () => {
        reads += 1;
        return null;
      };
      const blocked = failed("Finish setting up TabMail Voice from its menu to dictate.");

      controller.handle("start");
      controller.handle("finish");
      await sleep(100);
      expect(controller.phase).toEqual(blocked);
      expect([capture.starts, reads, transcription.requests.length, completions.requests.length, pastes.length]).toEqual([0, 0, 0, 0, 0]);

      prefs.value = { ...prefs.value, hasConsented: true };
      controller.handle("start");
      expect(controller.phase).toEqual(arming);
      expect(capture.starts).toBe(1);
      expect(reads).toBe(1);
      controller.handle("cancel");

      // Withdrawing consent later blocks the next dictation too: an earlier agreement doesn't outlive it.
      prefs.value = { ...prefs.value, hasConsented: false };
      controller.handle("start");
      controller.handle("finish");
      await sleep(100);
      expect(controller.phase).toEqual(blocked);
      expect([capture.starts, reads, transcription.requests.length, completions.requests.length, pastes.length]).toEqual([1, 1, 0, 0, 0]);
    });

    /** Everything else a dictation needs is checked at key-down too, before anything is recorded,
     * read or sent; the overlay says what is missing. */
    test.each<[string, () => Parameters<typeof makeController>[0], string]>([
      ["signed out", () => ({ account: signedIn(auth, null) }), "Sign in to TabMail in Settings to dictate."],
      ["without the microphone", () => ({ microphone: "denied" }), "Allow microphone access in TabMail Voice's menu to dictate."],
      ["without Accessibility", () => ({ accessibility: false }), "Allow Accessibility access in TabMail Voice's menu so dictation can type for you."],
    ])("%s nothing is recorded, read or sent", async (_, options, message) => {
      const capture = new CountingCapture(true);
      const { controller, pastes } = makeController({ ...options(), capture });
      let reads = 0;
      controller.captureContext = () => {
        reads += 1;
        return null;
      };
      transcription.enqueue(200, { text: transcript });

      controller.handle("start");
      controller.handle("finish");
      await sleep(100);

      expect(controller.phase).toEqual(failed(message));
      expect([capture.starts, reads, transcription.requests.length, completions.requests.length, pastes.length]).toEqual([0, 0, 0, 0, 0]);
    });

    /** The saved sign-in couldn't be read at launch: a dictation reads it again as it starts, before the settings
     * it uses, which follow the account, and goes on signed in. */
    test("a dictation reads a saved sign-in again that couldn't be read at launch", async () => {
      const store = new InMemorySessionStore(Fixtures.session());
      store.refusesLoad = true;
      const account = new AccountModel(new AuthClient(auth.transport), store);
      const capture = new CountingCapture(true);
      const { controller } = makeController({ account, capture });

      controller.handle("start");
      expect([controller.phase, capture.starts]).toEqual([failed("Sign in to TabMail in Settings to dictate."), 0]);

      store.refusesLoad = false;
      const signedInAtSettings: boolean[] = [];
      const { value } = prefs;
      prefs = {
        get value() {
          signedInAtSettings.push(account.isSignedIn);
          return value;
        },
      };
      controller.handle("start");
      expect([account.email, controller.phase.kind, capture.starts]).toEqual([Fixtures.email, "arming", 1]);
      expect(signedInAtSettings[0]).toBe(true);
      controller.handle("cancel");
    });

    /** Canceled while the transcription runs: nothing is cleaned up or pasted, and the overlay just
     * goes, with no error for the user's own cancel (not even "nothing heard"), whether the reply
     * still arrives or the request fails as canceled. */
    test.each([
      ["whose reply arrives anyway", false, transcript],
      ["whose empty reply arrives anyway", false, "  "],
      ["whose request fails as canceled", true, transcript],
    ])("a dictation canceled during the transcription %s shows nothing", async (_, honorsCancel, heard) => {
      transcription.honorsCancel = honorsCancel;
      transcription.enqueue(200, { text: heard });
      completions.enqueue(200, cleanedStream);
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      const phases: Phase[] = [];
      transcription.gate = async () => {
        controller.onPhaseChange = (phase) => phases.push(phase);
        controller.handle("cancel");
      };

      await holdAndRelease(controller);

      expect(await eventually(() => transcription.requests.length === 1)).toBe(true);
      await sleep(200);
      expect(phases).toEqual([idle]);
      expect(completions.requests).toHaveLength(0);
      expect(pastes).toEqual([]);
    });

    /** A hold started while the canceled dictation's request is still failing keeps its microphone:
     * the older dictation's end doesn't stop the newer one. */
    test("a hold right after a cancel during the transcription keeps listening", async () => {
      transcription.honorsCancel = true;
      transcription.enqueue(200, { text: transcript });
      const capture = new CountingCapture(true);
      const { controller } = makeController({ capture });
      transcription.gate = async () => {
        controller.handle("cancel");
        controller.handle("start");
      };

      await holdAndRelease(controller);

      expect(await eventually(() => controller.phase.kind === "listening")).toBe(true);
      await sleep(200);
      expect(controller.phase).toEqual(listening);
      expect(capture.events.at(-1)).toBe("start");
      controller.handle("cancel");
    });

    /** Canceled while the sign-in is refreshed, before the recording goes out: the recording is
     * never sent. The real transport, against a server on the loopback interface. */
    test("a dictation canceled during a sign-in refresh sends nothing", async () => {
      const uploads: string[] = [];
      const server = createServer((incoming, response) => {
        uploads.push(incoming.url ?? "");
        response.end(JSON.stringify({ text: transcript }));
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        prefs.value = { ...prefs.value, backendURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
        const account = signedIn(auth, Fixtures.session({ expiresIn: config.tokenRefreshLeewaySeconds / 2 }));
        auth.enqueue(200, Fixtures.sessionJSON({ access: "access-2", refresh: "refresh-2" }));
        const { controller, pastes } = makeController({ account, capture: new CountingCapture(true), transcriptionTransport: liveTransport });
        // The key-down warm-up starts the refresh; the upload waits for the same one, and is canceled
        // while it does.
        auth.gate = async () => {
          await eventually(() => controller.phase.kind === "transcribing");
          controller.handle("cancel");
        };

        await holdAndRelease(controller);

        expect(await eventually(() => auth.requests.length === 1 && controller.phase.kind === "idle")).toBe(true);
        await sleep(300);
        expect(uploads).toEqual([]);
        expect(pastes).toEqual([]);
        expect(controller.phase).toEqual(idle);
      } finally {
        server.closeAllConnections();
        server.close();
      }
    });

    /** The screen is read at key-down; the upload waits up to `contextWait` for it and sends it with the
     * recording, for the backend's cleanup. */
    test("cleans up with the screen read at key-down", async () => {
      transcription.enqueue(200, cleanedReply);
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      const read = deferred<ScreenContext | null>();
      const readStarted: { phase: Phase; transcriptions: number }[] = [];
      controller.captureContext = () => {
        readStarted.push({ phase: controller.phase, transcriptions: transcription.requests.length });
        return read.promise;
      };
      controller.contextWait = 30_000;

      await holdAndRelease(controller);
      // Read once, at key-down: before the overlay is revealed and before anything is sent.
      expect(readStarted).toEqual([{ phase: arming, transcriptions: 0 }]);
      // Longer than the default wait: using the default instead of the override loses this screen.
      await sleep(config.contextWait * 2);
      expect(transcription.requests).toHaveLength(0);
      expect(pastes).toEqual([]);
      read.resolve(screen("A"));

      expect(await eventually(() => controller.phase.kind === "idle" && pastes.length > 0)).toBe(true);
      expect(pastes).toEqual([cleaned]);
      expect(transcription.requests).toHaveLength(1);
      expect(cleanupVars(0)?.app_name).toBe("Example Notes A");
      expect(cleanupVars(0)?.screen_text).toContain("Agenda A");
      expect(completions.requests).toHaveLength(0);
    });

    /** The debug log file gets what was heard, what the cleanup made of it and what was pasted
     * (ADR-DESK-015), after the backend clients' own entries. */
    test("a dictation logs its transcript, cleaned text and paste", async () => {
      transcription.enqueue(200, cleanedReply);

      const entries = steps(await loggedContent(async () => {
        await dictate();
      }));

      expect(entries.map((entry) => entry.label)).toEqual(["Transcript (dictation)", "DictationCleanup: cleaned text", "DictationController: pasting"]);
      expect(entries.map((entry) => entry.text)).toEqual([transcript, cleaned, cleaned]);
    });

    /** Canceled while its screen is still being read, during the release tail or in the upload's
     * wait for the read after it: nothing is sent or pasted, and the next dictation is cleaned up
     * with its own screen. */
    test.each([
      ["during the release tail", config.releaseTailDuration / 2],
      ["during the upload's wait", config.releaseTailDuration + 200],
    ])("a dictation canceled while its screen is read is not sent (%s)", async (_, cancelAfter) => {
      transcription.enqueue(200, cleanedReply);
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      const first = deferred<ScreenContext | null>();
      controller.captureContext = () => first.promise;
      controller.contextWait = 5_000;

      await holdAndRelease(controller);
      await sleep(cancelAfter);
      controller.handle("cancel");
      first.resolve(screen("A"));
      await sleep(200);
      expect(transcription.requests).toHaveLength(0);
      expect(pastes).toEqual([]);
      expect(controller.phase).toEqual(idle);

      controller.captureContext = async () => screen("B");
      await holdAndRelease(controller);

      expect(await eventually(() => controller.phase.kind === "idle" && pastes.length > 0)).toBe(true);
      expect(pastes).toEqual([cleaned]);
      expect(transcription.requests).toHaveLength(1);
      expect(cleanupVars(0)?.app_name).toBe("Example Notes B");
    });

    /** The screen read is best effort: not done within the app's own `contextWait`, the recording goes
     * without it rather than waiting. */
    test("a screen read not done in time is left out", async () => {
      transcription.enqueue(200, cleanedReply);
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      const read = deferred<ScreenContext | null>();
      controller.captureContext = () => read.promise;

      await holdAndRelease(controller);
      const released = performance.now();
      expect(await eventually(() => transcription.requests.length === 1)).toBe(true);
      // Slack for a loaded runner, far below a wait that would hold the dictation for a slow app.
      expect(performance.now() - released).toBeLessThan(config.releaseTailDuration + config.contextWait + 3_000);

      expect(await eventually(() => controller.phase.kind === "idle" && pastes.length > 0)).toBe(true);
      expect(pastes).toEqual([cleaned]);
      expect(cleanupVars(0)?.app_name).toBe("");
      expect(cleanupVars(0)?.screen_text).toBe("");
      read.resolve(null);
    });

    /** A screen read not done within `contextWait` is asked to stop (ADR-DESK-053): what it read so
     * far, answered within as long again, goes with the recording like a whole read. */
    test("a screen read not done in time is stopped, and what it read so far is sent", async () => {
      transcription.enqueue(200, cleanedReply);
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      const read = deferred<ScreenContext | null>();
      const stops: Promise<ScreenRead | null>[] = [];
      controller.captureContext = () => read.promise;
      controller.stopContext = (stopped) => {
        stops.push(stopped);
        read.resolve(blankScreen({ appName: "Example Notes A", windowTitle: "Launch with Brevalle Labs", renderedText: "» Ask Kaelthorne Drake ‸" }));
      };

      await holdAndRelease(controller);

      expect(await eventually(() => controller.phase.kind === "idle" && pastes.length > 0)).toBe(true);
      expect(stops).toEqual([read.promise]);
      expect(pastes).toEqual([cleaned]);
      expect(cleanupVars(0)?.app_name).toBe("Example Notes A");
      expect(transcription.body(0).vocabulary).toEqual(["Brevalle", "Labs", "Kaelthorne", "Drake"]);
    });

    /** A dictation cancelled while its upload waits for the keyboard's language, then a new hold:
     * when the old wait ends, the old upload never stops the new hold's screen read (it holds its
     * own), so the new hold's screen is read whole. Either way round: language read before or
     * after the cancel. */
    test.each([false, true])("an abandoned upload never stops a newer hold's screen read (language pending at cancel: %s)", async (pending) => {
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      const language = deferred<string | null>();
      let languages = 0;
      const deps = (controller as unknown as { deps: DictationDependencies }).deps;
      deps.keyboardLanguage = () => (++languages === 1 ? language.promise : Promise.resolve(null));
      const older = deferred<ScreenContext | null>();
      const newer = deferred<ScreenContext | null>();
      let captures = 0;
      controller.captureContext = () => (++captures === 1 ? older.promise : newer.promise);
      controller.contextWait = 5;
      const stops: Promise<ScreenRead | null>[] = [];
      controller.stopContext = (stopped) => {
        stops.push(stopped);
        if (stopped === newer.promise) newer.resolve(screen("newer, stopped"));
      };

      await holdAndRelease(controller);
      expect(await eventually(() => (controller as unknown as { upload: unknown }).upload !== null)).toBe(true);
      if (!pending) {
        language.resolve(null);
        await sleep(0);
      }
      controller.cancel();
      controller.handle("start");
      expect(await eventually(() => controller.phase.kind === "listening")).toBe(true);
      expect(captures).toBe(2);
      language.resolve(null);
      await sleep(40);

      expect(stops).not.toContain(newer.promise);
      expect(controller.phase.kind).toBe("listening");
      expect(pastes).toEqual([]);
      expect(transcription.requests).toEqual([]);
      controller.cancel();
      older.resolve(null);
      newer.resolve(null);
    });

    /** A read done in time is never asked to stop. */
    test("a screen read done in time is not stopped", async () => {
      transcription.enqueue(200, cleanedReply);
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      const stops: unknown[] = [];
      controller.captureContext = async () => screen("A");
      controller.stopContext = (stopped) => void stops.push(stopped);

      await holdAndRelease(controller);

      expect(await eventually(() => controller.phase.kind === "idle" && pastes.length > 0)).toBe(true);
      expect(cleanupVars(0)?.app_name).toBe("Example Notes A");
      expect(stops).toEqual([]);
    });

    /** A screen read done after the release, within the app's own `contextWait`, still goes with the
     * recording: to the cleanup, and its names and terms to the vocabulary. */
    test("a screen read done just after the release is sent", async () => {
      transcription.enqueue(200, cleanedReply);
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      const read = deferred<ScreenContext | null>();
      controller.captureContext = () => read.promise;

      await holdAndRelease(controller);
      // Past the release tail: during the upload's wait for the read.
      void sleep(config.releaseTailDuration + config.contextWait / 5).then(() =>
        read.resolve(blankScreen({ appName: "Example Notes A", windowTitle: "Launch with Brevalle Labs", renderedText: "» Ask Kaelthorne Drake ‸" })));

      expect(await eventually(() => controller.phase.kind === "idle" && pastes.length > 0)).toBe(true);
      expect(pastes).toEqual([cleaned]);
      expect(cleanupVars(0)?.app_name).toBe("Example Notes A");
      expect(transcription.body(0).vocabulary).toEqual(["Brevalle", "Labs", "Kaelthorne", "Drake"]);
    });
  });

  describe("direct-agent startup outcomes", () => {
    test.each([
      ["startAgent", false], ["startAgentHandsFree", false], ["reused", false],
      ["startAgent", true], ["startAgentHandsFree", true], ["reused", true],
    ] as const)("%s exposes the eventual tool while listening and delivers it; selection=%s", async (action, selection) => {
      const capture = new CountingCapture(true);
      const { controller, pastes, copies, history } = makeController({ capture });
      const context = deferred<ScreenContext>();
      controller.captureContext = () => context.promise;
      transcription.enqueue(200, { text: "Write the result." });
      completions.enqueue(200, writes(selection ? "edit" : "compose", "Final result."));
      if (action === "reused") {
        controller.handle("start");
        controller.handle("finish");
        controller.handle("startAgentHandsFree");
      } else controller.handle(action);
      expect(controller.mode).toBe("agent");
      expect(controller.tools).toEqual([]);
      expect(capture.starts).toBe(1);
      context.resolve(selection ? selectionScreen("old words") : screen("START"));
      expect(await eventually(() => controller.phase.kind === "listening")).toBe(true);
      const tool = selection ? "edit" : "compose";
      expect(await eventually(() => controller.tools.includes(tool))).toBe(true);
      expect(controller.tools).toEqual([tool, "answer"]);
      expect(transcription.requests).toHaveLength(0);
      expect(completions.requests).toHaveLength(0);
      controller.handle("toggleMode");
      expect(controller.mode).toBe("dictation");
      expect(controller.tools).toEqual([]);
      controller.handle("toggleMode");
      expect(controller.mode).toBe("agent");
      expect(controller.tools).toEqual([tool, "answer"]);
      controller.handle("finish");
      expect(await eventually(() => settled(controller) && pastes.length === 1)).toBe(true);
      expect(controller.phase).toEqual(idle);
      expect(pastes).toEqual(["Final result."]);
      expect(copies).toEqual([]);
      expect(history.entries.map((entry) => entry.text)).toEqual(["Final result."]);
      expect(completionsVars(0)?.content).toBe("system_prompt_desktop_agent_loop");
      expect(completionsVars(0)?.user_request).toBe("Write the result.");
      expect(capture.starts).toBe(1);
      expect(capture.stops).toBeGreaterThan(0);
    });
  });


  test.each([
    ["startAgent", false], ["startAgentHandsFree", false], ["reused", false],
    ["startAgent", true], ["startAgentHandsFree", true], ["reused", true],
  ] as const)("%s streams before release and delivers in final mode; switch=%s", async (action, switchToDictation) => {
    const capture = new CountingCapture();
    const { controller, pastes, copies, history } = makeController({ capture });
    controller.captureContext = async () => screen("STREAM");
    transcription.enqueue(200, { text: "raw first", cleaned_text: "Clean first." });
    transcription.enqueue(200, { text: "raw second", cleaned_text: "Clean second." });
    completions.enqueue(200, switchToDictation ? Fixtures.reply("Final result.") : writes("compose", "Final result."));
    try {
      if (action === "reused") { controller.handle("start"); controller.handle("finish"); controller.handle("startAgentHandsFree"); }
      else controller.handle(action);
      expect(await eventually(() => controller.phase.kind === "listening")).toBe(true);
      expect(await eventually(() => controller.tools.includes("compose"))).toBe(true);
      const rand = random(9876);
      capture.feed(concat(speech(12, rand), room(1.5, rand), speech(3, rand)));
      expect(await eventually(() => transcription.requests.length === 1)).toBe(true);
      expect(controller.mode).toBe("agent");
      expect(controller.phase.kind).toBe("listening");
      expect(pastes).toEqual([]); expect(history.entries).toEqual([]); expect(completions.requests).toHaveLength(0);
      expect(transcription.body(0).cleanup).toMatchObject({ app_name: "Example Notes STREAM" });
      if (switchToDictation) { controller.handle("toggleMode"); expect(controller.tools).toEqual([]); }
      controller.handle("finish");
      expect(await eventually(() => controller.phase.kind === "idle" && pastes.length === 1)).toBe(true);
      expect(pastes).toEqual(["Final result."]); expect(copies).toEqual([]);
      expect(history.entries.map((entry) => entry.text)).toEqual(["Final result."]);
      expect(capture.starts).toBe(1); expect(capture.stops).toBeGreaterThan(0);
      expect(transcription.requests).toHaveLength(2); expect(completions.requests).toHaveLength(1);
      expect(completions.message(0)).toMatchObject(switchToDictation
        ? { content: "system_prompt_dictate_cleanup", dictation: "Clean first. Clean second." }
        : { content: "system_prompt_desktop_agent_loop", user_request: "raw first raw second" });
    } finally { controller.handle("cancel"); }
  });

  describe("agent mode (Space during the hold)", () => {
    /** One agent-mode request, spoken over `context`: the controller, what was pasted, and every phase
     * it went through. `prepare` runs on the controller before the hold. */
    async function carryOut(
      context: ScreenRead | null,
      thunderbird?: FakeThunderbird,
      prepare: (controller: DictationController) => void = () => {},
      options: { account?: AccountModel; paste?: DictationDependencies["paste"]; frontmostApp?: () => Promise<number | null>; connectorTools?: ConnectorTool[]; aiSettings?: { readonly aiOffLine: string | null }; privacyKeys?: DictationDependencies["privacyKeys"] } = {},
    ): Promise<{ controller: DictationController; pastes: string[]; phases: Phase[] }> {
      const { controller, pastes } = makeController({ capture: new CountingCapture(true), thunderbird, ...options });
      const phases: Phase[] = [];
      controller.onPhaseChange = (phase) => phases.push(phase);
      controller.captureContext = () => (context ? Promise.resolve(context) : null);
      prepare(controller);
      await holdAndRelease(controller, "agent");
      expect(await eventually(() => settled(controller))).toBe(true);
      return { controller, pastes, phases };
    }

    /** With the screen hidden for privacy, agent mode is as with no selection (Compose), and its
     * tool is told the screen is hidden, so it does not answer from an earlier screen; a screen
     * that was only not read says nothing. */
    test.each([true, false])("agent mode tells its tool the screen is hidden for privacy (hidden: %s)", async (hidden) => {
      transcription.enqueue(200, { text: request });
      completions.enqueue(200, writes("compose", "We ship on Friday."));

      const { controller, pastes } = await carryOut(hidden ? { hidden: true } : null, undefined, (controller) => {
        if (!hidden) controller.captureContext = async () => null;
      });

      expect(controller.tools).toEqual(["compose", "answer"]);
      expect(pastes).toEqual(["We ship on Friday."]);
      expect(completions.requests).toHaveLength(1);
      expect(completionsVars(0)?.screen_text).toBe(hidden ? screenHiddenNote : "");
      expect(completionsVars(0)?.app_name).toBe("");
      expect(transcription.body(0).vocabulary).toBeUndefined();
    });

    /** The loop is offered the selection's writing tool beside Answer, and pastes with it. */
    test("agent mode edits the selection in place", async () => {
      transcription.enqueue(200, { text: request });
      completions.enqueue(200, writes("edit", "Could we ship on Friday?"));

      const { controller, pastes, phases } = await carryOut(selectionScreen("Ship it Friday or else.\n"));

      // Pasted over the selection, keeping the selected line's line break; never the request itself.
      expect(pastes).toEqual(["Could we ship on Friday?\n"]);
      expect(controller.phase).toEqual(idle);
      expect(controller.mode).toBe("agent");
      expect(controller.tools).toEqual(["edit", "answer"]);
      expect(phases).toContainEqual(running("edit"));
      expect(completions.requests).toHaveLength(1);
      expect(completionsVars(0)?.content).toBe("system_prompt_desktop_agent_loop");
      expect(completions.body(0).available_tools).toEqual(["date_to_day", "time_delta", "confirmation_answer", "memory_search", "memory_read", "kb_add", "kb_del", "edit"]);
      expect(completionsVars(0)?.user_request).toBe(request);
      expect(completionsVars(0)?.selected_text).toBe("Ship it Friday or else.\n");
    });

    /** The writing tool may read the whole window too (`screen_read`): an Edit or a Compose may need
     * more of the window than it shows. */
    test("agent mode offers the whole window", async () => {
      transcription.enqueue(200, { text: request });
      completions.enqueue(200, writes("edit", "Could we ship on Friday?"));

      await carryOut(selectionScreen("Ship it Friday or else."), undefined, (controller) => {
        controller.captureWindow = async () => selectionScreen("Ship it Friday or else.");
      });

      expect(completions.body(0).available_tools).toEqual(["date_to_day", "time_delta", "confirmation_answer", "memory_search", "memory_read", "kb_add", "kb_del", "screen_read", "edit"]);
    });

    /** Agent mode logs the request, the text its tool wrote (fitted to the selection) and the paste. */
    test("agent mode logs the request, the written text and the paste", async () => {
      transcription.enqueue(200, { text: request });
      completions.enqueue(200, writes("edit", "Could we ship on Friday?"));

      const entries = steps(await loggedContent(async () => {
        await carryOut(selectionScreen("Ship it Friday or else.\n"));
      }));

      expect(entries.map((entry) => entry.label)).toEqual(["Transcript (agent)", "DesktopAgent: edit wrote", "DictationController: pasting"]);
      expect(entries.map((entry) => entry.text)).toEqual([request, "Could we ship on Friday?\n", "Could we ship on Friday?\n"]);
    });


    test("agent mode composes at the caret with nothing selected", async () => {
      transcription.enqueue(200, { text: "write that we ship on Friday" });
      completions.enqueue(200, writes("compose", "We ship on Friday."));

      let result: Awaited<ReturnType<typeof carryOut>> | undefined;
      const entries = steps(await loggedContent(async () => {
        result = await carryOut(selectionScreen(""));
      }));
      if (!result) throw new Error("no result");
      const { controller, pastes, phases } = result;

      expect(pastes).toEqual(["We ship on Friday."]);
      // The debug log file gets the request, the text Compose wrote and the paste (ADR-DESK-015).
      expect(entries.map((entry) => entry.label)).toEqual(["Transcript (agent)", "DesktopAgent: compose wrote", "DictationController: pasting"]);
      expect(entries.map((entry) => entry.text)).toEqual(["write that we ship on Friday", "We ship on Friday.", "We ship on Friday."]);
      expect(controller.tools).toEqual(["compose", "answer"]);
      expect(phases).toContainEqual(running("compose"));
      expect(completionsVars(0)?.content).toBe("system_prompt_desktop_agent_loop");
      // The spoken request was transcribed with the dictionary too: its words count as used.
      expect(used).toEqual([["write that we ship on Friday"]]);
    });

    /** Memory (ADR-DESK-061): every agent-mode request is kept with what came of it, the text a
     * writing tool wrote with where it went, or the reply; plain dictation never is. */
    describe("memory", () => {
      const keptContent = () => memory.rows.map((row) => row.content);

      test.each<[string, string, string]>([
        ["compose", "", "Pasted at the cursor in Example Notes:\nWe ship on Friday."],
        ["edit", "Ship it Friday or else.", "Replaced the selection in Example Notes:\nWe ship on Friday."],
      ])("keeps a request %s ended with the text and where it went", async (tool, selected, agent) => {
        transcription.enqueue(200, { text: request });
        completions.enqueue(200, writes(tool as "compose" | "edit", "We ship on Friday."));
        const before = Date.now();
        await carryOut(selectionScreen(selected));
        expect(await eventually(() => memory.rows.length === 1)).toBe(true);
        expect(keptContent()).toEqual([`[USER]: ${request}\n\n[AGENT]: ${agent}`]);
        const [row] = memory.rows;
        expect(row?.sessionId).toBe("voice_agent");
        expect(row?.memId).toMatch(/^turn:[0-9a-f-]{36}$/);
        expect(row?.dateMs).toBeGreaterThanOrEqual(before);
        expect(memory.limits).toEqual([config.memorySizeLimitDefault]);
      });

      /** With no memory limit (the settings file couldn't be read, or a reset left it not set), the request is carried out and not
       * kept: keeping it within the default would remove what a larger limit kept. */
      test("a request is not kept while the memory limit is unknown", async () => {
        prefs.value = { ...prefs.value, memorySizeLimit: null };
        transcription.enqueue(200, { text: request });
        completions.enqueue(200, writes("compose", "We ship on Friday."));
        const { pastes } = await carryOut(selectionScreen(""));
        expect(pastes).toEqual(["We ship on Friday."]);
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(memory.rows).toEqual([]);
        expect(memory.limits).toEqual([]);
      });

      /** Compose and Edit look up memory too: what they write can reuse an earlier exchange. */
      test.each([["compose", ""], ["edit", "old selection"]] as const)("%s recalls earlier exchanges", async (tool, selected) => {
        const at = Date.now() - 24 * 60 * 60 * 1_000;
        const earlier = memoryRow("launch budget", "The earlier budget was 500.", at, "earlier");
        memory.rows.push(earlier);
        transcription.enqueue(200, { text: "reuse my earlier launch budget" });
        completions.enqueue(200, Fixtures.toolCalls([{ id: "search", name: "memory_search", arguments: JSON.stringify({ query: "launch budget" }) }]));
        completions.enqueue(200, Fixtures.toolCalls([{ id: "read", name: "memory_read", arguments: JSON.stringify({ timestamp: at }) }]));
        completions.enqueue(200, writes(tool, "The launch budget is 500."));
        const { pastes } = await carryOut(selectionScreen(selected));
        expect(pastes).toEqual(["The launch budget is 500."]);
        expect(completions.body(0).available_tools).toEqual(["date_to_day", "time_delta", "confirmation_answer", "memory_search", "memory_read", "kb_add", "kb_del", tool]);
        const toolResults = (i: number) =>
          (completions.body(i).conversation_state as { harmony_messages: { role: string; content: string }[] }).harmony_messages.filter((m) => m.role === "tool").map((m) => m.content);
        const searched = JSON.parse(toolResults(1)[0] ?? "{}") as Record<string, unknown>;
        expect(searched).toMatchObject({ totalItems: 1 });
        expect(searched.results).toContain("launch budget");
        expect(toolResults(2).at(-1)).toContain(earlier.content);
        expect(await eventually(() => memory.rows.length === 2)).toBe(true);
        expect(memory.rows.find((row) => row.memId !== earlier.memId)?.content).toBe(
          `[USER]: reuse my earlier launch budget\n\n[AGENT]: ${tool === "edit" ? "Replaced the selection" : "Pasted at the cursor"} in Example Notes:\nThe launch budget is 500.`,
        );
      });

      test("keeps an answer with its reply", async () => {
        transcription.enqueue(200, { text: "what does this error mean" });
        completions.enqueue(200, reply("It means the function is not defined yet."));
        const { controller } = await carryOut(selectionScreen(""));
        controller.closeChat();
        expect(await eventually(() => memory.rows.length === 1)).toBe(true);
        expect(keptContent()).toEqual(["[USER]: what does this error mean\n\n[AGENT]: It means the function is not defined yet."]);
      });

      /** What the agent did is stored AI text: kept as the model wrote it, a hidden value as its id, with the value's
       * entry beside it, never the delivered text with the value restored. */
      test.each<[string, "compose" | "reply", string]>([
        ["a writing tool's text", "compose", "Pasted at the cursor in Example Notes:\n"],
        ["a reply", "reply", ""],
      ])("keeps a hidden value in %s as its id, with its entry", async (_name, ending, where) => {
        const tag = `[CODE_${keyedId(testPrivacyKey, "CODE", "482193", bundledEngine().config.id)}]`;
        transcription.enqueue(200, { text: "Your verification code is 482193" });
        completions.enqueue(200, ending === "compose" ? writes("compose", `Code: ${tag}`) : reply(`Code: ${tag}`));
        const { controller, pastes } = await carryOut(selectionScreen(""));
        // A written text closed the chat: its entries are kept for no chat.
        if (ending === "compose") expect((controller as unknown as { chatStored: Map<number, unknown> }).chatStored.size).toBe(0);
        controller.closeChat();
        if (ending === "compose") expect(pastes).toEqual(["Code: 482193"]);
        expect(await eventually(() => memory.rows.length === 1)).toBe(true);
        const [row] = memory.rows;
        expect(row?.content).toBe(`[USER]: Your verification code is 482193\n\n[AGENT]: ${where}Code: ${tag}`);
        expect(row?.privacyValues).toEqual([{ kind: "CODE", id: tag.slice(6, -1), value: "482193" }]);
      });

      /** The model searches a value it reads hidden: the search runs on the restored value and on the id its query
       * holds, so it finds an exchange that keeps the value as its id. */
      test("memory_search finds an exchange that keeps a searched value as its id", async () => {
        const id = keyedId(testPrivacyKey, "CODE", "482193", bundledEngine().config.id) as string;
        const at = Date.now() - 24 * 60 * 60 * 1_000;
        memory.rows.push(memoryRow("what was the code?", `It was [CODE_${id}].`, at, "coded", [{ kind: "CODE", id, value: "482193" }]));
        transcription.enqueue(200, { text: "Your verification code is 482193, when did I last use it" });
        completions.enqueue(200, Fixtures.toolCalls([{ id: "search", name: "memory_search", arguments: JSON.stringify({ query: `[CODE_${id}]` }) }]));
        completions.enqueue(200, reply("Yesterday."));
        const { controller } = await carryOut(selectionScreen(""));
        controller.closeChat();
        expect(memory.searches[0]).toMatchObject({ query: "482193", ids: [id] });
        const told = (completions.body(1).conversation_state as { harmony_messages: { role: string; content: string }[] }).harmony_messages.filter((m) => m.role === "tool").map((m) => m.content);
        expect(JSON.parse(told[0] ?? "{}")).toMatchObject({ totalItems: 1 });
        expect(told[0]).toContain(`It was [CODE_${id}].`);
        expect(withoutClock(completions.requests[1]?.body ?? "{}")).not.toContain("482193");
      });

      /** The knowledge base is stored AI text too: `kb_add` keeps the model's form, a hidden value as its id with its
       * entry, Settings shows it restored, and the next request carries the id and never the value. */
      test("kb_add keeps a hidden value as its id, with its entry, and the next request carries the id", async () => {
        const tag = `[CODE_${keyedId(testPrivacyKey, "CODE", "482193", bundledEngine().config.id)}]`;
        transcription.enqueue(200, { text: "Your verification code is 482193, remember it" });
        completions.enqueue(200, Fixtures.toolCalls([{ id: "kb", name: "kb_add", arguments: JSON.stringify({ statement: `Verification code is ${tag}` }) }]));
        completions.enqueue(200, reply("Noted."));
        let made: DictationController | undefined;
        const asked = carryOut(selectionScreen(""), undefined, (controller) => {
          made = controller;
          controller.confirmationMinimumDisplay = 0;
        });
        // The user is asked about the words, not the id.
        expect(await eventually(() => made?.chat?.confirmation === "Add this to your knowledge base?\n[Pinned] Verification code is 482193.")).toBe(true);
        made?.answerConfirmation(true);
        const { controller } = await asked;
        controller.closeChat();
        expect(prompts.knowledgeBase).toContain(`- [Pinned] Verification code is ${tag}.`);
        expect(prompts.knowledgeBase).not.toContain("482193");
        expect(prompts.shown("kb", "").map((bullet) => bullet.text)).toContain("[Pinned] Verification code is 482193.");

        transcription.enqueue(200, { text: "what is my code" });
        completions.enqueue(200, reply("It is in your notes."));
        await holdAndRelease(controller, "agent");
        expect(await eventually(() => completions.requests.length === 3)).toBe(true);
        expect(String(completionsVars(2)?.user_kb_content)).toContain(`Verification code is ${tag}.`);
        expect(withoutClock(completions.requests[2]?.body ?? "{}")).not.toContain("482193");
      });

      test.each([["digits", "482193"], ["a no-break space between its digits", "482\u00a0193"]])("a question answered aloud goes to the model on one line, a hidden value with %s as its id", async (_, code) => {
        const tag = `[CODE_${keyedId(testPrivacyKey, "CODE", code, bundledEngine().config.id)}]`;
        expect(prompts.editKnowledgeBase(prompts.shown("kb", ""), [`${code} is my verification code.`])).toBe(true);
        transcription.enqueue(200, { text: "forget my verification code" });
        completions.enqueue(200, Fixtures.toolCalls([{ id: "kb", name: "kb_del", arguments: JSON.stringify({ statement: `${tag} is my verification code` }) }]));
        completions.enqueue(200, Fixtures.toolCalls([{ id: "yes", name: config.confirmationTool, arguments: JSON.stringify({ question_id: "q1", confirmed: true }) }]));
        completions.enqueue(200, reply("Forgotten."));
        let made: DictationController | undefined;
        const asked = carryOut(selectionScreen(""), undefined, (controller) => {
          made = controller;
          controller.confirmationMinimumDisplay = 0;
        });
        expect(await eventually(() => made?.chat?.confirmation === `Remove this from your knowledge base?\n${code} is my verification code.`)).toBe(true);
        transcription.enqueue(200, { text: `Yes, the code\n${code}.` });
        made?.handle("start");
        await sleep(config.minimumHoldDuration + 50);
        made?.handle("finish");
        await asked;
        expect(completions.requests.length).toBe(3);
        expect(completions.requests[1]?.body).toContain(`Remove this from your knowledge base? ${tag} is my verification code.`);
        for (const { body } of completions.requests) expect(withoutClock(body)).not.toMatch(/482\s?193/);
        expect(prompts.knowledgeBase).not.toContain("is my verification code");
      });

      test("every line break and tab in a question answered aloud and in its answer is a space, and quotes stay escaped", () => {
        const text = config.connectorToolAnsweredAloud('Send "this"?\r\nCode:\t482193\rnow', 'Yes,\tthe "code"\r\n482193', "q1");
        expect(text).toContain(String.raw`"Send \"this\"? Code: 482193 now"`);
        expect(text).toContain(String.raw`"Yes, the \"code\" 482193"`);
      });

      test("keeps two requests as two rows", async () => {
        transcription.enqueue(200, { text: "write we ship friday" });
        completions.enqueue(200, writes("compose", "We ship on Friday."));
        const { controller } = await carryOut(selectionScreen(""));
        transcription.enqueue(200, { text: "write we ship monday" });
        completions.enqueue(200, writes("compose", "We ship on Monday."));
        await holdAndRelease(controller, "agent");
        expect(await eventually(() => memory.rows.length === 2)).toBe(true);
        expect(new Set(memory.rows.map((row) => row.memId)).size).toBe(2);
      });

      test("starts the memory helper as agent mode starts, and never for plain dictation", async () => {
        transcription.enqueue(200, { text: "hello there" });
        const { pasted } = await dictate();
        expect(pasted).toEqual(["hello there"]);
        expect(memory.prepared).toBe(0);
        expect(await throughout(100, () => memory.rows.length === 0)).toBe(true);

        transcription.enqueue(200, { text: request });
        completions.enqueue(200, writes("compose", "We ship on Friday."));
        await carryOut(selectionScreen(""));
        expect(memory.prepared).toBeGreaterThanOrEqual(1);
      });

      /** Agent mode chosen at key-down (a chat follow-up, or the agent hotkey) or by the second tap of
       * a double tap starts the memory helper then too, not only Space during the hold. */
      test.each(["startAgent", "startAgentHandsFree", "reused"] as const)("%s starts the memory helper as agent mode starts", async (action) => {
        const { controller } = makeController({ capture: new CountingCapture(true) });
        controller.captureContext = async () => selectionScreen("");
        if (action === "reused") {
          controller.handle("start");
          controller.handle("finish");
          expect(memory.prepared).toBe(0);
          controller.handle("startAgentHandsFree");
        } else controller.handle(action);
        expect(controller.mode).toBe("agent");
        expect(memory.prepared).toBe(1);
        controller.handle("cancel");
        expect(await eventually(() => settled(controller))).toBe(true);
      });

      test("a request whose text couldn't be pasted keeps nothing", async () => {
        transcription.enqueue(200, { text: request });
        completions.enqueue(200, writes("compose", "We ship on Friday."));
        await carryOut(selectionScreen(""), undefined, () => {}, {
          paste: async () => {
            throw new Error("the paste failed");
          },
        });
        expect(await throughout(100, () => memory.rows.length === 0)).toBe(true);
      });

      test("a request that pasted nothing keeps nothing", async () => {
        transcription.enqueue(200, { text: request });
        completions.enqueue(200, Fixtures.toolCalls([]));
        await carryOut(selectionScreen(""));
        expect(await throughout(100, () => memory.rows.length === 0)).toBe(true);
      });

      test("memory that can't be kept is logged, and the paste stands", async () => {
        const errors: string[] = [];
        configureLog({ isDebugBuild: false, sinks: { error: (text) => errors.push(text) } });
        try {
          memory.failing = true;
          transcription.enqueue(200, { text: request });
          completions.enqueue(200, writes("compose", "We ship on Friday."));
          const { controller, pastes } = await carryOut(selectionScreen(""));
          expect(pastes).toEqual(["We ship on Friday."]);
          expect(controller.phase).toEqual(idle);
          expect(await eventually(() => errors.includes("DictationController: memory not kept: HelperError.exited(memory)"))).toBe(true);
        } finally {
          configureLog({ isDebugBuild: false, sinks: { error: () => {} } });
        }
      });
    });

    /** The selection alone decides between Edit and Compose, as the bubbles showed it: the other
     * writing tool is not offered (`available_tools`), and a call to it anyway is no tool the app has:
     * it pastes nothing, and the loop goes on. */
    test.each<[string, string, AgentToolID]>([
      ["Ship it Friday or else.", "compose", "edit"],
      ["", "edit", "compose"],
    ])("with the selection %j the agent's %s is not offered", async (selected, other, tool) => {
      transcription.enqueue(200, { text: request });
      completions.enqueue(200, Fixtures.toolCalls([{ id: "call_other", name: other, arguments: '{"text":"Elsewhere."}' }]));
      completions.enqueue(200, writes(tool as "compose" | "edit", "Here."));

      const { controller, pastes } = await carryOut(selectionScreen(selected), new FakeThunderbird());

      expect(controller.tools).toEqual([tool, "answer"]);
      expect(completions.body(0).available_tools).toEqual(["date_to_day", "time_delta", "confirmation_answer", "memory_search", "memory_read", "kb_add", "kb_del", tool]);
      expect(completions.requests).toHaveLength(2);
      expect(JSON.stringify(completions.body(1).conversation_state)).toContain(`there is no tool named ${other}`);
      expect(pastes).toEqual(["Here."]);
      expect(controller.phase).toEqual(idle);
    });

    /** A selection that holds a secret reaches the app redacted (ADR-DESK-046). An edit of it would
     * replace the user's text, secret included, with the placeholder: nothing is pasted, and the
     * overlay says why. */
    test("agent mode doesn't rewrite a selection the helper redacted", async () => {
      transcription.enqueue(200, { text: request });
      completions.enqueue(200, writes("edit", "connect with postgres://app:[redacted]@db.example.com, please"));

      const { controller, pastes } = await carryOut({ ...selectionScreen("connect with postgres://app:[redacted]@db.example.com"), selectionRedacted: true }, new FakeThunderbird());

      expect(pastes).toEqual([]);
      expect(controller.phase).toEqual(failed(new AgentError("secretInSelection").message));
      expect(completions.requests).toHaveLength(1);
    });

    /** Whatever goes wrong, agent mode pastes nothing: the spoken request is not text for the document. */
    test.each<[[number, string][], string]>([
      [[[200, ""]], new AgentError("noText").message],
      [[[500, ""]], new BackendError("failed", 500).message],
    ])("agent mode pastes nothing when it cannot carry out the request (%j)", async (replies, message) => {
      transcription.enqueue(200, { text: request });
      for (const [status, assistant] of replies) {
        if (status === 200) completions.enqueue(200, reply(assistant));
        else completions.enqueue(status, { error: "internal_error" });
      }
      const thunderbird = new FakeThunderbird();

      const { controller, pastes } = await carryOut(selectionScreen(""), thunderbird);

      expect(pastes).toEqual([]);
      expect(thunderbird.pasted).toEqual([]);
      expect(controller.phase).toEqual(failed(message));
      expect(completions.requests).toHaveLength(replies.length);
    });




    /** Agent mode waits for the whole screen read, up to `agentScreenWait`, and offers no writing tool
     * until it is done: the selection it carries decides between Edit and Compose. */
    test("agent mode waits for the whole screen read", async () => {
      transcription.enqueue(200, { text: request });
      completions.enqueue(200, writes("edit", "Could we ship on Friday?"));
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      const read = deferred<ScreenContext | null>();
      controller.captureContext = () => read.promise;
      controller.contextWait = 0;

      await holdAndRelease(controller, "agent");
      expect(await eventually(() => transcription.requests.length === 1)).toBe(true);
      await sleep(1_000);
      expect(controller.tools).toEqual([]);
      expect(completions.requests).toHaveLength(0);
      read.resolve(selectionScreen("Ship it Friday or else."));

      expect(await eventually(() => controller.phase.kind === "idle" && pastes.length > 0)).toBe(true);
      expect(controller.tools).toEqual(["edit", "answer"]);
      expect(pastes).toEqual(["Could we ship on Friday?"]);
      expect(completionsVars(0)?.selected_text).toBe("Ship it Friday or else.");
    });

    /** Agent mode's own waits, for the whole screen read and the email app, are timed in the debug
     * log, and no debug line carries the request or the reply. */
    test("the debug log times agent mode's waits, without its text", async () => {
      transcription.enqueue(200, { text: request });
      completions.enqueue(200, writes("edit", "Could we ship on Friday?"));
      const debug = await debugLines(async () => {
        const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
        controller.captureContext = async () => selectionScreen("Ship it Friday or else.");
        await holdAndRelease(controller, "agent");
        expect(await eventually(() => controller.phase.kind === "idle" && pastes.length > 0)).toBe(true);
      });
      expectSteps(debug, [
        /^DictationController: transcript ready in \d+ms, \d+ms after the release \(/,
        /^DictationController: agent waited \d+ms for the screen read$/,
        /^DictationController: email app known after \d+ms$/,
        /^Completions: HTTP 200 in \d+ms$/,
      ]);
      expect(debug.filter((line) => line.includes(request) || line.includes("Could we ship") || line.includes("Ship it Friday"))).toEqual([]);
    });

    /** A screen read still not done `agentScreenWait` after the transcript (an app that never
     * answers) does not hold the request up: it goes on without the screen. */
    test("agent mode goes on without a screen read that never ends", async () => {
      transcription.enqueue(200, { text: request });
      completions.enqueue(200, writes("compose", "We ship on Friday."));
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      controller.captureContext = () => new Promise<ScreenContext | null>(() => {});
      controller.contextWait = 0;
      controller.agentScreenWait = 300;

      await holdAndRelease(controller, "agent");

      expect(await eventually(() => controller.phase.kind === "idle" && pastes.length > 0)).toBe(true);
      expect(completions.requests).toHaveLength(1);
      expect(completionsVars(0)?.selected_text).toBe("");
      expect(pastes).toEqual(["We ship on Friday."]);
    });

    /** A screen read not done `agentScreenWait` after the transcript is asked to stop: what it read
     * so far, its selection included, is the request's screen (ADR-DESK-053). */
    test("agent mode stops a long screen read and uses what it read so far", async () => {
      transcription.enqueue(200, { text: request });
      completions.enqueue(200, writes("edit", "Could we ship on Friday?"));
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      const read = deferred<ScreenContext | null>();
      const stops: Promise<ScreenRead | null>[] = [];
      controller.captureContext = () => read.promise;
      controller.stopContext = (stopped) => {
        stops.push(stopped);
        read.resolve(selectionScreen("Ship it Friday or else."));
      };
      controller.contextWait = 0;
      controller.agentScreenWait = 300;

      await holdAndRelease(controller, "agent");

      expect(await eventually(() => controller.phase.kind === "idle" && pastes.length > 0)).toBe(true);
      expect(stops).toEqual([read.promise]);
      expect(controller.tools).toEqual(["edit", "answer"]);
      expect(completionsVars(0)?.selected_text).toBe("Ship it Friday or else.");
    });

    /** Space switches the mode only while the key is held: back and forth, with the tools following. */
    test("Space toggles agent mode only during the hold", async () => {
      const { controller } = makeController({ capture: new CountingCapture(true), thunderbird: new FakeThunderbird() });
      controller.captureContext = async () => selectionScreen("");

      controller.handle("toggleMode");
      expect(controller.mode).toBe("dictation");
      controller.handle("start");
      expect(await eventually(() => controller.phase.kind === "listening")).toBe(true);
      expect(controller.tools).toEqual([]);
      controller.handle("toggleMode");
      expect(controller.mode).toBe("agent");
      expect(await eventually(() => controller.tools.length === 2)).toBe(true);
      expect(controller.tools).toEqual(["compose", "answer"]);
      controller.handle("toggleMode");
      expect(controller.mode).toBe("dictation");
      expect(controller.tools).toEqual([]);
      expect(controller.emailAppPath).toBeNull();
      controller.handle("cancel");
      controller.handle("toggleMode");
      expect(controller.mode).toBe("dictation");
    });

    /** Beside the tools' bubbles, one for each app switched on at key-down whose tools this computer
     * has (Notes switched off, Contacts with no tools here): Answer, always offered, runs their tools
     * in its loop. A switch changed during the hold changes
     * none of them (the settings are snapshotted at key-down). */
    test("the apps switched on show beside Answer", async () => {
      const tool = (connector: ConnectorID): ConnectorTool => ({ name: `${connector}_example`, connector, progressLabel: "", confirmation: () => null, run: async () => "" });
      prefs.value = { ...prefs.value, enabledConnectors: connectorIDs.filter((connector) => connector !== "notes") };
      const { controller } = makeController({ capture: new CountingCapture(true), thunderbird: new FakeThunderbird(), connectorTools: [tool("web"), tool("calendar"), tool("notes"), tool("calendar")] });
      const read = deferred<ScreenContext>();
      controller.captureContext = () => read.promise;

      controller.handle("start");
      expect(controller.connectors).toEqual([]);
      controller.handle("toggleMode");
      // Agent mode before the screen read decides the tools: no app's bubble before the tools'.
      await sleep(50);
      expect(controller.mode).toBe("agent");
      expect(controller.tools).toEqual([]);
      expect(controller.connectors).toEqual([]);
      read.resolve(selectionScreen(""));
      expect(await eventually(() => controller.tools.length > 0)).toBe(true);
      prefs.value = { ...prefs.value, enabledConnectors: [...connectorIDs] };

      expect(controller.tools).toEqual(["compose", "answer"]);
      expect(controller.connectors).toEqual(["calendar", "web"]);
      controller.handle("toggleMode");
      expect(controller.connectors).toEqual([]);
      controller.handle("cancel");
    });

    /** The user moved to another app while the text was written: it is not pasted there. */
    test.each<[string, AgentToolID]>([
      ["Ship it Friday or else.", "edit"],
      ["", "compose"],
    ])("agent text is retained when its target activation is refused (selection %j)", async (selected, tool) => {
      transcription.enqueue(200, { text: request });
      completions.enqueue(200, writes(tool as "compose" | "edit", "Could we ship on Friday?"));
      completions.gate = async () => {
        front.pid = 202;
      };

      const { controller, pastes, phases } = await carryOut(selectionScreen(selected));

      expect(phases).toContainEqual(running(tool));
      expect(completions.requests).toHaveLength(1);
      expect(pastes).toEqual([]);
      expect(controller.phase).toEqual(notPasted("Could we ship on Friday?"));
    });

    /** Canceled while the paste reads the app in front, the last wait before it, with the next
     * dictation already listening: the old request's text is pasted nowhere. */
    test.each<[string, AgentToolID]>([
      ["Ship it Friday or else.", "edit"],
      ["", "compose"],
    ])("agent text canceled during the last wait is not pasted (selection %j)", async (selected, tool) => {
      transcription.enqueue(200, { text: request });
      completions.enqueue(200, writes(tool as "compose" | "edit", "Could we ship on Friday?"));
      const kept = deferred<number>();
      let reads = 0;
      // The second read is this request's paste; key-downs answer at once.
      const frontmostApp = (): Promise<number> => ((reads += 1) === 1 ? kept.promise : Promise.resolve(front.pid ?? 0));
      const { controller, pastes, history } = makeController({ capture: new CountingCapture(true), frontmostApp });
      controller.captureContext = async () => selectionScreen(selected);

      await holdAndRelease(controller, "agent");
      expect(await eventually(() => controller.phase.kind === "running")).toBe(true);
      expect(controller.phase).toEqual(running(tool));
      await sleep(50);
      expect(completions.requests).toHaveLength(1);
      controller.handle("cancel");
      controller.handle("start");
      expect(await eventually(() => controller.phase.kind === "listening")).toBe(true);
      kept.resolve(101);
      await sleep(50);

      expect(pastes).toEqual([]);
      expect(history.entries).toEqual([]);
      expect(controller.phase.kind).toBe("listening");
      controller.handle("cancel");
    });

    /** A double tap while agent mode is still writing starts nothing (the phase is `running`), so the
     * second press's release finds nothing listening hands-free: the controller says so, and the
     * agent's text is still pasted. */
    test("a double tap while agent mode writes leaves nothing hands-free", async () => {
      transcription.enqueue(200, { text: request });
      completions.enqueue(200, writes("compose", "We ship on Friday."));
      const pasting = deferred<void>();
      const reached = deferred<void>();
      const pastes: string[] = [];
      const { controller } = makeController({
        capture: new CountingCapture(true),
        paste: async (text) => {
          reached.resolve();
          await pasting.promise;
          pastes.push(text);
        },
      });
      controller.captureContext = async () => selectionScreen("");
      let nothingListening = 0;
      controller.onNothingListening = () => {
        nothingListening += 1;
      };

      await holdAndRelease(controller, "agent");
      await reached.promise;
      expect(controller.phase).toEqual(running("compose"));
      controller.handle("start");
      controller.handle("finish");
      controller.handle("startHandsFree");
      controller.handle("listenHandsFree");

      expect(nothingListening).toBe(1);
      expect(controller.phase).toEqual(running("compose"));
      pasting.resolve();
      expect(await eventually(() => pastes.length === 1 && controller.phase.kind === "idle")).toBe(true);
    });

    /** The app that counts is the one in front at key-down: a switch made while the request is still
     * being transcribed is caught too. */
    test("agent text is retained when its target cannot be restored after transcription", async () => {
      transcription.enqueue(200, { text: request });
      completions.enqueue(200, writes("compose", "We ship on Friday."));
      transcription.gate = async () => {
        front.pid = 202;
      };

      const { controller, pastes, phases } = await carryOut(selectionScreen(""));

      expect(phases).toContainEqual(running("compose"));
      expect(pastes).toEqual([]);
      expect(controller.phase).toEqual(notPasted("We ship on Friday."));
    });

    /** The app that counts is the one in front at key-down, not at release: a switch made while the
     * key is still held is caught too. */
    test("agent text is retained when its target cannot be restored after the hold", async () => {
      transcription.enqueue(200, { text: request });
      completions.enqueue(200, writes("compose", "We ship on Friday."));
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      controller.captureContext = async () => selectionScreen("");

      controller.handle("start");
      controller.handle("toggleMode");
      expect(await eventually(() => controller.phase.kind === "listening")).toBe(true);
      front.pid = 202;
      controller.handle("finish");

      expect(await eventually(() => controller.phase.kind === "notPasted")).toBe(true);
      expect(controller.phase).toEqual(notPasted("We ship on Friday."));
      expect(completions.requests).toHaveLength(1);
      expect(pastes).toEqual([]);
    });

    /** Each hold counts the app in front at its own key-down: after one request done in one app, the
     * next, made in another, is pasted there. */
    test("each hold takes the app in front at its key-down", async () => {
      transcription.enqueue(200, { text: request });
      completions.enqueue(200, writes("compose", "We ship on Friday."));
      transcription.enqueue(200, { text: request });
      completions.enqueue(200, writes("compose", "We ship on Monday."));
      const { controller, pastes } = await carryOut(selectionScreen(""));
      expect(pastes).toEqual(["We ship on Friday."]);

      front.pid = 202;
      await holdAndRelease(controller, "agent");

      expect(await eventually(() => pastes.length === 2 || controller.phase.kind === "failed")).toBe(true);
      expect(pastes).toEqual(["We ship on Friday.", "We ship on Monday."]);
    });

    /** Settings are read once, as a hold starts: changing the server, screen reading and the user's
     * name while it runs changes nothing for it, and the change applies from the next hold. */
    test("settings changed during a hold apply from the next one", async () => {
      let reads = 0;
      transcription.enqueue(200, { text: "write we ship friday" });
      completions.enqueue(200, writes("compose", "We ship on Friday."));

      const { controller, pastes } = await carryOut(selectionScreen(""), undefined, (controller) => {
        controller.onPhaseChange = (phase) => {
          if (phase.kind !== "listening") return;
          prefs.value = { aiOffLine: null, hasConsented: true, hotkey: "rightOption", backendURL: "https://dev.example.com", keepsRecording: false, readsScreen: false, enabledConnectors: [...connectorIDs], emailClient: "org.example.othermail", hasTabMail: true, userName: "Sam Example", dictionary: { typed: ["Xyvora"], learned: [] }, learnsWords: false, excludedApps: [], excludedSites: [], smartDictation: true, memorySizeLimit: config.memorySizeLimitChoices[0] ?? 0, eventDuration: config.eventDurationChoices[0] ?? 0 };
        };
        const read = controller.captureContext;
        controller.captureContext = (exclusions, target) => {
          reads += 1;
          return read?.(exclusions, target) ?? null;
        };
      });

      expect(pastes).toEqual(["We ship on Friday."]);
      expect(new Set([...hosts(transcription), ...hosts(completions)])).toEqual(new Set(["api.example.com"]));
      expect(reads).toBe(1);
      expect(completionsVars(0)?.user_name).toBe("Alex Example");
      expect(transcription.body(0).vocabulary).toBeUndefined();
      // Kept within the size limit of key-down.
      expect(await eventually(() => memory.limits.length === 1)).toBe(true);
      expect(memory.limits).toEqual([config.memorySizeLimitDefault]);

      controller.onPhaseChange = undefined;
      transcription.enqueue(200, { text: "write we ship monday" });
      completions.enqueue(200, writes("compose", "We ship on Monday."));
      await holdAndRelease(controller, "agent");

      expect(await eventually(() => pastes.length === 2)).toBe(true);
      expect([...hosts(transcription), ...hosts(completions)].filter((host) => host === "dev.example.com")).toHaveLength(2);
      expect(reads).toBe(1);
      expect(completionsVars(1)?.user_name).toBe("Sam Example");
      expect(transcription.body(1).vocabulary).toEqual(["Xyvora"]);
      expect(await eventually(() => memory.limits.length === 2)).toBe(true);
      expect(memory.limits).toEqual([config.memorySizeLimitDefault, config.memorySizeLimitChoices[0]]);
    });

    /** Opt Out of AI applies at every AI request (ADR-DESK-010, amended 2026-11-18): switched on during
     * a hold, the hold's transcription is refused as it goes out, and the hold ends saying AI features
     * are off, nothing pasted. The next hold is refused at its start, sending nothing. */
    test("Opt Out of AI switched on during a hold refuses its transcription, and the next hold", async () => {
      const { settings, live } = switchableAI();
      prefs = live;
      const gate = countingGate(settings);
      const log = errorLog();
      try {
        transcription.enqueue(200, { text: "write we ship friday" });
        completions.enqueue(200, writes("compose", "We ship on Friday."));
        const { controller, pastes } = makeController({ capture: new CountingCapture(true), aiSettings: gate });
        controller.captureContext = () => Promise.resolve(selectionScreen(""));
        controller.handle("start");
        controller.handle("toggleMode");
        // The warm-up has gone out: only the hold's later requests meet the switch.
        expect(await eventually(() => controller.phase.kind === "listening" && warmUps.requests.length === 1)).toBe(true);
        expect(settings.setOptsOutOfAI(true)).toBe(true);
        controller.handle("finish");
        expect(await eventually(() => settled(controller))).toBe(true);
        await sleep(50);
        expect(controller.phase).toEqual(failed(`${optedOutOfAILine}.`));
        expect(pastes).toEqual([]);
        expect([transcription.requests.length, completions.requests.length]).toEqual([0, 0]);
        expect(gate.answers).toEqual([null, optedOutOfAILine]);

        controller.handle("startAgent");
        controller.handle("finish");
        await sleep(50);
        expect(controller.phase).toEqual(failed(`${optedOutOfAILine}.`));
        expect([transcription.requests.length, completions.requests.length, warmUps.requests.length]).toEqual([0, 0, 1]);
        // Refused at its start from the settings read at key-down: no request reached the transport.
        expect(gate.answers).toEqual([null, optedOutOfAILine]);
        expect(pastes).toEqual([]);
        expect(log.errors).toEqual([]);
      } finally {
        log.stop();
      }
    });

    /** The last recording (ADR-DESK-018) is kept only for a dictation that started in debug mode, as the
     * settings snapshot of key-down says: a switch flipped during the hold applies from the next one. */
    describe("keeping the last recording", () => {
      async function dictateKeeping(): Promise<{ kept: Uint8Array[]; controller: DictationController }> {
        const kept: Uint8Array[] = [];
        transcription.enqueue(200, { text: "we ship friday" });
        completions.enqueue(200, writes("compose", "We ship on Friday."));
        const { controller } = makeController({ capture: new CountingCapture(true), keepRecording: (wav) => void kept.push(wav) });
        return { kept, controller };
      }

      test("debug mode off keeps nothing", async () => {
        prefs.value = { ...defaultSettings(), keepsRecording: false };
        const { kept, controller } = await dictateKeeping();
        await holdAndRelease(controller);
        expect(await eventually(() => controller.phase.kind !== "listening" && controller.phase.kind !== "transcribing")).toBe(true);
        expect(kept).toHaveLength(0);
      });

      test("debug mode on keeps the recording as a WAV file", async () => {
        prefs.value = { ...defaultSettings(), keepsRecording: true };
        const { kept, controller } = await dictateKeeping();
        await holdAndRelease(controller);
        expect(await eventually(() => kept.length === 1)).toBe(true);
        expect(new TextDecoder().decode(kept[0]?.subarray(0, 4))).toBe("RIFF");
      });

      test("the switch at key-down decides, in both directions", async () => {
        prefs.value = { ...defaultSettings(), keepsRecording: false };
        const { kept, controller } = await dictateKeeping();
        controller.onPhaseChange = (phase) => {
          if (phase.kind === "listening") prefs.value = { ...prefs.value, keepsRecording: true };
        };
        await holdAndRelease(controller);
        expect(await eventually(() => controller.phase.kind !== "listening" && controller.phase.kind !== "transcribing")).toBe(true);
        expect(kept).toHaveLength(0);

        controller.onPhaseChange = undefined;
        transcription.enqueue(200, { text: "we ship friday" });
        completions.enqueue(200, writes("compose", "We ship on Friday."));
        await holdAndRelease(controller);
        expect(await eventually(() => kept.length === 1)).toBe(true);

        controller.onPhaseChange = (phase) => {
          if (phase.kind === "listening") prefs.value = { ...prefs.value, keepsRecording: false };
        };
        transcription.enqueue(200, { text: "we ship friday" });
        completions.enqueue(200, writes("compose", "We ship on Friday."));
        await holdAndRelease(controller);
        expect(await eventually(() => kept.length === 2)).toBe(true);
      });
    });

    /** A hold is transcribed in the keyboard's language at its key-down, which the overlay shows from
     * the reveal on: switching the keyboard while the hold listens or while its recording uploads
     * changes neither, the next hold takes the new keyboard's, and a keyboard with none sends none. In
     * both modes. */
    test.each<DictationMode>(["dictation", "agent"])("each hold is transcribed in the keyboard language at its key-down (%s)", async (mode) => {
      keyboard.language = "ko";
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      controller.captureContext = () => null;
      controller.onPhaseChange = (phase) => {
        if (phase.kind !== "listening") return;
        keyboard.atReveal.push(controller.language);
        keyboard.language = keyboard.language === "ko" ? "en" : "ko";
      };
      for (const [words, written] of [["first words", "First words."], ["second words", "Second words."], ["third words", "Third words."]] as const) {
        // A dictation's cleanup comes back with its transcription; agent mode's text from its tool.
        if (mode === "dictation") {
          transcription.enqueue(200, { text: words, cleaned_text: written });
        } else {
          transcription.enqueue(200, { text: words });
          completions.enqueue(200, writes("compose", written));
        }
      }
      transcription.gate = async () => {
        keyboard.language = "ja";
      };

      await holdAndRelease(controller, mode);
      expect(await eventually(() => controller.phase.kind === "idle" && pastes.length === 1)).toBe(true);
      expect(keyboard.atReveal).toEqual(["ko"]);
      expect(controller.language).toBe("ko");
      expect(transcriptionLanguages()).toEqual(["ko"]);

      transcription.gate = undefined;
      await holdAndRelease(controller, mode);
      expect(await eventually(() => controller.phase.kind === "idle" && pastes.length === 2)).toBe(true);
      expect(keyboard.atReveal).toEqual(["ko", "ja"]);
      expect(transcriptionLanguages()).toEqual(["ko", "ja"]);

      // A keyboard without a language after one with: none, not the last hold's.
      keyboard.language = null;
      await holdAndRelease(controller, mode);
      expect(await eventually(() => controller.phase.kind === "idle" && pastes.length === 3)).toBe(true);
      expect(keyboard.atReveal).toEqual(["ko", "ja", null]);
      expect(controller.language).toBeNull();
      expect(transcriptionLanguages()).toEqual(["ko", "ja", null]);
      expect(Object.keys(transcription.body(2)).sort()).toEqual(mode === "dictation" ? ["audio", "cleanup", "format"] : ["audio", "format"]);
      expect(pastes).toEqual(["First words.", "Second words.", "Third words."]);
    });

    /** An ordinary dictation's request uses its key-down server; the next hold uses the new one. */
    test("an ordinary dictation keeps its server until the next hold", async () => {
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      transcription.enqueue(200, cleanedReply);
      transcription.gate = async () => {
        prefs.value = { ...prefs.value, backendURL: "https://dev.example.com" };
      };

      await holdAndRelease(controller);
      expect(await eventually(() => controller.phase.kind === "idle" && pastes.length === 1)).toBe(true);
      expect(pastes).toEqual([cleaned]);
      expect(hosts(transcription)).toEqual(["api.example.com"]);

      transcription.gate = undefined;
      transcription.enqueue(200, { text: "next dictated words", cleaned_text: "Next dictated words." });
      await holdAndRelease(controller);
      expect(await eventually(() => controller.phase.kind === "idle" && pastes.length === 2)).toBe(true);
      expect(pastes).toEqual([cleaned, "Next dictated words."]);
      expect(hosts(transcription)).toEqual(["api.example.com", "dev.example.com"]);
      // The cleanup is in the transcription request: no request of its own, to either server.
      expect(completions.requests).toHaveLength(0);
    });

    /** Space offers the email app Settings named at key-down, not the one it names by the time Space is
     * pressed: the bubble shown is the app the request would go to. */
    test.each<[string | null, string | null]>([
      [FakeThunderbird.app, null],
      [null, FakeThunderbird.app],
    ])("Space offers the email app of the hold's key-down (%s, then %s)", async (atKeyDown, changedTo) => {
      prefs.value = { ...prefs.value, emailClient: atKeyDown };
      const { controller } = makeController({ capture: new CountingCapture(true), thunderbird: new FakeThunderbird() });
      controller.captureContext = async () => selectionScreen("");

      controller.handle("start");
      expect(await eventually(() => controller.phase.kind === "listening")).toBe(true);
      prefs.value = { ...prefs.value, emailClient: changedTo };
      controller.handle("toggleMode");

      expect(await eventually(() => controller.tools.length === 2)).toBe(true);
      expect(controller.tools).toEqual(["compose", "answer"]);
      expect(controller.emailAppPath).toBe(atKeyDown === null ? null : FakeThunderbird.path);
      controller.handle("cancel");
      expect(await eventually(() => controller.phase.kind === "idle")).toBe(true);
    });

    /** While a request runs, the hotkey neither starts another dictation nor switches its mode: the
     * request carries on and its text is pasted. */
    test("a running request ignores the hotkey", async () => {
      transcription.enqueue(200, { text: request });
      completions.enqueue(200, writes("compose", "We ship on Friday."));
      const seen: { phase: Phase; mode: DictationMode }[] = [];

      const { controller, pastes } = await carryOut(selectionScreen(""), undefined, (controller) => {
        completions.gate = async () => {
          controller.handle("start");
          controller.handle("toggleMode");
          seen.push({ phase: controller.phase, mode: controller.mode });
        };
      });

      // The loop thinks under no tool's bubble.
      expect(seen).toEqual([{ phase: running(null), mode: "agent" }]);
      expect(pastes).toEqual(["We ship on Friday."]);
      expect(controller.phase).toEqual(idle);
    });

    /** Canceled while the tool writes: nothing is pasted, then or when the text arrives. */
    test("a request canceled while running pastes nothing", async () => {
      transcription.enqueue(200, { text: request });
      completions.enqueue(200, writes("compose", "We ship on Friday."));
      const seen: Phase[] = [];

      const { controller, pastes } = await carryOut(selectionScreen(""), undefined, (controller) => {
        completions.gate = async () => {
          seen.push(controller.phase);
          controller.handle("cancel");
        };
      });
      // The reply still arrives after the cancel.
      await sleep(300);

      expect(seen).toEqual([running(null)]);
      expect(completions.requests).toHaveLength(1);
      // The request itself is canceled, not just its reply ignored: it stops at once, and one not
      // yet sent (behind a sign-in refresh) never goes.
      expect(completions.requests[0]?.signal?.aborted).toBe(true);
      expect(pastes).toEqual([]);
      expect(controller.phase).toEqual(idle);
    });

    /** Space switches nothing once the hold is over: not while transcribing, nor after a failure. */
    test("Space switches nothing after the hold", async () => {
      transcription.enqueue(200, cleanedReply);
      transcription.enqueue(200, { text: "  " });
      const { controller, pastes } = makeController({ capture: new CountingCapture(true), thunderbird: new FakeThunderbird() });
      controller.captureContext = async () => selectionScreen("");
      const seen: { phase: Phase; mode: DictationMode }[] = [];
      transcription.gate = async () => {
        controller.handle("toggleMode");
        seen.push({ phase: controller.phase, mode: controller.mode });
      };

      await holdAndRelease(controller);
      expect(await eventually(() => controller.phase.kind === "idle" && pastes.length > 0)).toBe(true);
      expect(seen).toEqual([{ phase: transcribing, mode: "dictation" }]);
      expect(pastes).toEqual([cleaned]);
      // Still a dictation: cleaned up in the transcription request, no agent request.
      expect(cleanupVars(0)).toBeDefined();
      expect(completions.requests).toHaveLength(0);

      transcription.gate = undefined;
      await holdAndRelease(controller);
      expect(await eventually(() => controller.phase.kind === "failed")).toBe(true);
      expect(controller.phase).toEqual(failed(nothingHeardMessage));
      controller.handle("toggleMode");
      expect(controller.mode).toBe("dictation");
      expect(controller.tools).toEqual([]);
      expect(controller.emailAppPath).toBeNull();
    });

    /** A canceled hold's screen read that finishes during the next hold does not change the tools that
     * hold offers: its selection is of a screen the user has left. */
    test("a superseded screen read leaves the tools alone", async () => {
      const { controller } = makeController({ capture: new CountingCapture(true) });
      const first = deferred<ScreenContext | null>();
      controller.captureContext = () => first.promise;
      controller.handle("start");
      controller.handle("toggleMode");
      expect(controller.tools).toEqual([]);
      controller.handle("cancel");

      controller.captureContext = async () => selectionScreen("");
      controller.handle("start");
      controller.handle("toggleMode");
      expect(await eventually(() => controller.tools[0] === "compose")).toBe(true);
      first.resolve(selectionScreen("Ship it Friday or else."));
      await sleep(200);

      expect(controller.tools).toEqual(["compose", "answer"]);
      controller.handle("cancel");
    });

    /** A dictation after agent mode is a dictation again: cleaned up and pasted. */
    test("a hold after agent mode dictates again", async () => {
      transcription.enqueue(200, { text: request });
      completions.enqueue(200, writes("compose", "We ship on Friday."));
      transcription.enqueue(200, cleanedReply);
      const { controller, pastes } = await carryOut(null);

      await holdAndRelease(controller);
      expect(await eventually(() => pastes.length === 2)).toBe(true);

      expect(controller.mode).toBe("dictation");
      expect(controller.tools).toEqual([]);
      expect(pastes).toEqual(["We ship on Friday.", cleaned]);
      // Agent mode's transcription asks for no cleanup; the dictation after it does.
      expect(cleanupVars(0)).toBeUndefined();
      expect(cleanupVars(1)).toBeDefined();
      expect(completions.requests).toHaveLength(1);
    });
    describe("the chat window", () => {
      const question = "what does this error mean";
      const answer = "It means the function is not defined yet.";
      /** Chats left open by a test, closed after it so no timeout outlives it. */
      const opened: DictationController[] = [];

      afterEach(() => {
        for (const controller of opened.splice(0)) controller.closeChat();
      });

      /** Queues a request the agent ends with `tool` and `text`: a chat reply for Answer, else a paste. */
      function queue(spoken: string, tool: AgentToolID, text: string): void {
        transcription.enqueue(200, { text: spoken });
        completions.enqueue(200, tool === "answer" ? reply(text) : writes(tool as "compose" | "edit", text));
      }

      /** Asks `question` with nothing selected, which the agent answers: the chat window opens. With no
       * email app, the agent is offered Compose and Answer. */
      async function openChat(
        prepare: (controller: DictationController) => void = () => {},
        thunderbird?: FakeThunderbird,
        options: Parameters<typeof carryOut>[3] = {},
      ): Promise<{ controller: DictationController; pastes: string[]; chatChanges: boolean[] }> {
        queue(question, "answer", answer);
        const chatChanges: boolean[] = [];
        const { controller, pastes } = await carryOut(
          selectionScreen(""),
          thunderbird,
          (controller) => {
            controller.onChatChange = (isOpen) => chatChanges.push(isOpen);
            prepare(controller);
          },
          options,
        );
        opened.push(controller);
        return { controller, pastes, chatChanges };
      }

      /** A follow-up: a hold of the hotkey with the chat window open, and no Space. */
      async function followUp(controller: DictationController): Promise<void> {
        controller.handle("start");
        expect(await eventually(() => controller.phase.kind === "listening")).toBe(true);
        controller.handle("finish");
        expect(await eventually(() => settled(controller))).toBe(true);
      }

      /** An answer is shown in the chat window, not pasted, and the window closes on its own unless
       * touched. */
      test("an answer opens the chat window", async () => {
        const { controller, pastes, chatChanges } = await openChat();

        expect(pastes).toEqual([]);
        expect(controller.phase).toEqual(idle);
        expect(controller.chat?.turns).toEqual([{ id: 0, request: question, tool: "answer", reply: answer, questions: [] }]);
        expect(controller.chat?.closesAt).not.toBeNull();
        expect(chatChanges).toEqual([true]);
        expect(completions.requests).toHaveLength(1);
        expect(completions.body(0).available_tools).toEqual(expect.arrayContaining(["compose"]));
        expect(completionsVars(0)?.conversation).toBe("");
        expect(completionsVars(0)?.content).toBe("system_prompt_desktop_agent_loop");
        expect(completionsVars(0)?.user_request).toBe(question);
        expect(completionsVars(0)?.user_name).toBe("Alex Example");
      });

      /** The answer goes with the name set at key-down: a name changed while the hold runs applies
       * from the next request, here the follow-up. */
      test("an answer carries the name set at key-down", async () => {
        const { controller } = await openChat((controller) => {
          controller.onPhaseChange = (phase) => {
            if (phase.kind === "listening") prefs.value = { ...prefs.value, userName: "Sam Example" };
          };
        });
        expect(completionsVars(0)?.content).toBe("system_prompt_desktop_agent_loop");
        expect(completionsVars(0)?.user_name).toBe("Alex Example");

        controller.onPhaseChange = undefined;
        queue("and how do I fix it", "answer", "Define it before the call.");
        await followUp(controller);
        expect(completionsVars(1)?.content).toBe("system_prompt_desktop_agent_loop");
        expect(completionsVars(1)?.user_name).toBe("Sam Example");
      });

      /** With the chat window open, the hotkey asks a follow-up: always in agent mode (Space switches
       * nothing), carrying the conversation so far, and it keeps the window open for good. */
      test("a follow-up carries the conversation in agent mode", async () => {
        const { controller } = await openChat();
        queue("and how do I fix it", "answer", "Define it before the call.");

        controller.handle("start");
        expect(controller.mode).toBe("agent");
        expect(await eventually(() => controller.phase.kind === "listening")).toBe(true);
        controller.handle("toggleMode");
        expect(controller.mode).toBe("agent");
        expect(controller.chat?.closesAt).toBeNull();
        controller.handle("finish");
        expect(await eventually(() => controller.phase.kind === "idle" && controller.chat?.turns.length === 2)).toBe(true);

        const conversation = `User: ${question}\nTabMail: ${answer}`;
        expect(completionsVars(1)?.conversation).toBe(conversation);
        expect(completionsVars(1)?.user_request).toBe("and how do I fix it");
        expect(controller.chat?.turns.map((turn) => turn.reply)).toEqual([answer, "Define it before the call."]);
        expect(controller.chat?.closesAt).toBeNull();
      });

      /** An earlier answer goes in the form the model wrote it, a hidden value as its id with its entry carried: so it
       * stays hidden when the chat's filter context was renewed between the turns (a request past its bound renews
       * it) and the new context never saw the cue, and so is a bare repeat of the value in the follow-up's words. */
      test.each<[string, boolean, string]>([
        ["renewed", true, "and when does it expire"],
        ["renewed, the value repeated", true, "does 482193 expire"],
        ["kept", false, "does 482193 expire"],
      ])("a follow-up sends an earlier answer's hidden value as its id (context %s)", async (_name, renewed, words) => {
        const tag = `[CODE_${keyedId(testPrivacyKey, "CODE", "482193", bundledEngine().config.id)}]`;
        transcription.enqueue(200, { text: "what does the screen say" });
        completions.enqueue(200, reply(`It is ${tag}.`));
        const { controller } = await carryOut(blankScreen({ appName: "Example Notes", windowTitle: "Sign in", renderedText: "Your verification code is 482193\nNote: ‸" }));
        opened.push(controller);
        expect(controller.chat?.turns.map((turn) => turn.reply)).toEqual(["It is 482193."]);
        // As `PrivacyToolLoop.prepare` renews it past the bound.
        if (renewed) (controller as unknown as { chatPrivacy: PrivacySessionContext }).chatPrivacy.renew();
        controller.captureContext = async () => selectionScreen("");
        queue(words, "answer", "In ten minutes.");

        await followUp(controller);

        expect(completionsVars(1)?.conversation).toBe(`User: what does the screen say\nTabMail: It is ${tag}.`);
        expect(completionsVars(1)?.user_request).toBe(words.replace("482193", tag));
        expect(leaks("482193", [withoutClock(completions.requests[1]?.body ?? "{}")])).toBe(false);
      });

      /** A closed chat's answers go with it: no hidden value it held stays in memory, and the next chat's transcript
       * holds only its own answers (its turn ids start at 0 again). */
      test("a new chat's follow-up sends its own answers, never a closed chat's", async () => {
        const tag = `[CODE_${keyedId(testPrivacyKey, "CODE", "482193", bundledEngine().config.id)}]`;
        transcription.enqueue(200, { text: "what does the screen say" });
        completions.enqueue(200, reply(`It is ${tag}.`));
        const { controller } = await carryOut(blankScreen({ appName: "Example Notes", windowTitle: "Sign in", renderedText: "Your verification code is 482193\nNote: ‸" }));
        opened.push(controller);
        const stored = () => (controller as unknown as { chatStored: Map<number, unknown> }).chatStored;
        expect(stored().size).toBe(1);
        controller.closeChat();
        expect(stored().size).toBe(0);
        controller.captureContext = async () => selectionScreen("");
        queue(question, "answer", answer);
        await holdAndRelease(controller, "agent");
        expect(await eventually(() => settled(controller) && controller.chat?.turns.length === 1)).toBe(true);
        queue("and how do I fix it", "answer", "Define it before the call.");

        await followUp(controller);

        expect(completionsVars(2)?.conversation).toBe(`User: ${question}\nTabMail: ${answer}`);
      });

      /** A follow-up the agent writes into the app with Compose ends the conversation: the chat window
       * closes, then the text is pasted (owner, 2026-10-05). */
      test("a follow-up written into the app closes the chat and pastes", async () => {
        const { controller, pastes, chatChanges } = await openChat();
        queue("write the fix here", "compose", "Define it first.");

        await followUp(controller);

        expect(pastes).toEqual(["Define it first."]);
        expect(controller.chat).toBeNull();
        // The written text's entries are kept for no chat: the window closed as it was written.
        expect((controller as unknown as { chatStored: Map<number, unknown> }).chatStored.size).toBe(0);
        expect(chatChanges).toEqual([true, false]);
        expect(completionsVars(1)?.conversation).toBe(`User: ${question}\nTabMail: ${answer}`);
      });

      /** While a follow-up is under way its words show in the chat as a pending request; once it is
       * answered they are a turn, and no longer pending. */
      test("a follow-up shows as pending until answered", async () => {
        const { controller } = await openChat();
        queue("and how do I fix it", "answer", "Define it before the call.");
        const pending: (string | null | undefined)[] = [];
        completions.gate = async () => {
          pending.push(controller.chat?.pendingRequest);
        };

        await followUp(controller);

        expect(pending[0]).toBe("and how do I fix it");
        expect(controller.chat?.pendingRequest).toBeNull();
        expect(controller.chat?.turns.map((turn) => turn.request)).toEqual([question, "and how do I fix it"]);
      });

      /** A follow-up that fails fails in the pill: the chat stays open, with its turns as they were
       * and nothing left pending. */
      test("a failed follow-up leaves the chat as it was", async () => {
        const { controller, pastes } = await openChat();
        transcription.enqueue(200, { text: "make it shorter" });
        completions.enqueue(500, "");

        await followUp(controller);

        expect(controller.phase).toEqual(failed(new BackendError("failed", 500).message));
        expect(controller.chat?.turns.map((turn) => turn.request)).toEqual([question]);
        expect(controller.chat?.pendingRequest).toBeNull();
        expect(pastes).toEqual([]);
      });

      /** Closing the chat window while a follow-up's failure shows ends that too: the pill would show
       * it where the conversation started. */
      test("closing the chat window ends a failure showing", async () => {
        const { controller } = await openChat();
        transcription.enqueue(200, { text: "make it shorter" });
        completions.enqueue(500, "");
        await followUp(controller);
        expect(controller.phase.kind).toBe("failed");

        controller.handle("closeChat");

        expect(controller.chat).toBeNull();
        expect(controller.phase).toEqual(idle);
      });

      /** The timeout closing the chat window while a refused hold's failure shows ends that too. */
      test("the timeout ends a failure showing as it closes the chat window", async () => {
        const { controller } = await openChat((controller) => {
          controller.chatTimeout = 300;
        });
        prefs.value = { ...prefs.value, hasConsented: false };
        controller.handle("start");
        expect(controller.phase.kind).toBe("failed");

        expect(await eventually(() => controller.chat === null)).toBe(true);
        expect(controller.phase).toEqual(idle);
      });

      /** A touch that arrives after the chat window closed (a pointer event behind the close) opens
       * nothing. */
      test("a touch after the chat window closed opens nothing", async () => {
        const { controller, chatChanges } = await openChat();
        controller.handle("closeChat");

        controller.keepChatOpen();

        expect(controller.chat).toBeNull();
        expect(chatChanges).toEqual([true, false]);
        controller.handle("start");
        expect(controller.mode).toBe("dictation");
        controller.handle("cancel");
      });

      /** A follow-up shows no tip: Space switches nothing in it, and it is no hold to teach a double tap
       * for. */
      test("a follow-up shows no tip", async () => {
        const { controller } = await openChat((controller) => {
          controller.tipDisplayDuration = () => 60_000;
        });
        controller.doubleTapTipHoldDuration = 100;
        expect(new TipBook(tipStore).isEligible("doubleTap")).toBe(true);

        controller.handle("start");
        expect(await eventually(() => controller.phase.kind === "listening" && controller.isHearing)).toBe(true);
        expect(await throughout(500, () => controller.tip === null)).toBe(true);
        controller.handle("cancel");
      });

      /** Untouched, the chat window closes when its timeout runs out, and the next hold dictates again. */
      test("the chat window closes when its timeout runs out", async () => {
        const { controller, chatChanges } = await openChat((controller) => {
          controller.chatTimeout = 100;
        });

        expect(await eventually(() => controller.chat === null)).toBe(true);
        expect(chatChanges).toEqual([true, false]);
        controller.handle("start");
        expect(controller.mode).toBe("dictation");
        controller.handle("cancel");
      });

      /** Touched (a hover, click or scroll), the chat window no longer times out. */
      test("touching the chat window keeps it open", async () => {
        const { controller } = await openChat((controller) => {
          controller.chatTimeout = 100;
        });

        controller.keepChatOpen();

        expect(controller.chat?.closesAt).toBeNull();
        expect(await throughout(400, () => controller.chat !== null)).toBe(true);
      });

      /** A closed chat's timeout never closes the next one: a chat reopened and touched stays open past
       * the first one's deadline. */
      test("an earlier chat's timeout never closes a later one", async () => {
        const timeout = 1_500;
        const { controller } = await openChat((controller) => {
          controller.chatTimeout = timeout;
        });
        const firstDeadline = Date.now() + timeout;
        controller.handle("closeChat");
        expect(controller.chat).toBeNull();
        queue(question, "answer", answer);

        await holdAndRelease(controller, "agent");
        expect(await eventually(() => controller.chat !== null)).toBe(true);
        controller.keepChatOpen();

        // The later chat is open before the first one's deadline, and stays open past it.
        expect(Date.now()).toBeLessThan(firstDeadline);
        expect(await throughout(firstDeadline - Date.now() + 500, () => controller.chat !== null)).toBe(true);
      });

      /** A click elsewhere or another app in front (`dismissChat`) closes the chat window only while it
       * is idle (owner, 2026-10-25): a follow-up arming, listening, transcribed or thinking keeps it,
       * and gets its answer. */
      test("a click elsewhere closes the chat window only while it is idle", async () => {
        const { controller, chatChanges, pastes } = await openChat();
        queue("and how do I fix it", "answer", "Define it before the call.");
        // Each busy phase a click came in, and whether the chat window was still open after it.
        const clicked: [Phase["kind"], boolean][] = [];
        const clickElsewhere = () => {
          const kind = controller.phase.kind;
          controller.dismissChat();
          clicked.push([kind, controller.chat !== null]);
        };
        transcription.gate = async () => clickElsewhere();
        completions.gate = async () => clickElsewhere();

        controller.handle("start");
        clickElsewhere();
        expect(await eventually(() => controller.phase.kind === "listening")).toBe(true);
        clickElsewhere();
        controller.handle("finish");
        expect(await eventually(() => settled(controller))).toBe(true);

        expect(clicked).toEqual([["arming", true], ["listening", true], ["transcribing", true], ["running", true]]);
        expect(controller.chat?.turns.map((turn) => turn.reply)).toEqual([answer, "Define it before the call."]);
        expect(pastes).toEqual([]);
        controller.dismissChat();
        expect(controller.chat).toBeNull();
        expect(chatChanges).toEqual([true, false]);
      });

      /** A follow-up that failed leaves the chat window resting: a click elsewhere closes it, and nothing
       * is pasted. */
      test("a click elsewhere closes the chat window after a follow-up failed", async () => {
        const { controller, pastes, chatChanges } = await openChat();
        transcription.enqueue(200, { text: "make it shorter" });
        completions.enqueue(500, "");
        await followUp(controller);
        expect(controller.phase.kind).toBe("failed");
        expect(controller.chat?.turns.map((turn) => turn.reply)).toEqual([answer]);
        controller.dismissChat();
        expect(controller.chat).toBeNull();
        expect(controller.phase).toEqual(idle);
        expect(pastes).toEqual([]);
        expect(chatChanges).toEqual([true, false]);
      });

      /** A follow-up whose transcription is being tried again is still under way: a click elsewhere keeps
       * the chat window open, and the retry's answer arrives in it, from the same recording. */
      test("a click elsewhere keeps the chat window open while a follow-up is tried again", async () => {
        const { controller, pastes, chatChanges } = await openChat();
        controller.transcriptionRetryDelays = [200];
        controller.transcriptionRetryNoticeDelay = 0;
        transcription.enqueue(500, "");
        queue("retry follow up", "answer", "Retried reply.");
        controller.handle("start");
        expect(await eventually(() => controller.phase.kind === "listening")).toBe(true);
        controller.handle("finish");
        expect(await eventually(() => controller.phase.kind === "retrying")).toBe(true);
        controller.dismissChat();
        expect(controller.phase.kind).toBe("retrying");
        expect(controller.chat).not.toBeNull();
        expect(await eventually(() => controller.phase.kind === "idle" && controller.chat?.turns.length === 2)).toBe(true);
        expect(controller.chat?.turns.map((turn) => turn.reply)).toEqual([answer, "Retried reply."]);
        expect(pastes).toEqual([]);
        expect(chatChanges).toEqual([true]);
        expect(transcription.requests).toHaveLength(3);
        expect(transcription.requests[1]?.body).toBe(transcription.requests[2]?.body);
      });

      /** Escape or the close button: the conversation is gone, and a follow-up under way is dropped
       * without its reply being shown, pasted or asked about further. */
      test("closing the chat window drops the follow-up under way", async () => {
        const { controller, pastes, chatChanges } = await openChat();
        queue("and how do I fix it", "answer", "Define it before the call.");
        completions.gate = async () => {
          controller.handle("closeChat");
        };

        await followUp(controller);
        // The reply still arrives after the close.
        await sleep(300);

        expect(controller.chat).toBeNull();
        expect(chatChanges).toEqual([true, false]);
        expect(controller.phase).toEqual(idle);
        expect(completions.requests).toHaveLength(2);
        expect(pastes).toEqual([]);
      });

      /** Closing the chat window while the follow-up is still heard stops the recording, and sends
       * nothing. */
      test("closing the chat window while listening sends nothing", async () => {
        const { controller } = await openChat();

        controller.handle("start");
        expect(await eventually(() => controller.phase.kind === "listening")).toBe(true);
        controller.handle("closeChat");

        expect(controller.chat).toBeNull();
        expect(controller.phase).toEqual(idle);
        await sleep(100);
        expect(transcription.requests).toHaveLength(1);
      });

      /** Closed while the follow-up's answer is written: the answer never opens the window again. */
      test("a closed chat is not reopened by its last answer", async () => {
        const { controller } = await openChat();
        queue("follow up", "answer", "late answer");
        let closedAtAnswer = false;
        completions.gate = async () => {
          if (completions.requests.length !== 2) return;
          closedAtAnswer = true;
          controller.closeChat();
        };

        await followUp(controller);
        await sleep(200);

        expect(closedAtAnswer).toBe(true);
        expect(controller.chat).toBeNull();
        expect(controller.phase).toEqual(idle);
      });

      /** Closed while the follow-up's answer waits on the app in front: the answer opens no chat. */
      test("an answer that outlives its closed chat opens none", async () => {
        const answering = deferred<void>();
        const { controller } = await openChat(() => {});
        queue("and how do I fix it", "answer", "Define it before the call.");
        // The follow-up's answer is held back until the chat has closed.
        completions.gate = () => (completions.requests.length === 2 ? answering.promise : Promise.resolve());
        controller.handle("start");
        expect(await eventually(() => controller.phase.kind === "listening")).toBe(true);
        controller.handle("finish");
        expect(await eventually(() => completions.requests.length === 2 && controller.phase.kind === "running")).toBe(true);
        await sleep(100);

        controller.closeChat();
        answering.resolve();
        await sleep(200);

        expect(controller.chat).toBeNull();
        expect(controller.phase).toEqual(idle);
      });

      /** A follow-up offers its tools from the moment it listens, as a hold switched to agent mode
       * does: the bubbles need not wait for the transcript. */
      test("a follow-up's tools are known while it listens", async () => {
        const { controller } = await openChat();

        controller.handle("start");
        expect(await eventually(() => controller.phase.kind === "listening")).toBe(true);

        expect(await eventually(() => controller.tools.length === 2)).toBe(true);
        expect(controller.tools).toEqual(["compose", "answer"]);
        controller.handle("cancel");
      });

      /** A follow-up written into the app closes the chat window first, then pastes: the window is
       * gone before the text arrives, and the paste does not bring it back (owner, 2026-10-05). */
      test("a follow-up's paste comes after its chat window closed", async () => {
        const delivery = deferred<void>();
        const chatAtPaste: (AgentChat | null)[] = [];
        let controllerRef: DictationController | undefined;
        const { controller } = await openChat(
          (controller) => {
            controllerRef = controller;
          },
          undefined,
          {
            paste: async () => {
              chatAtPaste.push(controllerRef?.chat ?? null);
              await delivery.promise;
            },
          },
        );
        queue("old follow up", "compose", "old pasted words");
        controller.handle("start");
        expect(await eventually(() => controller.phase.kind === "listening")).toBe(true);
        controller.handle("finish");
        expect(await eventually(() => chatAtPaste.length === 1)).toBe(true);

        expect(chatAtPaste).toEqual([null]);
        expect(controller.phase).toEqual(running("compose"));

        delivery.resolve();
        expect(await eventually(() => settled(controller))).toBe(true);

        expect(controller.chat).toBeNull();
        expect(controller.phase).toEqual(idle);
      });

      /** Signing out ends the conversation: another account that signs in next starts afresh, and none
       * of the first account's words go with its requests. */
      test("signing out ends the conversation before the next account", async () => {
        const account = signedIn(auth);
        const { controller } = await openChat(() => {}, undefined, { account });

        account.signOut();

        expect(controller.chat).toBeNull();
        account.adopt(Fixtures.session({ access: "access-b", refresh: "refresh-b", userID: "user-2" }));
        queue("second account question", "answer", "second account reply");
        await holdAndRelease(controller, "agent");
        expect(await eventually(() => settled(controller) && completions.requests.length === 2)).toBe(true);
        expect(completions.authorizations[1]).toBe("Bearer access-b");
        expect(completionsVars(1)?.conversation).toBe("");
        expect(controller.chat?.turns.map((turn) => turn.request)).toEqual(["second account question"]);
      });

      /** The chat's privacy filter context: a value the chat hid keeps its placeholder in a follow-up, whose
       * `conversation` holds it bare; a new chat, and the first request after the account changes, start a new one;
       * a first request that failed leaves its context to the next request, unless the chat is closed first. */
      describe("the chat's privacy context", () => {
        const cued = "Your verification code is 482193";
        const repeat = "Is 482193 right";
        const tagOf = (index: number) => /\[CODE_[^\]\s]+\]/.exec(String(completionsVars(index)?.user_request))?.[0];

        async function ask(spoken: string): Promise<DictationController> {
          queue(spoken, "answer", answer);
          const { controller } = await carryOut(selectionScreen(""));
          opened.push(controller);
          return controller;
        }

        async function askAgain(controller: DictationController, spoken: string): Promise<void> {
          queue(spoken, "answer", answer);
          await holdAndRelease(controller, "agent");
          expect(await eventually(() => settled(controller) && completions.requests.length === 2)).toBe(true);
        }

        test("a follow-up hides a value the chat already hid with the same placeholder", async () => {
          const controller = await ask(cued);
          queue(repeat, "answer", answer);
          await followUp(controller);

          const tag = tagOf(0);
          expect(tag).toBeDefined();
          expect(completionsVars(1)?.user_request).toBe(`Is ${tag} right`);
          expect(withoutClock(completions.requests[1]?.body ?? "{}")).not.toContain("482193");
        });

        /** A follow-up's screen bands are widened with the chat's context: a value an earlier turn's screen hid, standing bare
         * across a band's end in the follow-up's cut screen, goes in no part (ADR-DESK-008). */
        test("a follow-up's screen leaves out whole a value the chat already hid across a band's end", async () => {
          // The value is cued only in the first turn's screen, which no later variable repeats.
          queue("check this", "answer", answer);
          const { controller } = await carryOut(blankScreen({ appName: "Example Chat", renderedText: "Your verification code is 482193.\n» ‸" }));
          opened.push(controller);
          expect(withoutClock(completions.requests[0]?.body ?? "{}")).not.toContain("482193");
          controller.captureContext = async () => blankScreen({ appName: "Example Chat", renderedText: `${"w".repeat(cutEdgeReach(bundledEngine()) - 3)} 482193 tail\n» ‸`, cuts: [{ at: 0, side: "start", kind: "window" }] });
          queue("check it", "answer", answer);
          await followUp(controller);

          expect(completions.requests).toHaveLength(2);
          const sent = completionsVars(1)?.screen_text ?? "";
          expect(sent).toContain(" tail\n» ‸");
          expect(sent).not.toMatch(/482|193/);
        });

        /** An earlier answer's cue counts too after the chat's context is renewed: the transcript goes encoded, and every
         * answer's values are read with their cues when the bands are widened, so the value stays out of every part,
         * whichever answer cued it. */
        test.each<[string, string]>([
          ["the first", "482193"],
          ["the last", "739215"],
        ])("a renewed follow-up's screen leaves out whole a value %s earlier answer cued across a band's end", async (_which, value) => {
          const tagOf = (code: string) => `[CODE_${keyedId(testPrivacyKey, "CODE", code, bundledEngine().config.id)}]`;
          transcription.enqueue(200, { text: "check this" });
          completions.enqueue(200, reply(`Your verification code is ${tagOf("482193")}.`));
          const { controller } = await carryOut(blankScreen({ appName: "Example Chat", renderedText: "Your verification code is 482193.\n» ‸" }));
          opened.push(controller);
          controller.captureContext = async () => blankScreen({ appName: "Example Chat", renderedText: "Your verification code is 739215.\n» ‸" });
          transcription.enqueue(200, { text: "and this one" });
          completions.enqueue(200, reply(`Your verification code is ${tagOf("739215")}.`));
          await followUp(controller);
          expect(controller.chat?.turns).toHaveLength(2);
          // As `PrivacyToolLoop.prepare` renews it past the bound: the new context never saw either screen's cue.
          (controller as unknown as { chatPrivacy: PrivacySessionContext }).chatPrivacy.renew();
          controller.captureContext = async () => blankScreen({ appName: "Example Chat", renderedText: `${"w".repeat(cutEdgeReach(bundledEngine()) - 3)} ${value} tail\n» ‸`, cuts: [{ at: 0, side: "start", kind: "window" }] });
          queue("check it", "answer", answer);
          await followUp(controller);

          expect(completions.requests).toHaveLength(3);
          const sent = completionsVars(2)?.screen_text ?? "";
          expect(sent).toContain(" tail\n» ‸");
          expect(sent).not.toMatch(new RegExp(`${value.slice(0, 3)}|${value.slice(3)}`));
          expect(leaks(value, [withoutClock(completions.requests[2]?.body ?? "{}")])).toBe(false);
        });

        /** An earlier answer's values count by its entries, not only by its cues: a value it holds with no cue in its
         * text, after the chat's context is renewed, stays out of every part of a cut screen, also when the whole window
         * is past the filter's bound and left out of the scan. */
        test.each<[string, boolean]>([["a whole window read", false], ["a whole window past the filter's bound", true]])("a renewed follow-up's screen leaves out whole a value an earlier answer holds with no cue (%s)", async (_, huge) => {
          const tag = `[CODE_${keyedId(testPrivacyKey, "CODE", "482193", bundledEngine().config.id)}]`;
          transcription.enqueue(200, { text: "check this" });
          completions.enqueue(200, reply(`It is ${tag}.`));
          const { controller } = await carryOut(blankScreen({ appName: "Example Chat", renderedText: "Your verification code is 482193.\n» ‸" }));
          opened.push(controller);
          // As `PrivacyToolLoop.prepare` renews it past the bound: the new context never saw the screen's cue.
          (controller as unknown as { chatPrivacy: PrivacySessionContext }).chatPrivacy.renew();
          controller.captureContext = async () => blankScreen({ appName: "Example Chat", renderedText: `${"w".repeat(cutEdgeReach(bundledEngine()) - 3)} 482193 tail\n» ‸`, cuts: [{ at: 0, side: "start", kind: "window" }] });
          if (huge) controller.captureWindow = async () => blankScreen({ appName: "Example Chat", windowTitle: "notes", renderedText: Array.from({ length: 5000 }, (_, k) => `Your verification code is ${100000 + k}.`).join("\n") });
          queue("check it", "answer", answer);
          await followUp(controller);

          expect(completions.requests).toHaveLength(2);
          const sent = completionsVars(1)?.screen_text ?? "";
          expect(sent).toContain(" tail\n» ‸");
          expect(sent).not.toMatch(/482|193/);
          expect(leaks("482193", [withoutClock(completions.requests[1]?.body ?? "{}")])).toBe(false);
        });

        test("a new chat starts a new context: the repeat, with no cue, is sent as it is (control)", async () => {
          const controller = await ask(cued);
          controller.closeChat();
          await askAgain(controller, repeat);

          expect(completionsVars(1)?.user_request).toBe(repeat);
        });

        test("a chat a written follow-up closed leaves no context: the next request's new chat sends the repeat as it is", async () => {
          const controller = await ask(cued);
          queue("write it here", "compose", "Done.");
          await followUp(controller);
          expect(controller.chat).toBeNull();
          queue(repeat, "answer", answer);
          await holdAndRelease(controller, "agent");
          expect(await eventually(() => settled(controller) && completions.requests.length === 3)).toBe(true);

          expect(completionsVars(2)?.user_request).toBe(repeat);
        });

        test("an account change while dictating releases a failed request's context; a dictation alone does not (control)", async () => {
          for (const change of [false, true]) {
            completions = new StubTransport();
            const account = signedIn(auth);
            transcription.enqueue(200, { text: cued });
            completions.enqueue(500, "");
            const { controller } = await carryOut(selectionScreen(""), undefined, () => {}, { account });
            opened.push(controller);
            expect(controller.chat).toBeNull();
            transcription.enqueue(200, { text: "a note", cleaned_text: "A note." });
            await holdAndRelease(controller);
            expect(await eventually(() => settled(controller))).toBe(true);
            expect(controller.mode).toBe("dictation");
            if (change) {
              account.adopt(Fixtures.session({ access: "access-b", refresh: "refresh-b", userID: "user-2" }));
            }
            await askAgain(controller, repeat);

            expect(completionsVars(1)?.user_request).toBe(change ? repeat : `Is ${tagOf(0) ?? "no placeholder"} right`);
          }
        });

        test("the first request after the account changes starts a new context", async () => {
          const account = signedIn(auth);
          queue(cued, "answer", answer);
          const { controller } = await carryOut(selectionScreen(""), undefined, () => {}, { account });
          opened.push(controller);
          account.adopt(Fixtures.session({ access: "access-b", refresh: "refresh-b", userID: "user-2" }));
          await askAgain(controller, repeat);

          expect(completionsVars(1)?.user_request).toBe(repeat);
        });

        test("a failed first request leaves its context to the next request; closing the chat releases it (control)", async () => {
          for (const close of [false, true]) {
            completions = new StubTransport();
            transcription.enqueue(200, { text: cued });
            completions.enqueue(500, "");
            const { controller } = await carryOut(selectionScreen(""));
            opened.push(controller);
            expect(controller.phase.kind).toBe("failed");
            expect(controller.chat).toBeNull();
            if (close) controller.closeChat();
            await askAgain(controller, repeat);

            expect(completionsVars(1)?.user_request).toBe(close ? repeat : `Is ${tagOf(0) ?? "no placeholder"} right`);
          }
        });
      });

      /** Signing straight into another account, without signing out, ends the conversation too. */
      test("signing into another account ends the conversation", async () => {
        const account = signedIn(auth);
        const { controller } = await openChat(() => {}, undefined, { account });

        account.adopt(Fixtures.session({ access: "access-b", refresh: "refresh-b", userID: "user-2" }));

        expect(controller.chat).toBeNull();
        queue("second account question", "answer", "second account reply");
        await holdAndRelease(controller, "agent");
        expect(await eventually(() => settled(controller) && completions.requests.length === 2)).toBe(true);
        expect(completions.authorizations[1]).toBe("Bearer access-b");
        expect(completionsVars(1)?.conversation).toBe("");
        expect(controller.chat?.turns.map((turn) => turn.request)).toEqual(["second account question"]);
      });

      /** Root ADR-035: an account change, signing out or into another account, in any mode, leaves no
       * request from before able to write to the knowledge base; a refreshed token for the same account
       * changes nothing. */
      test("an account change ends every earlier request's knowledge-base writes", async () => {
        const account = signedIn(auth);
        makeController({ account });
        const atStart = prompts.captureKnowledgeBase();
        auth.enqueue(200, Fixtures.sessionJSON({ access: "access-refreshed", refresh: "refresh-refreshed" }));
        await account.validToken(true);
        expect(prompts.isCurrent(atStart)).toBe(true);

        account.signOut();
        expect(prompts.isCurrent(atStart)).toBe(false);
        const signedOut = prompts.captureKnowledgeBase();
        account.adopt(Fixtures.session({ access: "access-b", refresh: "refresh-b", userID: "user-2" }));
        expect(prompts.isCurrent(signedOut)).toBe(false);
      });

      /** Root ADR-035: the texts are the device user's, so a recording under way when the account changes
       * can still become an agent request (Space): the same account back, another after a sign-out, or
       * another directly. Its knowledge-base writes are refused (the counter moved), never the request. */
      test.each(["the same account back", "another account after a sign-out", "another account directly"])("a recording can still enter agent mode with %s", async (change) => {
        const account = signedIn(auth);
        const { controller } = makeController({ account });
        controller.handle("start");
        try {
          expect(await eventually(() => controller.phase.kind === "listening")).toBe(true);
          if (change !== "another account directly") account.signOut();
          const userID = change === "the same account back" ? Fixtures.userID : "user-2";
          account.adopt(Fixtures.session({ access: "access-b", refresh: "refresh-b", userID }));
          expect(controller.mode).toBe("dictation");
          controller.handle("toggleMode");
          expect(controller.mode).toBe("agent");
        } finally {
          controller.handle("cancel");
        }
      });

      /** Signed out while the answer is written: it never opens a chat window. */
      test("signing out during an answer opens no chat", async () => {
        const account = signedIn(auth);
        completions.gate = async () => {
          if (completions.requests.length === 1) account.signOut();
        };

        const { controller } = await openChat(() => {}, undefined, { account });
        await sleep(100);

        expect(completions.requests).toHaveLength(1);
        expect(account.session).toBeNull();
        expect(controller.chat).toBeNull();
        expect(controller.phase).toEqual(idle);
      });

      /** A refreshed token for the same account keeps the conversation. */
      test("a refreshed token keeps the conversation", async () => {
        const account = signedIn(auth);
        const { controller } = await openChat(() => {}, undefined, { account });
        auth.enqueue(200, Fixtures.sessionJSON({ access: "access-2", refresh: "refresh-2" }));

        expect(await account.validToken(true)).toBe("access-2");

        expect(controller.chat?.turns.map((turn) => turn.request)).toEqual([question]);
      });

      /** A question asked on a screen that is read, then one after moving to a screen hidden for
       * privacy: the second is told the screen is hidden, with nothing of the first screen but what
       * the conversation holds. */
      test("an answer asked on a hidden screen after a shown one is told the screen is hidden", async () => {
        transcription.enqueue(200, { text: "first question" });
        completions.enqueue(200, reply("first answer"));
        const { controller } = makeController({ capture: new CountingCapture(true) });
        opened.push(controller);
        let read: ScreenRead = screen("A");
        controller.captureContext = async () => read;

        await holdAndRelease(controller, "agent");
        expect(await eventually(() => settled(controller) && controller.chat?.turns.length === 1)).toBe(true);
        read = { hidden: true };
        transcription.enqueue(200, { text: "next question" });
        completions.enqueue(200, reply("next answer"));
        await holdAndRelease(controller, "agent");
        expect(await eventually(() => settled(controller) && controller.chat?.turns.length === 2)).toBe(true);

        expect(completionsVars(0)?.screen_text).toBe("» Agenda A ‸");
        expect(completionsVars(1)?.screen_text).toBe(screenHiddenNote);
        expect(completionsVars(1)?.app_name).toBe("");
        expect(completionsVars(1)?.window_title).toBe("");
        expect(String(completionsVars(1)?.conversation)).toContain("first answer");
      });

      /** The tools the answer's model calls that run on this computer (ADR-DESK-023). */
      describe("the answer's tools", () => {
        const toolRequest = "add the launch review to my calendar";
        const confirmationQuestion = "Add “Launch review” to your calendar on Friday at 10:00?";
        /** The card a calendar question draws for `confirmationQuestion`. */
        const confirmationEvent: EventQuestion = { action: "add", caption: "New event", month: "Oct", day: 23, weekday: "Fri", title: "Launch review", newTitle: null, time: "10:00 – 11:00 AM", newTime: null, lines: [] };

        /** A tool that runs on this computer, for the answer's loop: records the arguments of each run,
         * asks `question` first when set, and returns `result` (or throws `failure`). */
        class FakeLoopTool implements ConnectorTool {
          readonly runs: Record<string, unknown>[] = [];
          /** How many times it was asked for its question, and the arguments it was asked about. */
          asked = 0;
          readonly askedAbout: Record<string, unknown>[] = [];
          question: ToolQuestion | null = null;
          result = "Added.";
          /** What its run throws: an `Error`, or (as JavaScript allows) any other value. */
          failure: Error | string | null = null;
          /** Runs as the tool does, to look at the app while it runs. */
          during: () => Promise<void> = async () => {};

          constructor(
            readonly name = "example_create",
            readonly progressLabel = "Adding it to your calendar",
            readonly connector: ConnectorID = "calendar",
          ) {}

          /** The settings each question and each run were given. */
          readonly askedWith: ToolSettings[] = [];
          readonly ranWith: ToolSettings[] = [];

          confirmation(args: Record<string, unknown>, _signal: AbortSignal, settings: ToolSettings): ToolQuestion | null {
            this.asked += 1;
            this.askedAbout.push(args);
            this.askedWith.push(settings);
            return this.question;
          }

          /** The signal each run was given. */
          readonly signals: AbortSignal[] = [];

          async run(args: Record<string, unknown>, signal: AbortSignal, settings: ToolSettings): Promise<string> {
            this.runs.push(args);
            this.signals.push(signal);
            this.ranWith.push(settings);
            await this.during();
            if (this.failure) throw this.failure;
            return this.result;
          }
        }

        /** A final event calling each of `calls` (name, arguments) in turn, and the loop's state. */
        function calling(...calls: [name: string, args: string][]): string {
          return Fixtures.toolCalls(calls.map(([name, args], index) => ({ id: `call_${index}`, name, arguments: args })));
        }

        /** What the model was told each call of the last round did: the tool messages the `index`th
         * request sent. */
        function told(index: number): string[] {
          const state = completions.body(index).conversation_state as { harmony_messages: { role: string; content: string }[] } | undefined;
          return (state?.harmony_messages ?? []).filter((message) => message.role === "tool").map((message) => message.content);
        }

        /** Agent mode asked `toolRequest`, the backend
         * answering each of `rounds` in turn, `tools` running on this computer. Returns once the
         * controller exists; `done` settles with the request. `inChat`: asked as a follow-up, in the
         * chat window an earlier answer (`question`, `answer`, the backend's first request) opened,
         * kept open; only a chat window already open shows a tool that runs without asking. */
        async function ask(
          tools: ConnectorTool[],
          rounds: string[],
          prepare: (controller: DictationController) => void = () => {},
          options: Parameters<typeof carryOut>[3] & { inChat?: boolean } = {},
        ): Promise<{ controller: DictationController; done: ReturnType<typeof carryOut>; chatChanges: boolean[] }> {
          const { inChat = false, ...carryOutOptions } = options;
          if (inChat) {
            transcription.enqueue(200, { text: question });
            completions.enqueue(200, reply(answer));
          }
          transcription.enqueue(200, { text: toolRequest });
          for (const round of rounds) completions.enqueue(200, round);
          let made: DictationController | undefined;
          const chatChanges: boolean[] = [];
          const asked = carryOut(
            selectionScreen(""),
            undefined,
            (controller) => {
              made = controller;
              controller.onChatChange = (isOpen) => chatChanges.push(isOpen);
              // Answered as soon as asked, unless a test waits out the question's minimum display.
              controller.confirmationMinimumDisplay = 0;
              if (!inChat) prepare(controller);
            },
            { ...carryOutOptions, connectorTools: tools },
          );
          const done = !inChat
            ? asked
            : asked.then(async (opening) => {
                const { controller } = opening;
                controller.keepChatOpen();
                prepare(controller);
                controller.handle("start");
                expect(await eventually(() => controller.phase.kind === "listening")).toBe(true);
                controller.handle("finish");
                expect(await eventually(() => controller.phase.kind !== "listening" && settled(controller))).toBe(true);
                return opening;
              });
          expect(await eventually(() => made !== undefined)).toBe(true);
          if (made === undefined) throw new Error("no controller");
          opened.push(made);
          return { controller: made, done, chatChanges };
        }

        test("a connector can terminate through its tool configuration", async () => {
          const tool = Object.assign(new FakeLoopTool(), { terminal: true });
          const { controller, done } = await ask([tool], [calling(["example_create", "{}"]), reply("Must not be requested.")]);
          await done;
          expect(tool.runs).toEqual([{}]);
          expect(completions.requests).toHaveLength(1);
          expect(controller.chat).toBeNull();
          expect(controller.phase).toEqual(idle);
        });

        /** `screen_read` (ADR-DESK-016, 2026-10-25): the agent is given what the window shows, and
         * reads the whole window, read since, only when it asks. It is offered with a window read and
         * not hidden, and runs here. */
        describe("screen_read", () => {
          const whole = blankScreen({ appName: "Example Mail", renderedText: "Earlier in the thread\n» ‸" });

          test("reads the whole window, read after what it shows", async () => {
            const seen: (string | null | undefined)[] = [];
            const bubbles: (string | null)[] = [];
            const { controller, done } = await ask([], [calling(["screen_read", "{}"]), reply("A summary.")], (controller) => {
              controller.captureWindow = async () => whole;
              controller.observe(() => { seen.push(controller.chat?.activity); bubbles.push(controller.runningBubble); });
            });
            await done;
            expect(controller.readsWindow).toBe(true);
            expect(bubbles).toContain("screen_read");
            expect(controller.runningBubble).toBeNull();
            expect(controller.recentBubbles).toContain("screen_read");
            expect(completions.body(0).available_tools).toContain("screen_read");
            expect(completionsVars(0)?.screen_text).toBe(selectionScreen("").renderedText);
            expect(told(1)[0]).toBe("Earlier in the thread\n» ‸");
            expect(seen).toContain(config.screenReadProgressLabel);
          });

          /** Its reply leaves out the text near where the helper cut the whole window short (ADR-DESK-008); the same
           * read without the cut gives it (the control). */
          test.each<[string, boolean]>([["cut", true], ["not cut", false]])("its reply leaves out the text near a cut edge (%s)", async (_, cut) => {
            const value = "K7#X".repeat(10).slice(0, 39) + "Q";
            const renderedText = `${value} ${"w".repeat(cutEdgeReach(bundledEngine()))}\nEarlier in the thread\n» ‸`;
            const { done } = await ask([], [calling(["screen_read", "{}"]), reply("A summary.")], (controller) => {
              controller.captureWindow = async () => blankScreen({ appName: "Example Mail", renderedText, cuts: cut ? [{ at: 0, side: "start", kind: "window" }] : [] });
            });
            await done;
            const result = told(1)[0] ?? "";
            expect(result).toContain("Earlier in the thread\n» ‸");
            if (cut) expect(result).not.toMatch(/[K7#XQ]/);
            else expect(result).toContain(value);
          });

          /** A band never splits a value the request's filter already holds: one the shown read cued goes in no part
           * across the reach's end of the whole window's reply (ADR-DESK-008). */
          test("its reply leaves out whole a value the request already holds across a band's end", async () => {
            const renderedText = `${"w".repeat(cutEdgeReach(bundledEngine()) - 3)} 482193 tail\nEarlier\n» ‸`;
            const { done } = await ask([], [calling(["screen_read", "{}"]), reply("A summary.")], (controller) => {
              controller.captureContext = async () => blankScreen({ appName: "Example Mail", renderedText: "Your verification code is 482193.\n» ‸" });
              controller.captureWindow = async () => blankScreen({ appName: "Example Mail", renderedText, cuts: [{ at: 0, side: "start", kind: "window" }] });
            });
            await done;
            const result = told(1)[0] ?? "";
            expect(result).toContain(" tail\nEarlier\n» ‸");
            expect(result).not.toMatch(/482|193/);
          });

          /** The whole read is still scanned: a code cued only inside a band, repeated bare past it, is hidden in the
           * repeat too (ADR-DESK-008). */
          test("its reply hides a value cued only near a cut edge where it repeats", async () => {
            const renderedText = `Your verification code is 482193. ${"w".repeat(cutEdgeReach(bundledEngine()))}\nEarlier 482193\n» ‸`;
            const { done } = await ask([], [calling(["screen_read", "{}"]), reply("A summary.")], (controller) => {
              controller.captureWindow = async () => blankScreen({ appName: "Example Mail", renderedText, cuts: [{ at: 0, side: "start", kind: "window" }] });
            });
            await done;
            const result = told(1)[0] ?? "";
            expect(result).toContain("Earlier");
            expect(result).not.toContain("482193");
          });

          test.each<[string, Promise<ScreenRead | null>, string]>([
            ["hidden", Promise.resolve({ hidden: true }), screenHiddenNote],
            ["not read", Promise.resolve(null), config.screenReadUnavailable],
          ])("a whole window %s says so", async (_, window, result) => {
            const { done } = await ask([], [calling(["screen_read", "{}"]), reply("Sorry.")], (controller) => {
              controller.captureWindow = () => window;
            });
            await done;
            expect(told(1)[0]).toBe(result);
          });

          /** One still being read is waited for `agentScreenWait`, then asked for what it has read so
           * far, waited for as long again, as the screen read is. */
          test("a whole window still being read is stopped, and what it read is the result", async () => {
            const window = deferred<ScreenRead | null>();
            const stops: Promise<ScreenRead | null>[] = [];
            const { done } = await ask([], [calling(["screen_read", "{}"]), reply("A summary.")], (controller) => {
              controller.agentScreenWait = 50;
              controller.captureWindow = () => window.promise;
              controller.stopContext = (stopped) => {
                stops.push(stopped);
                window.resolve(whole);
              };
            });
            await done;
            expect(stops).toEqual([window.promise]);
            expect(told(1)[0]).toBe("Earlier in the thread\n» ‸");
          });

          /** A canceled request's whole window answering late clears nothing of the next request's
           * chat window, whose own tool is still running. */
          test("a canceled request's screen_read leaves the next request's tool showing", async () => {
            const window = deferred<ScreenRead | null>();
            const next = new FakeLoopTool("example_read", "Checking your calendar");
            const nextDone = deferred<void>();
            next.during = () => nextDone.promise;
            let reading = false;
            const { controller, done } = await ask([next], [calling(["screen_read", "{}"])], (controller) => {
              controller.captureWindow = () => window.promise;
              controller.observe(() => {
                if (controller.chat?.activity === config.screenReadProgressLabel) reading = true;
              });
            });
            expect(await eventually(() => reading)).toBe(true);
            controller.handle("cancel");
            await done;
            transcription.enqueue(200, { text: "what is on today" });
            completions.enqueue(200, calling(["example_read", "{}"]));
            completions.enqueue(200, reply("Nothing today."));
            controller.captureWindow = async () => null;

            await holdAndRelease(controller, "agent");
            expect(await eventually(() => next.runs.length === 1)).toBe(true);
            expect(controller.chat?.activity).toBe("Checking your calendar");
            window.resolve(whole);
            await sleep(100);

            expect(controller.chat?.activity).toBe("Checking your calendar");
            nextDone.resolve();
            expect(await eventually(() => controller.chat?.turns.length === 1)).toBe(true);
          });

          test("one that gives nothing even when stopped is unavailable", async () => {
            const { done } = await ask([], [calling(["screen_read", "{}"]), reply("Sorry.")], (controller) => {
              controller.agentScreenWait = 10;
              controller.captureWindow = () => new Promise<ScreenRead | null>(() => {});
              controller.stopContext = () => {};
            });
            await done;
            expect(told(1)[0]).toBe(config.screenReadUnavailable);
          });

          test.each<[string, (controller: DictationController) => void]>([
            ["without a whole window", () => {}],
            ["with the screen hidden", (controller) => {
              controller.captureContext = async () => ({ hidden: true });
              controller.captureWindow = async () => ({ hidden: true });
            }],
            ["with no screen read", (controller) => {
              controller.captureContext = async () => null;
              controller.captureWindow = async () => null;
            }],
          ])("is not offered %s", async (_, prepare) => {
            const { controller, done } = await ask([], [reply("Hello.")], prepare);
            await done;
            expect(completions.body(0).available_tools).not.toContain("screen_read");
            expect(controller.readsWindow).toBe(false);
          });
        });

        /** The memory tools run on this computer, in the answer's loop and the writing tools' alike:
         * the model reads what Thunderbird's tools of the same names answer. */
        describe("memory tools", () => {
          test("memory_search finds earlier requests, and memory_read reads around one", async () => {
            // A timestamp that is no card number, so the model sees it as written (one that is reaches it hidden).
            let dateMs = Date.now() - 24 * 60 * 60 * 1_000;
            while (passesLuhn(String(dateMs))) dateMs -= 1;
            memory.rows.push(memoryRow("plan the launch review", "Pasted at the cursor:\nLaunch review on Friday.", dateMs, "earlier"));
            const seen: (string | null | undefined)[] = [];
            const { done } = await ask(
              [],
              [calling(["memory_search", JSON.stringify({ query: "launch review" })]), calling(["memory_read", JSON.stringify({ timestamp: dateMs })]), reply("It was on Friday.")],
              (controller) => controller.observe(() => seen.push(controller.chat?.activity)),
            );
            await done;
            const searched = JSON.parse(told(1)[0] ?? "{}") as Record<string, unknown>;
            expect(searched).toMatchObject({ page: 1, totalPages: 1, totalItems: 1 });
            expect(searched.results).toContain(`[timestamp: ${dateMs}]`);
            expect(searched.results).toContain("plan the launch review");
            expect(told(2)[0]).toBe(`--- Conversation from ${memoryDate(dateMs)} ---\n[USER]: plan the launch review\n\n[AGENT]: Pasted at the cursor:\nLaunch review on Friday.`);
            expect(seen).toContain(config.memoryToolProgressLabel);
            expect(memory.searches).toEqual([{ query: "launch review", from: "", to: "", limit: config.memorySearchMaxResults, marks: true }]);
          });

          /** Holds the memory's `method` until `release` resolves; `entered` resolves as it is called. */
          function holdMemory(method: "search" | "read") {
            const entered = deferred<void>();
            const release = deferred<void>();
            const original = memory[method].bind(memory) as (...args: never[]) => Promise<unknown>;
            (memory as unknown as Record<string, unknown>)[method] = async (...args: never[]) => {
              entered.resolve();
              await release.promise;
              return original(...args);
            };
            return { entered, release };
          }

          /** Memory's bubble runs at the front while its search does, alone, as an app's does while its
           * tool runs (owner, 2026-10-19), and stops with it, so Answer's bubble runs alone for the reply. */
          test.each<[string, string, boolean]>([
            ["memory_search", JSON.stringify({ query: "launch" }), false],
            ["memory_read", JSON.stringify({ timestamp: Date.now() - 60_000 }), false],
            ["memory_search", JSON.stringify({ query: "launch" }), true],
            ["memory_read", JSON.stringify({ timestamp: Date.now() - 60_000 }), true],
          ])("memory's bubble runs while %s does (%s, failing: %s)", async (name, args, failing) => {
            const held = holdMemory(name === "memory_search" ? "search" : "read");
            const running: (string | null)[] = [];
            const { controller, done } = await ask([], [calling([name, args]), reply("Nothing found.")], (controller) => controller.observe(() => running.push(controller.runningBubble)));
            await held.entered.promise;
            expect(controller.runningBubble).toBe("memory");
            expect(controller.recentBubbles[0]).toBe("memory");
            memory.failing = failing;
            held.release.resolve();
            await done;
            // Stopped when the tool ended, before Answer's bubble ran for the reply.
            const ran = running.indexOf("memory");
            const answered = running.indexOf("answer", ran);
            expect(answered).toBeGreaterThan(ran);
            expect(running.slice(ran, answered)).toContain(null);
            expect(controller.recentBubbles).toEqual(["answer", "memory"]);
            expect(controller.runningBubble).toBeNull();
          });

          /** A canceled request's memory search ends late, while the next request's own memory search
           * runs: that one's bubble keeps running until it ends. */
          test.each<[string, string, "search" | "read"]>([
            ["memory_search", JSON.stringify({ query: "launch" }), "search"],
            ["memory_read", JSON.stringify({ timestamp: Date.now() - 60_000 }), "read"],
          ])("a canceled request's %s stops its bubble and leaves the next request's memory bubble running", async (name, args, method) => {
            const unheld = memory[method];
            const first = holdMemory(method);
            const { controller, done } = await ask([], [calling([name, args])]);
            await first.entered.promise;
            controller.handle("cancel");
            await done;
            // The canceled request's bubble stopped with it.
            expect(controller.runningBubble).toBeNull();
            // The next search is held on its own, apart from the first.
            (memory as unknown as Record<string, unknown>)[method] = unheld;
            const second = holdMemory("search");
            transcription.enqueue(200, { text: "what did we discuss" });
            completions.enqueue(200, calling(["memory_search", "{}"]));
            completions.enqueue(200, reply("We discussed the launch."));
            await holdAndRelease(controller, "agent");
            await second.entered.promise;
            expect(controller.runningBubble).toBe("memory");
            first.release.resolve();
            await sleep(100);
            expect(controller.runningBubble).toBe("memory");
            second.release.resolve();
            expect(await eventually(() => controller.chat?.turns.at(-1)?.reply === "We discussed the launch.")).toBe(true);
            expect(controller.runningBubble).toBeNull();
          });

          /** Memory's bubble runs at the front while its search does, alone, as an app's does while its
           * tool runs (owner, 2026-10-19), and stops with it. */
          test("memory's bubble runs while a memory tool does", async () => {
            const searching = deferred<void>();
            const searched = deferred<void>();
            const search = memory.search.bind(memory);
            memory.search = async (request) => {
              searching.resolve();
              await searched.promise;
              return search(request);
            };
            const running: (string | null)[] = [];
            const { controller, done } = await ask([], [calling(["memory_search", JSON.stringify({ query: "launch" })]), reply("Nothing found.")], (controller) => controller.observe(() => running.push(controller.runningBubble)));
            await searching.promise;
            expect(controller.runningBubble).toBe("memory");
            expect(controller.recentBubbles[0]).toBe("memory");
            searched.resolve();
            await done;
            // Stopped when the search ended, before Answer's bubble ran for the reply.
            const ran = running.indexOf("memory");
            const answered = running.indexOf("answer", ran);
            expect(answered).toBeGreaterThan(ran);
            expect(running.slice(ran, answered)).toContain(null);
            expect(controller.recentBubbles).toEqual(["answer", "memory"]);
            expect(controller.runningBubble).toBeNull();
          });

          test("each request searches memory afresh, so a search after Clear All finds nothing", async () => {
            memory.rows.push(memoryRow("plan the launch review", "Launch review on Friday.", Date.now() - 24 * 60 * 60 * 1_000, "earlier"));
            const search = calling(["memory_search", JSON.stringify({ query: "launch review" })]);
            const { done } = await ask([], [search, reply("It was on Friday.")]);
            const { controller } = await done;
            expect(JSON.parse(told(1)[0] ?? "{}")).toMatchObject({ totalItems: 1 });
            controller.closeChat();
            // Memory emptied, as Clear All leaves it; the next request asks the same.
            memory.rows.length = 0;
            transcription.enqueue(200, { text: toolRequest });
            completions.enqueue(200, search);
            completions.enqueue(200, reply("Nothing kept."));
            await holdAndRelease(controller, "agent");
            expect(await eventually(() => memory.searches.length === 2 && completions.requests.length === 4)).toBe(true);
            expect(JSON.parse(told(3)[0] ?? "{}")).toMatchObject({ totalItems: 0 });
          });

          /** A canceled request's memory search ends late: it clears nothing of the next request's
           * chat window, whose own tool is still running. */
          test("a canceled request's memory search leaves the next request's tool showing", async () => {
            const searching = deferred<void>();
            const searched = deferred<void>();
            const search = memory.search.bind(memory);
            memory.search = async (request) => {
              searching.resolve();
              await searched.promise;
              return search(request);
            };
            const next = new FakeLoopTool("example_read", "Checking your calendar");
            const nextDone = deferred<void>();
            next.during = () => nextDone.promise;
            const { controller, done } = await ask([next], [calling(["memory_search", JSON.stringify({ query: "launch" })])]);
            await searching.promise;
            controller.handle("cancel");
            await done;
            transcription.enqueue(200, { text: "what is on today" });
            completions.enqueue(200, calling(["example_read", "{}"]));
            completions.enqueue(200, reply("Nothing today."));

            await holdAndRelease(controller, "agent");
            expect(await eventually(() => next.runs.length === 1)).toBe(true);
            expect(controller.chat?.activity).toBe("Checking your calendar");
            searched.resolve();
            await sleep(100);

            expect(controller.chat?.activity).toBe("Checking your calendar");
            nextDone.resolve();
            expect(await eventually(() => controller.chat?.turns.length === 1)).toBe(true);
          });

          test("arguments that aren't a JSON object are refused without reading memory", async () => {
            const { done } = await ask([], [calling(["memory_search", "[1]"]), reply("Sorry.")]);
            await done;
            expect(told(1)).toEqual(["Error: the arguments were not a JSON object."]);
            expect(memory.searches).toEqual([]);
          });

          test("a memory that can't be read tells the model so, and the loop goes on", async () => {
            memory.failing = true;
            const { done } = await ask([], [calling(["memory_search", JSON.stringify({ query: "launch" })]), reply("I couldn't look that up.")]);
            const { controller } = await done;
            expect(JSON.parse(told(1)[0] ?? "{}")).toEqual({ error: "memory search failed" });
            expect(controller.chat?.turns.at(-1)?.reply).toBe("I couldn't look that up.");
          });
        });

        /** The knowledge base and writing style (ADR-DESK-063): `kb_add` and `kb_del` run on this
         * computer, and every request carries the knowledge base as it was at key-down. */
        describe("the knowledge base", () => {
          function refinedReply(knowledgeBase: string): string {
            return Fixtures.completionsStream(JSON.stringify({ assistant: "", refined_kb: knowledgeBase }));
          }

          /** The knowledge-base refine requests sent so far (the backend's `system_prompt_kb_refine`). */
          function refines(): number {
            return completions.requests.filter((_, index) => completionsVars(index)?.content === "system_prompt_kb_refine").length;
          }

          /** Answers each question as soon as it shows, keeping what it asked in `questions`. */
          function answeringEach(confirmed: boolean, questions: string[] = []): (controller: DictationController) => void {
            return (controller) => {
              let shown: string | null = null;
              controller.observe(() => {
                const now = controller.chat?.confirmation ?? null;
                if (now === shown) return;
                shown = now;
                if (now === null) return;
                questions.push(now);
                queueMicrotask(() => controller.answerConfirmation(confirmed));
              });
            };
          }
          const saying = answeringEach(true);

          test("kb_add keeps the statement, and the next request carries it", async () => {
            const { done } = await ask([], [calling(["kb_add", JSON.stringify({ statement: "Prefers morning meetings" })]), reply("Noted.")], saying);
            const { controller } = await done;
            expect(JSON.parse(told(1)[0] ?? "null")).toBe("Added to knowledge base.");
            expect(completionsVars(0)?.user_kb_content).toBe(defaultKnowledgeBase);
            expect(prompts.knowledgeBase).toBe(`${defaultKnowledgeBase}\n- [Pinned] Prefers morning meetings.`);

            controller.closeChat();
            transcription.enqueue(200, { text: toolRequest });
            completions.enqueue(200, reply("Morning it is."));
            await holdAndRelease(controller, "agent");
            expect(await eventually(() => completions.requests.length === 3)).toBe(true);
            expect(completionsVars(2)?.user_kb_content).toBe(prompts.knowledgeBase);
          });

          /** Root ADR-035: a change saved from Settings while the request runs (its AI turn) leaves the
           * request's kb_add saving nothing, and the model is told; the next request, taken after it,
           * writes. Each change from Settings, through the controller's own key-down capture. */
          test.each<[string, () => void]>([
            ["a knowledge-base edit", () => expect(prompts.editKnowledgeBase(prompts.shown("kb", ""), ["Edited in Settings."])).toBe(true)],
            ["a writing-style edit", () => expect(prompts.editCompositionSection("language", prompts.shown("composition", "language"), ["I write in German."])).toBe(true)],
            ["a reset of the knowledge base", () => {
              expect(prompts.editKnowledgeBase(prompts.shown("kb", ""), ["Edited in Settings."])).toBe(true);
              expect(prompts.resetKnowledgeBase()).toBe(true);
            }],
            ["a restore from the history", () => {
              expect(prompts.resetComposition()).toBe(true);
              const entry = prompts.history.at(-1);
              if (entry === undefined) throw new Error("no history");
              expect(prompts.restore(entry.id)).toBe(true);
            }],
          ])("kb_add of a request running across %s in Settings saves nothing, and the next request's does", async (_change, change) => {
            completions.gate = async () => {
              if (completions.requests.length === 1) change();
            };
            const { done } = await ask([], [calling(["kb_add", JSON.stringify({ statement: "Prefers morning meetings" })]), reply("Noted.")], saying);
            const { controller } = await done;
            completions.gate = async () => {};
            expect(JSON.parse(told(1)[0] ?? "null")).toEqual({ error: config.kbChangedSinceRequest });
            expect(prompts.knowledgeBase).not.toContain("Prefers morning meetings");

            controller.closeChat();
            transcription.enqueue(200, { text: toolRequest });
            completions.enqueue(200, calling(["kb_add", JSON.stringify({ statement: "Prefers morning meetings" })]));
            completions.enqueue(200, reply("Noted."));
            await holdAndRelease(controller, "agent");
            expect(await eventually(() => prompts.knowledgeBase.includes("Prefers morning meetings"))).toBe(true);
          });

          /** "Remember that, and write it": a fact and the draft in one step. The fact is kept,
           * the model is told the draft is held, and once it finishes the draft is pasted (owner,
           * 2026-10-19: "let the loop finish"). */
          test("kb_add called with Compose keeps the statement, then pastes the draft", async () => {
            const pasted: string[] = [];
            const { done } = await ask([], [calling(["kb_add", JSON.stringify({ statement: "Lunch is at noon" })], ["compose", JSON.stringify({ text: "Lunch is at noon." })]), reply("Saved, and pasted.")], saying, {
              paste: async (text) => {
                pasted.push(text);
              },
            });
            await done;
            expect(told(1)).toEqual([JSON.stringify("Added to knowledge base."), config.agentWritingHeld]);
            expect(prompts.knowledgeBase).toBe(`${defaultKnowledgeBase}\n- [Pinned] Lunch is at noon.`);
            expect(pasted).toEqual(["Lunch is at noon."]);
          });

          /** A write that can't be pasted fails before the round's other calls run: a fact asked to be
           * kept beside it is not kept, and nothing is pasted (ADR-DESK-055, amendment 2026-10-19). */
          test.each([
            ["a Compose without text", "compose" as const, "{}", selectionScreen(""), new AgentError("noText").message],
            ["an Edit of a redacted selection", "edit" as const, JSON.stringify({ text: "Rewritten." }), { ...selectionScreen("token [redacted] here"), selectionRedacted: true }, new AgentError("secretInSelection").message],
          ])("kb_add beside %s fails before the knowledge base changes", async (_case, tool, args, screen, message) => {
            const before = prompts.knowledgeBase;
            transcription.enqueue(200, { text: toolRequest });
            completions.enqueue(200, calling(["kb_add", JSON.stringify({ statement: "Lunch is at noon" })], [tool, args]));
            const { controller, pastes } = await carryOut(screen);
            expect(controller.phase).toEqual(failed(message));
            expect(prompts.knowledgeBase).toBe(before);
            expect(pastes).toEqual([]);
            expect(completions.requests).toHaveLength(1);
          });

          /** Memory's bubble runs for a knowledge-base tool too, and it moves to the front of the row.
           * It stops when the tool ends, so Answer's bubble runs alone for the reply. */
          test("memory's bubble runs for kb_add", async () => {
            const running: (string | null)[] = [];
            const { done } = await ask([], [calling(["kb_add", JSON.stringify({ statement: "Lunch is at noon" })]), reply("Saved.")], (controller) => {
              saying(controller);
              controller.observe(() => running.push(controller.runningBubble));
            });
            const { controller } = await done;
            const ran = running.indexOf("memory");
            const answered = running.indexOf("answer", ran);
            expect(ran).toBeGreaterThanOrEqual(0);
            expect(answered).toBeGreaterThan(ran);
            expect(running.slice(ran, answered)).toContain(null);
            expect(controller.recentBubbles).toEqual(["answer", "memory"]);
            expect(controller.runningBubble).toBeNull();
          });

          test("kb_del removes the statement", async () => {
            prompts.editKnowledgeBase(prompts.shown("kb", ""), ["alpha.", "[Pinned] Prefers morning meetings."]);
            const { done } = await ask([], [calling(["kb_del", JSON.stringify({ statement: "[Pinned] prefers morning meetings" })]), reply("Forgotten.")], saying);
            await done;
            expect(JSON.parse(told(1)[0] ?? "null")).toBe("Removed from knowledge base.");
            expect(prompts.knowledgeBase).toBe("- alpha.");
          });

          /** A change to the knowledge base is saved only once the user has confirmed the line it stores or removes. */
          test.each([
            ["kb_add", "Lunch is at noon", "Add this to your knowledge base?\n[Pinned] Lunch is at noon.", "- alpha.\n- [Pinned] Prefers tea.\n- [Pinned] Lunch is at noon.", "Added to knowledge base."],
            ["kb_del", "[pinned] prefers TEA", "Remove this from your knowledge base?\n[Pinned] Prefers tea.", "- alpha.", "Removed from knowledge base."],
          ])("%s asks first, and saves nothing unless confirmed", async (tool, statement, asked, saved, answered) => {
            for (const confirmed of [false, true]) {
              prompts.editKnowledgeBase(prompts.shown("kb", ""), ["alpha.", "[Pinned] Prefers tea."]);
              const before = prompts.knowledgeBase;
              const first = completions.requests.length;
              const { controller, done } = await ask([], [calling([tool, JSON.stringify({ statement })]), reply(answer)]);
              expect(await eventually(() => controller.chat?.confirmation === asked)).toBe(true);
              // Nothing runs while the question waits.
              expect(controller.runningBubble).toBeNull();
              await sleep(50);
              expect(prompts.knowledgeBase).toBe(before);

              controller.answerConfirmation(confirmed);
              await done;
              expect(told(first + 1)).toEqual([confirmed ? JSON.stringify(answered) : config.connectorToolDeclined]);
              expect(prompts.knowledgeBase).toBe(confirmed ? saved : before);
              controller.closeChat();
            }
          });

          /** The question may be answered aloud with no connector on: the tool the model answers through is always offered,
           * and a yes saves the line that was shown. */
          test("a question about the knowledge base can be answered aloud", async () => {
            const { controller, done } = await ask([], [
              calling(["kb_add", JSON.stringify({ statement: "Lunch is at noon" })]),
              calling([config.confirmationTool, JSON.stringify({ question_id: "q1", confirmed: true })]),
              reply(answer),
            ]);
            const asked = "Add this to your knowledge base?\n[Pinned] Lunch is at noon.";
            expect(await eventually(() => controller.chat?.confirmation === asked)).toBe(true);
            transcription.enqueue(200, { text: "Yes, please." });
            controller.handle("start");
            await sleep(config.minimumHoldDuration + 50);
            controller.handle("finish");
            await done;
            expect(completions.body(0).available_tools).toContain(config.confirmationTool);
            expect(told(1)).toEqual([config.connectorToolAnsweredAloud(asked, "Yes, please.", "q1")]);
            expect(told(2).at(-1)).toBe(JSON.stringify("Added to knowledge base."));
            expect(prompts.knowledgeBase).toBe(`${defaultKnowledgeBase}\n- [Pinned] Lunch is at noon.`);
          });

          /** What is saved is checked again at the yes: a change saved from Settings while the question waits wins. */
          test("a knowledge base changed in Settings while the question waits is left as it is", async () => {
            const { controller, done } = await ask([], [calling(["kb_add", JSON.stringify({ statement: "Lunch is at noon" })]), reply(answer)]);
            expect(await eventually(() => controller.chat?.confirmation != null)).toBe(true);
            expect(prompts.editKnowledgeBase(prompts.shown("kb", ""), ["Edited in Settings."])).toBe(true);
            controller.answerConfirmation(true);
            await done;
            expect(JSON.parse(told(1)[0] ?? "null")).toEqual({ error: config.kbChangedSinceRequest });
            expect(prompts.knowledgeBase).toBe("- Edited in Settings.");
          });

          /** Nothing is asked about a statement already kept, or one not found. */
          test("a call that would change nothing asks nothing", async () => {
            prompts.editKnowledgeBase(prompts.shown("kb", ""), ["[Pinned] Prefers tea."]);
            const questions: string[] = [];
            const { done } = await ask([], [calling(["kb_add", JSON.stringify({ statement: "Prefers tea" })], ["kb_del", JSON.stringify({ statement: "Prefers coffee" })]), reply(answer)], answeringEach(true, questions));
            await done;
            expect(questions).toEqual([]);
            expect(told(1)).toEqual([JSON.stringify("No change (duplicate or unchanged)."), JSON.stringify({ error: "failed to delete from knowledge base (statement not found)" })]);
          });

          /** DS-CAPTURE: what a request may remove is captured afresh at each key-down, so a fact added
           * after the app started (in Settings, or from another device) can be removed by voice. */
          test("kb_del removes a statement added after the app started", async () => {
            const { done } = await ask([], [calling(["kb_del", JSON.stringify({ statement: "Added after launch" })]), reply("Forgotten.")], (controller) => {
              saying(controller);
              prompts.addKnowledge("Added after launch.");
            });
            await done;
            expect(JSON.parse(told(1)[0] ?? "null")).toBe("Removed from knowledge base.");
            expect(prompts.knowledgeBase).toBe(defaultKnowledgeBase);
          });

          /** DS-CAPTURE: a request removes only what it saw at key-down, never a bullet that arrived
           * while it ran (from another device, or Settings). */
          test("kb_del never removes a bullet that arrived after key-down", async () => {
            const { done } = await ask(
              [],
              [calling(["kb_del", JSON.stringify({ statement: "Arrived while held" })]), reply("Not found.")],
              (controller) => {
                controller.onPhaseChange = (phase) => {
                  if (phase.kind === "listening" && !prompts.knowledgeBase.includes("Arrived")) prompts.addKnowledge("Arrived while held.");
                };
              },
            );
            await done;
            expect(JSON.parse(told(1)[0] ?? "null")).toEqual({ error: "failed to delete from knowledge base (statement not found)" });
            expect(prompts.knowledgeBase).toBe(`${defaultKnowledgeBase}\n- Arrived while held.`);
          });

          test("arguments that aren't a JSON object are refused without editing the knowledge base", async () => {
            const { done } = await ask([], [calling(["kb_add", "[1]"]), reply("Sorry.")]);
            await done;
            expect(told(1)).toEqual(["Error: the arguments were not a JSON object."]);
            expect(prompts.knowledgeBase).toBe(defaultKnowledgeBase);
          });

          /** Settings are snapshotted at key-down: a knowledge base or writing style changed while
           * the hotkey is held applies from the next request. */
          test("a request carries the knowledge base and writing style as they were at key-down", async () => {
            const styleAtKeyDown = prompts.personalization.writingStyle;
            const { controller } = await openChat((controller) => {
              controller.onPhaseChange = (phase) => {
                if (phase.kind === "listening") {
                  prompts.editKnowledgeBase(prompts.shown("kb", ""), ["Changed while held."]);
                  prompts.editCompositionSection("language", prompts.shown("composition", "language"), ["I write in French."]);
                }
              };
            });
            expect(completionsVars(0)?.user_kb_content).toBe(defaultKnowledgeBase);
            expect(completionsVars(0)?.user_composition_prompt).toBe(styleAtKeyDown);
            expect(styleAtKeyDown).toContain("# Language\n- I write in English Only.");

            controller.onPhaseChange = undefined;
            queue("and how do I fix it", "answer", "Define it before the call.");
            await followUp(controller);
            expect(completionsVars(1)?.user_kb_content).toBe("- Changed while held.");
            expect(completionsVars(1)?.user_composition_prompt).toBe(prompts.personalization.writingStyle);
            expect(prompts.personalization.writingStyle).toContain("# Language\n- I write in French.");
          });

          /** Closing a chat, however long, sends TabMail nothing and leaves the knowledge base as it
           * was: it changes only through `kb_add`, `kb_del` and Settings (owner, 2026-10-27). */
          test.each(["closed", "written into the app"])("a chat %s is not learned into the knowledge base", async (how) => {
            const { controller } = await openChat();
            for (let turn = 1; turn <= 4; turn += 1) {
              queue(`follow up ${turn}`, "answer", `Reply ${turn}.`);
              await followUp(controller);
            }
            const sent = completions.requests.length;
            if (how === "closed") {
              completions.enqueue(200, refinedReply(`${defaultKnowledgeBase}\n- Asks about errors often.`));
              controller.closeChat();
            } else {
              queue("write the fix here", "compose", "Define it first.");
              completions.enqueue(200, refinedReply(`${defaultKnowledgeBase}\n- Writes fixes in place.`));
              await followUp(controller);
            }
            await sleep(100);

            expect(controller.chat).toBeNull();
            // Only the follow-up written into the app was sent: nothing went at the close.
            expect(completions.requests).toHaveLength(how === "closed" ? sent : sent + 1);
            expect(refines()).toBe(0);
            expect(prompts.knowledgeBase).toBe(defaultKnowledgeBase);
          });
        });

        test("a newer conversation survives late preparation from the previous chat", async () => {
          const ready = deferred<string | null>();
          let preparing = false;
          const tool = Object.assign(new FakeLoopTool(), { confirmation: () => { preparing = true; return ready.promise; } });
          const { controller, done } = await ask([tool], [calling(["example_create", "{}"])], () => {}, { inChat: true });
          expect(await eventually(() => preparing)).toBe(true);
          controller.closeChat();
          await done;
          transcription.enqueue(200, { text: "new conversation" });
          completions.enqueue(200, reply("new reply"));
          await holdAndRelease(controller, "agent");
          expect(await eventually(() => controller.chat?.turns[0]?.reply === "new reply")).toBe(true);
          controller.keepChatOpen();
          expect(controller.chat?.confirmation).toBeNull();
          ready.resolve("obsolete confirmation");
          await sleep(100);
          try {
            expect(controller.chat?.turns.map(turn => [turn.request, turn.reply])).toEqual([["new conversation", "new reply"]]);
            expect(controller.chat?.confirmation).toBeNull();
            expect(tool.runs).toEqual([]);
          } finally { controller.closeChat(); }
        });

        test("asynchronous preparation asks before running a tool", async () => {
          const ready = deferred<string | null>();
          const tool = Object.assign(new FakeLoopTool(), { confirmation: () => ready.promise });
          const { controller, done } = await ask([tool], [calling(["example_create", "{}"]), reply(answer)]);
          ready.resolve(confirmationQuestion);
          expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);
          expect(tool.runs).toEqual([]);
          controller.answerConfirmation(true);
          await done;
          expect(tool.runs).toEqual([{}]);
        });

        test.each([null, confirmationQuestion])("closing during preparation discards the late result (%s)", async (question) => {
          const ready = deferred<string | null>();
          let preparing = false;
          let preparationSignal: AbortSignal | undefined;
          const tool = Object.assign(new FakeLoopTool(), { confirmation: (_args: Record<string, unknown>, signal: AbortSignal) => {
            preparing = true;
            preparationSignal = signal;
            return ready.promise;
          } });
          const { controller, done } = await ask([tool], [calling(["example_create", "{}"]), reply(answer)], () => {}, { inChat: true });
          expect(await eventually(() => preparing)).toBe(true);
          controller.closeChat();
          expect(preparationSignal?.aborted).toBe(true);
          ready.resolve(question);
          await done;
          expect(tool.runs).toEqual([]);
          expect(controller.chat).toBeNull();
        });

        /** A preparation that fails because its request ended is that request's end, not a failure. */
        test("preparation failing after its request was closed reports no failure", async () => {
          let fail!: (error: Error) => void;
          const pending = new Promise<string | null>((_resolve, reject) => { fail = reject; });
          let preparing = false;
          const errors: string[] = [];
          configureLog({ isDebugBuild: false, sinks: { error: (text) => errors.push(text) } });
          try {
            const tool = Object.assign(new FakeLoopTool(), { confirmation: () => { preparing = true; return pending; } });
            const { controller, done } = await ask([tool], [calling(["example_create", "{}"]), reply(answer)], () => {}, { inChat: true });
            expect(await eventually(() => preparing)).toBe(true);
            controller.closeChat();
            fail(new Error("PDF reading was canceled."));
            await done;
            expect(tool.runs).toEqual([]);
            expect(errors.filter((text) => text.includes("preparation failed"))).toEqual([]);
          } finally {
            configureLog({ isDebugBuild: false, sinks: { error: () => {} } });
          }
        });

        /** A tool that recorded a cut on the round's recorder and then failed: what it recorded is dropped, so the round
         * goes on and the model reads its error; a recorded cut the outputs no longer name would end the request. */
        test("a tool that fails after recording a cut has it dropped, and the model reads its error", async () => {
          const tool = Object.assign(new FakeLoopTool(), {
            run: async (_args: Record<string, unknown>, _signal: AbortSignal, _settings: ToolSettings, recorder: PrivacyToolRound) => {
              recorder.cut("A page's text.", 4);
              throw new Error("The page went away.");
            },
          });
          const { done } = await ask([tool], [calling(["example_create", "{}"]), reply(answer)]);
          await done;
          expect(told(1)).toEqual(["Error: The page went away."]);
        });

        /** Only the failing tool's cuts are dropped: a cut an earlier tool of the round recorded goes back with its output. */
        test("a cut an earlier tool of the round recorded survives a later tool's failure", async () => {
          const reader = Object.assign(new FakeLoopTool("example_read"), {
            run: async (_args: Record<string, unknown>, _signal: AbortSignal, _settings: ToolSettings, recorder: PrivacyToolRound) =>
              `Page: ${recorder.cut("A page's text.", 6)}`,
          });
          const failing = Object.assign(new FakeLoopTool(), {
            run: async (_args: Record<string, unknown>, _signal: AbortSignal, _settings: ToolSettings, recorder: PrivacyToolRound) => {
              recorder.cut("Another page.", 4);
              throw new Error("The page went away.");
            },
          });
          const { done } = await ask([reader, failing], [calling(["example_read", "{}"], ["example_create", "{}"]), reply(answer)]);
          await done;
          expect(told(1)).toEqual(["Page: A page", "Error: The page went away."]);
        });

        test("failed preparation is reported without running the tool", async () => {
          const tool = Object.assign(new FakeLoopTool(), { confirmation: async () => { throw new Error("The file is unavailable."); } });
          const { done } = await ask([tool], [calling(["example_create", "{}"]), reply(answer)]);
          await done;
          expect(tool.runs).toEqual([]);
          expect(told(1)).toEqual(["Error: The file is unavailable."]);
        });

        /** The chat window opens as the request is heard, and shows it, and what a tool the answer's
         * model calls does while it runs (owner, 2026-10-09: "always show what's going on"). Its result
         * goes back to the model, and the answer joins the chat, which then times out unless touched.
         * The loop is offered the date tools and this computer's tools. */
        test.each([false, true])("an answer's tool runs in the chat window with its description (invocation detail: %s)", async (detailed) => {
          const tool = Object.assign(new FakeLoopTool(), detailed ? { progressLabelFor: (args: Record<string, unknown>) => `Looking for ${String(args.title)}` } : {});
          const whileRunning: (AgentChat | null)[] = [];
          let controllerRef: DictationController | undefined;
          tool.during = async () => {
            whileRunning.push(controllerRef?.chat ?? null);
          };

          const { controller, done, chatChanges } = await ask([tool], [calling(["example_create", '{"title":"Launch review","day":"friday","hour":10.5,"note":null}']), reply(answer)], (controller) => {
            controllerRef = controller;
            controller.chatTimeout = 300;
          });
          const { pastes } = await done;

          expect(tool.runs).toEqual([{ title: "Launch review", day: "friday", hour: 10.5, note: null }]);
          expect(whileRunning.map((chat) => [chat?.pendingRequest, chat?.activity, chat?.turns])).toEqual([[toolRequest, detailed ? "Looking for Launch review" : tool.progressLabel, []]]);
          expect(completions.body(0).available_tools).toEqual(["date_to_day", "time_delta", "confirmation_answer", "example_create", "memory_search", "memory_read", "kb_add", "kb_del", "compose"]);
          expect(completions.body(0).disable_tools).toBe(false);
          expect(told(1)).toEqual(["Added."]);
          expect(controller.chat?.turns).toEqual([{ id: 0, request: toolRequest, tool: "answer", reply: answer, questions: [] }]);
          expect(controller.chat?.activity).toBeNull();
          expect(controller.chat?.pendingRequest).toBeNull();
          expect(controller.chat?.closesAt).not.toBeNull();
          expect(pastes).toEqual([]);
          expect(chatChanges).toEqual([true]);
          expect(await eventually(() => controller.chat === null)).toBe(true);
        });

        /** The bubbles' history: the tool the agent chose, then the app whose tool runs, lead it, the
         * latest first; the app's bubble runs alone while its tool does, and while the backend's search
         * runs in the answer's round (the web's), for as long as it does (owner, 2026-10-05: "the only
         * one that circles is the one on the far left"); between them none runs, and Answer's only once
         * the agent answers (owner, 2026-10-07). None runs once the request ends. */
        test("the tools that ran lead the bubbles, each app running alone at the front while its tool does", async () => {
          const tool = new FakeLoopTool();
          let controllerRef: DictationController | undefined;
          const whileRunning: [string | null, string[]][] = [];
          tool.during = async () => {
            whileRunning.push([controllerRef?.runningBubble ?? null, controllerRef?.recentBubbles ?? []]);
          };
          // Heard as the round streams in: the web's search starting and ending, the date tool
          // (no app's) on its own.
          const search = (event: string) => `event: ${event}\ndata: {"tool_name":"search_web","display_label":"Searching the web: launch"}\n\n`;
          const round = search("tool_started") + 'event: tool_completed\ndata: {"tool_name":"date_to_day"}\n\n' + search("tool_completed") + reply(answer);
          const seen: [string | null, string | null, string[]][] = [];
          const { controller, done } = await ask([tool, new FakeLoopTool("web_read", "Reading the web", "web")], [calling(["example_create", "{}"]), round], (controller) => {
            controllerRef = controller;
            controller.observe(() => seen.push([controller.runningBubble, controller.chat?.activity ?? null, controller.recentBubbles]));
          }, { inChat: true });
          await done;

          // The earlier answer's bubble first, before this request's tools ran.
          expect(whileRunning).toEqual([["calendar", ["calendar", "answer"]]]);
          // The running bubble is always the first in the row.
          for (const [running, , recent] of seen) if (running !== null) expect(recent[0]).toBe(running);
          // The web's bubble ran with the search, the chat saying what it did, and stopped with it,
          // none running until the agent answered.
          const searching = seen.findIndex(([running]) => running === "web");
          expect(seen[searching]).toEqual(["web", null, ["web", "calendar", "answer"]]);
          expect(seen.slice(searching).find(([, activity]) => activity !== null)).toEqual(["web", "Searching the web: launch", ["web", "calendar", "answer"]]);
          expect(seen.slice(searching)).toContainEqual([null, null, ["web", "calendar", "answer"]]);
          expect(seen.slice(searching)).toContainEqual(["answer", null, ["answer", "web", "calendar"]]);
          expect(controller.recentBubbles).toEqual(["answer", "web", "calendar"]);
          expect(controller.runningBubble).toBeNull();
        });

        /** A search the backend ends mid-request stops its bubble and takes its label down then, not
         * when the request ends: the tool the model calls next runs alone, under its own label. (A
         * follow-up, so a chat window shows the labels.) */
        test("a finished search stops running before the next tool runs", async () => {
          const tool = new FakeLoopTool();
          let controllerRef: DictationController | undefined;
          const whileRunning: [string | null, string | null][] = [];
          tool.during = async () => {
            whileRunning.push([controllerRef?.runningBubble ?? null, controllerRef?.chat?.activity ?? null]);
          };
          const search = (event: string) => `event: ${event}\ndata: {"tool_name":"search_web","display_label":"Searching the web: launch"}\n\n`;
          const seen: [string | null, string | null][] = [];
          const { controller, done } = await ask([tool, new FakeLoopTool("web_read", "Reading the web", "web")], [calling(["example_create", "{}"]), search("tool_started") + search("tool_completed") + calling(["example_create", "{}"]), reply(answer)], (controller) => {
            controllerRef = controller;
            controller.observe(() => seen.push([controller.runningBubble, controller.chat?.activity ?? null]));
          }, { inChat: true });
          await done;

          expect(whileRunning).toEqual([
            ["calendar", "Adding it to your calendar"],
            ["calendar", "Adding it to your calendar"],
          ]);
          // Between the search's end and the tool's second run: nothing running, and no label.
          const searched = seen.findIndex(([, activity]) => activity === "Searching the web: launch");
          const adding = seen.findIndex(([running], index) => index > searched && running === "calendar");
          expect(searched).toBeGreaterThanOrEqual(0);
          expect(seen.slice(searched, adding)).toContainEqual([null, null]);
          expect(controller.recentBubbles).toEqual(["answer", "calendar", "web"]);
        });

        /** A request canceled while its tool runs leaves no app running, and one that ends meanwhile
         * doesn't touch the next request's. */
        test("a request canceled while its tool runs leaves no app running", async () => {
          const tool = new FakeLoopTool();
          const release = deferred<void>();
          tool.during = () => release.promise;
          const { controller, done } = await ask([tool], [calling(["example_create", "{}"]), reply(answer)]);
          expect(await eventually(() => controller.runningBubble === "calendar")).toBe(true);

          controller.cancel();
          expect(controller.runningBubble).toBeNull();
          release.resolve();
          await done;
          expect(controller.runningBubble).toBeNull();
          // Answer's bubble never ran: the agent never answered.
          expect(controller.recentBubbles).toEqual(["calendar"]);
        });

        /** A tool that ends because its request was canceled is that request's end, not a failure to report, whatever it
         * throws then; a tool that fails while its request goes on is one. Either line names the error's type only. */
        test.each([
          ["canceled", new CancellationError(), "debug", "canceled: CancellationError"],
          ["canceled", new Error("PDF reading was canceled."), "debug", "canceled: Error"],
          ["going on", new Error("The page went away."), "ERROR", "failed: Error"],
          ["going on", new CancellationError(), "ERROR", "failed: CancellationError"],
        ])("a tool that ends with its request %s (%s) is logged at level %s", async (request, error, level, line) => {
          const canceled = request === "canceled";
          const file: string[][] = [];
          const errors: string[] = [];
          configureLog({ isDebugBuild: true, sinks: { file: (at, text) => file.push([at, text]), error: (text) => errors.push(text) } });
          try {
            const tool = Object.assign(new FakeLoopTool(), {
              run: async (_args: Record<string, unknown>, signal: AbortSignal) => {
                tool.runs.push(_args);
                if (canceled) await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
                throw error;
              },
            });
            const { controller, done } = await ask([tool], [calling(["example_create", "{}"]), reply(answer)]);
            expect(await eventually(() => tool.runs.length === 1)).toBe(true);
            if (canceled) controller.cancel();
            await done;
            expect(file.filter(([, text]) => /example_create (canceled|failed)/.test(text!))).toEqual([[level, `DictationController: example_create ${line}`]]);
            expect(errors).toEqual(canceled ? [] : [`DictationController: example_create ${line}`]);
          } finally {
            configureLog({ isDebugBuild: false, sinks: { error: () => {} } });
          }
        });

        /** Only the tools of apps switched on at key-down are offered, and one of a switched-off app the
         * model calls anyway does not run: the model is told there is no such tool. A switch changed
         * during the request applies from the next. */
        test("a switched-off app's tools are neither offered nor run", async () => {
          const calendar = new FakeLoopTool("example_read", "Checking your calendar", "calendar");
          const reminders = new FakeLoopTool("example_add", "Adding the reminder", "reminders");

          const { done } = await ask([calendar, reminders], [calling(["example_add", "{}"], ["example_read", "{}"]), reply(answer)], (controller) => {
            prefs.value = { ...prefs.value, enabledConnectors: ["calendar"] };
            controller.onPhaseChange = (phase) => {
              if (phase.kind === "listening") prefs.value = { ...prefs.value, enabledConnectors: ["reminders"] };
            };
          });
          await done;

          expect(completions.body(0).available_tools).toEqual(["date_to_day", "time_delta", "confirmation_answer", "example_read", "memory_search", "memory_read", "kb_add", "kb_del", "compose"]);
          expect(completions.body(0).web_search_enabled).toBe(false);
          expect(reminders.runs).toEqual([]);
          expect(calendar.runs).toEqual([{}]);
          expect(told(1)).toEqual(["Error: there is no tool named example_add.", "Added."]);
        });

        /** Web on at key-down (the default) brings the backend's search with the web's tools, and the
         * request says so; switched off, neither, and the backend refuses the web. */
        test.each([true, false])("the web's search comes with its tools while Web is on (%s)", async (webOn) => {
          const calendar = new FakeLoopTool("example_read", "Checking your calendar", "calendar");
          const web = new FakeLoopTool("web_read", "Reading the page", "web");

          const { done } = await ask([calendar, web], [reply(answer)], () => {
            if (!webOn) prefs.value = { ...prefs.value, enabledConnectors: ["calendar"] };
          });
          await done;

          expect(completions.body(0).available_tools).toEqual(webOn ? ["date_to_day", "time_delta", "search_web", "confirmation_answer", "example_read", "web_read", "memory_search", "memory_read", "kb_add", "kb_del", "compose"] : ["date_to_day", "time_delta", "confirmation_answer", "example_read", "memory_search", "memory_read", "kb_add", "kb_del", "compose"]);
          expect(completions.body(0).web_search_enabled).toBe(webOn);
        });

        /** Touched while a follow-up's tool runs, the chat window no longer times out once the answer
         * arrives. */
        test("touching the chat window while a tool runs keeps it open", async () => {
          const tool = new FakeLoopTool();
          let controllerRef: DictationController | undefined;
          tool.during = async () => controllerRef?.keepChatOpen();

          const { controller, done } = await ask([tool], [calling(["example_create", "{}"]), reply(answer)], (controller) => {
            controllerRef = controller;
            controller.chatTimeout = 100;
          }, { inChat: true });
          await done;

          expect(controller.chat?.turns).toHaveLength(2);
          expect(controller.chat?.closesAt).toBeNull();
          expect(await throughout(400, () => controller.chat !== null)).toBe(true);
        });

        /** A tool that sends or creates asks first in the chat window, and runs only once confirmed; the
         * hotkey starts no new request meanwhile (a tap of it says nothing, and the question asks on). */
        test("a tool that creates runs once confirmed", async () => {
          const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
          const { controller, done } = await ask([tool], [calling(["example_create", '{"title":"Launch review"}']), reply(answer)]);
          expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);
          expect(controller.chat?.pendingRequest).toBe(toolRequest);
          expect(controller.chat?.activity).toBeNull();
          controller.handle("start");
          controller.handle("finish");
          expect(controller.phase).toEqual(running(null));
          await sleep(50);
          expect(tool.runs).toEqual([]);
          expect(transcription.requests).toHaveLength(1);
          expect(completions.requests).toHaveLength(1);
          expect(controller.chat?.confirmation).toBe(confirmationQuestion);
          // The question is about the call the model made, the one that runs.
          expect(tool.askedAbout).toEqual([{ title: "Launch review" }]);

          controller.answerConfirmation(true);
          await done;

          expect(tool.runs).toEqual([{ title: "Launch review" }]);
          // The very arguments asked about: a tool keeps what its question was made from by them, and a
          // copy would run nothing (calendar edit and delete, PDF read).
          expect(tool.runs[0]).toBe(tool.askedAbout[0]);
          expect(told(1)).toEqual(["Added."]);
          expect(controller.chat?.confirmation).toBeNull();
          expect(controller.chat?.turns.map((turn) => turn.reply)).toEqual([answer]);
        });

        /** A click elsewhere leaves the chat window open while its question waits for an answer. */
        test("a question waiting for its answer keeps the chat window open on a click elsewhere", async () => {
          const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
          const { controller, done } = await ask([tool], [calling(["example_create", '{"title":"Launch review"}']), reply(answer)]);
          expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);

          controller.dismissChat();
          expect(controller.chat?.confirmation).toBe(confirmationQuestion);

          controller.answerConfirmation(true);
          await done;
          expect(tool.runs).toEqual([{ title: "Launch review" }]);
          expect(controller.chat).not.toBeNull();
        });

        /** A question about a calendar event shows its card beside its words while it waits, and both
         * go once it is answered; a question of words alone shows no card. */
        test("a question's event card shows until it is answered", async () => {
          const tool = new FakeLoopTool();
          tool.question = { text: confirmationQuestion, event: confirmationEvent };
          const { controller, done } = await ask([tool], [calling(["example_create", '{"title":"Launch review"}']), calling(["example_create", '{"title":"Launch party"}']), reply(answer)]);
          expect(await eventually(() => controller.chat?.confirmationEvent === confirmationEvent)).toBe(true);
          expect(controller.chat?.confirmation).toBe(confirmationQuestion);

          tool.question = "Add “Launch party”?";
          controller.answerConfirmation(true);
          expect(controller.chat?.confirmationEvent).toBeNull();
          expect(await eventually(() => controller.chat?.confirmation === "Add “Launch party”?")).toBe(true);
          expect(controller.chat?.confirmationEvent).toBeNull();
          controller.answerConfirmation(true);
          await done;

          expect(tool.runs).toEqual([{ title: "Launch review" }, { title: "Launch party" }]);
          expect(controller.chat?.confirmation).toBeNull();
          expect(controller.chat?.confirmationEvent).toBeNull();
        });

        /** A tool is given the settings of its request's key-down (the default event duration), for
         * its question and its run alike: a duration changed while the request runs, as Settings or
         * `change_setting` changes it, applies from the next request. */
        test("a tool is given the settings of its request's key-down", async () => {
          const tool = new FakeLoopTool();
          tool.question = confirmationQuestion;
          const changed = config.eventDurationChoices.find((minutes) => minutes !== config.eventDurationDefault) ?? 0;
          const { controller, done } = await ask([tool], [calling(["example_create", '{"title":"Launch review"}']), reply(answer)], (controller) => {
            controller.onPhaseChange = (phase) => {
              if (phase.kind === "listening") prefs.value = { ...prefs.value, eventDuration: changed };
            };
          });
          expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);
          controller.answerConfirmation(true);
          await done;
          expect(prefs.value.eventDuration).toBe(changed);
          expect(tool.askedWith).toMatchObject([{ eventDuration: config.eventDurationDefault }]);
          expect(tool.ranWith).toMatchObject([{ eventDuration: config.eventDurationDefault }]);

          controller.onPhaseChange = undefined;
          tool.question = null;
          transcription.enqueue(200, { text: toolRequest });
          completions.enqueue(200, calling(["example_create", '{"title":"Launch party"}']));
          completions.enqueue(200, reply(answer));
          await holdAndRelease(controller, "agent");
          expect(await eventually(() => tool.runs.length === 2)).toBe(true);
          expect(tool.askedWith.at(-1)).toMatchObject({ eventDuration: changed });
          expect(tool.ranWith.at(-1)).toMatchObject({ eventDuration: changed });
        });

        /** A tool is told which chat its request is in: one object for every question and run of the
         * request, with the turns finished before it, and the window until the chat is closed. */
        test("a tool is told which chat its request is in", async () => {
          const tool = new FakeLoopTool();
          const call = calling(["example_create", '{"title":"Launch review"}']);
          const { controller, done } = await ask([tool], [call, call, reply(answer)]);
          await done;
          const first = tool.askedWith[0]!.conversation;
          expect([...tool.askedWith, ...tool.ranWith].map(({ conversation }) => conversation === first)).toEqual([true, true, true, true]);
          expect(first.turns).toEqual([]);

          const again = async (runs: number) => {
            transcription.enqueue(200, { text: toolRequest });
            completions.enqueue(200, call);
            completions.enqueue(200, reply(answer));
            await holdAndRelease(controller, "agent");
            expect(await eventually(() => tool.runs.length === runs && settled(controller))).toBe(true);
            return tool.ranWith.at(-1)!.conversation;
          };
          const second = await again(3);
          expect(second).not.toBe(first);
          expect(second.window).toBe(first.window);
          expect(second.turns.map((turn) => [turn.request, turn.tool, turn.reply])).toEqual([[toolRequest, "answer", answer]]);

          controller.closeChat();
          const other = await again(4);
          expect(other.window).not.toBe(first.window);
          expect(other.turns).toEqual([]);
        });

        /** How long the user waits for a question's card is in the debug log, by the tool's name alone. */
        test("how long a question took is logged without its content", async () => {
          const file: string[] = [];
          configureLog({ isDebugBuild: true, sinks: { file: (level, text) => file.push(`${level} ${text}`), error: () => {} } });
          onTestFinished(() => configureLog({ isDebugBuild: false, sinks: { error: () => {} } }));
          const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
          const { controller, done } = await ask([tool], [calling(["example_create", '{"title":"Launch review"}']), reply(answer)]);
          expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);
          controller.answerConfirmation(true);
          await done;
          expect(file.filter((line) => line.includes("question ready"))).toEqual([expect.stringMatching(/^debug DictationController: example_create question ready in \d+ ms$/u)]);
        });

        /** Declined, the tool doesn't run; the model is told, and answers. */
        test("a declined tool does not run", async () => {
          const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
          const { controller, done } = await ask([tool], [calling(["example_create", '{"title":"Launch review"}']), reply("Nothing was added.")]);
          expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);
          expect(tool.askedAbout).toEqual([{ title: "Launch review" }]);

          controller.answerConfirmation(false);
          await done;

          expect(tool.runs).toEqual([]);
          expect(told(1)).toEqual([config.connectorToolDeclined]);
          expect(controller.chat?.confirmation).toBeNull();
          expect(controller.chat?.turns.map((turn) => turn.reply)).toEqual(["Nothing was added."]);
        });

        /** A question left unanswered for the time to answer is declined, as with a click on Cancel
         * (owner, 2026-10-20): the tool doesn't run. A touch in the window doesn't stop its clock. */
        test("a question left unanswered is declined when its time runs out", async () => {
          const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
          const { controller, done } = await ask([tool], [calling(["example_create", "{}"]), reply("Nothing was added.")], (controller) => {
            controller.confirmationTimeout = 300;
          });
          expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);
          const left = (controller.chat?.confirmationExpiresAt ?? 0) - Date.now();
          expect(left).toBeGreaterThan(0);
          expect(left).toBeLessThanOrEqual(300);

          controller.keepChatOpen();
          // Declined when its time runs out, not later.
          await sleep(450);
          expect(controller.chat?.confirmation).toBeNull();
          await done;

          expect(tool.runs).toEqual([]);
          expect(told(1)).toEqual([config.connectorToolDeclined]);
          expect(controller.chat?.turns[0]?.questions.map((question) => question.answer)).toEqual(["declined"]);
          expect(controller.chat?.confirmation).toBeNull();
          expect(controller.chat?.confirmationExpiresAt).toBeNull();
          expect(controller.chat?.turns.map((turn) => turn.reply)).toEqual(["Nothing was added."]);
        });

        /** Each question gets the whole time to answer: the clock of one answered in time never
         * declines the next, asked while the first's time would still have been running. */
        test("a question answered in time leaves the next its whole time", async () => {
          const first = Object.assign(new FakeLoopTool("example_create", "Adding it"), { question: "Add A?" });
          const second = Object.assign(new FakeLoopTool("example_send", "Sending it"), { question: "Send B?" });
          first.during = () => sleep(600);
          const { controller, done } = await ask([first, second], [calling(["example_create", "{}"], ["example_send", "{}"]), reply(answer)], (controller) => {
            controller.confirmationTimeout = 1000;
          });
          expect(await eventually(() => controller.chat?.confirmation === "Add A?")).toBe(true);
          controller.answerConfirmation(true);
          expect(controller.chat?.confirmationExpiresAt).toBeNull();
          expect(await eventually(() => controller.chat?.confirmation === "Send B?")).toBe(true);

          // Past where the first question's time ran out, and within the second's.
          await sleep(700);
          expect(controller.chat?.confirmation).toBe("Send B?");
          controller.answerConfirmation(true);
          await done;

          expect(first.runs).toEqual([{}]);
          expect(second.runs).toEqual([{}]);
          expect(told(1)).toEqual(["Added.", "Added."]);
        });

        /** A question dropped with its request (the window closed, or the request canceled) takes its
         * clock with it: the next request's question gets its whole time. */
        test.each(["closed", "canceled"])("a question whose request is %s leaves the next its whole time", async (how) => {
          const timeout = 1_500;
          const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
          const { controller, done } = await ask([tool], [calling(["example_create", "{}"])], (controller) => {
            controller.confirmationTimeout = timeout;
          });
          expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);
          const firstDeadline = Date.now() + timeout;
          if (how === "closed") controller.closeChat();
          if (how === "canceled") controller.handle("cancel");
          await done;
          expect(tool.runs).toEqual([]);

          transcription.enqueue(200, { text: toolRequest });
          completions.enqueue(200, calling(["example_create", '{"title":"Launch review"}']));
          completions.enqueue(200, reply(answer));
          await holdAndRelease(controller, "agent");
          expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);
          // The next question is up well before the first one's time would have run out, and still up past it.
          expect(firstDeadline - Date.now()).toBeGreaterThan(200);
          await sleep(firstDeadline - Date.now() + 150);
          expect(controller.chat?.confirmation).toBe(confirmationQuestion);
          controller.answerConfirmation(true);

          expect(await eventually(() => tool.runs.length === 1)).toBe(true);
          expect(tool.runs).toEqual([{ title: "Launch review" }]);
        });

        /** An answer that comes before its question has shown for the minimum time is ignored: the
         * second click of a double-click on one question's Confirm never confirms the next, which
         * the user has not seen. A later answer decides it. */
        test("a double-click confirms one question, never the next", async () => {
          const first = Object.assign(new FakeLoopTool("example_create", "Adding it"), { question: "Add A?" });
          const second = Object.assign(new FakeLoopTool("example_send", "Sending it"), { question: "Send B?" });
          const { controller, done } = await ask([first, second], [calling(["example_create", "{}"], ["example_send", "{}"]), reply(answer)], (controller) => {
            controller.confirmationMinimumDisplay = 300;
          });
          expect(await eventually(() => controller.chat?.confirmation === "Add A?")).toBe(true);
          // Too soon after the question appeared: meant for none shown yet.
          controller.answerConfirmation(true);
          await sleep(50);
          expect(first.runs).toEqual([]);

          await sleep(300);
          controller.answerConfirmation(true);
          expect(await eventually(() => controller.chat?.confirmation === "Send B?")).toBe(true);
          controller.answerConfirmation(true);
          await sleep(50);
          expect(second.runs).toEqual([]);
          expect(controller.chat?.confirmation).toBe("Send B?");

          await sleep(300);
          controller.answerConfirmation(false);
          await done;

          expect(first.runs).toEqual([{}]);
          expect(second.runs).toEqual([]);
          expect(told(1)).toEqual(["Added.", config.connectorToolDeclined]);
        });

        /** A question answered with a click stays where it was asked, its answer ticked on it, and
         * so does one left unanswered, declined (owner, 2026-10-20). */
        test.each([
          ["confirmed with a click", "confirmed", false],
          ["declined with a click", "declined", false],
          ["left unanswered", "declined", true],
        ] as const)("a question %s stays in its turn, ticked", async (_, ticked, timesOut) => {
          const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
          const { controller, done } = await ask([tool], [calling(["example_create", "{}"]), reply(answer)], (controller) => {
            if (timesOut) controller.confirmationTimeout = 100;
          });
          if (!timesOut) {
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);
            controller.answerConfirmation(ticked === "confirmed");
          }
          await done;

          expect(controller.chat?.turns.map((turn) => turn.questions)).toEqual([[{ id: 1, text: confirmationQuestion, event: null, spoken: null, answer: ticked }]]);
          expect(controller.chat?.questions).toEqual([]);
          expect(tool.runs).toHaveLength(ticked === "confirmed" ? 1 : 0);
        });

        /** A follow-up that fails after its question was answered takes the question with it, as it
         * takes its request: the chat window is left as it was. */
        test("a follow-up that fails after its question was answered leaves the chat as it was", async () => {
          const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
          // No reply queued after the tool runs: the round after fails as an unreachable server does.
          const { controller, done } = await ask([tool], [calling(["example_create", "{}"])], () => {}, { inChat: true });
          expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);
          controller.answerConfirmation(true);
          expect(await eventually(() => controller.chat?.questions.length === 1)).toBe(true);
          await done;

          expect(tool.runs).toEqual([{}]);
          expect(controller.chat?.turns.map((turn) => [turn.request, turn.questions])).toEqual([[question, []]]);
          expect(controller.chat?.questions).toEqual([]);
          expect(controller.chat?.pendingRequest).toBeNull();
          controller.closeChat();
        });

        /** Closing the chat window declines its question at once, however recently it appeared: only
         * the user's own answers wait out its minimum display. */
        test("closing the chat window as soon as it asks declines the question", async () => {
          const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
          const { controller, done } = await ask([tool], [calling(["example_create", "{}"])], (controller) => {
            controller.confirmationMinimumDisplay = 60_000;
          });
          expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);

          controller.closeChat();
          await done;

          expect(tool.runs).toEqual([]);
          expect(controller.chat).toBeNull();
          expect(controller.phase).toEqual(idle);
        });

        /** A request canceled while a round waits on the backend stops that round's request itself,
         * not just its reply, and asks nothing more. */
        test("closing the chat window while a round waits stops its request", async () => {
          const tool = new FakeLoopTool();
          const { controller, done } = await ask([tool], [calling(["example_create", "{}"]), reply(answer)], (controller) => {
            completions.gate = async () => {
              if (completions.requests.length === 3) controller.closeChat();
            };
          }, { inChat: true });
          await done;
          // The reply still arrives after the close.
          await sleep(300);

          expect(tool.runs).toEqual([{}]);
          expect(completions.requests).toHaveLength(3);
          expect(completions.requests[2]?.signal?.aborted).toBe(true);
          expect(controller.chat).toBeNull();
          expect(controller.phase).toEqual(idle);
        });

        describe("a question answered aloud", () => {
          const sameCall = ["example_create", '{"title":"Launch review","day":"friday"}'] as [string, string];
          /** The model answering, for the user, the question answered aloud under `id` (the first a
           * controller hears is "q1"). */
          const answering = (id: string, confirmed: boolean) => [config.confirmationTool, JSON.stringify({ question_id: id, confirmed })] as [string, string];
          const confirming = answering("q1", true);
          const declining = answering("q1", false);

          /** Holds the hotkey while the question shows, past a tap, and releases it: `words` is what
           * the backend hears. */
          async function sayAloud(controller: DictationController, words: string): Promise<void> {
            transcription.enqueue(200, { text: words });
            controller.handle("start");
            expect(controller.phase).toEqual({ kind: "listening" });
            await sleep(config.minimumHoldDuration + 50);
            controller.handle("finish");
          }

          /** A question with an event card is answered aloud from its words: the model reads them, not
           * the card. */
          test("the model reads an event question's words", async () => {
            const tool = Object.assign(new FakeLoopTool(), { question: { text: confirmationQuestion, event: confirmationEvent } });
            const { controller, done } = await ask([tool], [calling(sameCall), calling(confirming), reply(answer)]);
            expect(await eventually(() => controller.chat?.confirmationEvent === confirmationEvent)).toBe(true);

            await sayAloud(controller, "Yes, go ahead.");
            await done;

            expect(told(1)).toEqual([config.connectorToolAnsweredAloud(confirmationQuestion, "Yes, go ahead.", "q1")]);
            expect(tool.runs).toEqual([{ title: "Launch review", day: "friday" }]);
            expect(controller.chat?.confirmationEvent).toBeNull();
          });

          /** The speech model's rate limit on a spoken answer: tried again as for a dictation, with the
           * same note on the pill, and the answer counts. */
          test("the speech model's rate limit on a spoken answer is tried again, and the answer counts", async () => {
            const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
            const phases: Phase[] = [];
            const { controller, done } = await ask([tool], [calling(sameCall), calling(confirming), reply(answer)], (controller) => {
              controller.transcriptionRetryDelays = [1, 1];
              controller.transcriptionRetryNoticeDelay = 0;
            });
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);
            const asked = transcription.requests.length;
            controller.onPhaseChange = (phase) => phases.push(phase);

            transcription.enqueue(429, { error: "transcription_rate_limited" });
            await sayAloud(controller, "Yes, go ahead.");
            await done;

            // The same recording, sent again as it was.
            expect(transcription.requests).toHaveLength(asked + 2);
            expect(transcription.requests[asked + 1]?.body).toBe(transcription.requests[asked]?.body);
            expect(phases).toContainEqual({ kind: "retrying", message: retryingMessage });
            expect(told(1)).toEqual([config.connectorToolAnsweredAloud(confirmationQuestion, "Yes, go ahead.", "q1")]);
            expect(tool.runs).toEqual([{ title: "Launch review", day: "friday" }]);
          });

          /** Opt Out of AI switched on while the question shows: the spoken answer's transcription is
           * refused as it goes out, and the request it answers ends there saying AI features are off,
           * its call never run and nothing more sent (ADR-DESK-010, amended 2026-11-18). */
          /** No privacy key for the spoken answer (the credential store refused it after the request went): the
           * answer is not sent and the question asks on, as for an answer not transcribed. */
          test("with no privacy key for the spoken answer, sends nothing and leaves the question asking", async () => {
            let refuses = false;
            const privacyKeys = {
              key: () => {
                if (refuses) throw new PrivacyFilterError("noKey");
                return testPrivacyKey;
              },
            };
            const log = errorLog();
            try {
              const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
              const { controller, done } = await ask([tool], [calling(sameCall), reply(answer)], () => {}, { privacyKeys });
              expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);
              const sent: [number, number] = [transcription.requests.length, completions.requests.length];

              refuses = true;
              await sayAloud(controller, "Yes, go ahead.");
              expect(await eventually(() => controller.phase.kind === "running")).toBe(true);
              await sleep(50);
              expect([transcription.requests.length, completions.requests.length]).toEqual(sent);
              expect(controller.chat?.confirmation).toBe(confirmationQuestion);
              expect(tool.runs).toEqual([]);
              expect(log.errors.filter((line) => line.startsWith("DictationController: no privacy key (noKey)"))).toHaveLength(1);

              // The question still answers: clicked, the request goes on.
              refuses = false;
              controller.answerConfirmation(true);
              await done;
              expect(tool.runs).toHaveLength(1);
            } finally {
              log.stop();
            }
          });

          test("Opt Out of AI switched on while a question shows refuses the spoken answer and ends the request", async () => {
            const { settings } = switchableAI();
            const gate = countingGate(settings);
            const log = errorLog();
            try {
              const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
              // The second round is the next request's.
              const { controller, done } = await ask([tool], [calling(sameCall), reply(answer)], () => {}, { aiSettings: gate });
              expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);
              const sent: [number, number] = [transcription.requests.length, completions.requests.length];
              expect(sent).toEqual([1, 1]);

              expect(settings.setOptsOutOfAI(true)).toBe(true);
              const asked = gate.answers.length;
              await sayAloud(controller, "Yes, go ahead.");
              await done;
              await sleep(50);

              expect(controller.phase).toEqual(failed(`${optedOutOfAILine}.`));
              expect(gate.answers.slice(asked)).toEqual([optedOutOfAILine]);
              expect([transcription.requests.length, completions.requests.length]).toEqual(sent);
              expect(tool.runs).toEqual([]);
              // The request it answers ended with it: called off, its question no longer asking.
              expect(completions.requests[0]?.signal?.aborted).toBe(true);
              expect(controller.chat?.confirmation ?? null).toBeNull();
              expect(log.errors).toEqual([]);

              // Switched off again, the next request goes out and ends as any does: its transcription is
              // the reply the refused answer left unused, its round the one queued for it.
              expect(settings.setOptsOutOfAI(false)).toBe(true);
              controller.handle("startAgent");
              expect(await eventually(() => controller.phase.kind === "listening")).toBe(true);
              await sleep(config.minimumHoldDuration + 50);
              controller.handle("finish");
              expect(await eventually(() => settled(controller))).toBe(true);
              expect(controller.phase).toEqual(idle);
              expect([transcription.requests.length, completions.requests.length]).toEqual([sent[0] + 1, sent[1] + 1]);
              expect(log.errors).toEqual([]);
            } finally {
              log.stop();
            }
          });

          /** The hotkey answers the question: the model reads the question and the user's words, and
           * confirms for the user with its tool; the call that asked then runs as it was shown, with no
           * second question. */
          test("the model reads the answer and confirms for the user, and the call that asked runs", async () => {
            const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
            const { controller, done } = await ask([tool], [calling(sameCall), calling(confirming), reply(answer)]);
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);
            // Every question the chat window asks from here on.
            const asking = controller as unknown as { confirm: (question: string, event: EventQuestion | null) => Promise<unknown> };
            const confirm = asking.confirm.bind(controller);
            const questions: string[] = [];
            asking.confirm = (question, event) => (questions.push(question), confirm(question, event));

            await sayAloud(controller, "Yes, go ahead.");
            await done;

            expect(told(1)).toEqual([config.connectorToolAnsweredAloud(confirmationQuestion, "Yes, go ahead.", "q1")]);
            expect(told(1)[0]).toContain("Yes, go ahead.");
            expect(told(1)[0]).toContain("Launch review");
            expect(told(1)[0]).toContain(config.confirmationTool);
            expect(tool.runs).toEqual([{ title: "Launch review", day: "friday" }]);
            // The very arguments asked about, as when the question is answered with a click.
            expect(tool.runs[0]).toBe(tool.askedAbout[0]);
            expect(told(2).at(-1)).toBe("Added.");
            expect(questions).toEqual([]);
            expect(controller.chat?.turns.map((turn) => turn.reply)).toEqual([answer]);
            expect(controller.phase).toEqual(idle);
            // The answer was transcribed as the request was, with no cleanup, and started no request of its own.
            expect(transcription.requests).toHaveLength(2);
            expect(cleanupVars(1)).toBeUndefined();
            expect(completions.requests).toHaveLength(3);
          });

          /** A question answered aloud runs with the settings of its request's key-down, as the
           * question was asked: a default event duration changed while it waits applies from the next
           * request, so what runs is what the card showed. */
          test("the call that asked runs with its request's key-down settings", async () => {
            const tool = new FakeLoopTool();
            tool.question = confirmationQuestion;
            const changed = config.eventDurationChoices.find((minutes) => minutes !== config.eventDurationDefault) ?? 0;
            const { controller, done } = await ask([tool], [calling(sameCall), calling(confirming), reply(answer)]);
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);
            prefs.value = { ...prefs.value, eventDuration: changed };

            await sayAloud(controller, "Yes, go ahead.");
            await done;

            expect(tool.runs).toEqual([{ title: "Launch review", day: "friday" }]);
            expect(tool.askedWith).toMatchObject([{ eventDuration: config.eventDurationDefault }]);
            expect(tool.ranWith).toMatchObject([{ eventDuration: config.eventDurationDefault }]);
          });

          /** The model declining for the user runs nothing, and reads that the user declined. */
          test("the model declines for the user, and nothing runs", async () => {
            const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
            const { controller, done } = await ask([tool], [calling(sameCall), calling(declining), reply("Nothing was added.")]);
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);

            await sayAloud(controller, "No, leave it.");
            await done;

            expect(tool.runs).toEqual([]);
            expect(told(2).at(-1)).toBe(config.connectorToolDeclined);
            expect(controller.chat?.confirmation).toBeNull();
          });

          /** The model cannot confirm what the user said nothing to: with no spoken answer waiting
           * (nothing asked yet, or the question clicked, or left unanswered) its tool does nothing. */
          test.each(["nothing asked", "declined by a click", "left unanswered"] as const)("the model's confirmation does nothing with no spoken answer waiting (%s)", async (how) => {
            const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
            const rounds = how === "nothing asked" ? [calling(confirming), reply("Nothing was added.")] : [calling(sameCall), calling(confirming), reply("Nothing was added.")];
            const { controller, done } = await ask([tool], rounds, (controller) => {
              if (how === "left unanswered") controller.confirmationTimeout = 100;
            });
            if (how === "declined by a click") {
              expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);
              controller.answerConfirmation(false);
            }
            await done;

            expect(tool.runs).toEqual([]);
            expect(told(rounds.length - 1).at(-1)).toBe(config.confirmationToolNothingWaiting);
          });

          /** A spoken answer is for the model's very next call: memory read in between (text kept from
           * earlier requests) uses it up, so the confirmation after runs nothing. */
          test.each([
            ["memory_search", { query: "launch review" }],
            ["memory_read", { timestamp: Date.now() - 24 * 60 * 60 * 1_000 }],
            ["unregistered_tool", {}],
          ])("the model's confirmation after a %s call does nothing", async (name, args) => {
            memory.rows.push(memoryRow("plan the launch review", "Launch review on Friday.", Date.now() - 24 * 60 * 60 * 1_000, "earlier"));
            const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
            const { controller, done } = await ask([tool], [calling(sameCall), calling([name, JSON.stringify(args)]), calling(confirming), reply("Nothing was added.")]);
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);

            await sayAloud(controller, "Yes, add it.");
            await done;

            expect(tool.runs).toEqual([]);
            expect(told(3).at(-1)).toBe(config.confirmationToolNothingWaiting);
          });

          test("backend activity does not consume a spoken confirmation", async () => {
            const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
            const search = 'event: tool_started\ndata: {"tool_name":"search_web","display_label":"Searching"}\n\n' + 'event: tool_completed\ndata: {"tool_name":"search_web","display_label":"Searching"}\n\n';
            const { controller, done } = await ask([tool, new FakeLoopTool("web_read", "Reading the web", "web")], [calling(sameCall), search + calling(confirming), reply(answer)]);
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);
            await sayAloud(controller, "Yes, add it.");
            await done;
            expect(tool.runs).toEqual([{ title: "Launch review", day: "friday" }]);
            expect(told(2)).toEqual(["Added."]);
          });

          /** One spoken answer is one answer: the model's tool a second time does nothing. */
          test("the model's confirmation a second time does nothing", async () => {
            const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
            const { controller, done } = await ask([tool], [calling(sameCall), calling(confirming), calling(confirming), reply(answer)]);
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);

            await sayAloud(controller, "Yes.");
            await done;

            expect(tool.runs).toHaveLength(1);
            expect(told(3).at(-1)).toBe(config.confirmationToolNothingWaiting);
          });

          /** A confirmation that says neither true nor false runs nothing, and uses up the answer. */
          test.each(['{"question_id":"q1"}', '{"question_id":"q1","confirmed":"yes"}', "not json"])("the model's confirmation without true or false runs nothing (%s)", async (args) => {
            const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
            const { controller, done } = await ask([tool], [calling(sameCall), calling([config.confirmationTool, args]), calling(confirming), reply("Nothing was added.")]);
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);

            await sayAloud(controller, "Yes.");
            await done;

            expect(tool.runs).toEqual([]);
            expect(told(2).at(-1)).toBe(config.confirmationToolNoAnswer);
            expect(told(3).at(-1)).toBe(config.confirmationToolNothingWaiting);
          });

          /** A confirmation that names no question, or another one, answers nothing: it runs nothing,
           * and the answer waits on for the confirmation that names it. */
          test.each(['{"confirmed":true}', '{"question_id":"q2","confirmed":true}', '{"question_id":1,"confirmed":true}'])("the model's confirmation without this question's id runs nothing (%s)", async (args) => {
            const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
            const { controller, done } = await ask([tool], [calling(sameCall), calling([config.confirmationTool, args]), calling(confirming), reply(answer)]);
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);

            await sayAloud(controller, "Yes.");
            await done;

            expect(told(2)).toEqual([config.confirmationToolNothingWaiting]);
            expect(told(3)).toEqual(["Added."]);
            expect(tool.runs).toEqual([{ title: "Launch review", day: "friday" }]);
          });

          /** Without the model confirming, an answer aloud runs nothing: the app never reads "yes" itself. */
          test("the tool does not run unless the model confirms", async () => {
            const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
            const { controller, done } = await ask([tool], [calling(sameCall), reply("Nothing was added.")]);
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);

            await sayAloud(controller, "No, leave it.");
            await done;

            expect(tool.runs).toEqual([]);
            expect(told(1)).toEqual([config.connectorToolAnsweredAloud(confirmationQuestion, "No, leave it.", "q1")]);
            expect(controller.chat?.confirmation).toBeNull();
            expect(controller.chat?.turns.map((turn) => turn.reply)).toEqual(["Nothing was added."]);
          });

          /** Any call but the model's confirmation (the same tool with other arguments, another tool,
           * or the same call again) is asked about, and drops the answered one: the answer covered
           * only what the question showed. */
          test.each([
            ["other arguments", ["example_create", '{"title":"Launch review","day":"monday"}'] as [string, string]],
            ["another tool", ["example_send", '{"title":"Launch review","day":"friday"}'] as [string, string]],
            ["the same arguments", sameCall],
          ])("a call with %s is asked about", async (_, changed) => {
            const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
            const other = Object.assign(new FakeLoopTool("example_send"), { question: "Send it?" });
            const { controller, done } = await ask([tool, other], [calling(sameCall), calling(changed), calling(confirming), reply("Nothing was added.")]);
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);

            await sayAloud(controller, "Make it Monday.");
            expect(await eventually(() => completions.requests.length === 2 && controller.chat?.confirmation != null)).toBe(true);
            expect(tool.runs).toEqual([]);
            expect(other.runs).toEqual([]);
            expect(controller.chat?.confirmationExpiresAt).not.toBeNull();

            controller.answerConfirmation(false);
            await done;
            expect(tool.runs).toEqual([]);
            expect(other.runs).toEqual([]);
            expect(told(2).at(-1)).toBe(config.connectorToolDeclined);
            expect(told(3).at(-1)).toBe(config.confirmationToolNothingWaiting);
          });

          /** An answer aloud to one request is no answer in the next request. */
          test("the next request's confirmation does nothing", async () => {
            const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
            const { controller, done } = await ask([tool], [calling(sameCall), reply("Nothing was added.")]);
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);
            await sayAloud(controller, "Yes.");
            await done;
            expect(await eventually(() => controller.phase.kind === "idle")).toBe(true);

            // Past the next request's first round too, where a confirmation is refused as written
            // before any answer.
            transcription.enqueue(200, { text: "go ahead" });
            completions.enqueue(200, calling(confirming));
            completions.enqueue(200, calling(confirming));
            completions.enqueue(200, reply("Nothing was added."));
            await holdAndRelease(controller, "agent");
            expect(await eventually(() => completions.requests.length === 5 && controller.phase.kind === "idle")).toBe(true);
            expect(tool.runs).toEqual([]);
            expect(told(3)).toEqual([config.confirmationToolNothingWaiting]);
            expect(told(4).at(-1)).toBe(config.confirmationToolNothingWaiting);
          });

          /** The question stays in the chat window once answered aloud, with the user's words under
           * it: while the model reads them nothing is ticked, then its answer is, in the turn of the
           * request that asked (owner, 2026-10-20). */
          test.each([
            [true, "Yes, go ahead.", "confirmed"],
            [false, "No, leave it.", "declined"],
          ] as const)("the question answered aloud stays, ticked with the model's answer (confirmed: %s)", async (confirmed, words, ticked) => {
            const tool = Object.assign(new FakeLoopTool(), { question: { text: confirmationQuestion, event: confirmationEvent } });
            const reading = deferred<undefined>();
            const { controller, done } = await ask([tool], [calling(sameCall), calling(answering("q1", confirmed)), reply(answer)], () => {
              completions.gate = async () => {
                if (completions.requests.length === 2) await reading.promise;
              };
            });
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);

            await sayAloud(controller, words);
            expect(await eventually(() => completions.requests.length === 2)).toBe(true);
            expect(controller.chat?.questions).toEqual([{ id: 1, text: confirmationQuestion, event: confirmationEvent, spoken: words, answer: null }]);
            expect(controller.chat?.confirmation).toBeNull();
            reading.resolve(undefined);
            await done;

            expect(controller.chat?.questions).toEqual([]);
            expect(controller.chat?.turns.map((turn) => turn.questions)).toEqual([[{ id: 1, text: confirmationQuestion, event: confirmationEvent, spoken: words, answer: ticked }]]);
            expect(tool.runs).toHaveLength(confirmed ? 1 : 0);
          });

          /** An answer aloud the model does not act on (it replies, calls the tool with other
           * arguments, or confirms with neither true nor false) is declined (owner, 2026-10-20). */
          test.each([
            ["replies", [reply("Nothing was added.")], false],
            ["calls the tool with other arguments", [calling(["example_create", '{"title":"Launch review","day":"monday"}']), reply("Nothing was added.")], true],
            ["confirms without true or false", [calling([config.confirmationTool, '{"question_id":"q1"}']), reply("Nothing was added.")], false],
          ] as const)("the question answered aloud is declined when the model %s", async (_, after, asksAgain) => {
            const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
            const { controller, done } = await ask([tool], [calling(sameCall), ...after]);
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);

            await sayAloud(controller, "Make it Monday.");
            if (asksAgain) {
              expect(await eventually(() => completions.requests.length === 2 && controller.chat?.confirmation != null)).toBe(true);
              controller.answerConfirmation(false);
            }
            await done;

            expect(tool.runs).toEqual([]);
            const declined = { id: 2, text: confirmationQuestion, event: null, spoken: null, answer: "declined" };
            expect(controller.chat?.turns.map((turn) => turn.questions)).toEqual([
              [{ id: 1, text: confirmationQuestion, event: null, spoken: "Make it Monday.", answer: "declined" }, ...(asksAgain ? [declined] : [])],
            ]);
          });

          /** An answer aloud the model writes into the app instead of acting on: the question is
           * declined, nothing it asked about runs, and the text is pasted with the chat window closed
           * first, with no failure. */
          test("the question answered aloud is declined when the model writes into the app instead", async () => {
            const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
            const { controller, done } = await ask([tool], [calling(sameCall), writes("compose", "We ship on Friday.")]);
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);

            await sayAloud(controller, "Yes.");
            const { pastes } = await done;

            expect(tool.runs).toEqual([]);
            expect(pastes).toEqual(["We ship on Friday."]);
            expect(controller.chat).toBeNull();
            expect(controller.phase).toEqual(idle);
          });

          /** Two questions answered aloud, in one round or one after the other, each with its own id:
           * the model's confirmation runs only the question it names, and only while that one is still
           * waiting (another call drops it). What the user declined aloud never runs, whatever the model
           * confirms. */
          test.each([
            ["one round", "confirms the first, declines the second", [answering("q1", true), answering("q2", false)], []],
            ["one round", "declines the first, confirms the second", [answering("q1", false), answering("q2", true)], [{ to: "x" }]],
            ["two rounds", "confirms the first, declines the second", [answering("q1", true), answering("q2", false)], []],
            ["two rounds", "confirms only the first", [answering("q1", true)], []],
          ] as const)("two questions answered aloud in %s: the model %s", async (rounds, _, confirmations, sent) => {
            const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
            const other = Object.assign(new FakeLoopTool("example_send"), { question: "Send it?" });
            const send = ["example_send", '{"to":"x"}'] as [string, string];
            const asking = rounds === "one round" ? [calling(sameCall, send)] : [calling(sameCall), calling(send)];
            const { controller, done } = await ask([tool, other], [...asking, calling(...confirmations), reply("Done.")]);
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);

            const [first, second] = confirmations.map(([, args]) => (JSON.parse(args) as { confirmed: boolean }).confirmed);
            await sayAloud(controller, first === true ? "Yes, add it." : "No, don't add it.");
            expect(await eventually(() => controller.chat?.confirmation === "Send it?")).toBe(true);
            await sayAloud(controller, second === true ? "Yes, send it." : "No, don't send that.");
            await done;

            expect(tool.runs).toEqual([]);
            expect(other.runs).toEqual(sent);
            const last = told(asking.length + 1);
            expect(last[0]).toBe(config.confirmationToolNothingWaiting);
            if (second !== undefined) expect(last[1]).toBe(second ? "Added." : config.connectorToolDeclined);
          });

          /** A spoken change asks again, with its own id; the spoken "yes" to it runs the changed call
           * once, and a confirmation of the first question, which the change replaced, runs nothing. */
          test("a spoken change then a spoken yes runs the changed call", async () => {
            const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
            const monday = ["example_create", '{"title":"Launch review","day":"monday"}'] as [string, string];
            const { controller, done } = await ask([tool], [calling(sameCall), calling(monday), calling(answering("q1", true), answering("q2", true)), reply(answer)]);
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);

            await sayAloud(controller, "Make it Monday.");
            expect(await eventually(() => completions.requests.length === 2 && controller.chat?.confirmation === confirmationQuestion)).toBe(true);
            await sayAloud(controller, "Yes.");
            await done;

            expect(tool.runs).toEqual([{ title: "Launch review", day: "monday" }]);
            expect(told(2)).toEqual([config.connectorToolAnsweredAloud(confirmationQuestion, "Yes.", "q2")]);
            expect(told(3)).toEqual([config.confirmationToolNothingWaiting, "Added."]);
          });

          /** The question_id the model reads in a spoken answer's result, wherever the result names it. */
          function readID(result: string): string {
            const ids = [...result.matchAll(/question_id ("[^"]*")/g)].map(([, id]) => JSON.parse(id ?? "null") as string);
            expect(ids.length).toBeGreaterThan(0);
            expect(new Set(ids).size).toBe(1);
            return ids[0] ?? "";
          }

          /** The model confirms with the id it read, as a real one does, not one the test knows: each
           * question answered aloud gives its own id, and after a spoken change the confirmation naming
           * the first question runs nothing, while the one naming the second runs the changed call once. */
          test("each question answered aloud gives the model its own id", async () => {
            const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
            const monday = ["example_create", '{"title":"Launch review","day":"monday"}'] as [string, string];
            const ids: string[] = [];
            const { controller, done } = await ask([tool], [calling(sameCall)], () => {
              completions.gate = async () => {
                const count = completions.requests.length;
                if (count === 2) {
                  ids.push(readID(told(1)[0] ?? ""));
                  completions.enqueue(200, calling(monday));
                } else if (count === 3) {
                  ids.push(readID(told(2)[0] ?? ""));
                  completions.enqueue(200, calling(answering(ids[0] ?? "", true), answering(ids[1] ?? "", true)));
                } else if (count === 4) {
                  completions.enqueue(200, reply(answer));
                }
              };
            });
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);

            await sayAloud(controller, "Make it Monday.");
            expect(await eventually(() => completions.requests.length === 2 && controller.chat?.confirmation === confirmationQuestion)).toBe(true);
            expect(tool.runs).toEqual([]);
            await sayAloud(controller, "Yes, add it.");
            await done;

            expect(ids).toHaveLength(2);
            expect(ids[0]).not.toBe(ids[1]);
            expect(told(3)).toEqual([config.confirmationToolNothingWaiting, "Added."]);
            expect(tool.runs).toEqual([{ title: "Launch review", day: "monday" }]);
          });

          /** The answer is transcribed with the request's settings as they were when it started (the
           * backend, the keyboard's language, the dictionary), not as they were changed while the question
           * showed, and with no cleanup: so only the first 100 dictionary words (#309). */
          test("the answer is transcribed with the request's language and dictionary", async () => {
            keyboard.language = "ko";
            const typed = ["Xyvora", ...Array.from({ length: 79 }, (_, index) => `Typed${index}`)];
            const learned = Array.from({ length: 80 }, (_, index) => `Learned${index}`);
            prefs.value = { ...prefs.value, backendURL: "https://first.example.com", dictionary: { typed, learned } };
            const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
            const { controller, done } = await ask([tool], [calling(sameCall), calling(confirming), reply(answer)]);
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);
            prefs.value = { ...prefs.value, backendURL: "https://second.example.com", dictionary: { typed: ["Changed"], learned: [] } };
            keyboard.language = "fr";

            await sayAloud(controller, "Yes, add Xyvora.");
            await done;

            expect(transcription.requests).toHaveLength(2);
            expect(hosts(transcription)).toEqual(["first.example.com", "first.example.com"]);
            expect(transcription.body(1).language).toBe("ko");
            expect(transcription.body(1).vocabulary).toEqual([...typed.slice(0, 50), ...learned.slice(0, 50)]);
            expect(transcription.body(1).cleanup).toBeUndefined();
            expect(tool.runs).toEqual([{ title: "Launch review", day: "friday" }]);
          });

          /** The answer's upload is filtered too: a dictionary term the filter would hide is left out of its
           * vocabulary, and the other terms go. */
          test("the answer's vocabulary leaves out a term that is a value", async () => {
            const link = "https://example.com/reset?token=Ab12Cd34Ef56Gh78";
            prefs.value = { ...prefs.value, dictionary: { typed: ["Xyvora", link], learned: [] } };
            const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
            const { controller, done } = await ask([tool], [calling(sameCall), calling(confirming), reply(answer)]);
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);

            await sayAloud(controller, "Yes, add Xyvora.");
            await done;

            expect(transcription.requests).toHaveLength(2);
            expect(transcription.body(1).vocabulary).toEqual(["Xyvora"]);
            expect(transcription.requests[1]?.body).not.toContain("Ab12Cd34");
          });

          /** The words answered aloud are user content: only the debug log's content entries carry them,
           * never an error, which reaches stderr in every build, nor the debug log's other entries. */
          test.each([false, true])("the answer aloud is logged only as content (debug build: %s)", async (isDebugBuild) => {
            const words = "Yes, private spoken answer.";
            const file: [LogLevel, string][] = [];
            const errors: string[] = [];
            configureLog({ isDebugBuild, sinks: { file: (level, text) => file.push([level, text]), error: (text) => errors.push(text) } });
            try {
              const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
              const { controller, done } = await ask([tool], [calling(sameCall), calling(confirming), reply(answer)]);
              expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);

              await sayAloud(controller, words);
              await done;

              expect(tool.runs).toEqual([{ title: "Launch review", day: "friday" }]);
              expect(errors.join("\n")).not.toContain(words);
              expect(file.filter(([level]) => level !== "CONTENT").map(([, text]) => text).join("\n")).not.toContain(words);
              const content = file.filter(([level]) => level === "CONTENT").map(([, text]) => text).join("\n");
              if (isDebugBuild) expect(content).toContain(words);
              else expect(file).toEqual([]);
            } finally {
              configureLog({ isDebugBuild: false, sinks: { error: () => {} } });
            }
          });

          /** A question answered aloud after another of its round was clicked waits, and the model's
           * confirmation runs it. */
          test("a question answered aloud after one clicked in its round waits for the model", async () => {
            const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
            const other = Object.assign(new FakeLoopTool("example_send"), { question: "Send it?" });
            const { controller, done } = await ask([tool, other], [calling(sameCall, ["example_send", '{"to":"x"}']), calling(confirming), reply(answer)]);
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);

            controller.answerConfirmation(true);
            expect(await eventually(() => controller.chat?.confirmation === "Send it?")).toBe(true);
            await sayAloud(controller, "Yes, send it.");
            await done;

            expect(tool.runs).toHaveLength(1);
            expect(other.runs).toEqual([{ to: "x" }]);
            expect(told(1)).toEqual(["Added.", config.connectorToolAnsweredAloud("Send it?", "Yes, send it.", "q1")]);
          });

          /** The question's clock stops while its answer is spoken and transcribed: it is not declined
           * mid-sentence. */
          test("the question does not run out of time while it is answered", async () => {
            const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
            const { controller, done } = await ask([tool], [calling(sameCall), calling(confirming), reply(answer)], (controller) => {
              controller.confirmationTimeout = 300;
            });
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);

            transcription.enqueue(200, { text: "Yes." });
            controller.handle("start");
            expect(controller.chat?.confirmationExpiresAt).toBeNull();
            await sleep(600);
            expect(controller.chat?.confirmation).toBe(confirmationQuestion);
            expect(controller.phase).toEqual({ kind: "listening" });
            controller.handle("finish");
            await done;

            expect(tool.runs).toHaveLength(1);
            expect(told(1)).toEqual([config.connectorToolAnsweredAloud(confirmationQuestion, "Yes.", "q1")]);
          });

          /** An answer that comes to nothing (a tap, another key, no words heard, a transcription
           * that fails, or not in by its deadline, which counts from the release: one shorter than
           * the release tail runs out however soon the answer comes) leaves the question asking, its
           * time to answer whole again, and the request under way: a click still answers it. */
          test.each(["a tap", "canceled", "nothing heard", "not transcribed", "not transcribed in time", "out of time from the release"] as const)("an answer that comes to nothing leaves the question asking (%s)", async (how) => {
            const log = errorLog();
            onTestFinished(log.stop);
            const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
            const { controller, done } = await ask([tool], [calling(sameCall), reply(answer)], (controller) => {
              controller.confirmationTimeout = 5_000;
              controller.transcriptionRetryDelays = [];
              controller.transcriptionDeadline = how === "out of time from the release" ? (config.releaseTailDuration * 2) / 3 : 300;
            });
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);
            const capture = (controller as unknown as { deps: { capture: CountingCapture } }).deps.capture;
            const stops = capture.stops;

            controller.handle("start");
            expect(controller.phase).toEqual({ kind: "listening" });
            expect(controller.chat?.confirmationExpiresAt).toBeNull();
            if (how === "a tap") controller.handle("finish");
            else if (how === "canceled") controller.handle("cancel");
            else {
              if (how === "nothing heard") transcription.enqueue(200, { text: "  " });
              else if (how === "not transcribed") transcription.enqueue(400, { error: "bad_request" });
              else if (how === "out of time from the release") {
                transcription.enqueue(200, { text: "Yes." });
                transcription.gate = () => sleep(config.releaseTailDuration / 5);
              } else {
                transcription.honorsCancel = true;
                transcription.gate = () => new Promise(() => {});
              }
              await sleep(config.minimumHoldDuration + 50);
              controller.handle("finish");
            }
            const released = performance.now();
            expect(await eventually(() => controller.phase.kind === "running")).toBe(true);
            // Given up at its deadline (300 ms from the release), not long after.
            if (how === "not transcribed in time") {
              expect(performance.now() - released).toBeLessThan(300 + 400);
              // Called off, not left running to its own timeout.
              expect(transcription.requests[1]?.signal?.aborted).toBe(true);
            }

            expect(controller.phase).toEqual(running(null));
            expect(capture.stops).toBeGreaterThan(stops);
            expect(controller.chat?.confirmation).toBe(confirmationQuestion);
            const left = (controller.chat?.confirmationExpiresAt ?? 0) - Date.now();
            expect(left).toBeGreaterThan(4_000);
            expect(completions.requests).toHaveLength(1);
            expect(transcription.requests).toHaveLength(how === "a tap" || how === "canceled" ? 1 : 2);
            expect(tool.runs).toEqual([]);
            // A transcription that failed, unlike one refused because AI features were turned off: reported.
            const failed = how === "not transcribed" || how === "not transcribed in time" || how === "out of time from the release";
            expect(log.errors.some((line) => line.startsWith("DictationController: the answer to the question was not transcribed: "))).toBe(failed);

            controller.answerConfirmation(true);
            await done;
            expect(tool.runs).toHaveLength(1);
            expect(told(1)).toEqual(["Added."]);
          });

          /** A click while the answer is spoken answers the question: the recording stops and what
           * was being said goes nowhere. */
          test("a click while the answer is spoken answers the question", async () => {
            const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
            const { controller, done } = await ask([tool], [calling(sameCall), reply(answer)]);
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);
            const capture = (controller as unknown as { deps: { capture: CountingCapture } }).deps.capture;

            controller.handle("start");
            await sleep(config.minimumHoldDuration + 50);
            const stops = capture.stops;
            controller.answerConfirmation(true);
            expect(capture.stops).toBe(stops + 1);
            controller.handle("finish");
            await done;

            expect(tool.runs).toHaveLength(1);
            expect(told(1)).toEqual(["Added."]);
            expect(transcription.requests).toHaveLength(1);
            expect(controller.phase).toEqual(idle);
          });

          /** A double tap answers hands-free: the first tap says nothing, the second press listens
           * until the hotkey is tapped again. */
          test("a double tap answers hands-free", async () => {
            const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
            const { controller, done } = await ask([tool], [calling(sameCall), calling(confirming), reply(answer)]);
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);

            transcription.enqueue(200, { text: "Yes." });
            controller.handle("start");
            controller.handle("finish");
            controller.handle("startHandsFree");
            controller.handle("listenHandsFree");
            expect(controller.phase).toEqual({ kind: "listening" });
            controller.handle("finish");
            await done;

            expect(tool.runs).toHaveLength(1);
            expect(transcription.requests).toHaveLength(2);
          });

          /** A confirmation the model writes in the round that asks was written before the user
           * answered: it answers nothing, whatever the user then says, and the answer waits for the
           * model's next round, which reads it. */
          test.each([
            ["declines", declining, []],
            ["confirms", confirming, [{ title: "Launch review", day: "friday" }]],
          ] as const)("a confirmation written in the round that asked answers nothing (the next round %s)", async (_, next, runs) => {
            const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
            const { controller, done } = await ask([tool], [calling(sameCall, confirming), calling(next), reply(answer)]);
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);

            await sayAloud(controller, "No, leave it. Do not add that.");
            await done;

            expect(told(1)).toEqual([config.connectorToolAnsweredAloud(confirmationQuestion, "No, leave it. Do not add that.", "q1"), config.confirmationToolNothingWaiting]);
            expect(tool.runs).toEqual(runs);
          });

          /** An answer dropped while it is transcribed (another key, a click on the question) sends
           * nothing more: its upload is canceled, and one waiting to be tried again is not sent. */
          test.each(["canceled", "clicked"] as const)("a dropped answer's transcription is canceled (%s)", async (how) => {
            const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
            const { controller, done } = await ask([tool], [calling(sameCall), reply("Nothing was added.")]);
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);
            let release: () => void = () => {};
            transcription.gate = (request) => (request.signal ? new Promise((resolve) => (release = resolve)) : Promise.resolve());
            transcription.honorsCancel = true;

            await sayAloud(controller, "Yes.");
            expect(await eventually(() => transcription.requests.length === 2)).toBe(true);
            if (how === "canceled") controller.handle("cancel");
            else controller.answerConfirmation(false);
            const upload = transcription.requests[1];
            expect(upload?.signal?.aborted).toBe(true);
            transcription.gate = undefined;
            release();
            if (how === "canceled") controller.answerConfirmation(false);
            await done;
            expect(transcription.requests).toHaveLength(2);
            expect(tool.runs).toEqual([]);
          });

          /** Each answer spoken aloud starts blue: a voice heard in one the user dropped does not
           * give the next one's waveform its recording colour (owner, 2026-10-02). */
          test("each answer spoken aloud starts with no voice heard", async () => {
            const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
            const { controller, done } = await ask([tool], [calling(sameCall), reply("Nothing was added.")]);
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);
            const capture = (controller as unknown as { deps: { capture: CountingCapture } }).deps.capture;

            controller.handle("start");
            expect(controller.phase).toEqual({ kind: "listening" });
            expect(controller.hasVoice).toBe(false);
            for (let reading = 0; reading < 10; reading += 1) capture.hearWindow(0.01);
            capture.hearWindow(0.1);
            expect(controller.hasVoice).toBe(true);
            controller.handle("cancel");

            controller.handle("start");
            expect(controller.phase).toEqual({ kind: "listening" });
            expect(controller.hasVoice).toBe(false);
            controller.handle("cancel");
            controller.answerConfirmation(false);
            await done;
          });

          /** An answer spoken aloud moves the waveform as a dictation does: still on the room's noise,
           * up on a voice, still again on the room, and at rest once it is dropped. */
          test("an answer spoken aloud moves the waveform with the voice only", async () => {
            const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
            const { controller, done } = await ask([tool], [calling(sameCall), reply("Nothing was added.")]);
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);
            const capture = (controller as unknown as { deps: { capture: CountingCapture } }).deps.capture;

            controller.handle("start");
            expect(controller.phase).toEqual({ kind: "listening" });
            const room: number[] = [];
            for (let reading = 0; reading < 10; reading += 1) {
              capture.hearWindow(0.01);
              room.push(controller.level);
            }
            expect(room.every((level) => level === 0)).toBe(true);
            capture.hearWindow(0.1);
            expect(controller.level).toBeGreaterThan(0.5);
            capture.hearWindow(0.01);
            expect(controller.level).toBe(0);
            capture.hearWindow(0.1);
            controller.handle("cancel");
            expect(controller.level).toBe(0);
            controller.answerConfirmation(false);
            await done;
          });

          /** The muted check covers the dictation's own hold: an answer spoken soon after it, on a
           * microphone that gives no sound yet, is not ended as muted (ADR-DESK-032 amendment: "A
           * spoken answer to a question is not checked"). */
          test("an answer spoken soon after the dictation is not ended as a muted microphone", async () => {
            const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
            const { controller, done } = await ask([tool], [calling(sameCall), reply("Nothing was added.")]);
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);
            const capture = (controller as unknown as { deps: { capture: CountingCapture } }).deps.capture;
            (capture as unknown as { hears: boolean }).hears = false;

            controller.handle("start");
            await sleep(config.silentMicrophoneDuration + 200);
            expect(controller.phase).toEqual({ kind: "listening" });
            expect(controller.chat?.confirmation).toBe(confirmationQuestion);
            controller.handle("cancel");
            controller.answerConfirmation(false);
            await done;
          });

          /** The circle is purple only while this answer is being tried again: dropped, its retry still
           * in flight, it is not (owner, 2026-10-02: purple only for a server error of its own). */
          test("a dropped answer's retry still in flight stops saying it is retrying", async () => {
            const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
            const { controller, done } = await ask([tool], [calling(sameCall), reply("Nothing was added.")], (controller) => {
              controller.transcriptionRetryDelays = [1];
              controller.transcriptionRetryNoticeDelay = 10_000;
            });
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);
            transcription.enqueue(502, { error: "transcription_failed" });
            transcription.enqueue(200, { text: "Yes." });
            const retry = deferred<void>();
            transcription.gate = async () => {
              if (transcription.requests.length === 3) await retry.promise;
            };
            controller.handle("start");
            await sleep(config.minimumHoldDuration + 50);
            controller.handle("finish");
            expect(await eventually(() => transcription.requests.length === 3 && controller.isRetrying)).toBe(true);

            controller.handle("cancel");
            expect(controller.isRetrying).toBe(false);
            retry.resolve();
            controller.answerConfirmation(false);
            await done;
            expect(controller.isRetrying).toBe(false);
          });

          test("a dropped answer is not tried again", async () => {
            const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
            const { controller, done } = await ask([tool], [calling(sameCall), reply("Nothing was added.")], (controller) => {
              controller.transcriptionRetryDelays = [300];
              controller.transcriptionRetryNoticeDelay = 0;
            });
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);
            transcription.enqueue(502, { error: "transcription_failed" });
            transcription.enqueue(200, { text: "Yes." });
            controller.handle("start");
            await sleep(config.minimumHoldDuration + 50);
            controller.handle("finish");
            expect(await eventually(() => controller.phase.kind === "retrying")).toBe(true);
            controller.handle("cancel");
            await sleep(500);

            expect(transcription.requests).toHaveLength(2);
            expect(controller.chat?.confirmation).toBe(confirmationQuestion);
            controller.answerConfirmation(false);
            await done;
            expect(tool.runs).toEqual([]);
          });

          /** An answer dropped with a click while its retry's request is still out (a token refresh, or a
           * reply already on its way, does not stop for it): the retry note's time comes before that
           * request settles, and the note never comes up over the chat window's question. */
          test("a dropped answer's retry note never comes up", async () => {
            const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
            const { controller, done } = await ask([tool], [calling(sameCall), reply("Nothing was added.")], (controller) => {
              controller.transcriptionRetryDelays = [1];
              controller.transcriptionRetryNoticeDelay = 100;
            });
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);
            transcription.enqueue(502, { error: "transcription_failed" });
            transcription.enqueue(200, { text: "Yes." });
            const held = deferred<void>();
            transcription.gate = async () => {
              if (transcription.requests.length === 3) await held.promise;
            };
            const phases: Phase[] = [];
            controller.onPhaseChange = (phase) => phases.push(phase);

            controller.handle("start");
            await sleep(config.minimumHoldDuration + 50);
            controller.handle("finish");
            expect(await eventually(() => transcription.requests.length === 3)).toBe(true);
            controller.answerConfirmation(false);
            await sleep(250);
            transcription.gate = undefined;
            held.resolve();
            await done;

            expect(phases.map((phase) => phase.kind)).not.toContain("retrying");
            expect(tool.runs).toEqual([]);
          });

          /** Words that arrive after their answer was dropped answer nothing: not the question they
           * were spoken to, which the user answered with a click, nor the next one. */
          test("an answer that arrives after it was dropped answers nothing", async () => {
            const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
            const { controller, done } = await ask([tool], [calling(sameCall), calling(sameCall), reply("Nothing was added.")]);
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);
            let release: () => void = () => {};
            transcription.gate = (request) => (request.signal ? new Promise((resolve) => (release = resolve)) : Promise.resolve());

            await sayAloud(controller, "Yes, do it.");
            expect(await eventually(() => transcription.requests.length === 2)).toBe(true);
            controller.answerConfirmation(false);
            // The model asks again; the dropped words arrive while it does.
            expect(await eventually(() => completions.requests.length === 2 && controller.chat?.confirmation === confirmationQuestion)).toBe(true);
            transcription.gate = undefined;
            release();
            await sleep(100);

            expect(controller.chat?.confirmation).toBe(confirmationQuestion);
            expect(told(1)).toEqual([config.connectorToolDeclined]);
            controller.answerConfirmation(false);
            await done;
            expect(tool.runs).toEqual([]);
            expect(told(2)).toEqual([config.connectorToolDeclined]);
          });

          /** The paste history (a triple tap) while the answer is spoken drops the answer, not the
           * request: the question asks on. */
          test("the paste history while the answer is spoken leaves the question asking", async () => {
            const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
            const { controller, done } = await ask([tool], [calling(sameCall), reply(answer)]);
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);

            controller.handle("start");
            controller.handle("showHistory");

            expect(controller.phase).toEqual(running(null));
            expect(controller.chat?.confirmation).toBe(confirmationQuestion);
            expect(controller.chat?.confirmationExpiresAt).not.toBeNull();
            controller.answerConfirmation(true);
            await done;
            expect(tool.runs).toHaveLength(1);
          });

          /** A second press while the answer is spoken starts nothing more: one recording, one answer. */
          test("a second press while the answer is spoken starts nothing more", async () => {
            const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
            const { controller, done } = await ask([tool], [calling(sameCall), calling(confirming), reply(answer)]);
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);
            const capture = (controller as unknown as { deps: { capture: CountingCapture } }).deps.capture;
            const starts = capture.starts;

            controller.handle("start");
            controller.handle("start");
            expect(capture.starts).toBe(starts + 1);
            await sayAloud(controller, "Yes.");
            await done;
            expect(tool.runs).toHaveLength(1);
            expect(controller.phase).toEqual(idle);
          });

          /** The microphone failing to start, or recording nothing, leaves the question asking with
           * its whole time again; one that stops by itself sends what it heard. */
          test.each(["failed to start", "recorded nothing"] as const)("an answer whose microphone %s leaves the question asking", async (how) => {
            const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
            const { controller, done } = await ask([tool], [calling(sameCall), reply(answer)], (controller) => {
              controller.confirmationTimeout = 5_000;
            });
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);
            const capture = (controller as unknown as { deps: { capture: CountingCapture } }).deps.capture;

            if (how === "failed to start") {
              controller.handle("start");
              capture.fail();
            } else {
              Object.assign(capture, { hears: false });
              controller.handle("start");
              await sleep(config.minimumHoldDuration + 50);
              controller.handle("finish");
              expect(await eventually(() => controller.phase.kind === "running")).toBe(true);
            }

            expect(controller.phase).toEqual(running(null));
            expect(controller.chat?.confirmation).toBe(confirmationQuestion);
            expect((controller.chat?.confirmationExpiresAt ?? 0) - Date.now()).toBeGreaterThan(4_000);
            expect(transcription.requests).toHaveLength(1);
            controller.answerConfirmation(true);
            await done;
            expect(tool.runs).toHaveLength(1);
          });

          test("an answer whose microphone stops by itself sends what it heard", async () => {
            const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
            const { controller, done } = await ask([tool], [calling(sameCall), calling(confirming), reply(answer)]);
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);
            const capture = (controller as unknown as { deps: { capture: CountingCapture } }).deps.capture;

            transcription.enqueue(200, { text: "Yes." });
            controller.handle("start");
            await sleep(config.minimumHoldDuration + 50);
            capture.lose();
            await done;
            expect(transcription.requests).toHaveLength(2);
            expect(tool.runs).toHaveLength(1);
          });

          /** The microphone is released before the answer is sent, not once the upload is done. */
          test("the microphone is released while the answer is transcribed", async () => {
            const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
            const { controller, done } = await ask([tool], [calling(sameCall), calling(confirming), reply(answer)]);
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);
            const capture = (controller as unknown as { deps: { capture: CountingCapture } }).deps.capture;
            let release: () => void = () => {};
            transcription.gate = (request) => (request.signal ? new Promise((resolve) => (release = resolve)) : Promise.resolve());

            await sayAloud(controller, "Yes.");
            expect(await eventually(() => transcription.requests.length === 2)).toBe(true);
            expect(capture.events.at(-1)).toBe("stop");

            transcription.gate = undefined;
            release();
            await done;
            expect(tool.runs).toHaveLength(1);
          });

          /** One that stops while the key is still held is sent once: the release that follows sends
           * nothing more. */
          test("an answer whose microphone stops while the key is held is sent once", async () => {
            const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
            const { controller, done } = await ask([tool], [calling(sameCall), calling(confirming), reply(answer)]);
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);
            const capture = (controller as unknown as { deps: { capture: CountingCapture } }).deps.capture;
            let release: () => void = () => {};
            transcription.gate = (request) => (request.signal ? new Promise((resolve) => (release = resolve)) : Promise.resolve());

            transcription.enqueue(200, { text: "Yes." });
            controller.handle("start");
            await sleep(config.minimumHoldDuration + 50);
            capture.lose();
            expect(await eventually(() => transcription.requests.length === 2)).toBe(true);
            controller.handle("finish");
            await sleep(config.releaseTailDuration + 100);

            expect(transcription.requests).toHaveLength(2);
            transcription.gate = undefined;
            release();
            await done;
            expect(transcription.requests).toHaveLength(2);
            expect(tool.runs).toHaveLength(1);
          });

          /** A hands-free answer, which no key release ends, stops at `maxUnchunkedDuration`, as one request: the
           * microphone is released and what it heard is sent. */
          test("a hands-free answer stops at the length cap and is sent", async () => {
            const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
            const { controller, done } = await ask([tool], [calling(sameCall), calling(confirming), reply(answer)]);
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);
            const capture = (controller as unknown as { deps: { capture: CountingCapture } }).deps.capture;
            const stops = capture.stops;

            transcription.enqueue(200, { text: "Yes." });
            // The cap's two minutes run at once. (Fake timers can't stand in: the request's own wait,
            // `eventually` in `carryOut`, polls throughout, so two fake minutes either run out its
            // deadline or step through every poll.)
            const delays: (number | undefined)[] = [];
            const realSetTimeout = globalThis.setTimeout;
            const timers = vi.spyOn(globalThis, "setTimeout").mockImplementation(((action: () => void, delay?: number) => {
              delays.push(delay);
              return realSetTimeout(action, delay === config.maxUnchunkedDuration ? 0 : delay);
            }) as unknown as typeof setTimeout);
            try {
              controller.handle("startHandsFree");
              controller.handle("listenHandsFree");
              // More than the cap reaches the microphone before the cap's timer fires.
              capture.feed(tone(config.maxUnchunkedDuration / 1000 + 5));
            } finally {
              timers.mockRestore();
            }
            expect(delays).toContain(config.maxUnchunkedDuration);
            expect(controller.phase).toEqual({ kind: "listening" });

            expect(await eventually(() => controller.phase.kind !== "listening")).toBe(true);
            await done;
            expect(capture.stops).toBeGreaterThan(stops);
            expect(transcription.requests).toHaveLength(2);
            // One request within what the speech model transcribes at once: the answer is not chunked.
            const uploaded = decodeFLAC(new Uint8Array(Buffer.from(String(transcription.body(1).audio), "base64")));
            expect(uploaded.totalSamples).toBeLessThanOrEqual((config.maxUnchunkedDuration / 1000) * config.recordingSampleRate);
            expect(uploaded.totalSamples).toBeGreaterThan(((config.maxUnchunkedDuration / 1000) - 1) * config.recordingSampleRate);
            expect(tool.runs).toHaveLength(1);
          });

          /** The chat window stays open while the answer is spoken, however long the user takes. */
          test("the chat window stays open while the answer is spoken", async () => {
            const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
            const { controller, done } = await ask([tool], [calling(sameCall), reply(answer)]);
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);
            const touched = controller.chat?.touched;

            controller.handle("start");
            expect(touched).toBe(false);
            expect(controller.chat?.touched).toBe(true);
            controller.handle("cancel");
            controller.answerConfirmation(false);
            await done;
          });

          /** Closing the chat window while the answer is spoken drops the request, as while it asks. */
          test("closing the chat window while the answer is spoken drops the request", async () => {
            const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
            const { controller, done } = await ask([tool], [calling(sameCall)]);
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);

            transcription.enqueue(200, { text: "Yes." });
            controller.handle("start");
            await sleep(config.minimumHoldDuration + 50);
            controller.closeChat();
            controller.handle("finish");
            await done;
            await sleep(config.releaseTailDuration + 100);

            expect(tool.runs).toEqual([]);
            expect(controller.chat).toBeNull();
            expect(controller.phase).toEqual(idle);
            expect(transcription.requests).toHaveLength(1);
            expect(completions.requests).toHaveLength(1);
          });
        });

        /** Closing the chat window while it asks drops the request: the tool doesn't run, the round's
         * later calls don't either, and the model is asked nothing more. Nothing is left waiting: a
         * late confirmation runs nothing, and the next request goes as usual. */
        test("closing the chat window while it asks drops the request", async () => {
          const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
          const { controller, done, chatChanges } = await ask([tool], [calling(["example_create", "{}"], ["example_create", "{}"])]);
          expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);

          controller.closeChat();
          await done;
          controller.answerConfirmation(true);
          await sleep(100);

          expect(tool.runs).toEqual([]);
          expect(tool.asked).toBe(1);
          expect(completions.requests).toHaveLength(1);
          expect(controller.chat).toBeNull();
          expect(controller.phase).toEqual(idle);
          expect(chatChanges).toEqual([true, false]);

          completions.requests.length = 0;
          completions.gate = undefined;
          transcription.enqueue(200, { text: "what day is it" });
          completions.enqueue(200, reply("Friday."));
          await holdAndRelease(controller, "agent");
          expect(await eventually(() => controller.chat?.turns.length === 1)).toBe(true);
          expect(controller.chat?.turns.map((turn) => turn.reply)).toEqual(["Friday."]);
        });

        /** Canceled, or ended with the account, while a tool runs or asks, a first request leaves no
         * chat window: the one it opened, still empty, closes with it. The next hold dictates. */
        test.each([
          ["canceled", "asks"],
          ["canceled", "runs"],
          ["signed out", "asks"],
          ["signed out", "runs"],
        ])("%s while a tool %s, no chat window is left", async (how, when) => {
          const account = signedIn(auth);
          const tool = new FakeLoopTool();
          if (when === "asks") tool.question = confirmationQuestion;
          const started = deferred<void>();
          const finish = deferred<void>();
          tool.during = async () => {
            started.resolve();
            await finish.promise;
          };
          const { controller, done, chatChanges } = await ask([tool], [calling(["example_create", "{}"]), reply("Never shown.")], () => {}, { account });
          if (when === "asks") {
            expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);
            expect(controller.chat?.turns).toEqual([]);
          } else {
            await started.promise;
            expect(controller.chat?.activity).toBe(tool.progressLabel);
          }

          if (how === "canceled") controller.handle("cancel");
          else account.signOut();
          finish.resolve();
          await done;
          await sleep(100);

          expect(controller.chat).toBeNull();
          expect(chatChanges).toEqual([true, false]);
          expect(controller.phase).toEqual(idle);
          expect(tool.runs).toHaveLength(when === "asks" ? 0 : 1);
          expect(completions.requests).toHaveLength(1);
          if (how === "signed out") return;
          controller.handle("start");
          expect(controller.mode).toBe("dictation");
          controller.handle("cancel");
        });

        /** Canceled while its tool runs or asks, a follow-up leaves the chat window as it was: no
         * question, no tool running, no request pending; a tool that asked never runs. */
        test.each(["asks", "runs"])("a follow-up canceled while its tool %s leaves the chat as it was", async (when) => {
          const tool = new FakeLoopTool();
          if (when === "asks") tool.question = confirmationQuestion;
          const started = deferred<void>();
          const finish = deferred<void>();
          tool.during = async () => {
            started.resolve();
            await finish.promise;
          };
          const { controller } = await openChat(() => {}, undefined, { connectorTools: [tool] });
          transcription.enqueue(200, { text: toolRequest });
          completions.enqueue(200, calling(["example_create", "{}"]));
          controller.handle("start");
          expect(await eventually(() => controller.phase.kind === "listening")).toBe(true);
          controller.handle("finish");
          if (when === "asks") expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);
          else await started.promise;
          expect(controller.chat?.pendingRequest).toBe(toolRequest);

          controller.handle("cancel");
          controller.answerConfirmation(true);
          finish.resolve();
          await sleep(100);

          expect(controller.chat).toEqual({ ...emptyChat, turns: [{ id: 0, request: question, tool: "answer", reply: answer, questions: [] }], touched: true });
          expect(controller.phase).toEqual(idle);
          expect(tool.runs).toHaveLength(when === "asks" ? 0 : 1);
          expect(completions.requests).toHaveLength(2);
        });

        /** A tool runs with its request's signal, which aborts when the request is canceled or its
         * chat window (a follow-up's) closed, so a tool that started something (a script) ends it; a
         * request that finishes leaves it running on. */
        test.each(["canceled", "closed", "finished"])("a tool's signal when its request is %s", async (how) => {
          const tool = new FakeLoopTool();
          const started = deferred<void>();
          const finish = deferred<void>();
          tool.during = async () => {
            started.resolve();
            await finish.promise;
          };
          const { controller, done } = await ask([tool], [calling(["example_create", "{}"]), reply(answer)], () => {}, { inChat: how === "closed" });
          await started.promise;
          expect(tool.signals).toHaveLength(1);
          expect(tool.signals[0]?.aborted).toBe(false);

          if (how === "canceled") controller.handle("cancel");
          if (how === "closed") controller.closeChat();
          finish.resolve();
          await done;

          expect(tool.signals[0]?.aborted).toBe(how !== "finished");
        });

        /** A tool still running for a canceled request leaves the next request's tool running, its
         * app's bubble at the front: its end clears nothing of a newer request's. */
        test("a canceled request's tool leaves the next one's running", async () => {
          const first = new FakeLoopTool("example_create", "Adding it to your calendar");
          const second = new FakeLoopTool("example_read", "Checking your calendar");
          const firstStarted = deferred<void>();
          const firstDone = deferred<void>();
          first.during = async () => {
            firstStarted.resolve();
            await firstDone.promise;
          };
          const secondDone = deferred<void>();
          second.during = () => secondDone.promise;
          const { controller, done } = await ask([first, second], [calling(["example_create", "{}"])]);
          await firstStarted.promise;
          controller.handle("cancel");
          await done;
          transcription.enqueue(200, { text: "what is on today" });
          completions.enqueue(200, calling(["example_read", "{}"]));
          completions.enqueue(200, reply("Nothing today."));

          await holdAndRelease(controller, "agent");
          expect(await eventually(() => second.runs.length === 1)).toBe(true);
          expect(controller.runningBubble).toBe("calendar");
          firstDone.resolve();
          await sleep(100);

          expect(controller.runningBubble).toBe("calendar");
          secondDone.resolve();
          expect(await eventually(() => controller.chat?.turns.length === 1)).toBe(true);
          expect(controller.runningBubble).toBeNull();
        });

        /** A tool this app doesn't have, or arguments that aren't a JSON object, run nothing: the model
         * is told why, and answers. */
        test.each([
          ["example_missing", "{}", "Error: there is no tool named example_missing."],
          ["example_create", "[1, 2]", "Error: the arguments were not a JSON object."],
          ["example_create", "null", "Error: the arguments were not a JSON object."],
          ["example_create", "not json", "Error: the arguments were not a JSON object."],
        ])("a call of %s with %s runs nothing", async (name, args, error) => {
          const tool = new FakeLoopTool();
          const { controller, done } = await ask([tool], [calling([name, args]), reply(answer)]);
          await done;

          expect(tool.runs).toEqual([]);
          expect(tool.asked).toBe(0);
          expect(told(1)).toEqual([error]);
          expect(controller.chat?.turns.map((turn) => turn.reply)).toEqual([answer]);
        });

        /** A tool that fails tells the model why, which answers. */
        test.each([new Error("Calendar access was denied."), "Calendar access was denied."])("a failing tool is reported to the model (%o)", async (failure) => {
          const tool = Object.assign(new FakeLoopTool(), { failure });
          const { controller, done } = await ask([tool], [calling(["example_create", "{}"]), reply("I couldn't reach your calendar.")]);
          await done;

          expect(tool.runs).toHaveLength(1);
          expect(told(1)).toEqual(["Error: Calendar access was denied."]);
          expect(controller.chat?.activity).toBeNull();
          expect(controller.chat?.turns.map((turn) => turn.reply)).toEqual(["I couldn't reach your calendar."]);
        });

        /** The answer and a tool's failure are user content: only the debug log's content entries carry
         * them, never an error, which reaches stderr in every build, nor the debug log's other entries. */
        test.each([false, true])("the answer and a tool's failure are logged only as content (debug build: %s)", async (isDebugBuild) => {
          const file: [LogLevel, string][] = [];
          const errors: string[] = [];
          configureLog({ isDebugBuild, sinks: { file: (level, text) => file.push([level, text]), error: (text) => errors.push(text) } });
          try {
            const tool = Object.assign(new FakeLoopTool(), { failure: new Error("private tool failure") });
            const { controller, done } = await ask([tool], [calling(["example_create", "{}"]), reply("private answer")]);
            await done;

            expect(told(1)).toEqual(["Error: private tool failure"]);
            expect(controller.chat?.turns.map((turn) => turn.reply)).toEqual(["private answer"]);
            expect(errors.join("\n")).toContain("example_create failed");
            expect(errors.join("\n")).not.toContain("private");
            expect(file.filter(([level]) => level !== "CONTENT").map(([, text]) => text).join("\n")).not.toContain("private");
            const content = file.filter(([level]) => level === "CONTENT").map(([, text]) => text).join("\n");
            if (isDebugBuild) expect(content).toContain("private answer");
            else expect(file).toEqual([]);
          } finally {
            configureLog({ isDebugBuild: false, sinks: { error: () => {} } });
          }
        });

        /** The answer failing after a tool ran: the chat window the request opened, still empty,
         * closes, and the pill says what failed. */
        test("a failed answer after a tool leaves no chat window", async () => {
          const tool = new FakeLoopTool();
          const { controller, done, chatChanges } = await ask([tool], [calling(["example_create", "{}"])]);
          completions.enqueue(500, { error: "internal_error" });
          await done;

          expect(tool.runs).toHaveLength(1);
          expect(controller.chat).toBeNull();
          expect(chatChanges).toEqual([true, false]);
          expect(controller.phase).toEqual(failed(new BackendError("failed", 500).message));
        });

        /** A lookup, then Compose ("check my calendar and write when I'm free"): the chat window shows
         * the request and the lookup while it runs, and closes before the text is pasted; Answer's
         * bubble never runs, the loop thinking under none; the tool's app's bubble runs, then
         * Compose's, first when the text is pasted (ADR-DESK-055, owner 2026-10-07). */
        test("a lookup then a write shows in the chat window, which closes before the paste, and no Answer bubble", async () => {
          const tool = new FakeLoopTool();
          let controllerRef: DictationController | undefined;
          const chatAtPaste: (AgentChat | null)[] = [];
          const recentAtPaste: string[][] = [];
          const whileRunning: (string | null | undefined)[] = [];
          tool.during = async () => {
            whileRunning.push(controllerRef?.chat?.activity);
          };
          const { controller, done, chatChanges } = await ask(
            [tool],
            [calling(["example_create", "{}"]), writes("compose", "I'm free at 3.")],
            (controller) => {
              controllerRef = controller;
            },
            {
              paste: async () => {
                chatAtPaste.push(controllerRef?.chat ?? null);
                recentAtPaste.push([...(controllerRef?.recentBubbles ?? [])]);
              },
            },
          );
          const { phases } = await done;

          expect(tool.runs).toHaveLength(1);
          expect(whileRunning).toEqual([tool.progressLabel]);
          expect(chatAtPaste).toEqual([null]);
          expect(chatChanges).toEqual([true, false]);
          expect(phases.filter((phase) => phase.kind === "running")).toEqual([running(null), running("compose")]);
          expect(recentAtPaste).toEqual([["compose", "calendar"]]);
          expect(controller.chat).toBeNull();
        });

        /** Owner, 2026-10-09: "always show what's going on … show user inputs being accepted there".
         * With no tool to run, the chat window still opens as the request is heard, showing it while
         * the agent thinks; then the answer joins it, or a write closes it before the text is
         * pasted. */
        test.each(["answers", "writes"])("the request shows in the chat window as soon as it is heard, and the agent %s", async (then) => {
          let controllerRef: DictationController | undefined;
          const chatAtPaste: (AgentChat | null)[] = [];
          const pending: (string | null)[] = [];
          const { controller, done, chatChanges } = await ask(
            [],
            [then === "answers" ? reply(answer) : writes("compose", "I'm free at 3.")],
            (controller) => {
              controllerRef = controller;
              controller.observe(() => pending.push(controller.chat?.pendingRequest ?? null));
            },
            { paste: async () => void chatAtPaste.push(controllerRef?.chat ?? null) },
          );
          const { pastes } = await done;

          expect(pending).toContain(toolRequest);
          if (then === "answers") {
            expect(controller.chat?.turns).toEqual([{ id: 0, request: toolRequest, tool: "answer", reply: answer, questions: [] }]);
            expect(controller.chat?.pendingRequest).toBeNull();
            expect(chatChanges).toEqual([true]);
            expect(pastes).toEqual([]);
          } else {
            expect(chatAtPaste).toEqual([null]);
            expect(controller.chat).toBeNull();
            expect(chatChanges).toEqual([true, false]);
          }
        });

        /** A tool's question opens the chat window, and the write that follows closes it before the
         * text is pasted: writing ends the conversation, whichever window is open (owner, 2026-10-05). */
        test("a write after a tool's question closes the chat window it opened before pasting", async () => {
          const tool = Object.assign(new FakeLoopTool(), { question: confirmationQuestion });
          let controllerRef: DictationController | undefined;
          const chatAtPaste: (AgentChat | null)[] = [];
          const pasted: string[] = [];
          const { controller, done, chatChanges } = await ask(
            [tool],
            [calling(["example_create", "{}"]), writes("compose", "Added it.")],
            (controller) => {
              controllerRef = controller;
            },
            {
              paste: async (text) => {
                chatAtPaste.push(controllerRef?.chat ?? null);
                pasted.push(text);
              },
            },
          );
          expect(await eventually(() => controller.chat?.confirmation === confirmationQuestion)).toBe(true);

          controller.answerConfirmation(true);
          await done;

          expect(tool.runs).toEqual([{}]);
          expect(pasted).toEqual(["Added it."]);
          expect(chatAtPaste).toEqual([null]);
          expect(chatChanges).toEqual([true, false]);
          expect(controller.chat).toBeNull();
        });

        /** A follow-up's tool runs in the open chat window, under the conversation so far, and the
         * window stays open. */
        test("a follow-up's tool runs in the open chat window", async () => {
          const tool = new FakeLoopTool();
          let controllerRef: DictationController | undefined;
          const whileRunning: (AgentChat | null)[] = [];
          tool.during = async () => {
            whileRunning.push(controllerRef?.chat ?? null);
          };
          const { controller, chatChanges } = await openChat(
            (controller) => {
              controllerRef = controller;
            },
            undefined,
            { connectorTools: [tool] },
          );
          transcription.enqueue(200, { text: toolRequest });
          completions.enqueue(200, calling(["example_create", "{}"]));
          completions.enqueue(200, reply("Added it."));

          await followUp(controller);

          expect(whileRunning).toEqual([
            { ...emptyChat, turns: [{ id: 0, request: question, tool: "answer", reply: answer, questions: [] }], pendingRequest: toolRequest, touched: true, activity: "Adding it to your calendar" },
          ]);
          expect(controller.chat?.turns.map((turn) => turn.reply)).toEqual([answer, "Added it."]);
          expect(controller.chat?.closesAt).toBeNull();
          expect(chatChanges).toEqual([true]);
          expect(completions.body(2).available_tools).toEqual(["date_to_day", "time_delta", "confirmation_answer", "example_create", "memory_search", "memory_read", "kb_add", "kb_del", "compose"]);
        });

        /** A chat window touched and then closed leaves the next one untouched: it times out. */
        test("the next chat window times out after a touched one closes", async () => {
          const { controller } = await openChat((controller) => {
            controller.chatTimeout = 100;
          });
          controller.keepChatOpen();
          controller.closeChat();
          queue(question, "answer", answer);

          await holdAndRelease(controller, "agent");
          expect(await eventually(() => controller.chat !== null)).toBe(true);

          expect(controller.chat?.closesAt).not.toBeNull();
          expect(await eventually(() => controller.chat === null)).toBe(true);
        });
      });
    });
  });

  describe("tips and hands-free dictation", () => {
    /** The Space and history tip shows as the pill listens; Space puts it away for that hold, and the
     * tip shows again at the next, every hold, until its "Don't show again" is clicked: opening the
     * history ends it no more (owner, 2026-12-17). */
    test("the Space and history tip shows every hold until its Don't show again is clicked", async () => {
      const { controller } = makeController({ capture: new CountingCapture(true) });
      controller.tipDisplayDuration = () => 60_000;

      controller.handle("start");
      expect(await eventually(() => controller.tip === "agentAndHistory")).toBe(true);
      expect(controller.phase).toEqual(listening);
      controller.handle("toggleMode");
      expect(controller.tip).toBeNull();
      controller.handle("cancel");

      controller.handle("start");
      controller.handle("finish");
      controller.handle("startHandsFree");
      controller.handle("listenHandsFree");
      controller.handle("showHistory");
      expect(new TipBook(tipStore).isEligible("agentAndHistory")).toBe(true);

      for (let hold = 0; hold < 3; hold += 1) {
        controller.handle("start");
        expect(await eventually(() => controller.tip === "agentAndHistory")).toBe(true);
        controller.handle("cancel");
      }

      controller.handle("start");
      expect(await eventually(() => controller.tip === "agentAndHistory")).toBe(true);
      controller.dismissTip("agentAndHistory");
      expect(controller.tip).toBeNull();
      expect(controller.phase).toEqual(listening);
      controller.handle("cancel");
      expect(new TipBook(tipStore).isEligible("agentAndHistory")).toBe(false);
      controller.handle("start");
      expect(await eventually(() => controller.phase.kind === "listening" && controller.isHearing)).toBe(true);
      expect(await throughout(300, () => controller.tip === null)).toBe(true);
      controller.handle("cancel");
    });

    /** A tip's "Don't show again" clicked while another tip shows ends that tip alone: the one showing
     * stays its time, and the dismissed one never comes. */
    test("dismissing a tip that isn't showing leaves the one that is", async () => {
      tipStore = new MemoryStore();
      const { controller } = makeController({ capture: new CountingCapture(true) });
      const whatsNewDuration = 300;
      controller.tipDisplayDuration = (tip) => (tip === "agentKnowledgeBase" ? whatsNewDuration : 60_000);

      controller.handle("start");
      expect(await eventually(() => controller.tip === "agentKnowledgeBase")).toBe(true);
      controller.dismissTip("agentAndHistory");
      expect(controller.tip).toBe("agentKnowledgeBase");
      expect(await eventually(() => controller.tip === null)).toBe(true);
      expect(await throughout(300, () => controller.tip === null)).toBe(true);
      controller.handle("cancel");
      expect(new TipBook(tipStore).isEligible("agentKnowledgeBase")).toBe(true);
    });

    /** What's new (now memory, ADR-DESK-061; the tip of ADR-DESK-049) is a tip, first in line (owner,
     * 2026-10-03), at every hold until its "Don't show again" is clicked (owner, 2026-12-17); clicked,
     * the hold's next tip takes its place at once. */
    test("the what's-new tip shows first at every hold until dismissed, then the hold's tips", async () => {
      tipStore = new MemoryStore();
      const { controller } = makeController({ capture: new CountingCapture(true) });
      const whatsNewDuration = 300;
      controller.tipDisplayDuration = (tip) => (tip === "agentKnowledgeBase" ? whatsNewDuration : 60_000);

      // The next tip takes its place in the same change, timed out or dismissed: no change in between
      // tells the overlay there is no tip (it would stop taking clicks under the pointer).
      const told: (string | null)[] = [];
      controller.observe(() => {
        if (told.at(-1) !== controller.tip) told.push(controller.tip);
      });
      controller.handle("start");
      expect(await eventually(() => controller.tip !== null)).toBe(true);
      expect(controller.tip).toBe("agentKnowledgeBase");
      expect(await eventually(() => controller.tip === "agentAndHistory")).toBe(true);
      expect(told).toEqual([null, "agentKnowledgeBase", "agentAndHistory"]);
      controller.handle("cancel");
      expect(new TipBook(tipStore).isEligible("agentKnowledgeBase")).toBe(true);

      controller.handle("start");
      expect(await eventually(() => controller.tip !== null)).toBe(true);
      expect(controller.tip).toBe("agentKnowledgeBase");
      told.length = 0;
      controller.dismissTip("agentKnowledgeBase");
      expect(controller.tip).toBe("agentAndHistory");
      expect(told).toEqual(["agentAndHistory"]);
      controller.handle("cancel");
      expect(new TipBook(tipStore).isEligible("agentKnowledgeBase")).toBe(false);

      controller.handle("start");
      expect(await eventually(() => controller.tip !== null)).toBe(true);
      expect(controller.tip).toBe("agentAndHistory");
      controller.handle("cancel");
    });

    /** A user who saw the memory tip of 0.4.0 to 0.5.2 is told what's new now: the knowledge base and
     * writing style go with agent mode, which its consent page did not say (ADR-DESK-063). */
    test("a user told of memory before is shown the what's-new tip, every hold", async () => {
      tipStore = new MemoryStore({ "tip.agentMemory.displays": 1, "tip.agentMemory.learned": true });
      const { controller } = makeController({ capture: new CountingCapture(true) });
      controller.tipDisplayDuration = () => 60_000;

      controller.handle("start");
      expect(await eventually(() => controller.tip !== null)).toBe(true);
      const shown = controller.tip;
      expect(shown === null ? null : tipDetails[shown]).toBe(config.agentKnowledgeBaseTip);
      controller.handle("cancel");
      controller.handle("start");
      expect(await eventually(() => controller.tip !== null)).toBe(true);
      expect(controller.tip).toBe(shown);
      controller.handle("cancel");
    });

    /** Hands-free, it goes before the hands-free tip; up already as the second press ends as a tap,
     * it stays its time rather than flashing by, as it never shows again. */
    test.each([false, true])("hands-free, the what's-new tip shows before the hands-free tip (up as the tap ended: %s)", async (upAsTheTapEnded) => {
      tipStore = new MemoryStore();
      const { controller } = makeController({ capture: new CountingCapture(true) });
      const whatsNewDuration = 300;
      controller.tipDisplayDuration = (tip) => (tip === "agentKnowledgeBase" ? whatsNewDuration : tipDetails[tip].displayDuration);

      controller.handle("startHandsFree");
      if (upAsTheTapEnded) expect(await eventually(() => controller.tip === "agentKnowledgeBase")).toBe(true);
      controller.handle("listenHandsFree");
      expect(await eventually(() => controller.tip !== null)).toBe(true);
      expect(controller.tip).toBe("agentKnowledgeBase");
      expect(await eventually(() => controller.tip === "handsFree")).toBe(true);
      controller.handle("cancel");
    });

    /** The waveform takes its recording colour once a voice stands `waveformVoiceAboveNoiseDecibels` above the room's
     * noise as it stood before it, and stays so for the dictation; each dictation starts blue
     * (owner, 2026-10-02). A reading just under that is not a voice. */
    test("a voice above the room's noise gives the waveform its recording colour", async () => {
      const capture = new CountingCapture();
      const { controller } = makeController({ capture });
      const noise = 0.01;
      const louder = (decibels: number) => noise * 10 ** (decibels / 20);
      const listenTo = async (amplitude: number) => {
        const starts = capture.starts;
        controller.handle("start");
        expect(await eventually(() => capture.starts === starts + 1)).toBe(true);
        for (let reading = 0; reading < 10; reading += 1) capture.hearWindow(noise);
        expect(controller.isHearing).toBe(true);
        expect(controller.hasVoice).toBe(false);
        capture.hearWindow(amplitude);
      };

      await listenTo(louder(config.waveformVoiceAboveNoiseDecibels - 0.2));
      expect(controller.hasVoice).toBe(false);
      controller.handle("cancel");

      await listenTo(louder(config.waveformVoiceAboveNoiseDecibels + 0.2));
      expect(controller.hasVoice).toBe(true);
      capture.hearWindow(noise);
      expect(controller.hasVoice).toBe(true);
      controller.handle("cancel");

      await listenTo(noise);
      expect(controller.hasVoice).toBe(false);
      controller.handle("cancel");
    });

    /** The waveform follows the voice only (owner, 2026-10-22): still on the room's noise, up on a
     * voice, still again on the room, and at rest once the dictation is cancelled. */
    test("the waveform moves with a voice, not the room's noise", async () => {
      const capture = new CountingCapture();
      const { controller } = makeController({ capture });
      const noise = 0.01;
      controller.handle("start");
      expect(await eventually(() => capture.starts === 1)).toBe(true);
      const room: number[] = [];
      for (let reading = 0; reading < 10; reading += 1) {
        capture.hearWindow(noise);
        room.push(controller.level);
      }
      expect(room.every((level) => level === 0)).toBe(true);
      capture.hearWindow(noise * 10);
      expect(controller.level).toBeGreaterThan(0.5);
      capture.hearWindow(noise);
      expect(controller.level).toBe(0);
      capture.hearWindow(noise * 10);
      controller.handle("cancel");
      expect(controller.level).toBe(0);
    });

    /** The microphone starts about half a second after the key, so a voice often comes with its first
     * audio: the next dictation hears it as the warm-up ends, against the room the last one left,
     * and that room alone stays no voice (owner, 2026-10-09: "the waveform turns blue often quite
     * late"). */
    test("a voice from a dictation's first audio takes the recording colour at once", async () => {
      const capture = new CountingCapture();
      const { controller } = makeController({ capture });
      const noise = 0.01;
      const listen = async () => {
        const starts = capture.starts;
        controller.handle("start");
        expect(await eventually(() => capture.starts === starts + 1)).toBe(true);
      };

      await listen();
      for (let reading = 0; reading < 20; reading += 1) capture.hearWindow(noise);
      controller.handle("cancel");

      await listen();
      for (let reading = 0; reading <= config.waveformVoiceWarmupReadings; reading += 1) capture.hearWindow(noise * 10);
      expect(controller.hasVoice).toBe(true);
      controller.handle("cancel");

      await listen();
      for (let reading = 0; reading < 20; reading += 1) capture.hearWindow(noise);
      expect(controller.hasVoice).toBe(false);
      controller.handle("cancel");
    });

    /** A quiet voice under a room's louder mains hum (the full band barely louder) is heard, and the
     * hum alone is not: the voice is told in its band (`VoiceBand`). */
    test("a voice under a room's louder hum takes the recording colour, and the hum alone does not", async () => {
      const capture = new CountingCapture();
      const { controller } = makeController({ capture });
      // One continuous stream (a restarted sine would click, and a click is in the voice band).
      let frame = 0;
      const sound = (hum: number, voice: number) => {
        const samples = new Float32Array(config.audioChunkFrames * 10);
        for (let index = 0; index < samples.length; index += 1, frame += 1) samples[index] = hum * Math.sin((2 * Math.PI * 50 * frame) / config.recordingSampleRate) + voice * Math.sin((2 * Math.PI * 1_000 * frame) / config.recordingSampleRate);
        return samples;
      };
      controller.handle("start");
      expect(await eventually(() => capture.starts === 1)).toBe(true);
      capture.feed(sound(0.02, 0));
      capture.feed(sound(0.02, 0));
      expect(controller.isHearing).toBe(true);
      expect(controller.hasVoice).toBe(false);
      capture.feed(sound(0.02, 0.003));
      expect(controller.hasVoice).toBe(true);
      controller.handle("cancel");
    });

    /** With no name set, switching to agent mode shows the tip inviting one, until it switches back;
     * with a name, it never shows. It is never used up: every switch shows it again. */
    test("the name tip shows in agent mode while no name is set", async () => {
      const { controller } = makeController({ capture: new CountingCapture(true) });
      controller.tipDisplayDuration = () => 60_000;
      new TipBook(tipStore).dismiss("agentAndHistory");

      prefs.value = { ...prefs.value, userName: "" };
      for (let hold = 0; hold < 12; hold += 1) {
        controller.handle("start");
        expect(await eventually(() => controller.phase.kind === "listening" && controller.isHearing)).toBe(true);
        expect(controller.tip).toBeNull();
        controller.handle("toggleMode");
        expect(await eventually(() => controller.tip === "setName")).toBe(true);
        controller.handle("toggleMode");
        expect(controller.tip).toBeNull();
        controller.handle("cancel");
      }

      prefs.value = { ...prefs.value, userName: "Alex Example" };
      controller.handle("start");
      expect(await eventually(() => controller.phase.kind === "listening" && controller.isHearing)).toBe(true);
      controller.handle("toggleMode");
      expect(await throughout(300, () => controller.tip === null)).toBe(true);
      controller.handle("cancel");
    });

    /** Switched to agent mode before the pill listens, the name tip waits for it, as the other tips do;
     * switched back first, it never shows. */
    test("the name tip waits for the pill to listen, and goes with a switch back", async () => {
      const { controller } = makeController({ capture: new CountingCapture(true) });
      controller.tipDisplayDuration = () => 60_000;
      new TipBook(tipStore).dismiss("agentAndHistory");
      prefs.value = { ...prefs.value, userName: "" };

      controller.handle("start");
      controller.handle("toggleMode");
      expect(controller.tip).toBeNull();
      expect(await eventually(() => controller.tip === "setName")).toBe(true);
      controller.handle("cancel");

      controller.handle("start");
      controller.handle("toggleMode");
      controller.handle("toggleMode");
      expect(await eventually(() => controller.phase.kind === "listening" && controller.isHearing)).toBe(true);
      expect(await throughout(300, () => controller.tip === null)).toBe(true);
      controller.handle("cancel");
    });

    /** A name tip dismissed takes no other tip's place: switched to agent mode with no name, the hold
     * shows the Bluetooth tip it would have shown. */
    test("a dismissed name tip leaves the hold's Bluetooth tip in place", async () => {
      input.bluetooth = true;
      const { controller } = makeController({ capture: new CountingCapture(true) });
      controller.tipDisplayDuration = () => 60_000;
      new TipBook(tipStore).dismiss("agentAndHistory");
      new TipBook(tipStore).dismiss("setName");
      prefs.value = { ...prefs.value, userName: "" };

      controller.handle("start");
      controller.handle("toggleMode");
      expect(await eventually(() => controller.tip === "bluetoothMic")).toBe(true);
      controller.handle("cancel");
    });

    /** The last tip of a hold going, dismissed or timed out, is told to the observers: the overlay
     * stops taking clicks where it was. */
    test("observers are told when the hold's last tip goes", async () => {
      const { controller } = makeController({ capture: new CountingCapture(true) });
      const told: (string | null)[] = [];
      controller.observe(() => {
        if (told.at(-1) !== controller.tip) told.push(controller.tip);
      });
      controller.tipDisplayDuration = () => 60_000;
      controller.handle("start");
      expect(await eventually(() => controller.tip === "agentAndHistory")).toBe(true);
      controller.dismissTip("agentAndHistory");
      expect(told.at(-1)).toBeNull();
      controller.handle("cancel");

      new TipBook(tipStore).dismiss("agentAndHistory");
      input.bluetooth = true;
      controller.tipDisplayDuration = () => 300;
      controller.handle("start");
      expect(await eventually(() => controller.tip === "bluetoothMic")).toBe(true);
      expect(await eventually(() => told.at(-1) === null)).toBe(true);
      expect(controller.tip).toBeNull();
      controller.handle("cancel");
    });

    /** The name tip goes by the name set at key-down: set or cleared while the hold runs, it changes
     * the tip from the next hold. */
    test("the name tip goes by the name set at key-down", async () => {
      const { controller } = makeController({ capture: new CountingCapture(true) });
      controller.tipDisplayDuration = () => 60_000;
      new TipBook(tipStore).dismiss("agentAndHistory");

      async function switchDuringHold(nameMidHold: string): Promise<void> {
        controller.handle("start");
        expect(await eventually(() => controller.phase.kind === "listening" && controller.isHearing)).toBe(true);
        prefs.value = { ...prefs.value, userName: nameMidHold };
        controller.handle("toggleMode");
      }

      prefs.value = { ...prefs.value, userName: "" };
      await switchDuringHold("Alex Example");
      expect(await eventually(() => controller.tip === "setName")).toBe(true);
      controller.handle("cancel");

      await switchDuringHold("");
      expect(await throughout(300, () => controller.tip === null)).toBe(true);
      controller.handle("cancel");

      await switchDuringHold("");
      expect(await eventually(() => controller.tip === "setName")).toBe(true);
      controller.handle("cancel");
    });

    /** Hands-free, the name tip takes the hands-free tip's place for its display duration, and the
     * hands-free tip returns after it, or as soon as the dictation switches back. */
    test("hands-free, the name tip shows in turn with the hands-free tip", async () => {
      const { controller } = makeController({ capture: new CountingCapture(true) });
      const nameTipDuration = 300;
      controller.tipDisplayDuration = (tip) => (tip === "setName" ? nameTipDuration : tipDetails[tip].displayDuration);
      prefs.value = { ...prefs.value, userName: "" };

      controller.handle("startHandsFree");
      controller.handle("listenHandsFree");
      expect(await eventually(() => controller.tip === "handsFree")).toBe(true);
      controller.handle("toggleMode");
      expect(controller.tip).toBe("setName");
      expect(await eventually(() => controller.tip === "handsFree")).toBe(true);
      expect(await throughout(nameTipDuration * 2, () => controller.tip === "handsFree")).toBe(true);

      controller.handle("toggleMode");
      expect(controller.tip).toBe("handsFree");
      controller.handle("toggleMode");
      expect(controller.tip).toBe("setName");
      controller.handle("toggleMode");
      expect(controller.tip).toBe("handsFree");
      controller.handle("cancel");
      expect(controller.tip).toBeNull();
    });

    /** A tip with a display duration keeps its turn: the name tip follows it, and it shows once in
     * the hold. No count of its showings is kept. */
    test("the name tip waits for a timed tip showing", async () => {
      const { controller } = makeController({ capture: new CountingCapture(true) });
      new TipBook(tipStore).dismiss("agentAndHistory");
      controller.doubleTapTipHoldDuration = 100;
      const doubleTapTipDuration = 400;
      controller.tipDisplayDuration = (tip) => (tip === "doubleTap" ? doubleTapTipDuration : 60_000);
      prefs.value = { ...prefs.value, userName: "" };

      controller.handle("start");
      expect(await eventually(() => controller.tip === "doubleTap")).toBe(true);
      controller.handle("toggleMode");
      expect(await throughout(doubleTapTipDuration / 2, () => controller.tip === "doubleTap")).toBe(true);
      expect(await eventually(() => controller.tip === "setName")).toBe(true);
      expect(await throughout(doubleTapTipDuration * 2, () => controller.tip === "setName")).toBe(true);
      expect(tipStore.get("tip.doubleTap.displays")).toBeUndefined();
      controller.handle("cancel");
    });

    /** On a Bluetooth input (as the microphone said when it prepared), the Bluetooth tip shows as a
     * hold listens, only when no other hold tip may show (ADR-DESK-032), at every hold and every
     * launch, until its "Don't show again" is clicked (owner, 2026-12-17). Never on another input. */
    test("the Bluetooth tip shows on a Bluetooth input when no other tip may, every hold until dismissed", async () => {
      input.bluetooth = true;
      const first = makeController({ capture: new CountingCapture(true) }).controller;
      first.tipDisplayDuration = () => 60_000;
      first.handle("start");
      expect(await eventually(() => first.tip !== null)).toBe(true);
      expect(first.tip).toBe("agentAndHistory");
      first.handle("cancel");

      new TipBook(tipStore).dismiss("agentAndHistory");
      for (let hold = 0; hold < 4; hold += 1) {
        first.handle("start");
        expect(await eventually(() => first.tip !== null)).toBe(true);
        expect(first.tip).toBe("bluetoothMic");
        first.handle("cancel");
      }
      expect(tipDetails.bluetoothMic.lines).toEqual(["Bluetooth mic: slower to start.", "Built-in mic in Settings > Dictation"]);

      // A later launch shows it again, until it is dismissed; then no launch does.
      const second = makeController({ capture: new CountingCapture(true) }).controller;
      second.tipDisplayDuration = () => 60_000;
      second.handle("start");
      expect(await eventually(() => second.tip === "bluetoothMic")).toBe(true);
      second.dismissTip("bluetoothMic");
      expect(second.tip).toBeNull();
      second.handle("cancel");
      for (const controller of [second, makeController({ capture: new CountingCapture(true) }).controller]) {
        controller.tipDisplayDuration = () => 60_000;
        controller.handle("start");
        expect(await eventually(() => controller.phase.kind === "listening" && controller.isHearing)).toBe(true);
        expect(await throughout(300, () => controller.tip === null)).toBe(true);
        controller.handle("cancel");
      }

      tipStore = new MemoryStore();
      new TipBook(tipStore).dismiss("agentKnowledgeBase");
      new TipBook(tipStore).dismiss("agentAndHistory");
      input.bluetooth = false;
      const other = makeController({ capture: new CountingCapture(true) }).controller;
      other.tipDisplayDuration = () => 60_000;
      other.handle("start");
      expect(await eventually(() => other.phase.kind === "listening" && other.isHearing)).toBe(true);
      expect(await throughout(300, () => other.tip === null)).toBe(true);
      other.handle("cancel");
    });

    /** On a Bluetooth input, a hold tip that may still show keeps the hold to itself: once it is
     * over, the Bluetooth tip does not follow it in that hold, and has not shown. */
    test.each(["agentAndHistory", "agentKnowledgeBase"] as const)("the Bluetooth tip does not follow the %s tip", async (other) => {
      tipStore = new MemoryStore();
      new TipBook(tipStore).dismiss(other === "agentAndHistory" ? "agentKnowledgeBase" : "agentAndHistory");
      input.bluetooth = true;
      const { controller } = makeController({ capture: new CountingCapture(true) });
      controller.tipDisplayDuration = () => 150;

      const seen = new Set<string | null>();
      controller.observe(() => seen.add(controller.tip));

      controller.handle("start");
      expect(await eventually(() => controller.tip === other)).toBe(true);
      expect(await eventually(() => controller.tip === null)).toBe(true);
      expect(await throughout(300, () => controller.tip === null)).toBe(true);
      controller.handle("cancel");
      expect(seen.has("bluetoothMic")).toBe(false);
    });

    /** A double tap whose second press is still down once a tap is over is a hold, with the hold's
     * tips, the Bluetooth one among them; released as a tap it is hands-free, with the hands-free tip
     * only. The input is the one at the dictation's key-down: the first press's, after a tap. */
    test.each([true, false])("a held second press shows the Bluetooth tip, a tap the hands-free tip (after a tap: %s)", async (afterATap) => {
      new TipBook(tipStore).dismiss("agentAndHistory");
      const capture = new CountingCapture();
      const { controller } = makeController({ capture });
      controller.tipDisplayDuration = () => 60_000;
      const secondPress = () => {
        input.bluetooth = true;
        if (afterATap) {
          controller.handle("start");
          controller.handle("finish");
          input.bluetooth = false;
        }
        controller.handle("startHandsFree");
        capture.hear();
      };
      const seen = new Set<string | null>();
      controller.observe(() => seen.add(controller.tip));

      secondPress();
      controller.handle("listenHandsFree");
      expect(await eventually(() => controller.tip === "handsFree")).toBe(true);
      expect(await throughout(config.minimumHoldDuration * 3, () => controller.tip === "handsFree")).toBe(true);
      controller.handle("cancel");
      expect(seen.has("bluetoothMic")).toBe(false);

      secondPress();
      expect(await eventually(() => controller.tip === "bluetoothMic")).toBe(true);
      controller.handle("cancel");
    });

    /** The input is the one at key-down: a prepare answering during the hold changes the tip from the
     * next hold. */
    test("the Bluetooth tip goes by the input at key-down", async () => {
      new TipBook(tipStore).dismiss("agentAndHistory");
      const { controller } = makeController({ capture: new CountingCapture(true) });
      controller.tipDisplayDuration = () => 60_000;

      controller.handle("start");
      input.bluetooth = true;
      expect(await eventually(() => controller.phase.kind === "listening" && controller.isHearing)).toBe(true);
      expect(await throughout(300, () => controller.tip === null)).toBe(true);
      controller.handle("cancel");

      controller.handle("start");
      input.bluetooth = false;
      expect(await eventually(() => controller.tip === "bluetoothMic")).toBe(true);
      controller.handle("cancel");
    });

    /** Switched to agent mode with no name set, the name tip takes the Bluetooth tip's turn: once the
     * name tip is over, the Bluetooth tip does not follow it. */
    test("the name tip takes the Bluetooth tip's turn", async () => {
      new TipBook(tipStore).dismiss("agentAndHistory");
      input.bluetooth = true;
      prefs.value = { ...prefs.value, userName: "" };
      const { controller } = makeController({ capture: new CountingCapture(true) });
      controller.tipDisplayDuration = (tip) => (tip === "setName" ? 150 : 60_000);

      controller.handle("start");
      controller.handle("toggleMode");
      expect(await eventually(() => controller.tip === "setName")).toBe(true);
      expect(await eventually(() => controller.tip === null)).toBe(true);
      expect(await throughout(300, () => controller.tip === null)).toBe(true);
      controller.handle("cancel");
      expect(new TipBook(tipStore).isEligible("bluetoothMic")).toBe(true);
    });

    /** A tip shows for its display duration, and goes away with the hold. */
    test("a tip shows for its display duration and goes with the hold", async () => {
      const { controller } = makeController({ capture: new CountingCapture(true) });
      controller.tipDisplayDuration = () => 150;

      controller.handle("start");
      expect(await eventually(() => controller.tip === "agentAndHistory")).toBe(true);
      expect(await eventually(() => controller.tip === null)).toBe(true);
      expect(controller.phase).toEqual(listening);
      controller.handle("cancel");

      controller.tipDisplayDuration = () => 60_000;
      controller.handle("start");
      expect(await eventually(() => controller.tip === "agentAndHistory")).toBe(true);
      controller.handle("cancel");
      expect(controller.tip).toBeNull();
    });

    /** No tip over the warm-up swirl: it waits for the microphone's first audio. */
    test("no tip shows before the microphone is heard", async () => {
      const { controller } = makeController();

      controller.handle("start");
      expect(await eventually(() => controller.phase.kind === "listening")).toBe(true);
      expect(await throughout(300, () => controller.tip === null)).toBe(true);
      controller.handle("cancel");
    });

    /** A hold past `doubleTapTipHoldDuration` shows the double-tap tip; a shorter one never does. */
    test("a long hold shows the double-tap tip", async () => {
      const { controller } = makeController({ capture: new CountingCapture(true) });
      controller.doubleTapTipHoldDuration = 800;
      controller.tipDisplayDuration = (tip) => (tip === "agentAndHistory" ? 50 : 60_000);

      controller.handle("start");
      expect(await eventually(() => controller.phase.kind === "listening")).toBe(true);
      controller.handle("cancel");
      expect(await throughout(1_000, () => controller.tip !== "doubleTap")).toBe(true);

      controller.handle("start");
      expect(await eventually(() => controller.tip === "doubleTap")).toBe(true);
      expect(controller.phase).toEqual(listening);
      controller.handle("cancel");
      expect(controller.tip).toBeNull();
    });

    /** A double tap listens at once, with no hold to wait for, until the hotkey is tapped again: then
     * it is transcribed, cleaned up and pasted like a hold. The double-tap tip, unasked for, does not
     * show; a double tap does not end it (only its "Don't show again" does, owner 2026-12-17). */
    test("a hands-free dictation listens at once until finished", async () => {
      transcription.enqueue(200, cleanedReply);
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      controller.doubleTapTipHoldDuration = 100;
      controller.tipDisplayDuration = () => 50;

      controller.handle("startHandsFree");
      controller.handle("listenHandsFree");
      expect(controller.phase).toEqual(listening);
      expect(new TipBook(tipStore).isEligible("doubleTap")).toBe(true);
      expect(await throughout(400, () => controller.phase.kind === "listening" && controller.tip !== "doubleTap")).toBe(true);
      controller.handle("finish");

      expect(await eventually(() => pastes.length === 1 && pastes[0] === cleaned && controller.phase.kind === "idle")).toBe(true);
    });

    /** A double tap carries on the first tap's recording: the microphone started at the first press is
     * not restarted, and the pill shows at once (owner, 2026-09-26: the double tap started slower than
     * a hold, as it restarted the microphone). */
    test("a double tap carries on the first tap's recording", async () => {
      const capture = new CountingCapture();
      const { controller } = makeController({ capture });

      controller.handle("start");
      controller.handle("finish");
      expect(controller.phase).toEqual(arming);
      controller.handle("startHandsFree");

      expect(controller.phase).toEqual(listening);
      expect(capture.starts).toBe(1);
      expect(new TipBook(tipStore).isEligible("doubleTap")).toBe(true);
      expect(await throughout(config.doubleTapWindow * 2, () => controller.phase.kind === "listening" && capture.stops === 0)).toBe(true);
      controller.handle("cancel");
    });

    /** A double tap after its first tap's microphone failed starts the microphone again, rather than
     * carrying on a recording that never started. */
    test("a double tap after a failed tap starts the microphone again", async () => {
      const capture = new CountingCapture();
      const { controller } = makeController({ capture });

      controller.handle("start");
      controller.handle("finish");
      capture.fail();
      // The second press, well inside the window the tap waits for it.
      await sleep(config.doubleTapWindow / 4);
      controller.handle("startHandsFree");

      expect(capture.events).toEqual(["start", "stop", "start"]);
      expect(controller.phase).toEqual(listening);
      controller.handle("cancel");
    });

    /** A double tap whose microphone fails after the second press shows the failure: by then the user
     * asked to dictate. */
    test("a double tap whose microphone fails shows it", async () => {
      const capture = new CountingCapture();
      const { controller } = makeController({ capture });

      controller.handle("start");
      controller.handle("finish");
      controller.handle("startHandsFree");
      expect(controller.phase).toEqual(listening);
      capture.fail();

      expect(await eventually(() => controller.phase.kind === "failed")).toBe(true);
      expect(controller.phase).toEqual(microphoneFailed);
    });

    /** A press while a double-tapped dictation is being transcribed leaves it alone: no new recording
     * starts, no tip shows, and its text is still pasted. So does another double tap. */
    test("a press while a double tap is transcribed leaves it alone", async () => {
      transcription.enqueue(200, cleanedReply);
      const capture = new CountingCapture(true);
      const { controller, pastes } = makeController({ capture });

      controller.handle("start");
      controller.handle("finish");
      controller.handle("startHandsFree");
      controller.handle("finish");
      expect(controller.phase).toEqual(transcribing);
      controller.handle("start");
      controller.handle("finish");
      controller.handle("startHandsFree");
      controller.handle("listenHandsFree");

      expect(controller.phase).toEqual(transcribing);
      expect(controller.tip).toBeNull();
      expect(capture.starts).toBe(1);
      expect(await eventually(() => pastes.length === 1 && pastes[0] === cleaned && controller.phase.kind === "idle")).toBe(true);
    });

    /** A lone tap whose microphone fails to start while the tap waits for a second press stays unseen,
     * as any lone tap does; a deliberate dictation's failure still shows. */
    test("a lone tap whose microphone fails stays unseen", async () => {
      const capture = new CountingCapture();
      const { controller, pastes } = makeController({ capture });
      const phases: Phase[] = [];
      controller.onPhaseChange = (phase) => phases.push(phase);

      controller.handle("start");
      controller.handle("finish");
      capture.fail();
      expect(await throughout(config.doubleTapWindow * 2, () => phases.every((phase) => phase.kind === "arming" || phase.kind === "idle"))).toBe(true);
      expect(controller.phase).toEqual(idle);
      expect(capture.events.at(-1)).toBe("stop");
      expect(transcription.requests).toHaveLength(0);
      expect(pastes).toEqual([]);

      controller.handle("startHandsFree");
      capture.fail();
      expect(await eventually(() => controller.phase.kind === "failed")).toBe(true);
      expect(controller.phase).toEqual(microphoneFailed);
    });

    /** A microphone that gives nothing but digital silence for `silentMicrophoneDuration` from its
     * first audio is muted or at zero volume: the dictation ends saying so, rather than waiting for a
     * voice that can't come, and nothing is sent. Silence for less, as a device starts, is waited out;
     * the time counts from the first audio, not the key-down. */
    test.each([
      ["held", false],
      ["hands-free", true],
    ])("a %s dictation whose microphone gives only digital silence says it is muted", async (_, handsFree) => {
      vi.useFakeTimers();
      const capture = new CountingCapture();
      const { controller, pastes } = makeController({ capture });
      try {
        if (handsFree) {
          controller.handle("start");
          controller.handle("finish");
          controller.handle("startHandsFree");
        } else {
          controller.handle("start");
          await vi.advanceTimersByTimeAsync(config.minimumHoldDuration);
        }
        expect(controller.phase).toEqual(listening);
        // No audio yet: the device is still opening.
        await vi.advanceTimersByTimeAsync(config.silentMicrophoneDuration);
        expect(controller.phase).toEqual(listening);
        // A muted microphone goes on sending silence the whole time.
        const silence = new Float32Array(config.audioChunkFrames * 4);
        let elapsed = 0;
        capture.feed(silence);
        for (; elapsed + 100 < config.silentMicrophoneDuration; elapsed += 100) {
          await vi.advanceTimersByTimeAsync(100);
          capture.feed(silence);
        }
        await vi.advanceTimersByTimeAsync(config.silentMicrophoneDuration - elapsed - 1);
        expect(controller.phase).toEqual(listening);
        await vi.advanceTimersByTimeAsync(1);
        expect(controller.phase).toEqual(failed(silentMicrophoneMessage));
        expect(capture.events.at(-1)).toBe("stop");
        expect(transcription.requests).toHaveLength(0);
        expect(pastes).toEqual([]);
      } finally {
        controller.handle("cancel");
        vi.useRealTimers();
      }
    });

    /** A device silent as it starts, then giving sound, is not taken for a muted one. */
    test("a microphone silent only as it starts is not called muted", async () => {
      vi.useFakeTimers();
      const capture = new CountingCapture();
      const { controller } = makeController({ capture });
      try {
        controller.handle("start");
        await vi.advanceTimersByTimeAsync(config.minimumHoldDuration);
        capture.feed(new Float32Array(config.audioChunkFrames * 4));
        await vi.advanceTimersByTimeAsync(config.silentMicrophoneDuration - 1);
        capture.hear();
        await vi.advanceTimersByTimeAsync(config.silentMicrophoneDuration * 2);
        expect(controller.phase).toEqual(listening);
      } finally {
        controller.handle("cancel");
        vi.useRealTimers();
      }
    });

    /** Once the key is released, a silent recording goes on as any recording does: a transcription
     * still running when `silentMicrophoneDuration` passes is not ended as a muted microphone, even
     * when its first audio arrived in the release tail and started the check then. */
    test.each([
      ["before", false],
      ["during the release tail, after", true],
    ])("a silent recording whose first audio came %s the release is transcribed, not called muted", async (_, late) => {
      vi.useFakeTimers();
      const capture = new CountingCapture();
      const { controller } = makeController({ capture });
      const reply = deferred<void>();
      transcription.gate = () => reply.promise;
      transcription.enqueue(200, { text: "", cleaned_text: null });
      const phases: Phase[] = [];
      try {
        controller.handle("start");
        await vi.advanceTimersByTimeAsync(config.minimumHoldDuration);
        if (!late) capture.feed(new Float32Array(config.audioChunkFrames * 4));
        controller.handle("finish");
        if (late) capture.feed(new Float32Array(config.audioChunkFrames * 4));
        await vi.advanceTimersByTimeAsync(config.releaseTailDuration);
        expect(controller.phase).toEqual(transcribing);
        expect(transcription.requests).toHaveLength(1);
        for (let waited = 0; waited <= config.silentMicrophoneDuration; waited += 100) {
          await vi.advanceTimersByTimeAsync(100);
          phases.push(controller.phase);
        }
        expect(phases.every((phase) => phase.kind === "transcribing")).toBe(true);
        reply.resolve();
        await vi.advanceTimersByTimeAsync(100);
        // The transcription's own answer, not the muted microphone's.
        expect(controller.phase).toEqual(failed(nothingHeardMessage));
      } finally {
        transcription.gate = undefined;
        controller.handle("cancel");
        vi.useRealTimers();
      }
    });

    /** A double-tapped dictation, tapped again, is transcribed, cleaned up and pasted like a hold. */
    test("a double-tapped dictation is pasted when tapped again", async () => {
      transcription.enqueue(200, cleanedReply);
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });

      controller.handle("start");
      controller.handle("finish");
      controller.handle("startHandsFree");
      expect(controller.phase).toEqual(listening);
      controller.handle("finish");

      expect(await eventually(() => pastes.length === 1 && pastes[0] === cleaned && controller.phase.kind === "idle")).toBe(true);
    });

    /** A triple tap (ADR-DESK-043): the hands-free dictation the second tap started goes unseen, nothing
     * is sent, and the paste history is asked for. */
    test("a triple tap drops the hands-free dictation and shows the history", async () => {
      const { controller } = makeController({ capture: new CountingCapture(true) });
      // Asked for while the hold still shows, so the history opens by its pill.
      const shownWhile: Phase["kind"][] = [];
      controller.onShowHistory = () => {
        shownWhile.push(controller.phase.kind);
      };

      controller.handle("start");
      controller.handle("finish");
      controller.handle("startHandsFree");
      controller.handle("listenHandsFree");
      controller.handle("showHistory");

      expect(shownWhile).toEqual(["listening"]);
      expect(controller.phase).toEqual(idle);
      await sleep(100);
      expect(transcription.requests).toHaveLength(0);
      // The next press dictates as ever.
      controller.handle("start");
      expect(await eventually(() => controller.phase.kind === "listening")).toBe(true);
      controller.handle("cancel");
    });

    /** The hands-free tip shows in a double-tapped dictation even when the microphone was already
     * heard during the first tap, before anything was shown, and stays until it stops listening. (It
     * took the Space tip's place in a double tap: owner, 2026-09-27.) */
    test("a double tap heard during the tap shows the hands-free tip", async () => {
      const { controller } = makeController({ capture: new CountingCapture(true) });

      controller.handle("start");
      expect(await eventually(() => controller.isHearing)).toBe(true);
      expect(controller.phase).toEqual(arming);
      controller.handle("finish");
      controller.handle("startHandsFree");
      controller.handle("listenHandsFree");

      expect(await eventually(() => controller.tip === "handsFree")).toBe(true);
      expect(await throughout(300, () => controller.tip === "handsFree")).toBe(true);
      controller.handle("finish");
      expect(controller.tip).toBeNull();
    });

    /** Hands-free, the tip says how to end it (tap the hotkey, or Escape), the whole time it listens
     * and every time (owner, 2026-09-27): with no display duration, however often it has shown, a
     * mode switch or not, and in place of the Space tip. It goes when the dictation stops listening. */
    test("the hands-free tip shows the whole time, every time", async () => {
      expect(tipDetails.handsFree.displayDuration).toBeNull();
      const longestTimedTip = Math.max(...Object.values(tipDetails).map((details) => details.displayDuration ?? 0));
      tipStore.set("tip.handsFree.displays", 1_000);
      const { controller } = makeController({ capture: new CountingCapture(true) });

      for (let round = 0; round < 3; round += 1) {
        controller.handle("startHandsFree");
        controller.handle("listenHandsFree");
        expect(await eventually(() => controller.tip === "handsFree")).toBe(true);
        controller.handle("toggleMode");
        // Once, past the longest a timed tip shows.
        const window = round === 0 ? longestTimedTip + 500 : 400;
        expect(await throughout(window, () => controller.tip === "handsFree")).toBe(true);
        controller.handle("cancel");
        expect(controller.tip).toBeNull();
      }
    });

    /** The hands-free tip waits for the second tap's release (owner, 2026-09-27: "only once truly
     * hands-free"): a second press released as a tap shows it, and never the Space tip first, with
     * every tip fresh; one still held once a tap is over is a hold, with the hold's Space tip and no
     * hands-free tip. After a first tap, or as a fresh start; the microphone first heard once the
     * second press is down, so a tip already due would show at once. */
    test.each([true, false])("the hands-free tip shows only once the second press is a tap (after a tap: %s)", async (afterATap) => {
      const capture = new CountingCapture();
      const { controller } = makeController({ capture });
      expect(new TipBook(tipStore).isEligible("agentAndHistory")).toBe(true);
      const secondPress = () => {
        if (afterATap) {
          controller.handle("start");
          controller.handle("finish");
        }
        controller.handle("startHandsFree");
        capture.hear();
      };

      secondPress();
      controller.handle("listenHandsFree");
      expect(await throughout(config.minimumHoldDuration * 3, () => controller.tip !== "agentAndHistory")).toBe(true);
      expect(controller.tip).toBe("handsFree");
      controller.handle("cancel");

      secondPress();
      expect(await throughout(config.minimumHoldDuration / 2, () => controller.tip === null)).toBe(true);
      expect(await eventually(() => controller.tip === "agentAndHistory")).toBe(true);
      expect(await throughout(config.minimumHoldDuration * 3, () => controller.tip !== "handsFree")).toBe(true);
      controller.handle("finish");
      expect(controller.phase).toEqual(transcribing);
      // Nothing is sent after this test.
      controller.handle("cancel");
    });

    /** A second press canceled while down (a typing chord) leaves nothing for the next one: a newer
     * second press shows no tip until it has been down as long as a hold, even when the canceled one
     * would have become a hold before that; released as a tap, it gets the hands-free tip. */
    test("a canceled second press leaves no tip for the next one", async () => {
      const capture = new CountingCapture(true);
      const { controller, pastes } = makeController({ capture });
      const hold = config.minimumHoldDuration;

      controller.handle("startHandsFree");
      expect(await eventually(() => controller.isHearing)).toBe(true);
      await sleep(hold / 2);
      controller.handle("cancel");
      expect(controller.phase).toEqual(idle);
      const pressed = performance.now();
      controller.handle("startHandsFree");
      expect(controller.phase).toEqual(listening);
      // Past when the canceled press would have become a hold, short of when this one does.
      expect(await throughout((hold * 3) / 4, () => controller.tip === null || performance.now() - pressed >= hold)).toBe(true);

      controller.handle("listenHandsFree");
      expect(await eventually(() => controller.tip === "handsFree")).toBe(true);
      controller.handle("cancel");
      expect(controller.tip).toBeNull();
      expect(capture.starts).toBe(2);
      expect(capture.stops).toBe(2);
      expect(transcription.requests).toHaveLength(0);
      expect(completions.requests).toHaveLength(0);
      expect(pastes).toEqual([]);
    });

    /** A second press ended before it has been down as long as a hold (canceled, here) leaves no timer
     * of its own behind to act in whatever comes next. */
    test("a second press ended early leaves no timer behind", async () => {
      vi.useFakeTimers();
      const { controller } = makeController({ capture: new CountingCapture(true) });
      try {
        controller.handle("startHandsFree");
        await vi.advanceTimersByTimeAsync(config.minimumHoldDuration / 2);
        controller.handle("cancel");
        expect(controller.phase).toEqual(idle);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        controller.handle("cancel");
        vi.useRealTimers();
      }
    });

    /** A hands-free tip due before the microphone is first heard shows once it is, even when that is
     * after the time a held second press would have become a hold. */
    test("a hands-free tip due before the microphone is heard shows once it is", async () => {
      const capture = new CountingCapture();
      const { controller } = makeController({ capture });

      controller.handle("startHandsFree");
      controller.handle("listenHandsFree");
      expect(await throughout(config.minimumHoldDuration * 3, () => controller.tip === null)).toBe(true);
      capture.hear();

      expect(await eventually(() => controller.tip === "handsFree")).toBe(true);
      controller.handle("cancel");
    });

    /** A Space tip already up as the second press ends as a tap (a tap as long as a tap can be) gives
     * way to the hands-free tip. */
    test("a Space tip up as the second tap ends gives way to the hands-free tip", async () => {
      const { controller } = makeController({ capture: new CountingCapture(true) });
      controller.tipDisplayDuration = (tip) => (tip === "agentAndHistory" ? 60_000 : tipDetails[tip].displayDuration);

      controller.handle("start");
      controller.handle("finish");
      controller.handle("startHandsFree");
      expect(await eventually(() => controller.tip === "agentAndHistory")).toBe(true);
      controller.handle("listenHandsFree");

      expect(controller.tip).toBe("handsFree");
      expect(await throughout(300, () => controller.tip === "handsFree")).toBe(true);
      controller.handle("cancel");
    });

    /** Every lone tap is discarded unseen, not only the first: none ever shows a pill or keeps the
     * microphone listening. */
    test("every lone tap is discarded unseen", async () => {
      const capture = new CountingCapture();
      const { controller } = makeController({ capture });

      for (let tap = 0; tap < 3; tap += 1) {
        controller.handle("start");
        controller.handle("finish");
        expect(await throughout(config.doubleTapWindow * 2, () => controller.phase.kind !== "listening")).toBe(true);
        expect(controller.phase).toEqual(idle);
        expect(capture.events.at(-1)).toBe("stop");
      }
    });

    /** A tap with no second press is discarded unseen once `doubleTapWindow` has passed; a hold that
     * follows a tap is a new recording. */
    test("a lone tap is discarded and a hold after it starts afresh", async () => {
      const capture = new CountingCapture();
      const { controller } = makeController({ capture });

      controller.handle("start");
      controller.handle("finish");
      expect(await throughout(config.minimumHoldDuration, () => controller.phase.kind === "arming")).toBe(true);
      expect(await eventually(() => controller.phase.kind === "idle")).toBe(true);

      controller.handle("start");
      controller.handle("finish");
      controller.handle("start");
      expect(capture.events).toEqual(["start", "stop", "start", "stop", "start"]);
      expect(await eventually(() => controller.phase.kind === "listening")).toBe(true);
      controller.handle("cancel");
    });

    /** A double tap's second press released as a tap leaves the hotkey helper hands-free, keeping
     * Space and Escape from the app in front: when no hands-free dictation listens by then, the
     * controller says so, and only then. Here the press came while the last dictation was still
     * being transcribed, so it started nothing; released before or after that dictation ends. */
    test.each(["before", "after"] as const)("a double tap while the last dictation transcribes, released %s it ends, leaves nothing hands-free", async (release) => {
      transcription.enqueue(200, cleanedReply);
      let answer: () => void = () => {};
      transcription.gate = () => new Promise((resolve) => (answer = resolve));
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });
      let nothingListening = 0;
      controller.onNothingListening = () => {
        nothingListening += 1;
      };

      await holdAndRelease(controller);
      // The upload waits on `answer`.
      expect(await eventually(() => transcription.requests.length === 1)).toBe(true);
      controller.handle("startHandsFree");
      expect(controller.phase).toEqual(transcribing);
      if (release === "after") {
        answer();
        expect(await eventually(() => controller.phase.kind === "idle" && pastes.length === 1)).toBe(true);
      }
      controller.handle("listenHandsFree");
      expect(nothingListening).toBe(1);
      if (release === "before") {
        // The dictation being transcribed goes on, and is pasted.
        expect(controller.phase).toEqual(transcribing);
        answer();
        expect(await eventually(() => controller.phase.kind === "idle")).toBe(true);
      }
      expect(pastes).toEqual([cleaned]);
      expect(controller.tip).toBeNull();
    });

    /** A hands-free dictation that ended while its second press was still down (the menu, a lost
     * microphone) leaves nothing listening at that press's release; one still listening is not
     * ended by it. */
    test("a hands-free dictation ended before its second press is released leaves nothing hands-free", async () => {
      const { controller } = makeController({ capture: new CountingCapture(true) });
      let nothingListening = 0;
      controller.onNothingListening = () => {
        nothingListening += 1;
      };

      controller.handle("startHandsFree");
      controller.handle("listenHandsFree");
      expect(controller.phase).toEqual(listening);
      expect(nothingListening).toBe(0);
      controller.handle("cancel");

      controller.handle("startHandsFree");
      controller.handle("cancel");
      controller.handle("listenHandsFree");
      expect(controller.phase).toEqual(idle);
      expect(nothingListening).toBe(1);
      expect(controller.tip).toBeNull();
    });

    /** A double tap whose dictation cannot start (no microphone access) fails at the second press:
     * its release finds nothing listening. */
    test("a double tap that fails to start leaves nothing hands-free", async () => {
      const { controller } = makeController({ microphone: "denied" });
      let nothingListening = 0;
      controller.onNothingListening = () => {
        nothingListening += 1;
      };

      controller.handle("startHandsFree");
      expect(controller.phase.kind).toBe("failed");
      controller.handle("listenHandsFree");
      expect(nothingListening).toBe(1);
    });

    /** Escape during a hands-free dictation: nothing is sent or pasted. */
    test("a hands-free dictation canceled sends nothing", async () => {
      const { controller, pastes } = makeController({ capture: new CountingCapture(true) });

      controller.handle("startHandsFree");
      controller.handle("listenHandsFree");
      expect(await eventually(() => controller.isHearing)).toBe(true);
      controller.handle("cancel");

      expect(controller.phase).toEqual(idle);
      await sleep(config.releaseTailDuration * 2);
      expect(transcription.requests).toHaveLength(0);
      expect(pastes).toEqual([]);
    });

    /** The microphone lost mid-recording (its helper exited) ends the dictation as the length cap
     * does: what it heard is transcribed and pasted (owner, 2026-09-27: "send what was said"). */
    test("a microphone lost while listening sends what was said", async () => {
      vi.useFakeTimers();
      transcription.enqueue(200, cleanedReply);
      const capture = new CountingCapture(true);
      const { controller, pastes } = makeController({ capture });
      try {
        controller.handle("start");
        await vi.advanceTimersByTimeAsync(config.minimumHoldDuration);
        expect(controller.phase).toEqual(listening);

        capture.lose();
        await vi.advanceTimersByTimeAsync(config.releaseTailDuration);
        expect(capture.events.at(-1)).toBe("stop");
        await vi.advanceTimersByTimeAsync(0);
        expect(transcription.requests).toHaveLength(1);
        expect(pastes).toEqual([cleaned]);
        expect(controller.phase).toEqual(idle);
      } finally {
        controller.handle("cancel");
        vi.useRealTimers();
      }
    });

    /** The paste is for its dictation: canceled before the paste reaches the system (it waits out a
     * helper restart after the loss), the dictation calls it off, so nothing is pasted (in agent
     * mode too); the next dictation's paste is its own. */
    test.each(["dictation", "agent"] as const)("a %s canceled while its paste waits calls the paste off", async (mode) => {
      transcription.enqueue(200, { text: transcript });
      completions.enqueue(200, mode === "agent" ? writes("compose", "We ship on Friday.") : cleanedStream);
      const signals: AbortSignal[] = [];
      const { controller } = makeController({
        capture: new CountingCapture(true),
        paste: (_text, signal) => {
          signals.push(signal);
          return new Promise(() => {});
        },
      });
      if (mode === "agent") controller.captureContext = () => Promise.resolve(selectionScreen(""));

      await holdAndRelease(controller, mode);
      expect(await eventually(() => signals.length === 1)).toBe(true);
      expect(signals[0]?.aborted).toBe(false);
      controller.handle("cancel");
      expect(signals[0]?.aborted).toBe(true);

      transcription.enqueue(200, { text: transcript });
      completions.enqueue(200, mode === "agent" ? writes("compose", "We ship on Friday.") : cleanedStream);
      await holdAndRelease(controller, mode);
      expect(await eventually(() => signals.length === 2)).toBe(true);
      expect(signals[1]?.aborted).toBe(false);
      controller.handle("cancel");
    });

    /** Lost once released, during the release tail: what was heard is still transcribed and pasted,
     * not failed. */
    test("a microphone lost after release still sends what was said", async () => {
      vi.useFakeTimers();
      transcription.enqueue(200, cleanedReply);
      const capture = new CountingCapture(true);
      const { controller, pastes } = makeController({ capture });
      try {
        controller.handle("start");
        await vi.advanceTimersByTimeAsync(config.minimumHoldDuration);
        controller.handle("finish");
        capture.lose();
        await vi.advanceTimersByTimeAsync(config.releaseTailDuration);
        await vi.advanceTimersByTimeAsync(0);
        expect(transcription.requests).toHaveLength(1);
        expect(pastes).toEqual([cleaned]);
        expect(controller.phase).toEqual(idle);
      } finally {
        controller.handle("cancel");
        vi.useRealTimers();
      }
    });

    /** Lost before the hold was deliberate there is nothing to send: it fails as the microphone
     * does. A loss reported for an earlier dictation changes nothing. */
    test("a microphone lost before the hold is deliberate fails, and a stale loss is ignored", async () => {
      vi.useFakeTimers();
      const capture = new CountingCapture(true);
      const { controller, pastes } = makeController({ capture });
      try {
        controller.handle("start");
        capture.lose();
        await vi.advanceTimersByTimeAsync(config.minimumHoldDuration);
        expect(controller.phase).toEqual(microphoneFailed);
        expect(capture.events.at(-1)).toBe("stop");

        // The first hands-free dictation's microphone, lost only once the next one listens.
        controller.handle("startHandsFree");
        controller.handle("cancel");
        controller.handle("startHandsFree");
        const listened = capture.events.length;
        capture.lose(capture.starts - 1);
        await vi.advanceTimersByTimeAsync(config.minimumHoldDuration + config.releaseTailDuration);
        expect(controller.phase).toEqual(listening);
        expect(capture.events.length).toBe(listened);
        expect(transcription.requests).toHaveLength(0);
        expect(pastes).toEqual([]);
      } finally {
        controller.handle("cancel");
        vi.useRealTimers();
      }
    });

    /** Hands-free listening, which no key release ends, stops at `maxRecordingDuration`: the
     * microphone is released and what it heard is pasted, and the next dictation listens afresh. */
    test("a hands-free dictation stops at the length cap and is pasted", async () => {
      vi.useFakeTimers();
      transcription.enqueue(200, cleanedReply);
      const capture = new CountingCapture(true);
      const { controller, pastes } = makeController({ capture });
      try {
        controller.handle("startHandsFree");
        await vi.advanceTimersByTimeAsync(config.maxRecordingDuration - 1);
        expect(controller.phase).toEqual(listening);
        expect(capture.events).toEqual(["start"]);
        expect(transcription.requests).toHaveLength(0);

        await vi.advanceTimersByTimeAsync(1 + config.releaseTailDuration);
        // Released: stopped after its one start (a finish stops it once more as it tears down).
        expect(capture.starts).toBe(1);
        expect(capture.events.at(-1)).toBe("stop");
        await vi.advanceTimersByTimeAsync(0);
        expect(pastes).toEqual([cleaned]);
        expect(controller.phase).toEqual(idle);

        controller.handle("startHandsFree");
        await vi.advanceTimersByTimeAsync(1);
        expect(controller.phase).toEqual(listening);
        expect(capture.starts).toBe(2);
        expect(capture.events.at(-1)).toBe("start");
      } finally {
        controller.handle("cancel");
        vi.useRealTimers();
      }
    });
  });

  /** A long dictation, cut into chunks as it is recorded, each sent at once with its own cleanup
   * (ADR-DESK-049). */
  describe("a long dictation", () => {
    type ChunkReply = { status: number; body: unknown } | "network";

    /** The transcription backend of a long dictation. It tells a request's chunk by its audio (the
     * first audio it hears is chunk 0, the next chunk 1, a retry the same as before), and answers it
     * with `answer`, or "network" for a dropped connection. A request canceled while it waits fails,
     * as `liveTransport`'s does. */
    class ChunkBackend {
      private readonly audio: string[] = [];
      readonly sent: { chunk: number; attempt: number; signal: AbortSignal | undefined; timeout: number; authorization: string | undefined; body: Record<string, unknown> }[] = [];
      /** Requests neither answered nor canceled yet. */
      inFlight = 0;

      constructor(private readonly answer: (chunk: number, attempt: number) => Promise<ChunkReply> | ChunkReply) {}

      readonly transport: HTTPTransport = async (request) => {
        if (request.signal?.aborted) throw new TransportError("canceled");
        const body = JSON.parse(request.body) as Record<string, unknown>;
        const audio = String(body.audio);
        let chunk = this.audio.indexOf(audio);
        if (chunk === -1) chunk = this.audio.push(audio) - 1;
        const attempt = this.attempts(chunk);
        this.sent.push({ chunk, attempt, signal: request.signal, timeout: request.timeout, authorization: request.headers.Authorization, body });
        this.inFlight += 1;
        const reply = await new Promise<ChunkReply>((resolve, reject) => {
          request.signal?.addEventListener("abort", () => reject(new TransportError("canceled")), { once: true });
          Promise.resolve(this.answer(chunk, attempt)).then(resolve, reject);
        }).finally(() => {
          this.inFlight -= 1;
        });
        if (reply === "network") throw new TransportError("network");
        return { status: reply.status, headers: {}, body: JSON.stringify(reply.body) };
      };

      /** How many chunks it has heard. */
      get chunks(): number {
        return this.audio.length;
      }

      /** How many requests carried chunk `chunk`. */
      attempts(chunk: number): number {
        return this.sent.filter((sent) => sent.chunk === chunk).length;
      }
    }

    /** Chunk `chunk`'s answer: heard as `raw <chunk>`, cleaned up to `Part <chunk>.`. */
    const part = (chunk: number): ChunkReply => ({ status: 200, body: { text: `raw ${chunk}`, cleaned_text: `Part ${chunk}.` } });
    const serverError: ChunkReply = { status: 502, body: { error: "transcription_failed" } };
    const refused: ChunkReply = { status: 400, body: { error: "invalid_audio" } };
    const never = (): Promise<ChunkReply> => new Promise(() => {});

    /** Speech of each of `seconds`, a one-and-a-half-second pause between them: a chunk each, cut at
     * the pause, as each has more than `chunkMinimumSpeech` of speech but the last. */
    function pausedSpeech(seed: number, ...seconds: number[]): Float32Array {
      const rand = random(seed);
      return concat(...seconds.flatMap((length, index) => (index === seconds.length - 1 ? [speech(length, rand)] : [speech(length, rand), room(1.5, rand)])));
    }

    function makeLong(backend: ChunkBackend, options: { chunkRetryDelays?: number[]; paste?: DictationDependencies["paste"]; account?: AccountModel; wordFrequencies?: DictationDependencies["wordFrequencies"]; aiSettings?: { readonly aiOffLine: string | null }; privacyKeys?: DictationDependencies["privacyKeys"] } = {}): ReturnType<typeof makeController> & { capture: CountingCapture; phases: Phase[] } {
      const capture = new CountingCapture();
      const made = makeController({ capture, transcriptionTransport: backend.transport, paste: options.paste, account: options.account, wordFrequencies: options.wordFrequencies, aiSettings: options.aiSettings, privacyKeys: options.privacyKeys });
      made.controller.chunkRetryDelays = options.chunkRetryDelays ?? [1];
      made.controller.transcriptionRetryDelays = [1, 1];
      made.controller.transcriptionRetryNoticeDelay = 0;
      const phases: Phase[] = [];
      made.controller.onPhaseChange = (phase) => phases.push(phase);
      return { ...made, capture, phases };
    }

    /** Starts a dictation (agent mode: Space pressed once), waits for it to listen, and has the
     * microphone hear `audio`. */
    async function startHearing(controller: DictationController, capture: CountingCapture, audio: Float32Array, mode: DictationMode = "dictation"): Promise<void> {
      controller.handle("start");
      if (mode === "agent") controller.handle("toggleMode");
      expect(await eventually(() => controller.phase.kind === "listening")).toBe(true);
      capture.feed(audio);
    }

    test("is sent in chunks while it is recorded, each with its cleanup, and pasted joined in order", async () => {
      const lastAnswered = deferred<void>();
      const backend = new ChunkBackend(async (chunk) => {
        // The first chunk answers last.
        if (chunk === 0) await lastAnswered.promise;
        if (chunk === 2) setTimeout(lastAnswered.resolve, 20);
        return part(chunk);
      });
      const { controller, capture, pastes } = makeLong(backend);

      await startHearing(controller, capture, pausedSpeech(1, 12, 0.5));
      // Cut at the pause and sent while the user goes on.
      expect(await eventually(() => backend.chunks === 1)).toBe(true);
      expect(controller.phase).toEqual(listening);
      capture.feed(pausedSpeech(2, 12, 5));
      expect(await eventually(() => backend.chunks === 2)).toBe(true);
      controller.handle("finish");

      expect(await eventually(() => settled(controller))).toBe(true);
      expect(backend.chunks).toBe(3);
      expect(pastes).toEqual(["Part 0. Part 1. Part 2."]);
      expect(controller.phase).toEqual(idle);
      // Each chunk is a whole request: its cleanup goes with it.
      expect(backend.sent.every((sent) => sent.body.cleanup !== undefined)).toBe(true);
      expect(used).toEqual([["raw 0", "Part 0.", "raw 1", "Part 1.", "raw 2", "Part 2."]]);
    });

    /** Opt Out of AI applies at every AI request (ADR-DESK-010, amended 2026-11-18): switched on while
     * a chunk's retry is on its way, that retry is not recalled, and the chunk's next retry is refused as
     * it goes out. The hold, still recording, ends there as at its release, and nothing goes out after
     * it, no further retry, chunk or polish. The chunks transcribed before it are pasted as they came, unpolished
     * (a paste is local, not an AI request), and the pill says AI features are off, as a hold refused at
     * its start does. Switched off again, the next dictation sends. */
    test("Opt Out of AI switched on while a chunk's retry is on its way pastes the chunks before it unpolished, sends nothing after it, and switched off the next dictation sends", async () => {
      const { settings, live } = switchableAI();
      prefs = live;
      const gate = countingGate(settings);
      const log = errorLog();
      try {
        completions.enqueue(200, reply("Polished."));
        const retryAnswered = deferred<void>();
        const backend = new ChunkBackend(async (chunk, attempt) => {
          if (chunk !== 2) return part(chunk);
          if (attempt === 0) return serverError;
          if (attempt === 1) await retryAnswered.promise;
          return attempt === 1 ? serverError : part(chunk);
        });
        const { controller, capture, pastes } = makeLong(backend, { aiSettings: gate });

        await startHearing(controller, capture, pausedSpeech(1, 12, 12, 12, 0.5));
        expect(await eventually(() => backend.attempts(2) === 2 && backend.inFlight === 1)).toBe(true);
        expect(settings.setOptsOutOfAI(true)).toBe(true);
        const asked = gate.answers.length;
        retryAnswered.resolve();

        // Not released: the refused retry ends the hold.
        expect(await eventually(() => settled(controller))).toBe(true);
        await sleep(50);
        expect(controller.phase).toEqual(failed(`${optedOutOfAILine}.`));
        expect(capture.events.at(-1)).toBe("stop");
        expect(pastes).toEqual(["Part 0. Part 1."]);
        expect(backend.sent.map(({ chunk, attempt }) => `${chunk}:${attempt}`).sort()).toEqual(["0:0", "1:0", "2:0", "2:1"]);
        expect(completions.requests).toHaveLength(0);
        // The next retry met the switch at the transport; nothing after it reached the transport, and
        // the refusal is not a failure to report.
        expect(gate.answers.slice(asked)).toEqual([optedOutOfAILine]);
        expect(log.errors).toEqual([]);

        expect(settings.setOptsOutOfAI(false)).toBe(true);
        await startHearing(controller, capture, pausedSpeech(3, 5));
        controller.handle("finish");
        expect(await eventually(() => pastes.length === 2 && settled(controller))).toBe(true);
        expect(backend.sent.length).toBeGreaterThan(4);
      } finally {
        log.stop();
      }
    });

    /** Switched on after every chunk is in but before the polish goes out: the polish is refused, the
     * chunks' text is pasted unpolished, and the pill says AI features are off. */
    test("Opt Out of AI switched on before a long dictation's polish pastes the chunks' text unpolished and sends no polish", async () => {
      const { settings, live } = switchableAI();
      prefs = live;
      const gate = countingGate(settings);
      const log = errorLog();
      try {
        completions.enqueue(200, reply("Polished."));
        const lastAnswered = deferred<void>();
        let lastAsked = false;
        const backend = new ChunkBackend(async (chunk) => {
          if (chunk === 2) {
            lastAsked = true;
            await lastAnswered.promise;
          }
          return part(chunk);
        });
        const { controller, capture, pastes } = makeLong(backend, { aiSettings: gate });

        await startHearing(controller, capture, pausedSpeech(1, 12, 12, 5));
        expect(await eventually(() => backend.chunks === 2)).toBe(true);
        controller.handle("finish");
        expect(await eventually(() => lastAsked)).toBe(true);
        expect(settings.setOptsOutOfAI(true)).toBe(true);
        const asked = gate.answers.length;
        lastAnswered.resolve();

        expect(await eventually(() => settled(controller))).toBe(true);
        await sleep(50);
        expect(controller.phase).toEqual(failed(`${optedOutOfAILine}.`));
        expect(pastes).toEqual(["Part 0. Part 1. Part 2."]);
        expect(backend.sent).toHaveLength(3);
        expect(completions.requests).toHaveLength(0);
        // The polish met the switch at the transport, and is not a failure to report.
        expect(gate.answers.slice(asked)).toEqual([optedOutOfAILine]);
        expect(log.errors).toEqual([]);
      } finally {
        log.stop();
      }
    });

    /** Once a request of a hold is refused, none of its requests goes out again, even with AI features
     * turned on again meanwhile: switched back on as the refused chunk ends the hold, its last chunk is
     * refused without reaching the transport. Only what was transcribed before is pasted. */
    test("a long dictation refused at a chunk sends nothing more of it, even with Opt Out of AI switched off again", async () => {
      const { settings, live } = switchableAI();
      prefs = live;
      const gate = countingGate(settings);
      const log = errorLog();
      try {
        const backend = new ChunkBackend(part);
        const { controller, capture, pastes } = makeLong(backend, { aiSettings: gate });
        const phases = controller.onPhaseChange;
        controller.onPhaseChange = (phase) => {
          phases?.(phase);
          if (phase.kind === "transcribing") settings.setOptsOutOfAI(false);
        };

        await startHearing(controller, capture, pausedSpeech(1, 12, 0.5));
        expect(await eventually(() => backend.chunks === 1 && backend.inFlight === 0)).toBe(true);
        expect(settings.setOptsOutOfAI(true)).toBe(true);
        const asked = gate.answers.length;
        capture.feed(pausedSpeech(2, 12, 5));

        // Not released: the refused chunk ends the hold.
        expect(await eventually(() => settled(controller))).toBe(true);
        await sleep(50);
        expect(settings.aiOffLine).toBeNull();
        expect(controller.phase).toEqual(failed(`${optedOutOfAILine}.`));
        expect(pastes).toEqual(["Part 0."]);
        expect(backend.chunks).toBe(1);
        expect(gate.answers.slice(asked)).toEqual([optedOutOfAILine]);
        expect(capture.events.at(-1)).toBe("stop");
        expect(completions.requests).toHaveLength(0);
        expect(log.errors).toEqual([]);
      } finally {
        log.stop();
      }
    });

    /** Not pasted (the user switched apps) after a refused chunk: the note copies what was transcribed
     * before, and says AI features are off, as the pill would have. */
    test("a long dictation refused at a chunk and not pasted, as the user switched apps, says AI features are off on its note", async () => {
      const { settings, live } = switchableAI();
      prefs = live;
      const gate = countingGate(settings);
      const log = errorLog();
      try {
        const backend = new ChunkBackend(part);
        const { controller, capture, pastes, copies } = makeLong(backend, { aiSettings: gate });

        await startHearing(controller, capture, pausedSpeech(19, 12, 0.5));
        expect(await eventually(() => backend.chunks === 1 && backend.inFlight === 0)).toBe(true);
        front.pid = 202;
        expect(settings.setOptsOutOfAI(true)).toBe(true);
        capture.feed(pausedSpeech(2, 12, 5));

        expect(await eventually(() => settled(controller))).toBe(true);
        expect(pastes).toEqual([]);
        expect(controller.phase).toEqual({ kind: "notPasted", message: `${optedOutOfAILine}.`, text: "Part 0." });
        expect(backend.chunks).toBe(1);
        expect(log.errors).toEqual([]);
        await controller.copyNotPasted();
        expect(copies).toEqual(["Part 0."]);
      } finally {
        log.stop();
      }
    });

    /** Refused at a chunk while an earlier chunk is still awaited: that one gives up at the deadline,
     * and the pill (or the note) still says AI features are off, whichever chunk gave up first. The
     * chunk that gave up on its own is still reported as lost. */
    test.each([{ pasted: true }, { pasted: false }])("a long dictation refused at a chunk while an earlier one is awaited says AI features are off (pasted: $pasted)", async ({ pasted }) => {
      const { settings, live } = switchableAI();
      prefs = live;
      const gate = countingGate(settings);
      const log = errorLog();
      try {
        const backend = new ChunkBackend((chunk) => (chunk === 1 ? never() : part(chunk)));
        const { controller, capture, pastes, copies } = makeLong(backend, { aiSettings: gate });
        controller.transcriptionDeadline = 400;

        await startHearing(controller, capture, pausedSpeech(23, 12, 12, 0.5));
        expect(await eventually(() => backend.chunks === 2 && backend.attempts(0) === 1 && backend.inFlight === 1)).toBe(true);
        if (!pasted) front.pid = 202;
        expect(settings.setOptsOutOfAI(true)).toBe(true);
        const asked = gate.answers.length;
        capture.feed(pausedSpeech(2, 12, 5));

        // Not released: the refused chunk ends the hold; chunk 1 gives up at the deadline.
        expect(await eventually(() => settled(controller))).toBe(true);
        expect(backend.chunks).toBe(2);
        expect(gate.answers.slice(asked)).toEqual([optedOutOfAILine]);
        expect(completions.requests).toHaveLength(0);
        expect(log.errors).toEqual([expect.stringMatching(/^DictationController: the end of a long dictation was lost \(/)]);
        if (pasted) {
          expect(pastes).toEqual(["Part 0."]);
          expect(controller.phase).toEqual(failed(`${optedOutOfAILine}.`));
        } else {
          expect(pastes).toEqual([]);
          expect(controller.phase).toEqual({ kind: "notPasted", message: `${optedOutOfAILine}.`, text: "Part 0." });
          await controller.copyNotPasted();
          expect(copies).toEqual(["Part 0."]);
        }
      } finally {
        log.stop();
      }
    });

    /** The same with nothing to paste after it: a dictation whose first chunk gave up, or a request in
     * agent mode (carried out whole or not at all), ends saying AI features are off, not that a chunk
     * was lost, although the earlier chunk gave up first; that chunk is still reported as lost. Nothing
     * is pasted or carried out. */
    test.each([
      { mode: "dictation" as const, unanswered: 0, chunks: 1 },
      { mode: "agent" as const, unanswered: 1, chunks: 2 },
    ])("a long $mode refused at a chunk after an earlier one gave up says AI features are off and nothing more", async ({ mode, unanswered, chunks }) => {
      const { settings, live } = switchableAI();
      prefs = live;
      const gate = countingGate(settings);
      const log = errorLog();
      try {
        const backend = new ChunkBackend((chunk) => (chunk === unanswered ? never() : part(chunk)));
        const { controller, capture, pastes } = makeLong(backend, { aiSettings: gate });
        controller.transcriptionDeadline = 400;

        await startHearing(controller, capture, chunks === 1 ? pausedSpeech(1, 12, 0.5) : pausedSpeech(23, 12, 12, 0.5), mode);
        expect(await eventually(() => backend.chunks === chunks && backend.attempts(unanswered) === 1 && backend.inFlight === 1)).toBe(true);
        expect(settings.setOptsOutOfAI(true)).toBe(true);
        const asked = gate.answers.length;
        capture.feed(pausedSpeech(2, 12, 5));

        // Not released: the refused chunk ends the hold; the unanswered one gives up at the deadline.
        expect(await eventually(() => settled(controller))).toBe(true);
        expect(backend.chunks).toBe(chunks);
        expect(gate.answers.slice(asked)).toEqual([optedOutOfAILine]);
        expect(controller.phase).toEqual(failed(`${optedOutOfAILine}.`));
        expect(pastes).toEqual([]);
        expect(completions.requests).toHaveLength(0);
        expect(log.errors).toEqual([expect.stringMatching(/^DictationController: the end of a long dictation was lost \(/)]);
      } finally {
        log.stop();
      }
    });

    /** The resend after signing in again is one of the hold's requests too: a chunk the server answers
     * "signed out" after another chunk was refused is not sent again, even with AI features turned on
     * again by then. */
    test("a chunk answered 'signed out' after another chunk was refused is not sent again after the new sign-in", async () => {
      const { settings, live } = switchableAI();
      prefs = live;
      const gate = countingGate(settings);
      const log = errorLog();
      try {
        const signedOut = deferred<void>();
        const backend = new ChunkBackend(async (chunk, attempt) => {
          if (chunk !== 0 || attempt !== 0) return part(chunk);
          await signedOut.promise;
          return { status: 401, body: { error: "unauthorized" } };
        });
        const { controller, capture, pastes } = makeLong(backend, { aiSettings: gate });

        await startHearing(controller, capture, pausedSpeech(1, 12, 0.5));
        expect(await eventually(() => backend.attempts(0) === 1 && backend.inFlight === 1)).toBe(true);
        expect(settings.setOptsOutOfAI(true)).toBe(true);
        const asked = gate.answers.length;
        capture.feed(pausedSpeech(2, 12, 5));

        // Not released: chunk 1, refused, ends the hold; then chunk 0 is answered "signed out" with AI
        // features on again, and the sign-in is renewed.
        expect(await eventually(() => controller.phase.kind === "transcribing")).toBe(true);
        expect(settings.setOptsOutOfAI(false)).toBe(true);
        const refreshes = auth.requests.length;
        auth.enqueue(200, Fixtures.sessionJSON({ access: "access-2", refresh: "refresh-2" }));
        signedOut.resolve();

        expect(await eventually(() => settled(controller))).toBe(true);
        await sleep(50);
        expect(auth.requests.length - refreshes).toBe(1);
        expect(backend.attempts(0)).toBe(1);
        expect(backend.chunks).toBe(1);
        expect(gate.answers.slice(asked)).toEqual([optedOutOfAILine]);
        expect(controller.phase).toEqual(failed(`${optedOutOfAILine}.`));
        expect(pastes).toEqual([]);
        expect(log.errors).toEqual([]);
      } finally {
        log.stop();
      }
    });

    /** The same for the warm-up: still on its way when a chunk of its hold is refused (which ends the
     * hold), then answered "signed out" with AI features turned on again, it is not sent again after the
     * new sign-in: a warm-up goes out only while its hold records. */
    test("a warm-up answered 'signed out' after a chunk was refused is not sent again after the new sign-in", async () => {
      const { settings, live } = switchableAI();
      prefs = live;
      const gate = countingGate(settings);
      const log = errorLog();
      try {
        const signedOut = deferred<void>();
        warmUps.gate = () => signedOut.promise;
        warmUps.enqueue(401, { error: "unauthorized" });
        const backend = new ChunkBackend(part);
        const { controller, capture, pastes } = makeLong(backend, { aiSettings: gate });

        await startHearing(controller, capture, pausedSpeech(1, 12, 0.5));
        expect(await eventually(() => warmUps.requests.length === 1 && backend.chunks === 1 && backend.inFlight === 0)).toBe(true);
        expect(settings.setOptsOutOfAI(true)).toBe(true);
        const asked = gate.answers.length;
        capture.feed(pausedSpeech(2, 12, 5));
        expect(await eventually(() => settled(controller))).toBe(true);
        expect(controller.phase).toEqual(failed(`${optedOutOfAILine}.`));
        expect(pastes).toEqual(["Part 0."]);

        expect(settings.setOptsOutOfAI(false)).toBe(true);
        const refreshes = auth.requests.length;
        auth.enqueue(200, Fixtures.sessionJSON({ access: "access-2", refresh: "refresh-2" }));
        signedOut.resolve();
        expect(await eventually(() => auth.requests.length - refreshes === 1)).toBe(true);
        await sleep(50);
        expect(warmUps.requests).toHaveLength(1);
        expect(gate.answers.slice(asked)).toEqual([optedOutOfAILine]);
        expect(controller.phase).toEqual(failed(`${optedOutOfAILine}.`));
        expect(log.errors).toEqual([]);
      } finally {
        log.stop();
      }
    });

    /** An earlier hold's refusal leaves a newer hold alone: the warm-up of a dictation that ended refused,
     * answered "signed out" only once a newer hold listens with AI features on again, is not sent again
     * after the new sign-in, and the newer hold goes on listening. */
    test("an earlier hold's warm-up answered 'signed out' while a newer hold listens leaves the newer hold alone", async () => {
      const { settings, live } = switchableAI();
      prefs = live;
      const gate = countingGate(settings);
      const log = errorLog();
      try {
        // Only the earlier hold's warm-up waits for its answer.
        const signedOut = deferred<void>();
        let held = true;
        warmUps.gate = () => {
          if (!held) return Promise.resolve();
          held = false;
          return signedOut.promise;
        };
        const backend = new ChunkBackend(part);
        const { controller, capture, pastes } = makeLong(backend, { aiSettings: gate });

        await startHearing(controller, capture, pausedSpeech(1, 12, 0.5));
        expect(await eventually(() => warmUps.requests.length === 1 && backend.chunks === 1 && backend.inFlight === 0)).toBe(true);
        expect(settings.setOptsOutOfAI(true)).toBe(true);
        capture.feed(pausedSpeech(2, 12, 5));
        expect(await eventually(() => settled(controller))).toBe(true);
        expect(controller.phase).toEqual(failed(`${optedOutOfAILine}.`));
        expect(pastes).toEqual(["Part 0."]);

        expect(settings.setOptsOutOfAI(false)).toBe(true);
        warmUps.enqueue(200, { logged_in: true });
        controller.handle("start");
        expect(await eventually(() => controller.phase.kind === "listening" && warmUps.requests.length === 2)).toBe(true);
        const asked = gate.answers.length;
        const refreshes = auth.requests.length;
        warmUps.enqueue(401, { error: "unauthorized" });
        auth.enqueue(200, Fixtures.sessionJSON({ access: "access-2", refresh: "refresh-2" }));
        signedOut.resolve();

        expect(await eventually(() => auth.requests.length - refreshes === 1)).toBe(true);
        await sleep(50);
        expect(controller.phase).toEqual(listening);
        expect(capture.events.at(-1)).toBe("start");
        expect(warmUps.requests).toHaveLength(2);
        expect(gate.answers.slice(asked)).toEqual([]);
        expect(pastes).toEqual(["Part 0."]);
        expect(log.errors).toEqual([]);
        controller.handle("cancel");
      } finally {
        log.stop();
      }
    });

    /** Owner, 2026-10-03: "a final polished pass if time permits". Once its chunks are in, their
     * cleanups, joined, go through the cleanup prompt once more as a whole, with the dictation's cleanup
     * variables, and its reply is pasted. */
    test("is polished as a whole once its chunks are in, and the polish is pasted", async () => {
      prefs.value = { ...defaultSettings(), dictionary: { typed: ["Xyvora"], learned: [] } };
      completions.enqueue(200, reply("Part zero, part one and part two."));
      const backend = new ChunkBackend(part);
      const { controller, capture, pastes } = makeLong(backend);

      await startHearing(controller, capture, pausedSpeech(1, 12, 12, 5));
      expect(await eventually(() => backend.chunks === 2)).toBe(true);
      controller.handle("finish");

      expect(await eventually(() => settled(controller))).toBe(true);
      expect(pastes).toEqual(["Part zero, part one and part two."]);
      expect(controller.phase).toEqual(idle);
      expect(completions.requests).toHaveLength(1);
      const { role, content, dictation, ...variables } = completions.message(0) ?? {};
      expect({ role, content, dictation }).toEqual({ role: "system", content: "system_prompt_dictate_cleanup", dictation: "Part 0. Part 1. Part 2." });
      expect(variables).toEqual(backend.sent[0]?.body.cleanup);
      expect(variables.dictionary).toBe("Xyvora");
      expect(completions.body(0).disable_tools).toBe(true);
    });

    /** No privacy key when the polish is filtered (the credential store refused it after the chunks went): no
     * polish is sent, and the chunks' cleanups are pasted, as for any failed polish. */
    test("with no privacy key for the polish, pastes the chunks' cleanups and sends no polish", async () => {
      let refuses = false;
      const privacyKeys = {
        key: () => {
          if (refuses) throw new PrivacyFilterError("noKey");
          return testPrivacyKey;
        },
      };
      const backend = new ChunkBackend(part);
      const log = errorLog();
      try {
        const { controller, capture, pastes } = makeLong(backend, { privacyKeys });
        await startHearing(controller, capture, pausedSpeech(1, 12, 12, 5));
        expect(await eventually(() => backend.chunks === 2)).toBe(true);
        refuses = true;
        controller.handle("finish");
        expect(await eventually(() => settled(controller))).toBe(true);
        expect(pastes).toEqual(["Part 0. Part 1. Part 2."]);
        expect(controller.phase).toEqual(idle);
        expect(completions.requests).toHaveLength(0);
        expect(log.errors.filter((line) => line.startsWith("DictationController: no privacy key (noKey)"))).toHaveLength(1);
      } finally {
        log.stop();
      }
    });

    /** A long dictation's chunks, a failed try and the polish are timed in the debug log, and no debug
     * line carries a chunk's transcript, its cleanup or the polish. */
    test("the debug log times its chunks, their failed tries and the polish, without their text", async () => {
      completions.enqueue(200, reply("Part zero, part one and part two."));
      const backend = new ChunkBackend((chunk, attempt) => (chunk === 1 && attempt === 0 ? serverError : part(chunk)));
      const debug = await debugLines(async () => {
        const { controller, capture, pastes } = makeLong(backend);
        await startHearing(controller, capture, pausedSpeech(1, 12, 12, 5));
        expect(await eventually(() => backend.chunks === 2)).toBe(true);
        controller.handle("finish");
        expect(await eventually(() => settled(controller))).toBe(true);
        expect(pastes).toEqual(["Part zero, part one and part two."]);
      });
      expect(backend.attempts(1)).toBe(2);
      for (const chunk of [0, 1, 2]) expect(debug.filter((line) => new RegExp(`^DictationController: chunk ${chunk} transcribed in \\d+ms$`).test(line))).toHaveLength(1);
      expect(debug.filter((line) => /^Transcription: HTTP 502 in \d+ms$/.test(line))).toHaveLength(1);
      expectSteps(debug, [
        /^DictationController: transcript ready in \d+ms, \d+ms after the release \(/,
        /^Completions: HTTP 200 in \d+ms$/,
        /^DictationController: polished in \d+ms, \d+ms after the release \(/,
        /^DictationController: pasted in \d+ms, \d+ms after the release$/,
      ]);
      expect(debug.filter((line) => /raw \d|Part \d|Part zero/.test(line))).toEqual([]);
    });

    /** Smart dictation off: no chunk goes with a cleanup, nothing is polished, and the chunks'
     * transcripts are pasted joined, as heard. */
    test("with smart dictation off, is pasted as heard and not polished", async () => {
      prefs.value = { ...defaultSettings(), smartDictation: false };
      const backend = new ChunkBackend(part);
      const { controller, capture, pastes } = makeLong(backend);

      await startHearing(controller, capture, pausedSpeech(1, 12, 12, 5));
      expect(await eventually(() => backend.chunks === 2)).toBe(true);
      controller.handle("finish");

      expect(await eventually(() => settled(controller))).toBe(true);
      expect(pastes).toEqual(["raw 0 raw 1 raw 2"]);
      expect(backend.sent).toHaveLength(3);
      expect(backend.sent.map((sent) => sent.body.cleanup)).toEqual([undefined, undefined, undefined]);
      expect(completions.requests).toHaveLength(0);
    });

    /** The polish is filtered with its own context (a value its text holds goes as a placeholder, and the
     * request is flagged), and its reply restored: one holding a placeholder it did not carry is never
     * pasted, and the chunks' cleanups are. */
    test.each([
      { outcome: "restored", answer: (placeholder: string) => `Code: ${placeholder}`, pasted: "Code: 482193" },
      { outcome: "unrestorable", answer: (placeholder: string) => `Code: ${placeholder === "[CODE_zz9qk]" ? "[CODE_zz9qj]" : "[CODE_zz9qk]"}`, pasted: "Your verification code is 482193. Part 1. Part 2." },
    ])("a polish whose reply is $outcome pastes what it should", async ({ answer, pasted }) => {
      const backend = new ChunkBackend((chunk) => (chunk === 0 ? { status: 200, body: { text: "raw 0", cleaned_text: "Your verification code is 482193." } } : part(chunk)));
      let placeholder = "";
      completions.gate = () => {
        placeholder = /\[CODE_[^\]\s]+\]/.exec(String(completions.message(0)?.dictation))?.[0] ?? "";
        completions.enqueue(200, reply(answer(placeholder)));
        return Promise.resolve();
      };
      const { controller, capture, pastes } = makeLong(backend);

      await startHearing(controller, capture, pausedSpeech(1, 12, 12, 5));
      expect(await eventually(() => backend.chunks === 2)).toBe(true);
      controller.handle("finish");

      expect(await eventually(() => settled(controller))).toBe(true);
      expect(completions.requests).toHaveLength(1);
      expect(withoutClock(completions.requests[0]?.body ?? "{}")).not.toContain("482193");
      expect(placeholder).not.toBe("");
      expect(completions.body(0).redacted_placeholders).toBe(true);
      expect(pastes).toEqual([pasted]);
    });

    // TEXT is left out: an upload cleanup holding placeholder-shaped text is not used (the transcript is), by design.
    test.each(ROUND_TRIP_KINDS.filter(({ kind }) => kind !== "TEXT"))("a polish pastes a $kind value its reply writes back as the exact original", async ({ kind, text, original }) => {
      const backend = new ChunkBackend((chunk) => (chunk === 0 ? { status: 200, body: { text: "raw 0", cleaned_text: text } } : part(chunk)));
      let placeholder = "";
      completions.gate = () => {
        placeholder = placeholderOf(kind, String(completions.message(0)?.dictation));
        completions.enqueue(200, reply(`Note: ${placeholder}`));
        return Promise.resolve();
      };
      const { controller, capture, pastes } = makeLong(backend);

      await startHearing(controller, capture, pausedSpeech(1, 12, 12, 5));
      expect(await eventually(() => backend.chunks === 2)).toBe(true);
      controller.handle("finish");

      expect(await eventually(() => settled(controller))).toBe(true);
      expect(completions.requests).toHaveLength(1);
      expect(leaks(original, completions.requests.map((request) => request.body))).toBe(false);
      expect(placeholder).not.toBe("");
      expect(completions.body(0).redacted_placeholders).toBe(true);
      expect(pastes).toEqual([`Note: ${original}`]);
    });

    /** A polish that carried no placeholder reads its reply as given: placeholder-shaped text in it is the reply's own
     * and is pasted, never refused. */
    test("an unflagged polish pastes its reply as returned", async () => {
      const backend = new ChunkBackend(part);
      completions.enqueue(200, reply("Ticket [CODE_zz9qk] noted."));
      const { controller, capture, pastes } = makeLong(backend);

      await startHearing(controller, capture, pausedSpeech(1, 12, 12, 5));
      expect(await eventually(() => backend.chunks === 2)).toBe(true);
      controller.handle("finish");

      expect(await eventually(() => settled(controller))).toBe(true);
      expect(completions.requests).toHaveLength(1);
      expect(completions.body(0).redacted_placeholders).toBeUndefined();
      expect(pastes).toEqual(["Ticket [CODE_zz9qk] noted."]);
    });

    /** One dictation filters its upload once: every chunk carries the same filtered fields, the same tag for a value. */
    test("every chunk carries the same filtered cleanup", async () => {
      const backend = new ChunkBackend(part);
      completions.enqueue(200, reply("Polished."));
      const { controller, capture } = makeLong(backend);
      controller.captureContext = async () => blankScreen({ appName: "Example Notes", renderedText: `${"Your verification code is 482193."}\n» Reply: ‸` });

      await startHearing(controller, capture, pausedSpeech(1, 12, 12, 5));
      expect(await eventually(() => backend.chunks === 2)).toBe(true);
      controller.handle("finish");
      expect(await eventually(() => settled(controller))).toBe(true);

      const cleanups = backend.sent.map((sent) => JSON.stringify(sent.body.cleanup));
      expect(cleanups.length).toBeGreaterThanOrEqual(2);
      expect(cleanups[0]).toMatch(/\[CODE_[^\]\s]+\]/);
      expect(cleanups[0]).not.toContain("482193");
      expect(new Set(cleanups).size).toBe(1);
      expect(backend.sent.every((sent) => sent.body.redacted_placeholders === true)).toBe(true);
    });

    /** The polish scans the same reads as the upload: a value bare in its screen text, cued only in the whole window,
     * is hidden there too. */
    test("the polish hides a value cued only in the whole window", async () => {
      completions.enqueue(200, reply("Polished."));
      const backend = new ChunkBackend(part);
      const { controller, capture } = makeLong(backend);
      controller.captureContext = async () => blankScreen({ appName: "Example Notes", renderedText: "» note KxmQpLzwRtYv ‸" });
      controller.captureWindow = async () => blankScreen({ appName: "Example Notes", renderedText: "Password: KxmQpLzwRtYv" });

      await startHearing(controller, capture, pausedSpeech(1, 12, 12, 5));
      expect(await eventually(() => backend.chunks === 2)).toBe(true);
      controller.handle("finish");
      expect(await eventually(() => settled(controller))).toBe(true);

      expect(completions.requests).toHaveLength(1);
      expect(completions.requests[0]?.body).not.toContain("QpLzwRtYv");
      expect(String(completions.message(0)?.screen_text)).toMatch(/\[PASSWORD_[^\]\s]+\]/);
      expect(backend.sent.some((sent) => JSON.stringify(sent.body).includes("QpLzwRtYv"))).toBe(false);
    });

    /** A long dictation whose screen passes the filter's bound is polished as its uploads were filtered: with no
     * screen context. */
    test("a long dictation whose screen passes the filter's bound is still polished, with no screen context", async () => {
      completions.enqueue(200, reply("Polished."));
      const backend = new ChunkBackend(part);
      const { controller, capture, pastes } = makeLong(backend);
      const huge = Array.from({ length: 5000 }, (_, i) => `Your verification code is ${100000 + i}.`).join("\n");
      controller.captureContext = async () => blankScreen({ appName: "Example Notes", renderedText: `${huge}\n» note ‸` });

      await startHearing(controller, capture, pausedSpeech(1, 12, 12, 5));
      expect(await eventually(() => backend.chunks === 2)).toBe(true);
      controller.handle("finish");
      expect(await eventually(() => settled(controller))).toBe(true);

      expect(completions.requests).toHaveLength(1);
      expect(completions.message(0)?.screen_text).toBe("");
      expect(backend.sent.every((sent) => (sent.body.cleanup as { screen_text?: string } | undefined)?.screen_text === "")).toBe(true);
      expect(pastes).toEqual(["Polished."]);
    });

    /** A polish that cannot be filtered is not sent: the chunks' cleanups are pasted. */
    test("a polish the filter refuses sends nothing and pastes the chunks' cleanups", async () => {
      const backend = new ChunkBackend(part);
      const { controller, capture, pastes } = makeLong(backend);
      const original = PrivacyExchange.prototype.filtered;
      try {
        await startHearing(controller, capture, pausedSpeech(1, 12, 12, 5));
        expect(await eventually(() => backend.chunks === 2)).toBe(true);
        PrivacyExchange.prototype.filtered = () => {
          throw new PrivacyFilterError("tagDrawExhausted");
        };
        controller.handle("finish");
        expect(await eventually(() => settled(controller))).toBe(true);
      } finally {
        PrivacyExchange.prototype.filtered = original;
      }
      expect(completions.requests).toHaveLength(0);
      expect(pastes).toEqual(["Part 0. Part 1. Part 2."]);
      expect(controller.phase).toEqual(idle);
    });

    /** The polish is only if time permits: one that fails, comes back empty or takes longer than
     * `chunkPolishTimeout` leaves the chunks' cleanups, joined, to be pasted, and the dictation ends as
     * ever. One running out of time is canceled. */
    test.each([
      { outcome: "is refused", answer: (stub: StubTransport) => stub.enqueue(500, { error: "failed" }) },
      { outcome: "fails in its stream", answer: (stub: StubTransport) => stub.enqueue(200, Fixtures.completionsStream(JSON.stringify({ error: "failed" }))) },
      { outcome: "comes back empty", answer: (stub: StubTransport) => stub.enqueue(200, reply(" ")) },
      {
        outcome: "runs out of time",
        answer: (stub: StubTransport) => {
          stub.honorsCancel = true;
          stub.gate = () => new Promise(() => {});
        },
      },
    ])("a polish that $outcome leaves the chunks' cleanups pasted", async ({ outcome, answer }) => {
      answer(completions);
      const backend = new ChunkBackend(part);
      const { controller, capture, pastes } = makeLong(backend);
      controller.chunkPolishTimeout = 200;

      await startHearing(controller, capture, pausedSpeech(2, 12, 12, 5));
      expect(await eventually(() => backend.chunks === 2)).toBe(true);
      controller.handle("finish");

      expect(await eventually(() => settled(controller))).toBe(true);
      expect(pastes).toEqual(["Part 0. Part 1. Part 2."]);
      expect(controller.phase).toEqual(idle);
      expect(completions.requests).toHaveLength(1);
      if (outcome === "runs out of time") expect(completions.requests[0]?.signal?.aborted).toBe(true);
    });

    /** A cancel while the polish runs ends the dictation: nothing is pasted, and the polish's request
     * stops. */
    test("canceled while it is polished, it pastes nothing", async () => {
      completions.honorsCancel = true;
      completions.gate = () => new Promise(() => {});
      const backend = new ChunkBackend(part);
      const { controller, capture, pastes } = makeLong(backend);

      await startHearing(controller, capture, pausedSpeech(3, 12, 5));
      expect(await eventually(() => backend.chunks === 1)).toBe(true);
      controller.handle("finish");
      expect(await eventually(() => completions.requests.length === 1)).toBe(true);
      controller.handle("cancel");

      expect(await eventually(() => settled(controller))).toBe(true);
      await sleep(50);
      expect(pastes).toEqual([]);
      expect(controller.phase).toEqual(idle);
      expect(completions.requests[0]?.signal?.aborted).toBe(true);
    });

    /** Speech with no pause is cut anyway, and the next chunk starts before the cut: the words both
     * heard are kept once. */
    test("speech with no pause is cut with an overlap, and the overlap's words are pasted once", async () => {
      const texts = ["We met on Monday and agreed to ship the beta", "agreed to ship the beta on Friday."];
      const backend = new ChunkBackend((chunk) => ({ status: 200, body: { text: texts[chunk], cleaned_text: texts[chunk] } }));
      const { controller, capture, pastes } = makeLong(backend);

      await startHearing(controller, capture, speech(config.chunkMaxDuration / 1000 + 10, random(3)));
      expect(await eventually(() => backend.chunks === 1)).toBe(true);
      controller.handle("finish");

      expect(await eventually(() => settled(controller))).toBe(true);
      expect(backend.chunks).toBe(2);
      expect(pastes).toEqual(["We met on Monday and agreed to ship the beta on Friday."]);
    });

    /** Nobody waits for a chunk while the user still dictates: a server error, a dropped connection,
     * the backend's own timeout or the speech model's rate limit is tried again, quietly. */
    test("a chunk failing while the user dictates is retried in the background until it answers", async () => {
      const failures: ChunkReply[] = [serverError, "network", { status: 504, body: { error: "transcription_timeout" } }, { status: 429, body: { error: "transcription_rate_limited" } }];
      const backend = new ChunkBackend((chunk, attempt) => (chunk === 0 ? (failures[attempt] ?? part(0)) : part(chunk)));
      const { controller, capture, pastes, phases } = makeLong(backend);

      await startHearing(controller, capture, pausedSpeech(4, 12, 0.5));
      expect(await eventually(() => backend.attempts(0) === failures.length + 1)).toBe(true);
      expect(controller.phase).toEqual(listening);
      expect(controller.isRetrying).toBe(false);
      capture.feed(pausedSpeech(5, 4));
      controller.handle("finish");

      expect(await eventually(() => settled(controller))).toBe(true);
      expect(pastes).toEqual(["Part 0. Part 1."]);
      expect(controller.phase).toEqual(idle);
      expect(phases.some((phase) => phase.kind === "retrying")).toBe(false);
    });

    /** At the release, a chunk still failing gets the last tries one recording gets, with the pill's
     * retry note. */
    test("a chunk still failing at the release gets its last tries, with the retry note", async () => {
      const pill: { controller?: DictationController } = {};
      // It fails until the pill says it is retrying: only once the user released.
      const backend = new ChunkBackend((chunk) => (chunk === 0 && pill.controller?.isRetrying !== true ? serverError : part(chunk)));
      const made = makeLong(backend, { chunkRetryDelays: [20] });
      pill.controller = made.controller;

      await startHearing(made.controller, made.capture, pausedSpeech(6, 12, 3));
      expect(await eventually(() => backend.attempts(0) >= 2)).toBe(true);
      made.controller.handle("finish");

      expect(await eventually(() => settled(made.controller))).toBe(true);
      expect(made.pastes).toEqual(["Part 0. Part 1."]);
      expect(made.controller.phase).toEqual(idle);
      expect(made.phases).toContainEqual({ kind: "retrying", message: retryingMessage });
      // Once the retry answers, the pill shows the transcription going on again.
      expect(made.phases.slice(made.phases.findIndex((phase) => phase.kind === "retrying"))).toContainEqual(transcribing);
    });

    /** The retry note is for a transcription still failing: once every chunk answered, it is not
     * shown, however long the paste takes. */
    test("a retry that answers in time shows no retry note, even during a slow paste", async () => {
      const backend = new ChunkBackend((chunk, attempt) => (chunk === 1 && attempt === 0 ? serverError : part(chunk)));
      const pasted: string[] = [];
      const { controller, capture, phases } = makeLong(backend, {
        paste: async (text) => {
          await sleep(600);
          pasted.push(text);
        },
      });
      controller.transcriptionRetryNoticeDelay = 300;

      await startHearing(controller, capture, pausedSpeech(27, 12, 3));
      expect(await eventually(() => backend.chunks === 1)).toBe(true);
      controller.handle("finish");

      expect(await eventually(() => settled(controller) && pasted.length === 1)).toBe(true);
      expect(pasted).toEqual(["Part 0. Part 1."]);
      expect(backend.attempts(1)).toBe(2);
      expect(phases.some((phase) => phase.kind === "retrying")).toBe(false);
      expect(controller.isRetrying).toBe(false);
    });

    /** While the user dictates, a chunk still failing waits the last of `chunkRetryDelays` between
     * tries, again and again: never a tight loop. */
    test("a chunk failing while the user dictates keeps waiting the last delay between tries", async () => {
      const backend = new ChunkBackend((chunk) => (chunk === 0 ? serverError : part(chunk)));
      const { controller, capture } = makeLong(backend, { chunkRetryDelays: [1, 100] });

      await startHearing(controller, capture, pausedSpeech(28, 12, 0.5));
      expect(await eventually(() => backend.attempts(0) >= 2)).toBe(true);
      await sleep(500);
      // About one try per 100 ms: never dozens.
      expect(backend.attempts(0)).toBeLessThanOrEqual(10);
      controller.handle("cancel");
      expect(await eventually(() => backend.inFlight === 0 && settled(controller))).toBe(true);
    });

    /** Only a server error, a dropped connection, the backend's timeout or the speech model's rate
     * limit is tried again while the user dictates: a refused chunk, or one over this account's own
     * rate limit, gives up at once. */
    test.each([
      ["refused", refused],
      ["over the account's rate limit", { status: 429, body: { error: "rate_limited" } } satisfies ChunkReply],
    ])("a chunk %s while the user dictates is not tried again", async (_name, reply) => {
      const backend = new ChunkBackend((chunk) => (chunk === 0 ? reply : part(chunk)));
      const { controller, capture, pastes } = makeLong(backend);

      await startHearing(controller, capture, pausedSpeech(29, 12, 0.5));
      expect(await eventually(() => backend.attempts(0) === 1 && backend.inFlight === 0)).toBe(true);
      await sleep(100);
      expect(backend.attempts(0)).toBe(1);
      capture.feed(pausedSpeech(30, 3));
      controller.handle("finish");

      expect(await eventually(() => settled(controller))).toBe(true);
      expect(backend.attempts(0)).toBe(1);
      expect(pastes).toEqual([]);
      expect(controller.phase.kind).toBe("failed");
    });

    /** Agent mode reads the words on both sides of a long silence too. */
    test("agent mode is asked the words on both sides of a long silence", { timeout: 60_000 }, async () => {
      const texts = [
        "Write to the team that I think that one of the main points is the travel cost and the hotel.",
        "",
        "",
        "And also say that I think that one of the main points we missed is staffing.",
      ];
      const backend = new ChunkBackend((chunk) => ({ status: 200, body: { text: texts[chunk], cleaned_text: texts[chunk] } }));
      completions.enqueue(200, reply("Done."));
      const { controller, capture } = makeLong(backend);
      const rand = random(31);

      await startHearing(controller, capture, concat(speech(12, rand), room(1.5, rand), room(240, rand), speech(5, rand)), "agent");
      controller.handle("finish");

      expect(await eventually(() => settled(controller))).toBe(true);
      expect(backend.chunks).toBe(4);
      expect(completionsVars(0)?.user_request).toBe(`${texts[0]} ${texts[3]}`);
      // Agent mode reads the transcript: nothing is polished.
      expect(completions.requests.map((_, index) => completions.message(index)?.content)).not.toContain("system_prompt_dictate_cleanup");
    });

    /** Speech much softer than the speech before it (the user leaning back, or speaking low) is
     * still sent and pasted: no chunk is judged by its loudness alone (owner, 2026-10-03). */
    test("a soft stretch after loud speech is sent and pasted with the rest", { timeout: 120_000 }, async () => {
      const backend = new ChunkBackend(part);
      const { controller, capture, pastes } = makeLong(backend);
      const rand = random(43);

      // 30 s close to the microphone, a pause, two minutes 28 dB softer (still well above the room),
      // a pause, and 12 s close again.
      await startHearing(controller, capture, concat(speech(30, rand, 0.25), room(1.5, rand), speech(120, rand, 0.01), room(1.5, rand), speech(12, rand, 0.25)));
      controller.handle("finish");

      expect(await eventually(() => settled(controller))).toBe(true);
      expect(backend.chunks).toBeGreaterThanOrEqual(3);
      expect(pastes).toEqual([Array.from({ length: backend.chunks }, (_, chunk) => `Part ${chunk}.`).join(" ")]);
      expect(controller.phase).toEqual(idle);
    });

    /** A chunk refused after the release gives up at once, as while recording: only a server error,
     * a dropped connection or the backend's timeout is tried again. */
    test("the last chunk refused after the release is not tried again", async () => {
      const backend = new ChunkBackend((chunk) => (chunk === 1 ? refused : part(chunk)));
      const { controller, capture, pastes, phases } = makeLong(backend);

      await startHearing(controller, capture, pausedSpeech(40, 12, 4));
      expect(await eventually(() => backend.chunks === 1)).toBe(true);
      controller.handle("finish");

      expect(await eventually(() => settled(controller))).toBe(true);
      expect(backend.attempts(1)).toBe(1);
      expect(phases.some((phase) => phase.kind === "retrying")).toBe(false);
      expect(pastes).toEqual(["Part 0."]);
    });

    /** Once a chunk gave up, the chunks after it are canceled before the text is pasted, not after. */
    test("the chunks after one that gave up are canceled before the paste", async () => {
      const sent: { backend?: ChunkBackend } = {};
      // Chunk 1 gives up once the last chunk is on its way, which never answers.
      const backend = new ChunkBackend(async (chunk) => {
        if (chunk === 1) {
          await eventually(() => (sent.backend?.attempts(2) ?? 0) > 0);
          return refused;
        }
        return chunk === 2 ? never() : part(chunk);
      });
      sent.backend = backend;
      const abortedAtPaste: boolean[] = [];
      const { controller, capture } = makeLong(backend, {
        paste: async () => {
          abortedAtPaste.push(backend.sent.filter((sent) => sent.chunk === 2).every((sent) => sent.signal?.aborted === true));
        },
      });

      await startHearing(controller, capture, pausedSpeech(41, 12, 12, 4));
      expect(await eventually(() => backend.chunks === 2)).toBe(true);
      controller.handle("finish");

      expect(await eventually(() => settled(controller) && abortedAtPaste.length === 1)).toBe(true);
      expect(backend.attempts(2)).toBeGreaterThan(0);
      expect(abortedAtPaste).toEqual([true]);
    });

    /** A chunk waiting to be tried again while the user dictates is tried at once on the release:
     * the user waits for it now. */
    test("the release cuts a chunk's wait short: its last tries start at once", async () => {
      const backend = new ChunkBackend((chunk, attempt) => (chunk === 0 && attempt === 0 ? serverError : part(chunk)));
      const { controller, capture, pastes } = makeLong(backend, { chunkRetryDelays: [60_000] });

      await startHearing(controller, capture, pausedSpeech(17, 12, 3));
      expect(await eventually(() => backend.attempts(0) === 1 && backend.inFlight === 0)).toBe(true);
      controller.handle("finish");

      expect(await eventually(() => settled(controller))).toBe(true);
      expect(pastes).toEqual(["Part 0. Part 1."]);
      expect(backend.attempts(0)).toBe(2);
    });

    /** Owner, 2026-10-03: "we should not lose the end". The last chunk is sent at the release, so
     * the backend's own timeout on it, or the speech model's rate limit outlasting the backend's
     * retries, comes after the release: it is tried again, as while recording. */
    test.each([
      ["timing out on the backend", { status: 504, body: { error: "transcription_timeout" } } satisfies ChunkReply],
      ["rate limited by the speech model", { status: 429, body: { error: "transcription_rate_limited" } } satisfies ChunkReply],
    ])("the last chunk %s after the release is tried again, and the end is pasted", async (_name, failure) => {
      const backend = new ChunkBackend((chunk, attempt) => (chunk === 1 && attempt < 2 ? failure : part(chunk)));
      const { controller, capture, pastes } = makeLong(backend);

      await startHearing(controller, capture, pausedSpeech(16, 12, 4));
      expect(await eventually(() => backend.chunks === 1)).toBe(true);
      controller.handle("finish");

      expect(await eventually(() => settled(controller))).toBe(true);
      expect(pastes).toEqual(["Part 0. Part 1."]);
      expect(backend.attempts(1)).toBe(3);
    });

    /** The deadline counts from the release: a chunk sent while the user goes on may take longer than
     * it, its request's own timeout included, and is kept (nobody waits for it yet, ADR-DESK-049). */
    test("a chunk answering after the deadline's length while the user still dictates is kept", async () => {
      const firstAnswers = deferred<void>();
      const backend = new ChunkBackend(async (chunk) => {
        if (chunk === 0) await firstAnswers.promise;
        return part(chunk);
      });
      const { controller, capture, pastes } = makeLong(backend);
      controller.transcriptionDeadline = 200;

      await startHearing(controller, capture, pausedSpeech(19, 12, 0.5));
      expect(await eventually(() => backend.chunks === 1)).toBe(true);
      await sleep(400);
      firstAnswers.resolve();
      capture.feed(pausedSpeech(20, 4));
      controller.handle("finish");

      expect(await eventually(() => settled(controller))).toBe(true);
      expect(pastes).toEqual(["Part 0. Part 1."]);
      expect(controller.phase).toEqual(idle);
      expect(backend.sent[0]?.timeout).toBeGreaterThan(config.transcriptionDeadline);
    });

    /** Owner, 2026-10-08: "nobody waits for dictation more than 10" seconds. A chunk not in by the
     * deadline gives up then: the chunks before it are pasted, with nothing said of the end (owner,
     * 2026-10-09), and its request is called off. */
    // On fake timers: the deadline is read on the controller's own clock, so a busy machine cannot make it look late.
    test("a chunk not in by the deadline gives up then, and the chunks before it are pasted", async () => {
      vi.useFakeTimers();
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const deadline = 400;
      /** Moves the clock a millisecond at a time until `condition` holds or `limit` milliseconds have passed. */
      const advanceUntil = async (condition: () => boolean, limit: number) => {
        for (let waited = 0; !condition() && waited < limit; waited += 1) await vi.advanceTimersByTimeAsync(1);
        return condition();
      };
      const backend = new ChunkBackend((chunk) => (chunk === 1 ? never() : part(chunk)));
      const { controller, capture, pastes } = makeLong(backend);
      controller.transcriptionDeadline = deadline;

      controller.handle("start");
      expect(await advanceUntil(() => controller.phase.kind === "listening", 5_000)).toBe(true);
      capture.feed(pausedSpeech(16, 12, 4));
      expect(await advanceUntil(() => backend.chunks === 1, 5_000)).toBe(true);
      controller.handle("finish");
      const released = performance.now();

      // Still waiting for the missing chunk a millisecond before the deadline, given up by the deadline itself.
      expect(await advanceUntil(() => performance.now() - released >= deadline - 1, deadline)).toBe(true);
      expect(settled(controller)).toBe(false);
      expect(await advanceUntil(() => settled(controller), 1)).toBe(true);
      expect(pastes).toEqual(["Part 0."]);
      expect(controller.phase).toEqual(idle);
      expect(backend.inFlight).toBe(0);
    });

    /** The chunks' deadline counts from the release too: one shorter than the release tail keeps the
     * chunk already in and loses the last, however soon after its upload it answers. */
    test("the chunks' deadline counts from the release", async () => {
      const backend = new ChunkBackend(async (chunk) => {
        if (chunk > 0) await sleep(config.releaseTailDuration / 5);
        return part(chunk);
      });
      const { controller, capture, pastes } = makeLong(backend);
      controller.transcriptionDeadline = (config.releaseTailDuration * 2) / 3;

      await startHearing(controller, capture, pausedSpeech(22, 12, 4));
      expect(await eventually(() => backend.chunks === 1)).toBe(true);
      controller.handle("finish");

      expect(await eventually(() => settled(controller))).toBe(true);
      expect(pastes).toEqual(["Part 0."]);
      expect(controller.phase).toEqual(idle);
    });

    /** Not even the first chunk in by the deadline: nothing is pasted, nothing is polished, every
     * chunk request is called off, and the dictation fails as a request that timed out. */
    test("no chunk in by the deadline: the dictation fails as timed out", async () => {
      const backend = new ChunkBackend(() => never());
      const { controller, capture, pastes } = makeLong(backend);
      controller.transcriptionDeadline = 400;

      await startHearing(controller, capture, pausedSpeech(24, 12, 4));
      expect(await eventually(() => backend.chunks === 1)).toBe(true);
      controller.handle("finish");

      expect(await eventually(() => settled(controller))).toBe(true);
      expect(pastes).toEqual([]);
      expect(controller.phase).toEqual(failed(new TransportError("timeout").message));
      expect(await eventually(() => backend.inFlight === 0)).toBe(true);
      expect(completions.requests).toHaveLength(0);
    });

    /** A chunk failing on every try after the release gives up at the deadline too, however many of
     * its tries are left. */
    test("a chunk failing on every try gives up at the deadline", async () => {
      const backend = new ChunkBackend((chunk) => (chunk === 1 ? serverError : part(chunk)));
      const { controller, capture, pastes } = makeLong(backend);
      controller.transcriptionRetryDelays = Array.from({ length: 99 }, () => 50);
      controller.transcriptionDeadline = 400;

      await startHearing(controller, capture, pausedSpeech(17, 12, 4));
      expect(await eventually(() => backend.chunks === 1)).toBe(true);
      controller.handle("finish");
      const released = performance.now();

      expect(await eventually(() => settled(controller))).toBe(true);
      expect(performance.now() - released).toBeLessThan(400 + 300);
      expect(pastes).toEqual(["Part 0."]);
      expect(controller.phase).toEqual(idle);
    });

    /** A long dictation whose last chunk ran out the deadline is pasted as far as it came, and not
     * polished: there is no time left for it, so its text is not sent again. Even when the deadline's
     * timer fires before the clock reaches it (Node truncates a timer's delay to whole milliseconds):
     * here the clock runs slow, so the clock still shows time left when the timer fires. */
    test("chunks in, the last out of time: no polish is sent", async () => {
      const backend = new ChunkBackend((chunk) => (chunk === 2 ? never() : part(chunk)));
      const { controller, capture, pastes } = makeLong(backend);
      controller.transcriptionDeadline = 400;
      const now = performance.now.bind(performance);
      const start = now();
      const clock = vi.spyOn(performance, "now").mockImplementation(() => start + (now() - start) * 0.9);
      try {
        await startHearing(controller, capture, pausedSpeech(21, 12, 12, 4));
        expect(await eventually(() => backend.chunks === 2)).toBe(true);
        controller.handle("finish");

        expect(await eventually(() => settled(controller))).toBe(true);
      } finally {
        clock.mockRestore();
      }
      expect(pastes).toEqual(["Part 0. Part 1."]);
      expect(controller.phase).toEqual(idle);
      expect(completions.requests).toHaveLength(0);
    });

    /** Every chunk in, but the deadline passed before its timer fired (timers run late under load):
     * there is no time left for a polish, and none is sent. Here the clock passes the deadline as the
     * last chunk answers, long before the timer. */
    test("chunks all in after the deadline passed: no polish is sent", async () => {
      let passed = 0;
      const backend = new ChunkBackend(async (chunk) => {
        if (chunk === 1) {
          await sleep(20);
          passed = config.transcriptionDeadline;
        }
        return part(chunk);
      });
      const { controller, capture, pastes } = makeLong(backend);
      const now = performance.now.bind(performance);
      const clock = vi.spyOn(performance, "now").mockImplementation(() => now() + passed);
      try {
        await startHearing(controller, capture, pausedSpeech(23, 12, 4));
        expect(await eventually(() => backend.chunks === 1)).toBe(true);
        controller.handle("finish");

        expect(await eventually(() => settled(controller))).toBe(true);
      } finally {
        clock.mockRestore();
      }
      expect(pastes).toEqual(["Part 0. Part 1."]);
      expect(controller.phase).toEqual(idle);
      expect(completions.requests).toHaveLength(0);
    });

    /** The polish gets only what is left of the deadline, never its own whole `chunkPolishTimeout`
     * past it: one still running then is canceled, and the chunks' cleanups are pasted. */
    test("the polish stops at the dictation's deadline", async () => {
      completions.honorsCancel = true;
      completions.gate = () => new Promise(() => {});
      const backend = new ChunkBackend(part);
      const { controller, capture, pastes } = makeLong(backend);
      controller.chunkPolishTimeout = 5_000;
      controller.transcriptionDeadline = 400;

      await startHearing(controller, capture, pausedSpeech(2, 12, 12, 5));
      expect(await eventually(() => backend.chunks === 2)).toBe(true);
      controller.handle("finish");
      const released = performance.now();

      expect(await eventually(() => settled(controller))).toBe(true);
      expect(performance.now() - released).toBeLessThan(400 + 300);
      expect(pastes).toEqual(["Part 0. Part 1. Part 2."]);
      expect(controller.phase).toEqual(idle);
      expect(completions.requests).toHaveLength(1);
      expect(completions.requests[0]?.signal?.aborted).toBe(true);
    });

    /** Owner, 2026-10-03: "paste only the up to successful part". The chunks after the first that
     * gave up are not pasted either: the text would have a hole. Owner, 2026-10-09: "instead of
     * showing that message … paste directly whatever it has": the pill says nothing of the end. */
    test.each([
      { lost: "a middle chunk refused", answer: (chunk: number) => (chunk === 1 ? refused : part(chunk)), pasted: "Part 0." },
      { lost: "the last chunk failing on every try", answer: (chunk: number) => (chunk === 2 ? serverError : part(chunk)), pasted: "Part 0. Part 1." },
    ])("$lost: the chunks before it are pasted, as any dictation's text", async ({ answer, pasted }) => {
      const log = errorLog();
      try {
        const backend = new ChunkBackend(answer);
        const { controller, capture, pastes } = makeLong(backend);

        await startHearing(controller, capture, pausedSpeech(7, 12, 12, 4));
        expect(await eventually(() => backend.chunks === 2)).toBe(true);
        controller.handle("finish");

        expect(await eventually(() => settled(controller))).toBe(true);
        expect(pastes).toEqual([pasted]);
        expect(controller.phase).toEqual(idle);
        // The text pasted is polished when it is of two chunks or more (this backend's polish fails).
        expect(completions.requests.map((_, index) => completions.message(index)?.dictation)).toEqual(pasted === "Part 0." ? [] : [pasted]);
        // A failure, unlike a refusal because AI features were turned off: reported.
        expect(log.errors.some((line) => /^DictationController: chunk \d+ failed for good: /.test(line))).toBe(true);
        expect(log.errors.some((line) => line.startsWith("DictationController: the end of a long dictation was lost ("))).toBe(true);
      } finally {
        log.stop();
      }
    });

    /** The chunks after the first that gave up are no longer needed: their requests stop. */
    test("a chunk giving up cancels the requests of the chunks after it", async () => {
      const backend = new ChunkBackend((chunk) => (chunk === 1 ? refused : chunk === 2 ? never() : part(chunk)));
      const { controller, capture, pastes } = makeLong(backend);

      await startHearing(controller, capture, pausedSpeech(18, 12, 12, 4));
      expect(await eventually(() => backend.chunks === 2)).toBe(true);
      controller.handle("finish");

      expect(await eventually(() => settled(controller))).toBe(true);
      expect(pastes).toEqual(["Part 0."]);
      expect(await eventually(() => backend.inFlight === 0)).toBe(true);
      expect(backend.sent.filter((sent) => sent.chunk === 2).every((sent) => sent.signal?.aborted === true)).toBe(true);
    });

    /** Not pasted (the user switched apps, ADR-DESK-042), the note is any dictation's, with the text
     * that came in. */
    test("a dictation whose end was lost and that is not pasted, as the user switched apps, gets the usual note", async () => {
      const log = errorLog();
      try {
        const backend = new ChunkBackend((chunk) => (chunk === 1 ? refused : part(chunk)));
        const { controller, capture, pastes, copies } = makeLong(backend);

        await startHearing(controller, capture, pausedSpeech(19, 12, 12, 4));
        expect(await eventually(() => backend.chunks === 2)).toBe(true);
        front.pid = 202;
        controller.handle("finish");

        expect(await eventually(() => settled(controller))).toBe(true);
        expect(pastes).toEqual([]);
        expect(copies).toEqual([]);
        expect(controller.phase).toEqual({ kind: "notPasted", message: notPastedMessage, text: "Part 0." });
        // A failure, unlike a refusal because AI features were turned off: reported.
        expect(log.errors.some((line) => line.startsWith("DictationController: the end of a long dictation was lost ("))).toBe(true);
        await controller.copyNotPasted();
        expect(copies).toEqual(["Part 0."]);
      } finally {
        log.stop();
      }
    });

    /** A long silence (hands-free, the user away) is cut into chunks the model hears nothing in; the
     * chunk after them overlaps a silent one, not the speech before the silence, so no word on either
     * side of the silence is lost however the two texts read. */
    test("the words on both sides of a long silence are all pasted", { timeout: 60_000 }, async () => {
      // The two silent chunks between the remarks are heard as nothing.
      const texts = [
        "We should meet next week to talk about the budget. I think that one of the main points is the travel cost and the hotel.",
        "",
        "",
        "Okay, back again. I think that one of the main points we missed is staffing, so let us add it.",
      ];
      const backend = new ChunkBackend((chunk) => ({ status: 200, body: { text: texts[chunk], cleaned_text: texts[chunk] } }));
      const { controller, capture, pastes } = makeLong(backend);
      const rand = random(20);

      await startHearing(controller, capture, concat(speech(12, rand), room(1.5, rand), room(240, rand), speech(5, rand)));
      controller.handle("finish");

      expect(await eventually(() => settled(controller))).toBe(true);
      expect(backend.chunks).toBe(4);
      expect(pastes).toEqual([`${texts[0]} ${texts[3]}`]);
      expect(controller.phase).toEqual(idle);
    });

    /** Space can switch to agent mode and back at any time during the hold, after the first chunk was
     * sent too: every chunk takes the cleanup, and a dictation is pasted cleaned up. */
    test("a dictation switched to agent mode and back after its first chunk is still pasted cleaned up", async () => {
      const backend = new ChunkBackend(part);
      const { controller, capture, pastes } = makeLong(backend);

      await startHearing(controller, capture, pausedSpeech(21, 12, 0.5), "agent");
      expect(await eventually(() => backend.chunks === 1)).toBe(true);
      controller.handle("toggleMode");
      expect(controller.mode).toBe("dictation");
      capture.feed(pausedSpeech(22, 4));
      controller.handle("finish");

      expect(await eventually(() => settled(controller))).toBe(true);
      expect(backend.sent.map((sent) => sent.body.cleanup !== undefined)).toEqual([true, true]);
      expect(pastes).toEqual(["Part 0. Part 1."]);
    });

    /** Each dictation pastes its own chunks only, and its chunks are retried quietly while it is
     * recorded, however many dictations came before on the same controller. */
    test("a second long dictation pastes only its own chunks, retried quietly while recording", async () => {
      // Chunks 2 and 3 are the second dictation's; chunk 2 fails more times than the release's last tries.
      const backend = new ChunkBackend((chunk, attempt) => (chunk === 2 && attempt < 3 ? serverError : part(chunk)));
      const { controller, capture, pastes, phases } = makeLong(backend);

      await startHearing(controller, capture, pausedSpeech(23, 12, 4));
      controller.handle("finish");
      expect(await eventually(() => settled(controller) && pastes.length === 1)).toBe(true);
      const second = phases.length;
      await startHearing(controller, capture, pausedSpeech(24, 12, 0.5));
      expect(await eventually(() => backend.attempts(2) === 4)).toBe(true);
      capture.feed(pausedSpeech(25, 4));
      controller.handle("finish");

      expect(await eventually(() => settled(controller) && pastes.length === 2)).toBe(true);
      expect(pastes).toEqual(["Part 0. Part 1.", "Part 2. Part 3."]);
      expect(phases.slice(second).some((phase) => phase.kind === "retrying")).toBe(false);
      expect(controller.phase).toEqual(idle);
    });

    /** A dictation ending late (its paste returning after a cancel and the next dictation's start)
     * never cancels or cuts short the chunks of the dictation that followed it. */
    test("an earlier long dictation ending late leaves the next one's chunks alone", async () => {
      const firstPaste = deferred<void>();
      const pasted: string[] = [];
      const backend = new ChunkBackend(part);
      const { controller, capture } = makeLong(backend, {
        paste: async (text) => {
          if (pasted.length === 0) {
            pasted.push(text);
            await firstPaste.promise;
            return;
          }
          pasted.push(text);
        },
      });

      await startHearing(controller, capture, pausedSpeech(44, 12, 4));
      controller.handle("finish");
      expect(await eventually(() => pasted.length === 1)).toBe(true);
      controller.handle("cancel");
      expect(await eventually(() => controller.phase.kind === "idle")).toBe(true);
      await startHearing(controller, capture, pausedSpeech(45, 12, 0.5));
      expect(await eventually(() => backend.chunks === 3)).toBe(true);
      firstPaste.resolve();
      await sleep(50);
      capture.feed(pausedSpeech(46, 4));
      controller.handle("finish");

      expect(await eventually(() => settled(controller) && pasted.length === 2)).toBe(true);
      expect(pasted).toEqual(["Part 0. Part 1.", "Part 2. Part 3."]);
      expect(controller.phase).toEqual(idle);
    });

    /** A canceled long dictation whose last chunk ends late (its sign-in refresh, which no cancel
     * stops, returning once the next dictation has started) leaves that dictation's upload alone:
     * the next, a request in agent mode, is sent without the cleanup it does not use. */
    test("a canceled long dictation ending late leaves the next one's upload alone", async () => {
      const account = signedIn(auth);
      const validToken = account.validToken.bind(account);
      const refreshed = deferred<void>();
      let holding = false;
      let held = 0;
      account.validToken = async (forceRefresh) => {
        if (holding) {
          held += 1;
          await refreshed.promise;
        }
        return validToken(forceRefresh);
      };
      const backend = new ChunkBackend(part);
      const { controller, capture } = makeLong(backend, { account });

      await startHearing(controller, capture, pausedSpeech(47, 12, 12, 0.5));
      expect(await eventually(() => backend.chunks === 2)).toBe(true);
      holding = true;
      controller.handle("finish");
      expect(await eventually(() => held === 1)).toBe(true);
      holding = false;
      controller.handle("cancel");
      expect(await eventually(() => controller.phase.kind === "idle")).toBe(true);
      await startHearing(controller, capture, speech(3, random(48)), "agent");
      refreshed.resolve();
      await sleep(50);
      controller.handle("finish");

      expect(await eventually(() => settled(controller) && backend.chunks === 3)).toBe(true);
      expect(backend.sent.at(-1)?.chunk).toBe(2);
      expect(backend.sent.at(-1)?.body.cleanup).toBeUndefined();
    });

    /** The user signed out and into another account during a long dictation: its later chunks are
     * not sent under the other account (ADR-DESK-008), and the chunks before are pasted. */
    test("an account switch while it is recorded sends no later chunk under the other account", async () => {
      const account = signedIn(auth);
      const backend = new ChunkBackend(async (chunk) => {
        if (chunk === 0) {
          account.signOut();
          account.adopt(Fixtures.session({ access: "access-b", refresh: "refresh-b", userID: "user-2" }));
        }
        return part(chunk);
      });
      const { controller, capture, pastes } = makeLong(backend, { account });

      await startHearing(controller, capture, pausedSpeech(49, 12, 0.5));
      expect(await eventually(() => backend.attempts(0) === 1 && account.session?.userID === "user-2")).toBe(true);
      capture.feed(pausedSpeech(50, 4));
      controller.handle("finish");

      expect(await eventually(() => settled(controller))).toBe(true);
      expect(backend.sent.map((sent) => sent.authorization)).toEqual(["Bearer access-1"]);
      expect(pastes).toEqual(["Part 0."]);
      expect(controller.phase).toEqual(idle);
    });

    /** The user signed out and into another account as the last chunk answered: the polish is not
     * sent under the other account, and the chunks' cleanups are pasted. */
    test("an account switch before the polish sends it under no other account", async () => {
      const account = signedIn(auth);
      completions.enqueue(200, reply("Polished under the other account."));
      const backend = new ChunkBackend(async (chunk) => {
        if (chunk === 2) {
          account.signOut();
          account.adopt(Fixtures.session({ access: "access-b", refresh: "refresh-b", userID: "user-2" }));
        }
        return part(chunk);
      });
      const { controller, capture, pastes } = makeLong(backend, { account });

      await startHearing(controller, capture, pausedSpeech(51, 12, 12, 5));
      expect(await eventually(() => backend.chunks === 2)).toBe(true);
      controller.handle("finish");

      expect(await eventually(() => settled(controller))).toBe(true);
      expect(account.session?.userID).toBe("user-2");
      expect(backend.sent.map((sent) => sent.authorization)).toEqual(["Bearer access-1", "Bearer access-1", "Bearer access-1"]);
      expect(completions.authorizations).toEqual([]);
      expect(pastes).toEqual(["Part 0. Part 1. Part 2."]);
      expect(controller.phase).toEqual(idle);
    });

    /** Each chunk is raised to the same peak on its own (ADR-DESK-040): a quiet stretch is not
     * left quiet beside a loud one. */
    test("each chunk is peak-normalized on its own", async () => {
      const backend = new ChunkBackend(part);
      const { controller, capture } = makeLong(backend);
      const rand = random(26);

      await startHearing(controller, capture, concat(speech(12, rand, 0.05), room(1.5, rand), speech(4, rand, 0.4)));
      controller.handle("finish");

      expect(await eventually(() => settled(controller))).toBe(true);
      expect(backend.chunks).toBe(2);
      const peaks = backend.sent.map((sent) => {
        const pcm = decodeFLAC(new Uint8Array(Buffer.from(String(sent.body.audio), "base64"))).pcm;
        const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
        let peak = 0;
        for (let index = 0; index < pcm.length / 2; index += 1) peak = Math.max(peak, Math.abs(view.getInt16(index * 2, true)));
        return peak;
      });
      const target = Math.round(0x7fff * 10 ** (config.normalizedPeakDecibels / 20));
      expect(peaks).toEqual([target, target]);
    });

    /** Owner, 2026-10-03: "if it continuously fails completely, paste nothing". */
    test("the first chunk failing on every try loses the dictation: nothing is pasted", async () => {
      const backend = new ChunkBackend((chunk) => (chunk === 0 ? serverError : part(chunk)));
      const { controller, capture, pastes, phases } = makeLong(backend);

      await startHearing(controller, capture, pausedSpeech(8, 12, 4));
      expect(await eventually(() => backend.attempts(0) >= 2)).toBe(true);
      controller.handle("finish");

      expect(await eventually(() => settled(controller))).toBe(true);
      expect(pastes).toEqual([]);
      expect(controller.phase).toEqual(failed("Dictation failed. Please try again."));
      expect(phases).toContainEqual({ kind: "retrying", message: retryingMessage });
    });

    test.each(["while recording", "after the release"])("canceled %s: every chunk's request is canceled and nothing is pasted", async (when) => {
      const backend = new ChunkBackend(never);
      const { controller, capture, pastes } = makeLong(backend);

      await startHearing(controller, capture, pausedSpeech(9, 12, 12, 4));
      expect(await eventually(() => backend.chunks === 2)).toBe(true);
      if (when === "after the release") {
        controller.handle("finish");
        expect(await eventually(() => backend.chunks === 3)).toBe(true);
      }
      controller.handle("cancel");

      expect(await eventually(() => backend.sent.every((sent) => sent.signal?.aborted === true))).toBe(true);
      expect(await eventually(() => backend.inFlight === 0)).toBe(true);
      expect(await eventually(() => settled(controller))).toBe(true);
      expect(pastes).toEqual([]);
      expect(controller.phase).toEqual(idle);
    });

    /** A chunk waits for the screen terms' word-frequency answer (ADR-DESK-038, amended 2026-11-05): a
     * dictation canceled meanwhile sends no chunk once the answer comes. */
    test("canceled while its first chunk waits for the word-frequency answer, it sends no chunk", async () => {
      const backend = new ChunkBackend(part);
      let answer: (frequencies: WordFrequencies) => void = () => {};
      let asked = 0;
      const { controller, capture, pastes } = makeLong(backend, { wordFrequencies: () => { asked += 1; return new Promise((resolve) => { answer = resolve; }); } });
      controller.captureContext = async () => blankScreen({ appName: "Example Chat", renderedText: "ask Xyvora Brevalle about TabMail" });

      await startHearing(controller, capture, pausedSpeech(9, 12, 12, 4));
      expect(await eventually(() => asked === 1)).toBe(true);
      controller.handle("cancel");
      expect(await eventually(() => settled(controller))).toBe(true);
      answer(new Map());
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(backend.sent).toEqual([]);
      expect(pastes).toEqual([]);
      expect(controller.phase).toEqual(idle);
    });

    /** Agent mode carries out a request whole or not at all: half of it may ask for something else. */
    test("agent mode carries out nothing of a request whose end was lost", async () => {
      const backend = new ChunkBackend((chunk) => (chunk === 1 ? refused : part(chunk)));
      const { controller, capture, pastes } = makeLong(backend);

      await startHearing(controller, capture, pausedSpeech(10, 12, 4), "agent");
      controller.handle("finish");

      expect(await eventually(() => settled(controller))).toBe(true);
      expect(backend.chunks).toBe(2);
      // The chunks take the cleanup in agent mode too (the user may switch back); its text is unused.
      expect(backend.sent.every((sent) => sent.body.cleanup !== undefined)).toBe(true);
      expect(completions.requests).toHaveLength(0);
      expect(pastes).toEqual([]);
      expect(controller.phase.kind).toBe("failed");
    });

    /** A chunk of nothing but the room (the quiet after the last words) is sent too: the model
     * decides, as for one recording (no loudness gate, ADR-DESK-005). */
    test("a last chunk of nothing but the room is sent, and the model's nothing adds nothing", async () => {
      const backend = new ChunkBackend((chunk) => (chunk === 1 ? { status: 200, body: { text: "", cleaned_text: null } } : part(chunk)));
      const { controller, capture, pastes } = makeLong(backend);
      const rand = random(11);

      await startHearing(controller, capture, concat(speech(12, rand), room(1.5, rand), room(4, rand)));
      controller.handle("finish");

      expect(await eventually(() => settled(controller))).toBe(true);
      expect(backend.sent.map((sent) => sent.chunk)).toEqual([0, 1]);
      expect(pastes).toEqual(["Part 0."]);
      expect(controller.phase).toEqual(idle);
    });

    /** A long recording of nothing but the room is sent, every chunk of it: the model decides. */
    test("a long recording of nothing but the room is sent, and nothing is heard", async () => {
      const backend = new ChunkBackend(() => ({ status: 200, body: { text: "", cleaned_text: null } }));
      const { controller, capture, pastes } = makeLong(backend);

      await startHearing(controller, capture, room(config.chunkMaxDuration / 1000 + 2, random(12)));
      controller.handle("finish");

      expect(await eventually(() => settled(controller))).toBe(true);
      expect(backend.sent).toHaveLength(2);
      expect(pastes).toEqual([]);
      expect(controller.phase).toEqual(failed(nothingHeardMessage));
    });

    /** Testing rule 11: seeded long dictations of random chunks, each refused, down for good, or
     * failing a few times by server error or dropped connection, at random latencies, fed in packets
     * that interleave with the answers. Whatever the order things happen in, what is pasted is
     * exactly the chunks before the first lost one, joined in order. */
    test("random chunk failures and timings paste exactly the chunks before the first lost one", { timeout: 120_000 }, async () => {
      for (let seed = 1; seed <= 8; seed += 1) {
        const rand = random(seed);
        const count = 2 + Math.floor(rand() * 4);
        const fates = Array.from({ length: count }, (): "refused" | "down" | number => {
          const fate = rand();
          return fate < 0.12 ? "refused" : fate < 0.24 ? "down" : Math.floor(rand() * 3);
        });
        const timing = random(seed * 7_919);
        const backend = new ChunkBackend(async (chunk, attempt) => {
          await sleep(timing() * 15);
          const fate = fates[chunk];
          if (fate === "refused") return refused;
          if (fate === "down") return serverError;
          if (fate !== undefined && attempt < fate) return timing() < 0.5 ? serverError : "network";
          return part(chunk);
        });
        const { controller, capture, pastes } = makeLong(backend);
        const audio = pausedSpeech(seed * 31, ...Array.from({ length: count }, (_, index) => (index === count - 1 ? 2 + rand() * 5 : 11 + rand() * 8)));

        await startHearing(controller, capture, new Float32Array(0));
        for (let offset = 0; offset < audio.length; offset += config.audioChunkFrames * 40) {
          capture.feed(audio.subarray(offset, offset + config.audioChunkFrames * 40));
          await sleep(timing() * 3);
        }
        controller.handle("finish");

        expect(await eventually(() => settled(controller)), `seed ${seed}`).toBe(true);
        const lost = fates.findIndex((fate) => typeof fate === "string");
        // Every chunk up to the first lost one was sent; the ones after it may be canceled first.
        if (lost === -1) expect(backend.chunks, `seed ${seed}`).toBe(count);
        else expect(backend.chunks, `seed ${seed}`).toBeGreaterThanOrEqual(lost + 1);
        const kept = Array.from({ length: lost === -1 ? count : lost }, (_, chunk) => `Part ${chunk}.`);
        if (lost === -1) {
          expect(pastes, `seed ${seed}`).toEqual([kept.join(" ")]);
          expect(controller.phase, `seed ${seed}`).toEqual(idle);
        } else if (lost === 0) {
          expect(pastes, `seed ${seed}`).toEqual([]);
          expect(controller.phase.kind, `seed ${seed}`).toBe("failed");
        } else {
          // The end lost, what came before it goes in as any dictation's text, nothing said of the end.
          expect(pastes, `seed ${seed}`).toEqual([kept.join(" ")]);
          expect(controller.phase, `seed ${seed}`).toEqual(idle);
        }
        // Nothing is left running once it is done.
        expect(await eventually(() => backend.inFlight === 0), `seed ${seed}`).toBe(true);
      }
    });
  });
});
