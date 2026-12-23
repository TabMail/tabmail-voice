// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { screen as blankScreen } from "../support/screens.js";
import { handBack } from "../support/browserSignIn.js";
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import type { ConnectorTool } from "../../src/core/agent/connectors/contract.js";
import { connectorIDs } from "../../src/core/agent/connectors/index.js";
import { mailtoURL } from "../../src/core/agent/connectors/email.js";
import type { AudioCapture } from "../../src/core/audio/recorder.js";
import * as config from "../../src/core/config.js";
import type { DictationHotkey } from "../../src/core/hotkey/bindings.js";
import { acknowledgements, sourceLine } from "../../src/core/ui/acknowledgements.js";
import { aiOffLine, resetCopyPath, unsavedBecauseOf } from "../../src/core/ui/fileProblems.js";
import { optedOutOfAILine, optedOutOfAIMemoryLine } from "../../src/core/settings.js";
import type { Rect } from "../../src/core/ui/overlayGeometry.js";
import type { MemoryPageState } from "../../src/core/memory/page.js";
import type { PersonalizationState } from "../../src/core/personalization/page.js";
import { memoryRow, type MemorySearch } from "../../src/core/memory/store.js";
import { bundledEngine } from "../../src/core/privacyFilter/loop.js";
import { keyedId } from "../../src/core/privacyFilter/module/privacyFilter/keyedId.js";
import { memoryFolders } from "../../src/main/native/memoryHelper.js";
import { channels, type SettingsState } from "../../src/shared/ipc.js";
import { deferred, eventually, plainRequest, toolSettings, testRecorder } from "../support/stubs.js";

/** A completions request with nothing to hide. */
const hello = { role: "user", content: "hello", vars: {} };

/** The texts of bullets as Settings shows them. */
function texts(bullets: readonly { text: string }[] | undefined): string[] {
  return (bullets ?? []).map((bullet) => bullet.text);
}

/** The signal a tool runs with: a request never canceled. */
const signal = new AbortController().signal;

/** The main process as the app wires it, over stand-ins for Electron, the helpers and the
 * controller: which helper a dictation's microphone runs in, and what a restarted helper does.
 * Nothing reaches the network, the Keychain, the microphone or the desktop. */
const app = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, argument: unknown) => unknown>(),
  listeners: new Map<string, ((...args: unknown[]) => void)[]>(),
  /** The app's own events (`before-quit`), by name. */
  appEvents: new Map<string, (...args: unknown[]) => void>(),
  credential: null as string | null,
  /** The privacy-key service's items, by account: apart from the sign-in item `credential` holds. */
  privacyKeys: new Map<string, string>(),
  refusesRead: false,
  refusesDelete: false,
  helpers: new Map<string, { options: { name: string; executable: string; args?: string[]; restartExitCode?: number; stopTimeout?: number }; lifecycle: string[]; ended: Promise<void>; restart: () => void; onStart: (() => void) | undefined; onExit: (() => void) | undefined; requests: { method: string; params: unknown; signal?: AbortSignal }[]; timeouts: Map<string, number | undefined>; events: Map<string, (message: Record<string, unknown>) => void>; hold: boolean; unanswered: { method: string; params: unknown; answer: (error?: Error) => void }[]; replies: Map<string, unknown> }>(),
  capture: null as AudioCapture | null,
  paste: null as ((text: string, signal: AbortSignal, target: number) => Promise<void>) | null,
  copy: null as ((text: string) => Promise<boolean>) | null,
  saveClipboard: null as (() => void) | null,
  corrections: undefined as { watch(target: number, pasted: string): void; stop(): void } | undefined,
  frontmostApp: undefined as (() => Promise<number | null>) | undefined,
  inputIsBluetooth: undefined as (() => boolean) | undefined,
  useWords: undefined as ((texts: readonly string[]) => void) | undefined,
  /** The dictation settings snapshot and the last-recording callback, as the app gave the controller. */
  dictationSettings: null as (() => { keepsRecording: boolean }) | null,
  keepRecording: undefined as ((wav: Uint8Array) => void) | undefined,
  prewarms: 0,
  /** The paste history the controller was given, what went on the clipboard, the history window's
   * openings, moves and closings, and each time the app was hidden. */
  history: null as { add(text: string): void; entries: readonly { id: number; text: string }[] } | null,
  clipboard: [] as string[],
  /** The clipboard refuses the next write. */
  clipboardFails: false,
  historyWindow: [] as string[],
  hides: 0,
  /** The codes `app.exit` was called with. */
  exits: [] as number[],
  /** How often the app asked Electron to quit. */
  quits: 0,
  /** The windows other than the overlay that are open. */
  openWindows: [] as string[],
  /** How often the app asked for a dead overlay page to be loaded again (`Windows.reloadDeadOverlay`). */
  overlayReloads: 0,
  /** What the history window does when it loses the focus. */
  historyBlur: null as (() => void) | null,
  /** The paste history as the app made it: whether it is open and has the focus, and what it calls as
   * it closes (Electron's `close` event). */
  historyOpen: false,
  historyFocused: false,
  historyClosed: null as ((focused: boolean) => void) | null,
  audioCommands: [] as unknown[],
  placementAreas: [] as (Rect | null | undefined)[],
  overlay: null as { caret: () => Rect | null; opensUpward: boolean; bubblesFitUnder: boolean; chatPlacement: object | null; onPlace: (() => void) | undefined; updates: [string, boolean][]; heights: number[]; pointers: boolean[]; tips: boolean[]; drags: unknown[]; isTakingClicks: boolean; hitTest?: string } | null,
  controller: null as { connectors: string[]; recentBubbles: string[]; runningBubble: string | null; chat: object | null; onChatChange: ((isOpen: boolean) => void) | undefined; onPhaseChange: ((phase: { kind: string }) => void) | undefined; onNothingListening: (() => void) | undefined; onShowHistory: (() => void) | undefined; calls: string[]; phase: object; tip: string | null; observers: (() => void)[] } | null,
  stored: new Map<string, unknown>(),
  /** Every file a store was opened on, by path, with its values (the preferences file's are `stored`). */
  files: new Map<string, Map<string, unknown>>(),
  /** Whether the preferences file can't be written: a value set is held, and reported unsaved. */
  savesFail: false,
  /** The folders launch made the user's alone (root ADR-035). */
  restrictedFolders: [] as string[],
  /** Why a file couldn't be read at launch, by its path: none is saved to (`JSONFileStore.problem`). */
  problems: new Map<string, import("../../src/core/util/keyValueStore.js").StoreProblem>(),
  /** The files not there at launch, by path (`JSONFileStore.isNew`). */
  missingFiles: new Set<string>(),
  /** The files shown in Finder. */
  shownFiles: [] as string[],
  /** The files `shell.openPath` opened (Play Last Recording). */
  openedFiles: [] as string[],
  opened: [] as string[],
  openFailure: null as Error | null,
  emailHandler: "",
  connectorTools: [] as ConnectorTool[],
  scripts: [] as { source: string; args: readonly string[] }[],
  /** `app.getPath("appData")`, where VS Code keeps its settings; null for none. */
  appData: null as string | null,
  /** `app.getPath("userData")`, the app's own folder (memory's is in it). */
  userData: "/nonexistent",
  /** The writing style and knowledge base the controller was given (ADR-DESK-063). */
  prompts: null as import("../../src/core/personalization/prompts.js").UserPrompts | null,
  /** Memory as the app made it: a stand-in that keeps it in a list. */
  memory: null as (import("../support/fakeMemory.js").FakeMemory & { options: { directory: string }; stops: number; ended: Promise<void> }) | null,
  /** The full name `voice-macos` gives for the account; null for a reply without one. */
  fullName: null as string | null,
  /** The main helper's `wordFrequencies` answer: by default "Today" is an everyday word, every other unseen. */
  wordFrequencies: null as ((params: { folder: string; words: string[] }) => unknown) | null,
  /** The tray menu's actions and state, as the app gives them. */
  trayActions: null as { showWelcome: () => void; showSettings: () => void; showFileProblem: (file: import("../../src/core/ui/fileProblems.js").StoredFile) => void; checkForUpdates: () => void; installUpdate: () => void; debug: { showLastScreenContext: () => void; hasLastRecording: () => boolean; playLastRecording: () => void; showLogFile: () => void; showsSmokeTip: () => boolean; toggleSmokeTip: () => void } } | null,
  /** The windows the app asked to bring forward, in order. */
  presented: [] as string[],
  /** Every request that reached the network (`liveTransport`), by URL. */
  requests: [] as string[],
  /** Holds each request that reached the network until it resolves (a request on its way). */
  requestGate: null as (() => Promise<void>) | null,
  /** What a transcription that reaches the network hears, answered as the backend does; null, it
   * fails as every other request does. */
  heard: null as string | null,
  /** The backend clients the app gives the dictation controller. */
  backend: null as {
    warmUp: (baseURL: string, accessToken: string) => Promise<void>;
    makeTranscriptionClient: (baseURL: string) => import("../../src/core/backend/transcription.js").TranscriptionClient;
    makeCompletionsClient: (baseURL: string) => import("../../src/core/backend/completions.js").CompletionsClient;
    wordFrequencies: (words: readonly string[]) => Promise<import("../../src/core/dictionary/contextTerms.js").WordFrequencies>;
  } | null,
  trayState: null as (() => { update: unknown; fileProblems?: unknown; hasConsented?: unknown; optsOutOfAI?: unknown }) | null,
  /** A packaged build, which updates itself (ADR-DESK-041); a debug build otherwise. */
  packaged: false,
  /** `app.getVersion()`. */
  version: "0.0.0",
  /** `electron-updater`'s `autoUpdater` as the app last got it. */
  autoUpdater: null as (import("node:events").EventEmitter & { kind: string; autoDownload: boolean; autoInstallOnAppQuit: boolean; allowDowngrade: boolean; disableWebInstaller: boolean; verifyUpdateCodeSignature: unknown; logger: unknown; requestHeaders: Record<string, string> | null; feed: unknown; checks: number; installs: number; installedWith: unknown[] }) | null,
  /** Electron's own `autoUpdater` (Squirrel.Mac) as the app last got it. */
  squirrel: null as import("node:events").EventEmitter | null,
  /** How often the app refreshed its tray menu. */
  trayUpdates: 0,
  /** The application menu the app set, as its template; null for none set. */
  applicationMenu: null as unknown[] | null,
  /** The message boxes shown, and the button each is answered with. */
  dialogs: [] as Record<string, unknown>[],
  /** For each message box, whether the app's commands were wired by then: launch was done. */
  dialogsAfterLaunch: [] as boolean[],
  dialogResponse: 1,
  /** Answers for the next dialogs, in order, before `dialogResponse`. */
  /** Answers held back until a test resolves them, as a dialog left open. */
  dialogResponses: [] as (number | Promise<number>)[],
  /** The files the factory reset moved aside, and where. */
  movedAside: [] as { path: string; aside: string }[],
  moveAsideFails: false,
  /** The open dialogs shown, and what the user picks in the next one (null: canceled). */
  openDialogs: [] as Record<string, unknown>[],
  pickedPath: null as string | null,
  /** The relay connections Device Sync opened, in order; whether the app closed each. */
  syncSockets: [] as { url: string; closed: boolean }[],
  /** Device Sync's connect pass requests (`/ws/pass`), each answered with a pass: kept apart from
   * `requests`, as the relay's sockets are. */
  passRequests: [] as { url: string; authorization: string | undefined }[],
  /** Electron's `powerMonitor` events, by name, and what `net.isOnline` says. */
  powerEvents: new Map<string, () => void>(),
  online: true,
}));

vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    // A fresh one for each test's launch: the mocked module outlives `vi.resetModules`.
    get autoUpdater() {
      app.squirrel ??= new EventEmitter();
      return app.squirrel;
    },
    app: {
      commandLine: { appendSwitch: vi.fn() },
      get isPackaged() {
        return app.packaged;
      },
      focus() {},
      requestSingleInstanceLock: () => true,
      whenReady: () => Promise.resolve(),
      getPath: (name: string) => (name === "appData" && app.appData !== null ? app.appData : name === "userData" ? app.userData : "/nonexistent"),
      getAppPath: () => "/nonexistent",
      getVersion: () => app.version,
      getApplicationNameForProtocol: () => app.emailHandler,
      dock: { hide() {} },
      on: (event: string, handler: (...args: unknown[]) => void) => {
        app.appEvents.set(event, handler);
      },
      quit() {
        app.quits += 1;
      },
      exit: (code: number) => {
        app.exits.push(code);
      },
      getLoginItemSettings: () => ({ openAtLogin: false }),
      hide: () => {
        app.hides += 1;
      },
    },
    BrowserWindow: { getFocusedWindow: () => null },
    Menu: {
      buildFromTemplate: (template: unknown[]) => template,
      setApplicationMenu: (menu: unknown[] | null) => {
        app.applicationMenu = menu;
      },
    },
    clipboard: {
      writeText: async (text: string) => {
        if (app.clipboardFails) throw new Error("the clipboard is busy");
        app.clipboard.push(text);
      },
    },
    screen: { screenToDipRect: (_window: unknown, rect: Rect) => rect, getCursorScreenPoint: () => ({ x: 100, y: 100 }), getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }) },
    session: { defaultSession: { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} } },
    powerMonitor: { on: (event: string, handler: () => void) => app.powerEvents.set(event, handler) },
    net: { isOnline: () => app.online },
    shell: {
      showItemInFolder: (path: string) => void app.shownFiles.push(path),
      openPath: async (path: string) => {
        app.openedFiles.push(path);
        return "";
      },
      openExternal: async (url: string) => {
        if (app.openFailure) throw app.openFailure;
        app.opened.push(url);
      },
    },
    systemPreferences: {},
    dialog: {
      showMessageBox: async (options: Record<string, unknown>) => {
        app.dialogs.push(options);
        app.dialogsAfterLaunch.push(app.handlers.has(channels.command));
        return { response: await (app.dialogResponses.shift() ?? app.dialogResponse) };
      },
      showOpenDialog: async (options: Record<string, unknown>) => {
        app.openDialogs.push(options);
        return app.pickedPath === null ? { canceled: true, filePaths: [] } : { canceled: false, filePaths: [app.pickedPath] };
      },
    },
    ipcMain: {
      handle: (channel: string, handler: (event: unknown, argument: unknown) => unknown) => app.handlers.set(channel, handler),
      on() {},
    },
  };
});
vi.mock("electron-updater", async () => {
  const { EventEmitter } = await import("node:events");
  class FakeAutoUpdater extends EventEmitter {
    kind = "mac";
    autoDownload = false;
    autoInstallOnAppQuit = false;
    allowDowngrade = true;
    disableWebInstaller = false;
    verifyUpdateCodeSignature: unknown = "the library's";
    logger: unknown = "the console";
    requestHeaders: Record<string, string> | null = null;
    checks = 0;
    installs = 0;
    installedWith: unknown[] = [];
    feed: unknown = null;
    setFeedURL(options: unknown) {
      this.feed = options;
    }
    checkForUpdates() {
      this.checks += 1;
      return new Promise(() => {});
    }
    quitAndInstall(...args: unknown[]) {
      this.installs += 1;
      this.installedWith = args;
    }
  }
  /** Windows' and Linux's updaters, which the app makes itself: the test reaches the last one made. */
  class NsisUpdater extends FakeAutoUpdater {
    constructor() {
      super();
      this.kind = "nsis";
      app.autoUpdater = this;
    }
  }
  /** The Linux AppImage's: it installs by replacing the AppImage, and says whether it did. */
  class AppImageUpdater extends FakeAutoUpdater {
    constructor() {
      super();
      this.kind = "appimage";
      app.autoUpdater = this;
    }
    install(...args: unknown[]) {
      this.installs += 1;
      this.installedWith = args;
      return true;
    }
  }
  // A fresh one for each test's launch: the mocked module outlives `vi.resetModules`.
  return {
    NsisUpdater,
    AppImageUpdater,
    get autoUpdater() {
      app.autoUpdater ??= new FakeAutoUpdater();
      return app.autoUpdater;
    },
  };
});
vi.mock("@napi-rs/keyring", () => ({
  Entry: class {
    /** The privacy-key service's account, or null for the sign-in item. */
    private readonly keyAccount: string | null;

    constructor(service: string, account: string) {
      this.keyAccount = service === "ai.tabmail.voice.privacy-key" ? account : null;
    }

    getPassword(): string | null {
      if (this.keyAccount !== null) return app.privacyKeys.get(this.keyAccount) ?? null;
      if (app.refusesRead) throw new Error("locked");
      return app.credential;
    }
    getSecret(): number[] | null {
      const stored = app.credential;
      if (stored === null) return null;
      return [...(stored.startsWith("binary:") ? Buffer.from(stored.slice(7), "base64") : Buffer.from(stored, "utf16le"))];
    }
    setSecret(value: Uint8Array): void {

      app.credential = `binary:${Buffer.from(value).toString("base64")}`;
    }
    setPassword(value: string): void {
      if (this.keyAccount !== null) app.privacyKeys.set(this.keyAccount, value);
      else app.credential = value;
    }
    deletePassword(): boolean {
      if (app.refusesDelete) throw new Error("denied");
      const had = app.credential !== null;
      app.credential = null;
      return had;
    }
  },
}));
vi.mock("../../src/core/backend/http.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/core/backend/http.js")>()),
  liveTransport: async (request: { url: string; headers: Record<string, string> }) => {
    if (request.url.endsWith("/ws/pass")) {
      app.passRequests.push({ url: request.url, authorization: request.headers.Authorization });
      return { status: 200, headers: {}, body: JSON.stringify({ pass: `pass-${app.passRequests.length}` }) };
    }
    app.requests.push(request.url);
    await app.requestGate?.();
    const heard = app.heard;
    if (heard !== null && request.url.endsWith(`/${config.transcribePath}`)) return { status: 200, headers: {}, body: JSON.stringify({ text: heard }) };
    throw new Error("no network in tests");
  },
}));
vi.mock("../../src/main/storage/jsonFileStore.js", async () => {
  const { join } = await import("node:path");
  return {
    /** The data folders made the user's alone (`restrictDataFolder`), in order. */
    restrictDataFolder: (path: string) => app.restrictedFolders.push(path),
    /** Each file its own values, kept across launches: the app folder's preferences file is
     * `app.stored`, any other is in `app.files` by its path. As the real store, one that couldn't be
     * read (`app.problems`) starts at the defaults and keeps what is set for this launch only. */
    JSONFileStore: class {
      private values: Map<string, unknown>;
      private readonly file: Map<string, unknown>;
      private wasReset = false;
      problem: import("../../src/core/util/keyValueStore.js").StoreProblem | undefined;
      readonly isNew: boolean;
      constructor(private readonly path: string) {
        this.isNew = app.missingFiles.has(path);
        const file = path === join(app.userData, "settings.json") ? app.stored : (app.files.get(path) ?? new Map<string, unknown>());
        app.files.set(path, file);
        this.file = file;
        this.problem = app.problems.get(path);
        this.values = this.problem === undefined ? file : new Map<string, unknown>();
      }
      /** As the real store: the file moved aside (`app.movedAside`), the store afresh and saved again;
       * `app.moveAsideFails` makes the move fail, changing nothing. */
      moveAside(aside: string) {
        if (this.problem === undefined || app.moveAsideFails) throw new Error("not moved");
        app.movedAside.push({ path: this.path, aside });
        this.wasReset = true;
        this.file.clear();
        this.values = this.file;
        this.problem = undefined;
      }
      get(key: string) {
        // Set up, unless a test stores otherwise or the file was reset.
        if (key === "hasFinishedWelcome" && this.values === app.stored && !app.stored.has(key) && !this.wasReset) return true;
        return this.values.get(key);
      }
      set(key: string, value: unknown) {
        this.values.set(key, value);
        return this.problem === undefined && !app.savesFail;
      }
      setAll(values: Record<string, unknown>) {
        for (const [key, value] of Object.entries(values)) {
          if (value === undefined) this.values.delete(key);
          else this.values.set(key, value);
        }
        return this.problem === undefined && !app.savesFail;
      }
      remove(key: string) {
        this.values.delete(key);
      }
    },
  };
});
vi.mock("../../src/main/native/macos/osascript.js", () => ({
  osascript: {
    run: async (source: string, args: readonly string[]) => {
      app.scripts.push({ source, args });
      return "";
    },
  },
}));
// Device Sync's relay is never reached: each connection is noted.
vi.mock("../../src/main/deviceSyncSocket.js", () => ({
  deviceSyncSocket: () => (url: string) => {
    const socket = { url, closed: false };
    app.syncSockets.push(socket);
    return { send() {}, close: () => void (socket.closed = true) };
  },
}));
vi.mock("../../src/main/storage/logFile.js", () => ({
  LogFile: class {
    append() {}
    async flush() {}
  },
}));
vi.mock("../../src/core/onboarding/permissions.js", () => ({
  PermissionsModel: class {
    microphone = "granted";
    accessibilityTrusted = true;
    observe() {
      return () => {};
    }
    startPollingAccessibility() {}
    refresh() {}
  },
}));
vi.mock("../../src/core/agent/connectors/thunderbird/emailClient.js", () => ({
  EmailClient: class {
    static hasTabMail() {
      return false;
    }
    static resolve() {
      return null;
    }
  },
}));
vi.mock("../../src/main/native/helperClient.js", () => ({
  HelperClient: class {
    onStart: (() => void) | undefined;
    onExit: (() => void) | undefined;
    readonly requests: { method: string; params: unknown; signal?: AbortSignal }[] = [];
    readonly events = new Map<string, (message: Record<string, unknown>) => void>();
    constructor(readonly options: { name: string; executable: string; args?: string[]; restartExitCode?: number; stopTimeout?: number }) {
      app.helpers.set(options.name, this);
      this.replies.set("captureTarget", { window: options.name === "voice-screen-reader" ? "00000000-0000-0000-0000-000000000001" : 42, pid: 42 });
      this.replies.set("preparePaste", { transaction: 7 });
      this.replies.set("wordFrequencies", (params: { folder: string; words: string[] }) => app.wordFrequencies?.(params) ?? {
        zipf: params.words.map((word) => (word.toLowerCase() === "today" ? 56 : 0)),
      });
    }
    /** "start", "stop" and "restart", as the app called them. */
    readonly lifecycle: string[] = [];
    on(event: string, handler: (message: Record<string, unknown>) => void) {
      this.events.set(event, handler);
    }
    // As the real client: `onStart` runs as it starts, even with no executable to spawn.
    start() {
      this.lifecycle.push("start");
      this.onStart?.();
    }
    /** What `stop` answers: ended at once, unless the test holds it. */
    ended: Promise<void> = Promise.resolve();
    stop() {
      this.lifecycle.push("stop");
      return this.ended;
    }
    restart() {
      this.lifecycle.push("restart");
    }
    /** While set, a request waits until the test answers it, as a helper still applying it. */
    hold = false;
    readonly unanswered: { method: string; params: unknown; answer: (error?: Error) => void }[] = [];
    /** The helper's answer to a method, where the test gives one. */
    readonly replies = new Map<string, unknown>();
    /** How long each method's last request waits for its answer, as the app asked (none: the client's default). */
    readonly timeouts = new Map<string, number | undefined>();
    async request(method: string, params?: unknown, timeout?: number, signal?: AbortSignal) {
      // As the real client: a helper not started yet refuses at once, and what it refused never reached
      // it, so it isn't recorded (a request recorded before the refusal would let a test count an ask
      // that was never answered).
      if (method === "wordFrequencies" && !this.lifecycle.includes("start")) throw new Error("wordFrequencies: exited");
      this.requests.push({ method, params, ...(signal && { signal }) });
      this.timeouts.set(method, timeout);
      if (this.hold) await new Promise<void>((resolve, reject) => this.unanswered.push({ method, params, answer: (error) => (error ? reject(error) : resolve()) }));
      if (method === "fullUserName" && app.fullName !== null) return { name: app.fullName };
      if (typeof this.replies.get(method) === "function") return (this.replies.get(method) as (params: unknown) => unknown)(params);
      return this.replies.has(method) ? this.replies.get(method) : { value: null, events: [], calendars: [], contacts: [], items: [] };
    }
  },
}));
vi.mock("../../src/main/native/memoryHelper.js", async (importOriginal) => {
  const { FakeMemory } = await import("../support/fakeMemory.js");
  return {
    ...(await importOriginal<typeof import("../../src/main/native/memoryHelper.js")>()),
    MemoryHelper: class extends FakeMemory {
      stops = 0;
      constructor(readonly options: { directory: string }) {
        super();
        app.memory = this;
      }
      /** What `stop` answers: ended at once, unless the test holds it. */
      ended: Promise<void> = Promise.resolve();
      stop() {
        this.stops += 1;
        return this.ended;
      }
    },
  };
});
vi.mock("../../src/core/dictation/controller.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/core/dictation/controller.js")>()),
  DictationController: class {
    constructor(dependencies: { warmUp: (baseURL: string, accessToken: string) => Promise<void>; makeTranscriptionClient: (baseURL: string) => import("../../src/core/backend/transcription.js").TranscriptionClient; makeCompletionsClient: (baseURL: string) => import("../../src/core/backend/completions.js").CompletionsClient; wordFrequencies: (words: readonly string[]) => Promise<import("../../src/core/dictionary/contextTerms.js").WordFrequencies>; capture: AudioCapture; copy: (text: string) => Promise<boolean>; saveClipboard: () => void; paste: (text: string, signal: AbortSignal, target: number) => Promise<void>; history: NonNullable<typeof app.history>; connectorTools: typeof app.connectorTools; corrections?: typeof app.corrections; frontmostApp: NonNullable<typeof app.frontmostApp>; inputIsBluetooth: NonNullable<typeof app.inputIsBluetooth>; useWords: NonNullable<typeof app.useWords>; settings: NonNullable<typeof app.dictationSettings>; prompts: NonNullable<typeof app.prompts>; keepRecording?: typeof app.keepRecording }) {
      app.dictationSettings = dependencies.settings;
      app.backend = dependencies;
      app.keepRecording = dependencies.keepRecording;
      app.capture = dependencies.capture;
      app.prompts = dependencies.prompts;
      app.history = dependencies.history;
      app.corrections = dependencies.corrections;
      app.frontmostApp = dependencies.frontmostApp;
      app.inputIsBluetooth = dependencies.inputIsBluetooth;
      app.useWords = dependencies.useWords;
      app.connectorTools = dependencies.connectorTools;
      app.paste = dependencies.paste;
      app.copy = dependencies.copy;
      app.saveClipboard = dependencies.saveClipboard;
      app.controller = this;
    }
    chat: object | null = null;
    onChatChange: ((isOpen: boolean) => void) | undefined;
    onPhaseChange: ((phase: { kind: string }) => void) | undefined;
    onNothingListening: (() => void) | undefined;
    onShowHistory: (() => void) | undefined;
    readonly calls: string[] = [];
    keepChatOpen() {
      this.calls.push("keepChatOpen");
    }
    async copyNotPasted() {
      this.calls.push("copyNotPasted");
    }
    dismissNotPasted() {
      this.calls.push("dismissNotPasted");
    }
    dismissTip(tip: string) {
      this.calls.push(`dismissTip ${tip}`);
    }
    closeChat() {
      this.calls.push("closeChat");
    }
    dismissChat() {
      this.calls.push("dismissChat");
    }
    answerConfirmation(confirmed: boolean) {
      this.calls.push(`answerConfirmation ${confirmed}`);
    }
    phase = { kind: "idle" };
    mode = "dictation";
    tools = [];
    connectors: string[] = [];
    recentBubbles: string[] = [];
    runningBubble: string | null = null;
    level = 0;
    language = null;
    tip: string | null = null;
    settings = { hotkey: "function" };
    emailAppPath = null;
    readonly observers: (() => void)[] = [];
    observe(observer: () => void) {
      this.observers.push(observer);
      return () => {};
    }
    prewarm() {
      app.prewarms += 1;
    }
  },
}));
vi.mock("../../src/main/overlayWindow.js", async (importOriginal) => ({
  shownPhase: (await importOriginal<typeof import("../../src/main/overlayWindow.js")>()).shownPhase,
  OverlayWindowController: class {
    opensUpward = false;
    bubblesFitUnder = true;
    chatPlacement: object | null = null;
    pillPlace = { pill: { x: 700, y: 600 }, workArea: { x: 0, y: 25, width: 1440, height: 875 }, bubblesUnder: true };
    onPlace: (() => void) | undefined;
    readonly updates: [string, boolean][] = [];
    readonly heights: number[] = [];
    readonly pointers: boolean[] = [];
    reveal = 7;
    readonly drawings: number[] = [];
    isTakingClicks = false;
    constructor(_window: unknown, readonly caret: () => Rect | null, readonly place?: (area: Rect) => Rect | null, _fallback?: unknown, readonly hitTest?: string) {
      app.overlay = this;
    }
    refreshPlacement() {
      app.placementAreas.push(this.place?.({ x: 0, y: 0, width: 1440, height: 900 }));
    }
    update(phase: { kind: string }, chatOpen = false) {
      this.updates.push([phase.kind, chatOpen]);
    }
    fitChat(height: number) {
      this.heights.push(height);
    }
    drawn(reveal: number) {
      this.drawings.push(reveal);
    }
    pointerOver(over: boolean) {
      this.pointers.push(over);
    }
    readonly tips: boolean[] = [];
    tipShown(shown: boolean) {
      this.tips.push(shown);
    }
    readonly drags: unknown[] = [];
    startChatDrag() {
      this.drags.push("start");
    }
    dragChat(delta: { x: number; y: number }) {
      this.drags.push(delta);
    }
  },
}));
vi.mock("../../src/main/tray.js", () => ({
  TrayMenu: class {
    constructor(_resources: string, state: () => { update: unknown; fileProblems?: unknown }, actions: NonNullable<typeof app.trayActions>) {
      app.trayActions = actions;
      app.trayState = state;
    }
    update() {
      app.trayUpdates += 1;
    }
  },
}));
vi.mock("../../src/main/windows.js", () => ({
  Windows: class {
    constructor(readonly state: (name: string) => unknown) {}
    overlay() {
      return {};
    }
    reloadDeadOverlay() {
      app.overlayReloads += 1;
    }
    audio() {
      return { webContents: { isLoading: () => false, send: (_channel: string, command: unknown) => app.audioCommands.push(command) } };
    }
    push(name: string) {
      for (const listener of app.listeners.get("voice:state") ?? []) listener({}, name, this.state(name));
    }
    isOpen(name: string) {
      return app.openWindows.includes(name);
    }
    showWelcome() {
      app.presented.push("welcome");
    }
    showSettings() {
      app.presented.push("settings");
    }
    showContextDebug() {
      app.presented.push("contextDebug");
    }
    showHistory(bounds: { x: number; y: number; width: number; height: number }, onBlur: () => void, onClose: (focused: boolean) => void) {
      app.historyBlur = onBlur;
      app.historyClosed = onClose;
      app.historyOpen = true;
      app.historyFocused = true;
      app.historyWindow.push(`show ${bounds.x},${bounds.y} ${bounds.width}x${bounds.height}`);
    }
    fitHistory(bounds: { height: number }) {
      app.historyWindow.push(`history height ${bounds.height}`);
    }
    close(name: string) {
      if (name !== "history") return;
      app.historyWindow.push("close");
      if (!app.historyOpen) return;
      app.historyOpen = false;
      app.historyClosed?.(app.historyFocused);
    }
  },
}));

/** Launches the main process on `platform`. */
const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
const execPathDescriptor = Object.getOwnPropertyDescriptor(process, "execPath")!;
const archDescriptor = Object.getOwnPropertyDescriptor(process, "arch")!;

/** A key-down's target capture, which also asks that target's caret, then a pause for the caret's
 * answer: the hold's place is known after it. */
async function captureAndPlace(): Promise<void> {
  await app.frontmostApp!();
  for (let i = 0; i < 16; i++) await new Promise<void>(queueMicrotask);
}

async function launch(platform: NodeJS.Platform, linuxExecutable = "/opt/TabMail Voice/tabmail-voice"): Promise<void> {
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  // A Linux app runs from a POSIX path, whatever machine runs the tests (the Windows release build too).
  if (platform === "linux") Object.defineProperty(process, "execPath", { value: linuxExecutable, configurable: true });
  vi.resetModules();
  await import("../../src/main/index.js");
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** Signing in through the browser (ADR-DESK-070) as the website would: Sign In with TabMail, then the browser's
 * redirect to the listener the opened page names, with `user`'s session sealed to its key. The listener's answer
 * (303 to the website's done page, `?failed=1` when the session was not adopted) and the page opened. */
async function signInThroughBrowser(user: { id: string; email: string }): Promise<{ status: number; location: string | undefined; opened: string }> {
  const before = app.opened.length;
  expect(await send({ type: "startSignIn" })).toEqual({ error: null });
  await vi.waitFor(() => expect(app.opened.length).toBe(before + 1));
  const opened = app.opened.at(-1) ?? "";
  const session = { access_token: "access-signed-in", refresh_token: "refresh-signed-in", expires_at: Math.floor(Date.now() / 1000) + 3600, user };
  return { ...(await handBack(opened, session)), opened };
}

/** The sign-in state of each Settings state main pushes to the windows, repeats in a row taken once. */
function recordSignInPushes(): SettingsState["signIn"][] {
  const pushed: SettingsState["signIn"][] = [];
  app.listeners.set("voice:state", [(_event, name, pushedState) => {
    const signIn = (pushedState as SettingsState).signIn;
    if (name === "settings" && JSON.stringify(signIn) !== JSON.stringify(pushed.at(-1))) pushed.push(signIn);
  }]);
  return pushed;
}

afterEach(() => {
  // A test that stands in another platform or architecture never restores it itself: one that timed out would
  // restore it later, in the middle of the next test.
  if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor);
  Object.defineProperty(process, "execPath", execPathDescriptor);
  Object.defineProperty(process, "arch", archDescriptor);
  app.handlers.clear();
  app.listeners.clear();
  app.appEvents.clear();
  app.helpers.clear();
  app.capture = null;
  app.paste = null;
  app.copy = null;
  app.saveClipboard = null;
  app.corrections = undefined;
  app.frontmostApp = undefined;
  app.useWords = undefined;
  app.prewarms = 0;
  app.history = null;
  app.clipboard = [];
  app.clipboardFails = false;
  app.historyWindow = [];
  app.hides = 0;
  app.overlayReloads = 0;
  app.openWindows = [];
  app.historyBlur = null;
  app.historyOpen = false;
  app.historyFocused = false;
  app.historyClosed = null;
  app.audioCommands = [];
  app.placementAreas = [];
  app.overlay = null;
  app.controller = null;
  app.stored.clear();
  app.files.clear();
  app.savesFail = false;
  app.restrictedFolders = [];
  app.problems.clear();
  app.missingFiles.clear();
  app.shownFiles = [];
  app.openedFiles = [];
  app.opened = [];
  app.requests = [];
  app.requestGate = null;
  app.heard = null;
  app.openFailure = null;
  app.connectorTools = [];
  app.scripts = [];
  if (app.appData !== null) rmSync(app.appData, { recursive: true, force: true });
  app.appData = null;
  if (app.userData !== "/nonexistent") rmSync(app.userData, { recursive: true, force: true });
  app.userData = "/nonexistent";
  app.memory = null;
  app.prompts = null;
  app.fullName = null;
  app.wordFrequencies = null;
  app.trayActions = null;
  app.dictationSettings = null;
  app.keepRecording = undefined;
  app.presented = [];
  app.trayState = null;
  app.packaged = false;
  app.version = "0.0.0";
  app.credential = null;
  app.privacyKeys.clear();
  app.autoUpdater = null;
  app.squirrel = null;
  app.trayUpdates = 0;
  app.dialogs = [];
  app.dialogsAfterLaunch = [];
  app.dialogResponse = 1;
  app.dialogResponses = [];
  app.movedAside = [];
  app.moveAsideFails = false;
  app.exits = [];
  app.quits = 0;
  app.openDialogs = [];
  app.pickedPath = null;
  app.syncSockets = [];
  app.passRequests = [];
  app.powerEvents.clear();
  app.online = true;
});

/** Sends `command` to the main process as a window would. */
function send(command: unknown): Promise<unknown> {
  return Promise.resolve(app.handlers.get(channels.command)?.({}, command));
}

/** A session stored in the Keychain, as an account signed in before launch has. */
function signInStored(id = "user", email = "tester@example.com"): void {
  app.credential = JSON.stringify({ access_token: "access", refresh_token: "refresh", expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id, email } });
}

describe("main process wiring", () => {
  /** Screen terms are the words the word list the app ships doesn't see often (ADR-DESK-038, amended
   * 2026-11-05): the controller's `wordFrequencies` asks the main helper with the list's folder (in the
   * app's resources when packaged, the source tree's otherwise), and launch has the list read with an
   * empty ask. */
  test.each(["darwin", "win32", "linux"] as const)("on %s the controller's word frequencies are the main helper's answer", async (platform) => {
    await launch(platform);
    const helper = app.helpers.get(platform === "darwin" ? "voice-macos" : platform === "win32" ? "voice-windows" : "voice-linux")!;
    const asks = () => helper.requests.filter((request) => request.method === "wordFrequencies").map((request) => request.params);
    const folder = join("/nonexistent", "native", "shared", "dictionary");
    expect(await eventually(() => asks().length === 1)).toBe(true);
    expect(asks()).toEqual([{ folder, words: [] }]);
    const { wordFrequencies: frequencies } = app.backend!;
    expect(await frequencies(["Today", "Xyvora"])).toEqual(new Map([["Today", 56], ["Xyvora", 0]]));
    expect(asks()).toEqual([
      { folder, words: [] },
      { folder, words: ["Today", "Xyvora"] },
    ]);
    app.wordFrequencies = () => ({ zipf: ["56"] });
    await expect(frequencies(["Today"])).rejects.toThrow("Invalid wordFrequencies reply.");
  });

  test("a packaged app asks with the list in its resources", async () => {
    app.packaged = true;
    Object.defineProperty(process, "resourcesPath", { value: "/nonexistent", configurable: true });
    await launch("darwin");
    const helper = app.helpers.get("voice-macos")!;
    const asks = () => helper.requests.filter((request) => request.method === "wordFrequencies").map((request) => request.params);
    expect(await eventually(() => asks().length === 1)).toBe(true);
    expect(asks()).toEqual([{ folder: join("/nonexistent", "dictionary"), words: [] }]);
  });

test("the real capture pipeline reads the delayed captured identity in both scopes after focus changes", async () => {
  await launch("darwin");
  const reader = app.helpers.get("voice-screen-reader")!;
  const captured = { window: "00000000-0000-0000-0000-000000000001", pid: 42 };
  const identity = Promise.withResolvers<typeof captured>();
  reader.replies.set("captureTarget", identity.promise);
  let front = "Captured";
  reader.replies.set("readScreen", (params: { target?: typeof captured; wholeWindow?: boolean }) => blankScreen({
    appName: params.target?.window === captured.window ? "Captured" : front,
    renderedText: `${params.target?.window === captured.window ? "Captured" : front} ${params.wholeWindow ? "whole" : "shown"}`,
  }));
  const controller = app.controller as unknown as {
    captureContext: (policy: { apps: string[]; sites: string[] }, target: Promise<number | null>) => Promise<unknown>;
    captureWindow: (shown: Promise<unknown>) => Promise<unknown>;
  };
  const target = app.frontmostApp!();
  const shown = controller.captureContext({ apps: [], sites: [] }, target);
  expect(reader.requests.some(request => request.method === "readScreen")).toBe(false);
  front = "Competing";
  identity.resolve(captured);
  expect(await shown).toMatchObject({ renderedText: "Captured shown" });
  const whole = await controller.captureWindow(shown);
  expect(whole).toMatchObject({ renderedText: "Captured whole" });
  expect(JSON.stringify([await shown, whole])).not.toContain("Competing");
});


  test("shell geometry events move, hide and restore active overlay placement", async () => {
    await launch("win32");
    const helper = app.helpers.get("voice-windows")!;
    const emit = () => helper.events.get("shellGeometryChanged")?.({ event: "shellGeometryChanged" });
    helper.replies.set("shellExclusionBounds", [{ x: 0, y: 0, width: 700, height: 900 }]);
    emit();
    await vi.waitFor(() => expect(app.placementAreas).toEqual([{ x: 724, y: 0, width: 716, height: 900 }]));
    helper.replies.set("shellExclusionBounds", [{ x: 0, y: 0, width: 1440, height: 900 }]);
    emit();
    await vi.waitFor(() => expect(app.placementAreas.at(-1)).toBeNull());
    helper.replies.set("shellExclusionBounds", []);
    emit();
    await vi.waitFor(() => expect(app.placementAreas).toEqual([
      { x: 724, y: 0, width: 716, height: 900 }, null, { x: 0, y: 0, width: 1440, height: 900 },
    ]));
    const queries = () => helper.requests.filter((request) => request.method === "shellExclusionBounds").length;
    const before = queries();
    emit();
    await vi.waitFor(() => expect(queries()).toBe(before + 1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(app.placementAreas).toHaveLength(3);
  });

  /** Launching prepares the microphone ahead of the first dictation, once, on every platform: the
   * helper's prepared engine on macOS, the audio window's worklet elsewhere (through `onStart`,
   * which runs even where `voice-macos` can't spawn). */
  test.each(["darwin", "win32", "linux"] as const)("launching on %s prepares the microphone once", async (platform) => {
    await launch(platform);
    expect(app.prewarms).toBe(1);
  });

  /** In the Dock while Settings is open (ADR-DESK-065), the Mac app has the menu bar: its own menu,
   * File (Close Window, so Cmd-W closes the window in front, #298), Edit (copy and paste in the fields)
   * and Window, never Electron's default with its View (reload, developer tools) and Help (Electron's
   * website). Windows and Linux are left as they were. */
  test.each(["darwin", "win32", "linux"] as const)("the application menu on %s", async (platform) => {
    app.applicationMenu = null;
    await launch(platform);
    expect(app.applicationMenu).toEqual(platform === "darwin" ? [{ role: "appMenu" }, { role: "fileMenu" }, { role: "editMenu" }, { role: "windowMenu" }] : null);
  });

  /** A `voice-microphone` that (re)starts, as it does after each dictation, gets the
   * microphone prepared again, ahead of the next dictation; a `voice-macos` that does gets its
   * activator started, and leaves the microphone, which isn't its own, alone. The app starts
   * `voice-microphone` afresh at once when it exits with the code it ends itself with. */
  test("a restarted voice-microphone prepares the microphone again, and a restarted voice-macos only starts its activator", async () => {
    await launch("darwin");
    const microphone = app.helpers.get("voice-microphone");
    const helper = app.helpers.get("voice-macos");
    const before = app.prewarms;
    microphone?.onStart?.();
    expect(app.prewarms).toBe(before + 1);

    const activators = () => helper?.requests.filter((request) => request.method === "startActivator").length ?? 0;
    const started = activators();
    helper?.onStart?.();
    expect(app.prewarms).toBe(before + 1);
    expect(activators()).toBe(started + 1);
    expect(microphone?.options).toMatchObject({ restartExitCode: config.microphoneHelperRestartExitCode });
    expect(helper?.options).not.toHaveProperty("restartExitCode");
  });

  /** Every platform runs `voice-microphone`, a helper of its own (`voice-microphone.exe` on
   * Windows), started afresh at once when it exits with its restart code; a restart prepares the
   * microphone again, and a restart of the platform helper does not. */
  test.each(["win32", "linux"] as const)("on %s the microphone is voice-microphone's, prepared again when it restarts", async (platform) => {
    await launch(platform);
    const microphone = app.helpers.get("voice-microphone");
    expect(microphone?.options).toMatchObject({ restartExitCode: config.microphoneHelperRestartExitCode, executable: expect.stringMatching(platform === "win32" ? /voice-microphone\.exe$/ : /voice-microphone$/) });
    const before = app.prewarms;
    microphone?.onStart?.();
    expect(app.prewarms).toBe(before + 1);
    app.helpers.get(platform === "win32" ? "voice-windows" : "voice-linux")?.onStart?.();
    expect(app.prewarms).toBe(before + 1);
  });

  /** Settings › Dictation's microphone (owner, 2026-12-11): the devices `voice-microphone` lists are
   * read as Settings opens, and again when the helper restarts while Settings is open (on macOS a
   * headset connecting or going restarts it; on Windows and Linux a dictation ending or a pick does). A pick of a listed device is stored under the name the helper
   * gave it and named in every prepare and start, and restarts the helper so it prepares for it; an
   * ID the list did not hold changes nothing; "System setting" names none again. The same on every
   * platform whose helper lists its inputs. */
  test.each(["darwin", "win32", "linux"] as const)("on %s a picked microphone is named in each prepare and start, and restarts voice-microphone", async (platform) => {
    await launch(platform);
    const microphone = app.helpers.get("voice-microphone");
    if (!microphone || !app.capture) throw new Error("not launched");
    app.helpers.get(platform === "win32" ? "voice-windows" : "voice-macos")?.replies.set("emailApps", { systemDefault: null, installed: [] });
    microphone.replies.set("microphoneList", { devices: [
      { id: "AppleUSBAudioEngine:Example:1", name: "USB Microphone", bluetooth: false },
      { id: "00-11-22-33-44-55:input", name: "Headphones", bluetooth: true },
      { id: "", name: "Malformed", bluetooth: false },
    ] });
    const state = () => app.handlers.get(channels.getState)?.({}, "settings") as { microphones: unknown; microphone: unknown };
    // What reaches the Settings window: each settings state pushed, its devices.
    const pushed: unknown[] = [];
    app.listeners.set("voice:state", [(_event, name, pushedState) => { if (name === "settings") pushed.push((pushedState as { microphones: unknown }).microphones); }]);
    const lists = () => microphone.requests.filter((request) => request.method === "microphoneList").length;
    const restarts = () => microphone.lifecycle.filter((step) => step === "restart").length;
    const last = (method: string) => microphone.requests.filter((request) => request.method === method).at(-1)?.params;
    expect(state().microphones).toBeNull();
    expect(state().microphone).toBeNull();

    app.trayActions?.showSettings();
    await vi.waitFor(() => expect(state().microphones).toEqual([
      { id: "AppleUSBAudioEngine:Example:1", name: "USB Microphone", bluetooth: false },
      { id: "00-11-22-33-44-55:input", name: "Headphones", bluetooth: true },
    ]));
    expect(pushed.at(-1)).toEqual(state().microphones);
    // Not open: a restart lists nothing. Open: it lists again, and the new list reaches the window.
    microphone.onStart?.();
    expect(lists()).toBe(1);
    app.openWindows.push("settings");
    microphone.replies.set("microphoneList", { devices: [{ id: "AppleUSBAudioEngine:Example:1", name: "USB Microphone", bluetooth: false }] });
    microphone.onStart?.();
    expect(lists()).toBe(2);
    await vi.waitFor(() => expect(pushed.at(-1)).toEqual([{ id: "AppleUSBAudioEngine:Example:1", name: "USB Microphone", bluetooth: false }]));
    microphone.replies.set("microphoneList", { devices: [
      { id: "AppleUSBAudioEngine:Example:1", name: "USB Microphone", bluetooth: false },
      { id: "00-11-22-33-44-55:input", name: "Headphones", bluetooth: true },
    ] });
    microphone.onStart?.();
    await vi.waitFor(() => expect(pushed.at(-1)).toHaveLength(2));

    expect(await send({ type: "setMicrophone", id: "AppleUSBAudioEngine:Other:2" })).toEqual({ error: null });
    expect(state().microphone).toBeNull();
    expect(restarts()).toBe(0);
    // No pick ends the Bluetooth tip, a refused one nor a taken one (owner, 2026-12-17).
    expect(app.stored.get("tip.bluetoothMic.dismissed")).toBeUndefined();

    // The pick is stored before the helper restarts: the fresh helper's prepare (its `onStart`) reads it.
    const storedAtRestart: unknown[] = [];
    const restart = microphone.restart.bind(microphone);
    microphone.restart = () => {
      storedAtRestart.push(app.stored.get("microphone"));
      restart();
    };
    expect(await send({ type: "setMicrophone", id: "00-11-22-33-44-55:input" })).toEqual({ error: null });
    expect(app.stored.get("tip.bluetoothMic.dismissed")).toBeUndefined();
    expect(storedAtRestart).toEqual(["00-11-22-33-44-55:input"]);
    expect(state().microphone).toEqual({ id: "00-11-22-33-44-55:input", name: "Headphones" });
    expect(app.stored.get("microphone")).toBe("00-11-22-33-44-55:input");
    expect(restarts()).toBe(1);
    app.capture.prepare();
    expect(last("microphonePrepare")).toEqual({ device: "00-11-22-33-44-55:input" });
    app.capture.start(() => {}, () => {}, () => {});
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(last("microphoneStart")).toMatchObject({ device: "00-11-22-33-44-55:input" });
    app.capture.stop();

    expect(await send({ type: "setMicrophone", id: null })).toEqual({ error: null });
    expect(state().microphone).toBeNull();
    expect(app.stored.has("microphone")).toBe(false);
    expect(restarts()).toBe(2);
    app.capture.prepare();
    expect(last("microphonePrepare")).toEqual({});
  });

  /** A pick made while a dictation listens restarts the helper under it, which tells no exit: the
   * dictation is told its microphone was lost, as when the input changes, so what was said is sent
   * and it does not go on listening to nothing. With no dictation running, nothing is told. */
  test("a microphone picked during a dictation ends it as a lost microphone", async () => {
    await launch("darwin");
    const microphone = app.helpers.get("voice-microphone");
    if (!microphone || !app.capture) throw new Error("not launched");
    app.helpers.get("voice-macos")?.replies.set("emailApps", { systemDefault: null, installed: [] });
    microphone.replies.set("microphoneList", { devices: [
      { id: "BuiltInMicrophoneDevice", name: "Built-in Microphone", bluetooth: false },
      { id: "00-11-22-33-44-55:input", name: "Headphones", bluetooth: true },
    ] });
    app.trayActions?.showSettings();
    await vi.waitFor(() => expect(microphone.requests.some((request) => request.method === "microphoneList")).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 0));

    const completions: (Error | null)[] = [];
    let losses = 0;
    app.capture.start(() => {}, (error) => completions.push(error), () => {
      losses += 1;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(completions).toEqual([null]);
    expect(await send({ type: "setMicrophone", id: "BuiltInMicrophoneDevice" })).toEqual({ error: null });
    expect(losses).toBe(1);
    expect(microphone.lifecycle.filter((step) => step === "restart")).toHaveLength(1);

    // No dictation running: the pick restarts the helper and tells nothing.
    expect(await send({ type: "setMicrophone", id: "00-11-22-33-44-55:input" })).toEqual({ error: null });
    expect(losses).toBe(1);
    expect(microphone.lifecycle.filter((step) => step === "restart")).toHaveLength(2);
  });

  /** Each prepare's answer says whether the input the next dictation opens is a Bluetooth one, the
   * Bluetooth tip's cue (ADR-DESK-032); an answer without the flag changes nothing. Picking a mic in Settings, the System setting too, ends the Bluetooth tip for good. */
  test.each(["darwin", "win32", "linux"] as const)("on %s each prepare says whether the input is Bluetooth, and no pick ends the Bluetooth tip", async (platform) => {
    await launch(platform);
    const microphone = app.helpers.get("voice-microphone");
    const inputIsBluetooth = app.inputIsBluetooth;
    if (!microphone || !app.capture || !inputIsBluetooth) throw new Error("not launched");
    const prepares = () => microphone.requests.filter((request) => request.method === "microphonePrepare").length;
    const prepared = async (reply: unknown) => {
      const before = prepares();
      microphone.replies.set("microphonePrepare", reply);
      app.capture?.prepare();
      await vi.waitFor(() => expect(prepares()).toBe(before + 1));
      for (let i = 0; i < 5; i += 1) await new Promise<void>(queueMicrotask);
    };
    expect(inputIsBluetooth()).toBe(false);
    await prepared({ bluetooth: true });
    expect(inputIsBluetooth()).toBe(true);
    for (const reply of [{}, { bluetooth: "yes" }, null]) {
      await prepared(reply);
      expect(inputIsBluetooth()).toBe(true);
    }
    await prepared({ bluetooth: false });
    expect(inputIsBluetooth()).toBe(false);

    expect(app.stored.get("tip.bluetoothMic.dismissed")).toBeUndefined();
    expect(await send({ type: "setMicrophone", id: null })).toEqual({ error: null });
    expect(app.stored.get("tip.bluetoothMic.dismissed")).toBeUndefined();
  });

  /** Where `voice-microphone` cannot list its devices (its list fails), Settings shows no picker,
   * and dictation takes the system's default input as before. */
  test.each(["linux"] as const)("on %s, where voice-microphone cannot list its devices, Settings shows no picker", async (platform) => {
    await launch(platform);
    const microphone = app.helpers.get("voice-microphone");
    microphone?.replies.set("microphoneList", Promise.reject(new Error("unknown method")));
    app.trayActions?.showSettings();
    await vi.waitFor(() => expect(microphone?.requests.some((request) => request.method === "microphoneList")).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect((app.handlers.get(channels.getState)?.({}, "settings") as { microphones: unknown }).microphones).toBeNull();
    app.capture?.prepare();
    expect(microphone?.requests.filter((request) => request.method === "microphonePrepare").at(-1)?.params).toEqual({});
  });

  /** A dictation's microphone runs in `voice-microphone` on every platform: the capture's start is
   * its `microphoneStart`, for the dictation's session at the recording rate, and its stop the
   * matching `microphoneStop`; the helper's answer and its chunk events reach the dictation, and the
   * helper exiting under it is the dictation's microphone lost. The platform helper is never asked
   * for the microphone, nor its exit taken for a lost one. */
  test.each(["darwin", "win32", "linux"] as const)("on %s capture uses voice-microphone", async (platform) => {
    await launch(platform);
    const helper = app.helpers.get("voice-microphone");
    const platformHelper = app.helpers.get(platform === "win32" ? "voice-windows" : platform === "linux" ? "voice-linux" : "voice-macos");
    const capture = app.capture;
    expect(capture).not.toBeNull();
    const completions: (Error | null)[] = [];
    const chunks: Float32Array[] = [];
    let losses = 0;

    capture?.start(
      (samples) => chunks.push(samples),
      (error) => completions.push(error),
      () => {
        losses += 1;
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    const samples = new Float32Array([0.25, -0.5]);
    helper?.events.get("microphoneChunk")?.({ event: "microphoneChunk", session: 1, samples: Buffer.from(samples.buffer).toString("base64") });
    expect(app.audioCommands).toEqual([]);
    expect(completions).toEqual([null]);
    expect(chunks).toEqual([samples]);
    platformHelper?.onExit?.();
    expect(losses).toBe(0);
    helper?.onExit?.();
    expect(losses).toBe(1);
    capture?.stop();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const microphone = helper?.requests.filter((request) => request.method.startsWith("microphone") && request.method !== "microphonePrepare") ?? [];
    expect(microphone).toEqual([
      { method: "microphoneStart", params: { session: 1, sampleRate: config.recordingSampleRate } },
      { method: "microphoneStop", params: { session: 1 } },
    ]);
    expect(platformHelper?.requests.filter((request) => request.method.startsWith("microphone"))).toEqual([]);
  });

  /** A dictation's paste reaches `voice-macos` with the dictation's session and signal, so a paste waiting out a
   * helper restart is called off when the dictation is. */
  test("a dictation's paste carries its signal to voice-macos", async () => {
    await launch("darwin");
    const helper = app.helpers.get("voice-macos");
    const { signal } = new AbortController();

    const target = await app.frontmostApp!();
    await app.paste?.("Hello.", signal, target!);

    const inserts = helper?.requests.filter((request) => request.method === "preparePaste") ?? [];
    expect(inserts).toHaveLength(1);
    expect(inserts[0]?.signal).toBe(signal);
    expect(inserts[0]?.params).toMatchObject({ text: "Hello." });
  });

  /** The chat window takes clicks only where it is, by the pointer's moves where a click-through
   * window still gets them (macOS, Windows); over the overlay's whole frame on Linux, where it
   * doesn't. */
  test.each([["darwin", "pointer"], ["win32", "pointer"], ["linux", "frame"]] as const)("on %s the chat window takes clicks by its %s", async (platform, hitTest) => {
    await launch(platform);
    expect(app.overlay?.hitTest).toBe(hitTest);
  });

  test("on Linux, Right Alt the Shell can't hold reaches the open Settings window", async () => {
    // GNOME, where the Shell holds Right Alt.
    vi.stubEnv("XDG_CURRENT_DESKTOP", "ubuntu:GNOME");
    try {
    await launch("linux");
    const state = () => app.handlers.get(channels.getState)?.({}, "settings") as SettingsState;
    expect(state().hotkeyProblem).toBeUndefined();
    const pushed: unknown[] = [];
    app.listeners.set("voice:state", [(_event, name, pushedState) => { if (name === "settings") pushed.push((pushedState as SettingsState).hotkeyProblem); }]);
    const hotkey = app.helpers.get("voice-hotkey")!;
    await send({ type: "setHotkey", hotkey: "rightAlt" });
    pushed.length = 0;
    expect(hotkey.requests.filter(({ method }) => method === "configure").at(-1)?.params).toMatchObject({ hotkey: "rightAlt" });
    hotkey.events.get("hotkeyState")!({ event: "hotkeyState", hotkey: "rightAlt", held: false, reason: "altGr" });
    expect(pushed).toEqual([config.hotkeyHoldLines.altGr]);
    expect(state().hotkeyProblem).toBe(config.hotkeyHoldLines.altGr);
    // Another reason is that reason's line; an answer about another key is not this one's.
    hotkey.events.get("hotkeyState")!({ event: "hotkeyState", hotkey: "rightAlt", held: false, reason: "needsGnomeIntegration" });
    expect(state().hotkeyProblem).toBe(config.hotkeyHoldLines.needsGnomeIntegration);
    hotkey.events.get("hotkeyState")!({ event: "hotkeyState", hotkey: "F8", held: false, reason: "altGr" });
    expect(state().hotkeyProblem).toBe(config.hotkeyHoldLines.needsGnomeIntegration);
    hotkey.events.get("hotkeyState")!({ event: "hotkeyState", hotkey: "rightAlt", held: true });
    expect(state().hotkeyProblem).toBeUndefined();
    } finally { vi.unstubAllEnvs(); }
  });

  test("Settings offers recording a key only once the helper says it can, and says why a key isn't held", async () => {
    await launch("darwin");
    const hotkey = app.helpers.get("voice-hotkey")!;
    const state = () => app.handlers.get(channels.getState)?.({}, "settings") as SettingsState;
    expect(state().canRecordHotkey, "no answer yet").toBe(false);
    hotkey.events.get("hotkeyState")!({ hotkey: "rightOption", held: false, reason: "needsAccessibility", canRecord: true });
    expect(state().canRecordHotkey).toBe(true);
    expect(state().hotkeyProblem).toBe(config.hotkeyHoldLines.needsAccessibility);
    hotkey.events.get("hotkeyState")!({ hotkey: "rightOption", held: true, canRecord: true });
    expect(state().hotkeyProblem).toBeUndefined();
    hotkey.events.get("hotkeyState")!({ hotkey: "rightOption", held: true, canRecord: false });
    expect(state().canRecordHotkey).toBe(false);
    await send({ type: "recordHotkey" });
    expect(hotkey.requests.some(({ method }) => method === "captureKey"), "a helper that can't record isn't asked to").toBe(false);
  });

  test("on a Linux desktop the Shell doesn't hold keys on, nothing is recorded", async () => {
    vi.stubEnv("XDG_CURRENT_DESKTOP", "KDE");
    try {
      await launch("linux");
      const hotkey = app.helpers.get("voice-hotkey")!;
      // Even a helper that says it could: only GNOME's Shell records (ADR-DESK-069).
      hotkey.events.get("hotkeyState")!({ hotkey: "F8", held: true, canRecord: true });
      expect((app.handlers.get(channels.getState)?.({}, "settings") as SettingsState).canRecordHotkey).toBe(false);
      await send({ type: "recordHotkey" });
      expect(hotkey.requests.some(({ method }) => method === "captureKey")).toBe(false);
    } finally { vi.unstubAllEnvs(); }
  });

  describe("recording the dictation key (ADR-DESK-069)", () => {
    const state = () => app.handlers.get(channels.getState)?.({}, "settings") as SettingsState;
    const configured = () => app.helpers.get("voice-hotkey")!.requests.filter(({ method }) => method === "configure").map(({ params }) => (params as { hotkey: string }).hotkey);
    const asked = (method: string) => app.helpers.get("voice-hotkey")!.requests.filter((request) => request.method === method);
    /** Launches with Settings open and a helper that holds the default key and can record. */
    async function recordable(platform: NodeJS.Platform = "darwin") {
      await launch(platform);
      app.openWindows.push("settings");
      const hotkey = app.helpers.get("voice-hotkey")!;
      hotkey.events.get("hotkeyState")!({ hotkey: configured().at(-1), held: true, canRecord: true });
      return hotkey;
    }
    /** The next `captureKey` waits for the reply the test gives. */
    function nextReply(hotkey: NonNullable<ReturnType<typeof app.helpers.get>>) {
      const reply = deferred<unknown>();
      hotkey.replies.set("captureKey", () => reply.promise);
      return reply.resolve;
    }
    /** Lets a reply the test just gave reach main. */
    const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
    const shiftD = { ended: "key", hotkey: "macos:2:4", keyCode: 2, modifiers: 4, modifierKey: false, held: true, loses: ["shiftAgent"], label: "d", types: "D" };

    test("a key recorded and saved is held by its binding, named in the picker, and kept", async () => {
      const hotkey = await recordable();
      const reply = nextReply(hotkey);
      await send({ type: "recordHotkey" });
      expect(asked("captureKey").map(({ params }) => params)).toEqual([{ deadline: config.hotkeyCaptureDeadline / 1000 }]);
      // The reply comes as the recording ends, its deadline at the latest: the request waits past it.
      expect(hotkey.timeouts.get("captureKey")).toBe(config.hotkeyCaptureDeadline + config.helperRequestTimeout);
      expect(state().hotkeyRecorder).toEqual({ phase: "listening" });
      reply(shiftD);
      expect(await eventually(() => state().hotkeyRecorder?.phase === "key")).toBe(true);
      expect(state().hotkeyRecorder).toEqual({ phase: "key", name: "Shift+D", lines: [config.recordedKeyTypesLine("Shift+D", "D"), config.hotkeyLossLines.shiftAgent], canSave: true });
      expect(configured().at(-1), "nothing is held but the old key until Save").toBe("rightOption");
      await send({ type: "saveRecordedHotkey" });
      expect(state().hotkeyRecorder).toBeNull();
      expect(configured().at(-1)).toBe("macos:2:4");
      expect(state().hotkey).toBe("macos:2:4");
      expect(state().hotkeys).toEqual([{ id: "rightOption", name: "Right Option (⌥)" }, { id: "function", name: "Fn / Globe (🌐)" }, { id: "macos:2:4", name: "Shift+D" }]);
      expect(state().hotkeyLoses).toEqual(["shiftAgent"]);
      expect(app.stored.get("dictationHotkey")).toEqual({ holder: "macos", binding: "macos:2:4", name: "Shift+D", loses: ["shiftAgent"] });
      // The helper's answers are about the binding it was sent.
      hotkey.events.get("hotkeyState")!({ hotkey: "macos:2:4", held: false, reason: "needsAccessibility", canRecord: true });
      expect(state().hotkeyProblem).toBe(config.hotkeyHoldLines.needsAccessibility);
      // A built-in key picked again leaves the recorded one out of the picker.
      await send({ type: "setHotkey", hotkey: "rightOption" });
      expect(state().hotkeys.map(({ id }) => id)).toEqual(["rightOption", "function"]);
    });

    test("a key the recorder refuses can't be saved; Record Again asks for another", async () => {
      const hotkey = await recordable();
      nextReply(hotkey)({ ended: "key", hotkey: "macos:48:8", keyCode: 48, modifiers: 8, modifierKey: false, held: true, loses: [] });
      await send({ type: "recordHotkey" });
      expect(await eventually(() => state().hotkeyRecorder?.phase === "key")).toBe(true);
      expect(state().hotkeyRecorder).toMatchObject({ name: "Command+Tab", canSave: false });
      await send({ type: "saveRecordedHotkey" });
      expect(configured().at(-1)).toBe("rightOption");
      expect(app.stored.has("dictationHotkey")).toBe(false);
      nextReply(hotkey)({ ended: "refused", refusal: "gestureKey" });
      await send({ type: "recordHotkey" });
      expect(await eventually(() => state().hotkeyRecorder?.phase === "ended")).toBe(true);
      expect(state().hotkeyRecorder).toEqual({ phase: "ended", line: config.captureRefusalLines.gestureKey });
      expect(asked("captureKey")).toHaveLength(2);
      expect(asked("captureCancel"), "a recording that ended needs no cancel").toHaveLength(0);
    });

    test("Escape (the helper's cancel) closes the recorder; the deadline and the focus say why it stopped", async () => {
      const hotkey = await recordable("win32");
      for (const [ended, shown] of [["cancel", null], ["deadline", { phase: "ended", line: config.captureStopLines.deadline }], ["focusLost", { phase: "ended", line: config.captureStopLines.focusLost }]] as const) {
        nextReply(hotkey)({ ended });
        await send({ type: "recordHotkey" });
        expect(await eventually(() => state().hotkeyRecorder?.phase !== "listening")).toBe(true);
        expect(state().hotkeyRecorder).toEqual(shown);
      }
    });

    test("closing the recorder while the helper listens ends the recording, and its late reply shows nothing", async () => {
      const hotkey = await recordable();
      const reply = nextReply(hotkey);
      await send({ type: "recordHotkey" });
      await send({ type: "closeHotkeyRecorder" });
      expect(state().hotkeyRecorder).toBeNull();
      expect(asked("captureCancel")).toHaveLength(1);
      reply(shiftD);
      await settle();
      expect(state().hotkeyRecorder).toBeNull();
      await send({ type: "saveRecordedHotkey" });
      expect(configured().at(-1)).toBe("rightOption");
      // Closing a recorder with a result asks the helper nothing.
      nextReply(hotkey)({ ended: "deadline" });
      await send({ type: "recordHotkey" });
      expect(await eventually(() => state().hotkeyRecorder?.phase === "ended")).toBe(true);
      await send({ type: "closeHotkeyRecorder" });
      expect(asked("captureCancel")).toHaveLength(1);
    });

    test("a newer recording's reply is the one shown: the one it ended replies late and is dropped", async () => {
      const hotkey = await recordable();
      const first = nextReply(hotkey);
      await send({ type: "recordHotkey" });
      const second = nextReply(hotkey);
      await send({ type: "recordHotkey" });
      second({ ended: "deadline" });
      expect(await eventually(() => state().hotkeyRecorder?.phase === "ended")).toBe(true);
      first(shiftD);
      await settle();
      expect(state().hotkeyRecorder).toEqual({ phase: "ended", line: config.captureStopLines.deadline });
    });

    test("an older recording that fails as a newer one listens leaves the newer one up", async () => {
      const hotkey = await recordable();
      let fail: (error: Error) => void = () => {};
      hotkey.replies.set("captureKey", () => new Promise((_resolve, reject) => { fail = reject; }));
      await send({ type: "recordHotkey" });
      const failOlder = fail;
      const newer = nextReply(hotkey);
      await send({ type: "recordHotkey" });
      failOlder(new Error("captureKey: timed out"));
      await settle();
      expect(state().hotkeyRecorder).toEqual({ phase: "listening" });
      newer({ ended: "deadline" });
      expect(await eventually(() => state().hotkeyRecorder?.phase === "ended")).toBe(true);
    });

    test("a recording that fails, or replies malformed, closes the recorder", async () => {
      const hotkey = await recordable();
      hotkey.replies.set("captureKey", () => Promise.reject(new Error("voice-hotkey exited")));
      await send({ type: "recordHotkey" });
      expect(await eventually(() => state().hotkeyRecorder === null)).toBe(true);
      nextReply(hotkey)({ ended: "key", hotkey: "windows:68:32:0:4", keyCode: 68, modifiers: 4, held: true, loses: [] });
      await send({ type: "recordHotkey" });
      expect(state().hotkeyRecorder).toEqual({ phase: "listening" });
      expect(await eventually(() => state().hotkeyRecorder === null), "another holder's binding").toBe(true);
    });

    test("a Settings window opened afresh has no recorder up, and a reply after it closed shows none", async () => {
      const hotkey = await recordable();
      app.helpers.get("voice-macos")!.replies.set("emailApps", { systemDefault: null, installed: [] });
      nextReply(hotkey)({ ended: "deadline" });
      await send({ type: "recordHotkey" });
      expect(await eventually(() => state().hotkeyRecorder?.phase === "ended")).toBe(true);
      app.openWindows = [];
      app.trayActions?.showSettings();
      expect(state().hotkeyRecorder).toBeNull();
      // Settings closed while the helper listened.
      const reply = nextReply(hotkey);
      app.openWindows = ["settings"];
      await send({ type: "recordHotkey" });
      app.openWindows = [];
      reply({ ended: "focusLost" });
      await settle();
      expect(state().hotkeyRecorder).toBeNull();
      // Opening Settings while it is open leaves its recorder up.
      app.openWindows = ["settings"];
      nextReply(hotkey)({ ended: "deadline" });
      await send({ type: "recordHotkey" });
      expect(await eventually(() => state().hotkeyRecorder?.phase === "ended")).toBe(true);
      app.trayActions?.showSettings();
      expect(state().hotkeyRecorder?.phase).toBe("ended");
    });

    test("on GNOME a key is recorded by the Shell, and held there once saved", async () => {
      vi.stubEnv("XDG_CURRENT_DESKTOP", "ubuntu:GNOME");
      try {
        const hotkey = await recordable("linux");
        nextReply(hotkey)({ ended: "key", hotkey: "gnome:40:1:0", keyCode: 40, modifiers: 1, modifierKey: false, held: true, loses: [] });
        await send({ type: "recordHotkey" });
        expect(await eventually(() => state().hotkeyRecorder?.phase === "key")).toBe(true);
        expect(state().hotkeyRecorder).toMatchObject({ name: "Ctrl+D", canSave: true });
        await send({ type: "saveRecordedHotkey" });
        expect(configured().at(-1)).toBe("gnome:40:1:0");
        // The Shell holds it, as it does Right Alt: no shortcut of the portal's to approve.
        const keyboard = (app.handlers.get(channels.getState)?.({}, "welcome") as { keyboardPermission: { instructions: string } }).keyboardPermission;
        expect(keyboard.instructions).not.toContain("approve the dictation shortcut");
        expect(keyboard.instructions).toContain("allow keyboard interaction");
      } finally { vi.unstubAllEnvs(); }
    });
  });

  test("Linux placement prefers the focused element's caret over compositor geometry, both asked for the captured window; the screen is read elsewhere", async () => {
    await launch("linux");
    const accessible = app.helpers.get("voice-linux")!, compositor = app.helpers.get("voice-hotkey")!, reader = app.helpers.get("voice-screen-reader")!;
    reader.replies.set("readScreen", null);
    // A window distinct from its process, so the asks are seen to carry the window.
    accessible.replies.set("captureTarget", { window: 7007, pid: 42 });
    const before = { accessible: accessible.requests.length, compositor: compositor.requests.length };
    await captureAndPlace();
    const capture = app.controller as unknown as { captureContext: (exclusions: { apps: string[]; sites: string[] }) => Promise<unknown> };
    await capture.captureContext({ apps: [], sites: [] });
    const dispatched = accessible.requests.slice(before.accessible).map(request => request.method);
    expect.soft(dispatched).toEqual(["captureTarget", "caretAnchor"]);
    expect.soft(accessible.requests.slice(before.accessible).find(request => request.method === "caretAnchor")?.params).toEqual({ window: 7007 });
    expect.soft(reader.requests.map(request => request.method)).toEqual(["readScreen"]);
    expect.soft(compositor.requests.slice(before.compositor)).toEqual([{ method: "caretAnchor", params: { window: 7007 }, signal: undefined }]);
    expect(app.overlay!.caret()).toBeNull();
    compositor.replies.set("caretAnchor", { x: 200, y: 300, width: 1, height: 20 });
    await captureAndPlace();
    expect(app.overlay!.caret()).toEqual({ x: 200, y: 300, width: 1, height: 20 });
    accessible.replies.set("caretAnchor", { x: 640, y: 300, width: 2, height: 19 });
    await captureAndPlace();
    expect(app.overlay!.caret()).toEqual({ x: 640, y: 300, width: 2, height: 19 });
  });

  test("Windows paste keeps its original window and uses the cancellable Windows helper", async () => {
    await launch("win32");
    const helper = app.helpers.get("voice-windows");
    const target = await app.frontmostApp!();
    await app.paste?.("Synthetic text", signal, target!);
    expect(helper?.requests.find((request) => request.method === "insert")).toMatchObject({
      params: { text: "Synthetic text", target: { window: 42, pid: 42 }, deadline: expect.any(Number) }, signal,
    });
    expect(helper?.requests.map((request) => request.method)).not.toContain("startActivator");
    expect(app.helpers.get("voice-macos")?.requests).toEqual([]);
  });

  /** The clipboard is saved for the paste to put back by the helper that pastes, never waited for
   * (ADR-DESK-002); a save that fails is only logged. */
  test.each([["darwin", "voice-macos"], ["win32", "voice-windows"], ["linux", "voice-linux"]] as const)("on %s the clipboard is saved by %s", async (platform, name) => {
    await launch(platform);
    const helper = app.helpers.get(name);
    app.saveClipboard?.();
    expect(helper?.requests.filter((request) => request.method === "clipboardSave")).toHaveLength(1);
  });

  /** A text not pasted (ADR-DESK-042) goes on the clipboard when its note is clicked, and the
   * controller hears it is there. */
  test("a text not pasted is copied", async () => {
    await launch("darwin");

    expect(await app.copy?.("Hello.")).toBe(true);
    expect(app.clipboard).toEqual(["Hello."]);
  });

  /** Electron 44's clipboard write is a promise: a refused one is logged, never left unhandled, and
   * the controller hears it isn't there, for the note to say so. */
  test("a clipboard write that fails is logged", async () => {
    await launch("darwin");
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      app.clipboardFails = true;
      expect(await app.copy?.("Hello.")).toBe(false);
      expect(app.clipboard).toEqual([]);
      expect(stderr).toHaveBeenCalledWith("main: couldn't copy to the clipboard: Error\n");
    } finally {
      stderr.mockRestore();
    }
  });

  test.each(["darwin", "win32", "linux"] as const)("history preserves inset bounds through opening, fitting and reopening on %s", async (platform) => {
    await launch(platform);
    const { Windows } = await import("../../src/main/windows.js");
    const { pillPosition } = await import("../../src/core/ui/overlayGeometry.js");
    const show = vi.spyOn(Windows.prototype, "showHistory");
    const fit = vi.spyOn(Windows.prototype, "fitHistory");
    const margin = config.pasteHistoryShadowMargin;
    for (const width of [240, 325, 1440]) {
      const workArea = { x: -1500, y: -200, width, height: 900 };
      for (const x of [workArea.x, workArea.x + width]) {
        for (const y of [-150, 600]) {
          const pill = pillPosition({ x, y, width: 1, height: 20 }, workArea);
          Object.assign(app.overlay!, { pillPlace: { pill, workArea, bubblesUnder: y < 0 } });
          app.controller?.onShowHistory?.();
          const opening = show.mock.calls.at(-1)![0];
          const cardWidth = Math.min(config.pasteHistoryWindowWidth, width - 2 * config.overlayEdgeInset);
          expect(opening.width).toBe(cardWidth + 2 * margin);
          expect(opening.x + margin).toBeGreaterThanOrEqual(workArea.x + config.overlayEdgeInset);
          expect(opening.x + opening.width - margin).toBeLessThanOrEqual(workArea.x + width - config.overlayEdgeInset);
          await send({ type: "historyHeight", height: 120 });
          const measured = fit.mock.calls.at(-1)![0];
          expect([measured.x, measured.width]).toEqual([opening.x, opening.width]);
          app.controller?.onShowHistory?.();
          expect(show.mock.calls.at(-1)![0]).toEqual(measured);
          expect(app.clipboard).toEqual([]);
          await send({ type: "closeHistory" });
          expect(app.historyWindow.at(-1)).toBe("close");
        }
      }
    }
  });

  /** A triple tap opens the paste history where the chat window opens, by the pill (ADR-DESK-043), which shows the controller's
   * history and takes its list's height; a click copies the entry, closes the window and gives the
   * user's app its focus back, as Escape does without copying. */
  test("the paste history opens by the pill, and a click copies its entry", async () => {
    await launch("darwin");
    const states: unknown[] = [];
    app.listeners.set("voice:state", [
      (_event, name, state) => {
        if (name === "history") states.push(state);
      },
    ]);
    app.history?.add("Hello there.");
    expect(states).toEqual([{ entries: [expect.objectContaining({ text: "Hello there." })] }]);

    app.controller?.onShowHistory?.();
    // Its card over the pill (its top edge's center at 700,600, the bubbles under it), the pill's gap
    // clear; the window around it larger on each side by the margin its glow takes.
    const margin = config.pasteHistoryShadowMargin;
    const around = (x: number, y: number, height: number) => `show ${x - margin},${y - margin} ${config.pasteHistoryWindowWidth + 2 * margin}x${height + 2 * margin}`;
    const top = 600 - config.chatPillGap - config.pasteHistoryMaxHeight;
    expect(app.historyWindow).toEqual([around(700 - config.pasteHistoryWindowWidth / 2, top, config.pasteHistoryMaxHeight)]);
    await send({ type: "historyHeight", height: 120 });
    await send({ type: "historyHeight", height: config.pasteHistoryMaxHeight + 100 });
    expect(app.historyWindow.slice(1)).toEqual([`history height ${120 + 2 * margin}`, `history height ${config.pasteHistoryMaxHeight + 2 * margin}`]);

    const id = app.history?.entries[0]?.id;
    await send({ type: "copyHistoryEntry", id });
    expect(app.clipboard).toEqual(["Hello there."]);
    expect(app.historyWindow.at(-1)).toBe("close");
    expect(app.hides).toBe(1);

    app.controller?.onShowHistory?.();
    await send({ type: "closeHistory" });
    expect(app.clipboard).toEqual(["Hello there."]);
    expect(app.hides).toBe(2);

    // Cmd-W (the menu's Close Window, #298) closes it as Escape does, giving the focus back too: the
    // window closes itself, with the focus, with no message from its page.
    app.controller?.onShowHistory?.();
    app.historyOpen = false;
    app.historyClosed?.(true);
    expect(app.hides).toBe(3);

    // Opened again while open, its list measures itself again, so it takes that height once more.
    app.controller?.onShowHistory?.();
    const pushes = states.length;
    app.controller?.onShowHistory?.();
    expect(states.length).toBeGreaterThan(pushes);
    // It keeps the height its list last measured, never first its tallest (red-verified).
    await send({ type: "historyHeight", height: 150 });
    app.controller?.onShowHistory?.();
    expect(app.historyWindow.at(-1)).toMatch(new RegExp(` \\d+x${150 + 2 * margin}$`));

    // With the bubbles over the pill (by the bottom of the screen), it opens over them, as the chat
    // would, never over the pill alone where it would cover them (red-verified).
    (app.overlay as unknown as { pillPlace: { bubblesUnder: boolean } }).pillPlace.bubblesUnder = false;
    app.controller?.onShowHistory?.();
    const overBubbles = 600 - config.agentBubbleGap - config.agentBubbleDiameter - config.chatPillGap - 150;
    expect(app.historyWindow.at(-1)).toBe(around(700 - config.pasteHistoryWindowWidth / 2, overBubbles, 150));

    // A click elsewhere closes it, the focus already gone where the user clicked.
    app.controller?.onShowHistory?.();
    app.historyFocused = false;
    app.historyBlur?.();
    expect(app.historyWindow.at(-1)).toBe("close");
    expect(app.hides).toBe(3);
  });

  /** Closing the history hides the app, to give the user's app its focus back, only on macOS and only
   * with nothing else of the app's showing: not Settings, and not the chat, which the hide would take
   * with it while the next holds talk to it. An entry gone from the history copies nothing. */
  test("closing the paste history hides the app only when nothing else of it shows", async () => {
    await launch("darwin");
    for (const window of ["settings", "welcome", "contextDebug"]) {
      app.openWindows = [window];
      app.controller?.onShowHistory?.();
      await send({ type: "closeHistory" });
    }
    app.openWindows = [];
    const controller = app.controller;
    if (!controller) throw new Error("no controller");
    controller.chat = {};
    app.controller?.onShowHistory?.();
    await send({ type: "closeHistory" });
    expect(app.hides).toBe(0);
    controller.chat = null;
    app.controller?.onShowHistory?.();
    await send({ type: "copyHistoryEntry", id: 999 });
    expect(app.hides).toBe(1);
    expect(app.clipboard).toEqual([]);
    expect(app.historyWindow.filter((entry) => entry === "close")).toEqual(["close", "close", "close", "close", "close"]);
  });

  test.each(["win32", "linux"] as const)("closing the paste history on %s leaves the app shown", async (platform) => {
    await launch(platform);
    app.controller?.onShowHistory?.();
    await send({ type: "closeHistory" });
    app.controller?.onShowHistory?.();
    app.historyOpen = false;
    app.historyClosed?.(true);
    expect(app.hides).toBe(0);
    expect(app.historyWindow.filter((entry) => entry === "close")).toEqual(["close"]);
  });

  /** Placing the overlay pushes its view the direction it opened in, which the hands-free tip is
   * placed by (over the pill only when the overlay opened upward), and whether agent mode's bubbles
   * fit under the pill; the view is given the connectors' bubbles the controller shows. */
  test("placing the overlay pushes the direction it opened in and the bubbles' room", async () => {
    await launch("darwin");
    const pushed: unknown[] = [];
    app.listeners.set("voice:state", [
      (_event, name, state) => {
        const overlayState = state as { opensUpward: boolean; bubblesFitUnder: boolean; connectors: string[]; reveal: number };
        if (name === "overlay") pushed.push([overlayState.opensUpward, overlayState.bubblesFitUnder, overlayState.connectors, overlayState.reveal]);
      },
    ]);
    const overlay = app.overlay;
    expect(overlay).not.toBeNull();
    if (app.controller) app.controller.connectors = ["calendar", "web"];

    if (overlay) [overlay.opensUpward, overlay.bubblesFitUnder] = [true, false];
    overlay?.onPlace?.();
    if (overlay) [overlay.opensUpward, overlay.bubblesFitUnder] = [false, true];
    overlay?.onPlace?.();
    if (overlay) [overlay.opensUpward, overlay.bubblesFitUnder] = [false, false];
    overlay?.onPlace?.();

    expect(pushed).toEqual([
      [true, false, ["calendar", "web"], 7],
      [false, true, ["calendar", "web"], 7],
      [false, false, ["calendar", "web"], 7],
    ]);
  });

  /** The overlay is told whether a voice is heard and whether a transcription is being tried again,
   * as the controller says: its waveform takes its recording colour and its thinking circle turns toward purple by them (owner, 2026-10-02). */
  test("the overlay is told of a voice heard and of a retry", async () => {
    await launch("darwin");
    const pushed: [boolean, boolean][] = [];
    app.listeners.set("voice:state", [
      (_event, name, state) => {
        const overlayState = state as { hasVoice: boolean; isRetrying: boolean };
        if (name === "overlay") pushed.push([overlayState.hasVoice, overlayState.isRetrying]);
      },
    ]);
    const controller = app.controller;
    expect(controller).not.toBeNull();
    for (const [hasVoice, isRetrying] of [[true, false], [false, true], [true, true]] as const) {
      if (controller) Object.defineProperties(controller, { hasVoice: { value: hasVoice, configurable: true }, isRetrying: { value: isRetrying, configurable: true } });
      app.overlay?.onPlace?.();
    }
    expect(pushed).toEqual([[true, false], [false, true], [true, true]]);
  });

  /** The hotkey helper is told whenever the chat window opens or closes, so Escape closes it only
   * while it is open; a restarted helper is told again. The overlay turns into the chat window and
   * back. */
  test("the hotkey helper and the overlay follow the chat window", async () => {
    await launch("darwin");
    const hotkey = app.helpers.get("voice-hotkey");
    const controller = app.controller;
    const chatRequests = () => hotkey?.requests.filter((request) => request.method === "setChatOpen").map((request) => request.params) ?? [];
    expect(chatRequests()).toEqual([{ isOpen: false }]);

    if (controller) controller.chat = {};
    controller?.onChatChange?.(true);
    hotkey?.onStart?.();
    expect(app.overlay?.updates.at(-1)).toEqual(["idle", true]);
    if (controller) controller.chat = null;
    controller?.onChatChange?.(false);
    hotkey?.onStart?.();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(chatRequests()).toEqual([{ isOpen: false }, { isOpen: true }, { isOpen: true }, { isOpen: false }, { isOpen: false }]);
    expect(app.overlay?.updates.at(-1)).toEqual(["idle", false]);
  });

  /** While the chat window is open, a click elsewhere and another app in front close it, through the
   * controller, which keeps it unless idle; with Settings' switch off, neither closes anything
   * (ADR-DESK-022). macOS and Windows tell every click, so one the overlay takes (on the chat) closes
   * nothing; GNOME tells only clicks elsewhere, and its overlay frame takes every click on it, so
   * there a click told closes the chat whatever the overlay takes. */
  test.each(["darwin", "win32", "linux"] as const)("a click elsewhere or an app switch closes the chat window, on %s", async (platform) => {
    await launch(platform);
    const hotkey = app.helpers.get("voice-hotkey");
    const controller = app.controller;
    const overlay = app.overlay;
    if (!hotkey || !controller || !overlay) throw new Error("not launched");
    const click = () => hotkey.events.get("chatMouseDown")?.({ event: "chatMouseDown" });
    const appSwitch = () => hotkey.events.get("chatFocusChanged")?.({ event: "chatFocusChanged" });
    const state = () => app.handlers.get(channels.getState)?.({}, "settings") as { closesChatElsewhere: boolean };
    expect(state().closesChatElsewhere).toBe(true);

    overlay.isTakingClicks = true;
    click();
    const told = platform === "linux" ? ["dismissChat"] : [];
    expect(controller.calls).toEqual(told);
    overlay.isTakingClicks = false;
    click();
    appSwitch();
    expect(controller.calls).toEqual([...told, "dismissChat", "dismissChat"]);

    expect(await send({ type: "setClosesChatElsewhere", value: false })).toEqual({ error: null });
    expect(state().closesChatElsewhere).toBe(false);
    expect(app.stored.get("closesChatElsewhere")).toBe(false);
    overlay.isTakingClicks = false;
    click();
    appSwitch();
    expect(controller.calls).toEqual([...told, "dismissChat", "dismissChat"]);
    // Switched on again: both close it again.
    expect(await send({ type: "setClosesChatElsewhere", value: true })).toEqual({ error: null });
    expect(state().closesChatElsewhere).toBe(true);
    expect(app.stored.get("closesChatElsewhere")).toBe(true);
    click();
    appSwitch();
    expect(controller.calls).toEqual([...told, "dismissChat", "dismissChat", "dismissChat", "dismissChat"]);
    expect(await send({ type: "setClosesChatElsewhere", value: "no" } as never)).toEqual({ error: expect.any(String) });
  });

  /** `voice-hotkey` applies the requests it holds in any order (each runs in its own task): the chat
   * window opening and closing at once still leaves it with the window closed, since it is told one
   * change at a time. Red against sending both at once: applied newest first, the window's opening
   * wins. */
  test("the hotkey helper ends with the chat window's last state", async () => {
    await launch("darwin");
    const hotkey = app.helpers.get("voice-hotkey");
    const controller = app.controller;
    if (!hotkey || !controller) throw new Error("not launched");
    hotkey.hold = true;
    let applied: unknown = null;

    controller.chat = {};
    controller.onChatChange?.(true);
    controller.chat = null;
    controller.onChatChange?.(false);
    // Answer whatever the helper holds, newest first, until nothing more comes.
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      const held = hotkey.unanswered.splice(0).reverse();
      if (held.length === 0) break;
      for (const request of held) {
        if (request.method === "setChatOpen") applied = request.params;
        request.answer();
      }
    }

    expect(applied).toEqual({ isOpen: false });
    expect(hotkey.requests.filter((request) => request.method === "setChatOpen").map((request) => request.params)).toEqual([{ isOpen: false }, { isOpen: true }, { isOpen: false }]);
  });

  /** A change the helper fails (it exited, or timed out) holds up none after it. */
  test("a failed chat-window change holds up none after it", async () => {
    await launch("darwin");
    const hotkey = app.helpers.get("voice-hotkey");
    const controller = app.controller;
    if (!hotkey || !controller) throw new Error("not launched");
    hotkey.hold = true;
    const chatRequests = () => hotkey.requests.filter((request) => request.method === "setChatOpen").map((request) => request.params);

    controller.chat = {};
    controller.onChatChange?.(true);
    controller.chat = null;
    controller.onChatChange?.(false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    hotkey.unanswered.splice(0).forEach((request) => request.answer(new Error("exited")));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(chatRequests()).toEqual([{ isOpen: false }, { isOpen: true }, { isOpen: false }]);
  });

  /** The overlay page is given the conversation as the controller holds it, every turn, placed where
   * the overlay window placed it, and none once the window closes; and the bubbles' history and the
   * running bubble. */
  test("the overlay page is given the conversation, where it opened and the bubbles' history", async () => {
    await launch("darwin");
    const controller = app.controller;
    const overlay = app.overlay;
    if (!controller || !overlay) throw new Error("not launched");
    const state = () => app.handlers.get(channels.getState)?.({}, "overlay") as { chat: unknown; chatPlacement: unknown };
    const chat = {
      turns: [
        { id: 0, request: "When is the launch", tool: "answer", reply: "Friday" },
        { id: 1, request: "And the party", tool: "answer", reply: "**Saturday**" },
      ],
      pendingRequest: "Where",
      closesAt: null,
    };

    controller.chat = chat;
    controller.recentBubbles = ["web", "answer"];
    controller.runningBubble = "web";
    const placement = { below: false, maxHeight: config.chatMaxHeight, bubblesUnder: true, pillX: 206 };
    overlay.chatPlacement = placement;
    expect(state()).toMatchObject({ chat, chatPlacement: placement, recentBubbles: ["web", "answer"], runningBubble: "web" });
    controller.chat = null;
    overlay.chatPlacement = null;
    expect(state()).toMatchObject({ chat: null, chatPlacement: null });
  });

  /** A follow-up's phases reach the overlay with the chat window open, so it stays the chat window;
   * without one, the pill shows. */
  test("a follow-up's phases keep the chat window", async () => {
    await launch("darwin");
    const controller = app.controller;

    if (controller) controller.chat = {};
    controller?.onPhaseChange?.({ kind: "arming" });
    expect(app.overlay?.updates.at(-1)).toEqual(["arming", true]);
    if (controller) controller.chat = null;
    controller?.onPhaseChange?.({ kind: "listening" });
    expect(app.overlay?.updates.at(-1)).toEqual(["listening", false]);
  });

  /** While the hold's caret is still unknown, the overlay and its page see the hold as arming (nothing
   * shown yet); once placed, the phase it held back reaches both, at the caret. A hold that ended
   * before it was placed shows as it is and is not shown again by the late caret, and a follow-up under
   * the chat window is never held back. */
  test("a hold shows as arming until its caret is known, then as it is", async () => {
    await launch("darwin");
    const controller = app.controller!;
    const overlay = app.overlay!;
    const pushed: string[] = [];
    app.listeners.set("voice:state", [
      (_event, name, state) => { if (name === "overlay") pushed.push((state as { phase: { kind: string } }).phase.kind); },
    ]);
    const overlayPhase = () => (app.handlers.get(channels.getState)?.({}, "overlay") as { phase: { kind: string } }).phase.kind;
    const mac = app.helpers.get("voice-macos")!;
    const pause = async () => { for (let i = 0; i < 16; i++) await new Promise<void>(queueMicrotask); };
    /** A key-down whose caret answers only when told to. */
    const hold = async () => {
      const caret = deferred<Rect | null>();
      mac.replies.set("caretAnchor", caret.promise);
      void app.frontmostApp!();
      await pause();
      return caret;
    };
    const phase = (kind: string) => {
      controller.phase = { kind };
      controller.onPhaseChange?.({ kind });
    };

    const listening = await hold();
    phase("listening");
    expect(overlay.updates.at(-1)).toEqual(["arming", false]);
    expect(overlayPhase()).toBe("arming");
    expect(overlay.caret()).toBeNull();
    pushed.length = 0;
    listening.resolve({ x: 200, y: 300, width: 1, height: 20 });
    await pause();
    expect(overlay.updates.at(-1)).toEqual(["listening", false]);
    expect(overlayPhase()).toBe("listening");
    expect(pushed).toEqual(["listening"]);
    expect(overlay.caret()).toEqual({ x: 200, y: 300, width: 1, height: 20 });

    for (const ended of ["idle", "failed"]) {
      const late = await hold();
      phase("listening");
      phase(ended);
      expect(overlay.updates.at(-1)).toEqual([ended, false]);
      expect(overlayPhase()).toBe(ended);
      const updates = overlay.updates.length;
      pushed.length = 0;
      late.resolve({ x: 10, y: 10, width: 1, height: 20 });
      await pause();
      expect(overlay.updates).toHaveLength(updates);
      expect(pushed).toEqual([]);
    }

    controller.chat = {};
    const followUp = await hold();
    phase("listening");
    expect(overlay.updates.at(-1)).toEqual(["listening", true]);
    expect(overlayPhase()).toBe("listening");
    const updates = overlay.updates.length;
    followUp.resolve(null);
    await pause();
    expect(overlay.updates).toHaveLength(updates);
    controller.chat = null;
  });

  /** Each hold is the next time the overlay is needed: as it starts (arming), a page that died since
   * the last hold is loaded again, before the overlay is placed for it; no other phase asks. */
  test("each hold asks for a dead overlay page to be loaded again", async () => {
    await launch("darwin");
    const controller = app.controller;

    expect(app.overlayReloads).toBe(0);
    controller?.onPhaseChange?.({ kind: "arming" });
    expect(app.overlayReloads).toBe(1);
    for (const kind of ["listening", "transcribing", "idle"]) controller?.onPhaseChange?.({ kind });
    expect(app.overlayReloads).toBe(1);
    controller?.onPhaseChange?.({ kind: "arming" });
    expect(app.overlayReloads).toBe(2);
  });

  /** The chat window's commands (a touch, closing, the answer to its question) reach the controller
   * and the overlay; its links open only a web page,
   * and only while it is open. */
  test("the chat window's commands", async () => {
    await launch("darwin");
    const controller = app.controller;

    await send({ type: "keepChatOpen" });
    await send({ type: "closeChat" });
    await send({ type: "answerConfirmation", confirmed: true });
    await send({ type: "answerConfirmation", confirmed: false });
    await send({ type: "chatHeight", height: 180 });
    expect(await send({ type: "chatHeight", height: -1 })).toEqual({ error: expect.any(String) });
    await send({ type: "overlayDrawn", reveal: 7 });
    expect(await send({ type: "overlayDrawn", reveal: -1 })).toEqual({ error: expect.any(String) });
    await send({ type: "pointerOver", over: true });
    await send({ type: "pointerOver", over: false });
    expect(await send({ type: "pointerOver", over: "yes" } as never)).toEqual({ error: expect.any(String) });
    await send({ type: "chatDragStart" });
    await send({ type: "dragChat", dx: 12, dy: -30 });
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(await send({ type: "dragChat", dx: bad, dy: 0 })).toEqual({ error: expect.any(String) });
      expect(await send({ type: "dragChat", dx: 0, dy: bad })).toEqual({ error: expect.any(String) });
    }
    expect(await send({ type: "dragChat", dx: 1 } as never)).toEqual({ error: expect.any(String) });
    expect(app.overlay?.drags).toEqual(["start", { x: 12, y: -30 }]);
    await send({ type: "openChatLink", url: "https://example.com/closed" });
    if (controller) controller.chat = {};
    await send({ type: "openChatLink", url: "https://example.com/docs" });
    await send({ type: "openChatLink", url: "file:///Applications/Calculator.app" });

    expect(controller?.calls).toEqual(["keepChatOpen", "closeChat", "answerConfirmation true", "answerConfirmation false"]);
    expect(app.overlay?.heights).toEqual([180]);
    expect((app.overlay as unknown as { drawings: number[] } | null)?.drawings).toEqual([7]);
    expect(app.overlay?.pointers).toEqual([true, false]);
    // macOS forwards the pointer's moves through a click-through window; Linux can't (`ChatHitTest`).
    expect(app.overlay?.hitTest).toBe("pointer");
    expect(app.opened).toEqual(["https://example.com/docs"]);
  });

  /** A window opens in the browser only the pages it has a link to: the terms, the privacy policy,
   * each project Settings' Acknowledgements credits and the app's source; any other address opens
   * nothing. */
  test("a window opens only the pages it links to", async () => {
    await launch("darwin");
    const pages = [config.termsURL, config.privacyURL, ...acknowledgements.map(({ url }) => url), sourceLine.url];
    for (const url of [...pages, "https://example.com/page", "file:///Applications/Calculator.app"]) await send({ type: "openURL", url });
    expect(app.opened).toEqual(pages);
  });

  /** The note for a text not pasted: a click reaches the controller, which copies the text, and its
   * x, which dismisses it. */
  test("the not-pasted note's commands", async () => {
    await launch("darwin");

    await send({ type: "copyNotPasted" });
    await send({ type: "dismissNotPasted" });

    expect(app.controller?.calls).toEqual(["copyNotPasted", "dismissNotPasted"]);
  });

  /** A tip's "Don't show again" reaches the controller, for the tip it names; a name that is no tip's
   * is refused. While a tip shows by the pill (not in the chat window, which keeps its own clicks), the
   * overlay takes clicks over it (ADR-DESK-021, amendment 2026-12-17). */
  test("a tip's Don't show again, and its clicks", async () => {
    await launch("darwin");
    const controller = app.controller!;

    expect(await send({ type: "dismissTip", tip: "doubleTap" })).toEqual({ error: null });
    expect(await send({ type: "dismissTip", tip: "agentMemory" } as never)).toEqual({ error: expect.any(String) });
    expect(controller.calls).toEqual(["dismissTip doubleTap"]);

    const told = () => {
      for (const observer of controller.observers) observer();
      return app.overlay!.tips.at(-1);
    };
    expect(told()).toBe(false);
    controller.tip = "bluetoothMic";
    expect(told()).toBe(true);
    controller.chat = {};
    expect(told()).toBe(false);
    controller.chat = null;
    expect(told()).toBe(true);
    controller.tip = null;
    expect(told()).toBe(false);
  });

  /** The note for a text not pasted reaches the overlay's page with the whole text it shows and a
   * click copies, under the message; showing it copies nothing, and the copy writes that whole text. */
  test("the not-pasted note's text reaches the overlay", async () => {
    await launch("darwin");
    const states: unknown[] = [];
    app.listeners.set("voice:state", [
      (_event, name, state) => {
        if (name === "overlay") states.push(state);
      },
    ]);
    const text = "Move the review to Friday.\nAnd send the agenda tonight.";
    const note = { kind: "notPasted", message: "Couldn't paste. Click to copy.", text };
    if (app.controller) app.controller.phase = note;

    app.overlay?.onPlace?.();
    expect(states).toEqual([expect.objectContaining({ phase: note })]);
    expect(app.clipboard).toEqual([]);
    expect(await app.copy?.(text)).toBe(true);
    expect(app.clipboard).toEqual([text]);
  });

  /** An agent tool's switch is stored and shows in the Settings and welcome windows; a name that is
   * no switchable agent tool (Answer has none), or a value that is no boolean (even one that reads as
   * on or off), is refused and changes nothing. */
  test("an agent tool's switch", async () => {
    await launch("darwin");
    const state = (name: string) => app.handlers.get(channels.getState)?.({}, name) as { enabledTools: string[] };

    expect(await send({ type: "setAgentToolEnabled", tool: "compose", value: false })).toEqual({ error: null });
    for (const value of ["false", "true", 1, null]) {
      expect(await send({ type: "setAgentToolEnabled", tool: "compose", value })).toEqual({ error: expect.any(String) });
    }
    expect(state("settings").enabledTools).toEqual(["edit"]);
    expect(await send({ type: "setAgentToolEnabled", tool: "compose", value: true })).toEqual({ error: null });
    expect(state("settings").enabledTools).toEqual(["edit", "compose"]);
    expect(await send({ type: "setAgentToolEnabled", tool: "compose", value: false })).toEqual({ error: null });
    expect(await send({ type: "setAgentToolEnabled", tool: "retired-tool", value: false })).toEqual({ error: expect.any(String) });
    // Answer has no switch, nor has Thunderbird's tool while it isn't offered (ADR-DESK-037): one sent
    // anyway is refused and changes nothing.
    expect(await send({ type: "setAgentToolEnabled", tool: "answer", value: false })).toEqual({ error: expect.any(String) });
    expect(await send({ type: "setAgentToolEnabled", tool: "thunderbird", value: false })).toEqual({ error: expect.any(String) });

    expect(state("settings").enabledTools).toEqual(["edit"]);
    expect(state("welcome").enabledTools).toEqual(["edit"]);
  });

  /** On macOS the Answer tool reaches Calendar, Reminders, Contacts and Files through `voice-macos`,
   * the email app, Notes and Messages through osascript, and the web with pages opened in the browser, and each has a switch, stored and shown in the Settings
   * and welcome windows; a name that is no app is refused. */
  test("on macOS, Calendar, Reminders, Contacts, Files, Email, Notes, Messages and Web and their switches", async () => {
    await launch("darwin");
    const state = (name: string) => app.handlers.get(channels.getState)?.({}, name) as { connectors: string[]; enabledConnectors: string[] };

    expect(app.connectorTools.map((tool) => tool.name)).toEqual(["calendar_read", "calendar_event_create", "calendar_event_read", "calendar_event_edit", "calendar_event_delete", "reminders_read", "reminder_create", "contacts_search", "contacts_add", "files_search", "file_open", "file_read_pdf", "email_compose", "notes_search", "notes_create", "messages_send", "web_read", "web_open", "change_setting"]);
    // Every app with a switch has its tools, and every tool's app a switch.
    expect(new Set(app.connectorTools.map((tool) => tool.connector))).toEqual(new Set(connectorIDs));
    await app.connectorTools.find((tool) => tool.name === "calendar_read")?.run({}, signal, toolSettings, testRecorder());
    await app.connectorTools.find((tool) => tool.name === "contacts_search")?.run({ query: "Sam" }, signal, toolSettings, testRecorder());
    await app.connectorTools.find((tool) => tool.name === "files_search")?.run({ query: "tax" }, signal, toolSettings, testRecorder());
    expect(app.helpers.get("voice-macos")?.requests.map((request) => request.method)).toEqual(expect.arrayContaining(["calendarEvents", "calendars", "contactsSearch", "filesSearch"]));
    await app.connectorTools.find((tool) => tool.name === "notes_search")?.run({ query: "offsite" }, signal, toolSettings, testRecorder());
    await app.connectorTools.find((tool) => tool.name === "messages_send")?.run({ to: "sam@example.com", text: "Hi" }, signal, toolSettings, testRecorder());
    expect(app.scripts.map((script) => script.args)).toEqual([["offsite"], ["sam@example.com", "Hi"]]);
    await app.connectorTools.find((tool) => tool.name === "web_open")?.run({ url: "https://example.com/page" }, signal, toolSettings, testRecorder());
    expect(app.opened).toEqual(["https://example.com/page"]);

    expect(await send({ type: "setConnectorEnabled", connector: "calendar", value: false })).toEqual({ error: null });
    expect(await send({ type: "setConnectorEnabled", connector: "retired-app", value: false })).toEqual({ error: expect.any(String) });
    for (const name of ["settings", "welcome"]) {
      expect(state(name).connectors).toEqual(["calendar", "reminders", "contacts", "files", "email", "notes", "messages", "web", "settings"]);
      expect(state(name).enabledConnectors).toEqual(["reminders", "contacts", "files", "email", "notes", "messages", "web", "settings"]);
    }
  });

  /** Settings and the welcome wizard offer the computer account's name: on macOS its full name from
   * `voice-macos`, else (here the helper gives none) its short name, as elsewhere. A name typed in
   * either is stored as typed and shown in both. */
  test.each(["darwin", "linux"] as const)("the offered name and the name typed, on %s", async (platform) => {
    await launch(platform);
    const state = (name: "settings" | "welcome") => app.handlers.get(channels.getState)?.({}, name) as { userName: string | null; suggestedName: string };
    if (platform === "darwin") expect(app.helpers.get("voice-macos")?.requests.map((request) => request.method)).toContain("fullUserName");
    else expect(app.helpers.get("voice-macos")?.requests.map((request) => request.method) ?? []).not.toContain("fullUserName");
    for (const name of ["settings", "welcome"] as const) expect(state(name)).toMatchObject({ userName: null, suggestedName: userInfo().username });

    expect(await send({ type: "setUserName", value: " Alex Example" })).toEqual({ error: null });
    for (const name of ["settings", "welcome"] as const) expect(state(name).userName).toBe(" Alex Example");
    expect(app.stored.get("userName")).toBe(" Alex Example");
  });

  /** Device Sync (root ADR-021) as the app wires it: for the account signed in, once the user
   * consented; a wake and the computer back online connect afresh, its switch turns it off and on, and
   * quitting closes it. (Debug mode's relay: its own test below.) */
  test("Device Sync connects with consent, follows a wake, the network and its switch, and stops at quit", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const state = () => app.handlers.get(channels.getState)?.({}, "settings") as { syncsDevices: boolean; deviceSyncTooLarge: boolean };
      const relays = () => app.syncSockets.map((socket) => `${socket.url.split("?")[0]}${socket.closed ? " closed" : ""}`);
      app.credential = JSON.stringify({ access_token: "access", refresh_token: "refresh", expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: "user", email: "tester@tabmail.ai" } });
      await launch("darwin");
      await new Promise((resolve) => setTimeout(resolve, 0));
      // Before consent, not even a pass is asked for.
      expect([relays(), app.passRequests]).toEqual([[], []]);

      expect(await send({ type: "setConsent", value: true })).toEqual({ error: null });
      await vi.waitFor(() => expect(relays()).toEqual([config.deviceSyncURL]));
      expect(app.syncSockets[0]?.url).toBe(`${config.deviceSyncURL}?pass=pass-1`);
      expect(app.passRequests[0]).toEqual({ url: "https://sync.tabmail.ai/ws/pass", authorization: "Bearer access" });
      expect(state()).toMatchObject({ syncsDevices: true, deviceSyncTooLarge: false });

      app.powerEvents.get("resume")?.();
      await vi.waitFor(() => expect(relays()).toEqual([`${config.deviceSyncURL} closed`, config.deviceSyncURL]));

      app.online = false;
      vi.advanceTimersByTime(config.deviceSyncOnlineCheckInterval);
      app.online = true;
      vi.advanceTimersByTime(config.deviceSyncOnlineCheckInterval);
      await vi.waitFor(() => expect(relays().slice(1)).toEqual([`${config.deviceSyncURL} closed`, config.deviceSyncURL]));
      vi.advanceTimersByTime(config.deviceSyncOnlineCheckInterval);
      expect(relays()).toHaveLength(3);

      expect(await send({ type: "setSyncsDevices", value: false })).toEqual({ error: null });
      expect([relays().at(-1), state().syncsDevices, app.stored.get("deviceSync")]).toEqual([`${config.deviceSyncURL} closed`, false, false]);
      // Switched off, no pass is asked for either.
      const asked = app.passRequests.length;
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect([relays().length, app.passRequests.length]).toEqual([3, asked]);
      expect(await send({ type: "setSyncsDevices", value: true })).toEqual({ error: null });
      await vi.waitFor(() => expect(relays()).toHaveLength(4));

      app.appEvents.get("before-quit")?.({ preventDefault() {} });
      await vi.waitFor(() => expect(relays().at(-1)).toBe(`${config.deviceSyncURL} closed`));
      await vi.waitFor(() => expect(app.quits).toBe(1));
    } finally {
      vi.useRealTimers();
    }
  });

  /** Signed in, with consent given before, Device Sync connects at launch. */
  test("Device Sync connects at launch for an account signed in that consented before", async () => {
    app.stored.set("hasConsentedToDictationData", true);
    app.credential = JSON.stringify({ access_token: "access", refresh_token: "refresh", expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: "user", email: "tester@example.com" } });
    await launch("darwin");
    await vi.waitFor(() => expect(app.syncSockets.map((socket) => socket.url)).toEqual([`${config.deviceSyncURL}?pass=pass-1`]));
    expect(app.passRequests).toEqual([{ url: "https://sync.tabmail.ai/ws/pass", authorization: "Bearer access" }]);
  });

  /** A credential store locked at launch: Settings opening reads the saved sign-in again, shows the account, and
   * what follows the account (Device Sync) follows. */
  test("Settings reads a saved sign-in again that couldn't be read at launch", async () => {
    app.stored.set("hasConsentedToDictationData", true);
    signInStored();
    const { credential } = app;
    const email = () => (app.handlers.get(channels.getState)?.({}, "settings") as { email: string | null }).email;
    app.refusesRead = true;
    onTestFinished(() => {
      app.refusesRead = false;
    });
    await launch("darwin");
    app.trayActions?.showSettings();
    expect([email(), app.syncSockets.length, app.credential]).toEqual([null, 0, credential]);

    app.refusesRead = false;
    app.trayActions?.showSettings();
    expect([email(), app.credential]).toEqual(["tester@example.com", credential]);
    await vi.waitFor(() => expect(app.syncSockets).toHaveLength(1));
  });

  /** Device Sync carries no AI request: a user who opted out of AI still syncs, pass and all. */
  test("Device Sync connects for an account that opted out of AI", async () => {
    app.stored.set("hasConsentedToDictationData", true);
    app.stored.set("optsOutOfAI", true);
    app.credential = JSON.stringify({ access_token: "access", refresh_token: "refresh", expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: "user", email: "tester@example.com" } });
    await launch("darwin");
    await vi.waitFor(() => expect(app.syncSockets.map((socket) => socket.url)).toEqual([`${config.deviceSyncURL}?pass=pass-1`]));
    expect(app.passRequests).toEqual([{ url: "https://sync.tabmail.ai/ws/pass", authorization: "Bearer access" }]);
    const settingsState = app.handlers.get(channels.getState)?.({}, "settings") as { optsOutOfAI: boolean };
    expect(settingsState.optsOutOfAI).toBe(true);
  });

  /** A packaged build writes the debug log while debug mode is on for an account allowed it: on at
   * launch when stored on, off when switched off (which signs the account out), off once the account
   * signs out, and off for an account not allowed it. */
  test("a packaged build logs while debug mode is on", async () => {
    const signIn = (email: string) => {
      app.credential = JSON.stringify({ access_token: "access", refresh_token: "refresh", expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: "user", email } });
    };
    app.packaged = true;
    Object.defineProperty(process, "resourcesPath", { value: "/nonexistent", configurable: true });
    app.stored.set("debugModeDevProject", true);
    signIn("tester@tabmail.ai");
    await launch("darwin");
    const { isDebugLogging } = await import("../../src/core/log.js");
    expect(isDebugLogging()).toBe(true);

    expect(await send({ type: "setDebugMode", value: false })).toEqual({ error: null });
    expect([isDebugLogging(), app.credential]).toEqual([false, null]);
    // Signed in again with the switch on: logging. Signed out, the switch left on logs nothing: no account
    // is allowed it.
    app.stored.set("debugModeDevProject", true);
    signIn("tester@tabmail.ai");
    await launch("darwin");
    expect((await import("../../src/core/log.js")).isDebugLogging()).toBe(true);
    expect(await send({ type: "signOut" })).toEqual({ error: null });
    expect((await import("../../src/core/log.js")).isDebugLogging()).toBe(false);

    signIn("tester@example.com");
    await launch("darwin");
    expect((await import("../../src/core/log.js")).isDebugLogging()).toBe(false);
  });

  /** Signing in goes through the website of the project the stored debug switch names at the start (ADR-DESK-070,
   * snapshot at start), and a session is adopted only from an account that project is the one its own email uses
   * (ADR-DESK-018, dev environment): with the switch on, an account debug mode is not allowed for is refused, and
   * says why; with it off, every account signs in at production. */
  test.each([
    { debugMode: true, email: "tester@tabmail.ai", project: "development", adopted: true },
    { debugMode: true, email: "tester@example.com", project: "development", adopted: false },
    { debugMode: false, email: "tester@tabmail.ai", project: "production", adopted: true },
    { debugMode: false, email: "tester@example.com", project: "production", adopted: true },
  ] as const)("with debug mode $debugMode, $email signs in at $project's website: adopted $adopted", async ({ debugMode, email, project, adopted }) => {
    const settingsState = () => app.handlers.get(channels.getState)?.({}, "settings") as SettingsState;
    app.stored.set("debugModeDevProject", debugMode);
    await launch("darwin");
    const site = (project === "development" ? config.developmentAuth : config.productionAuth).siteURL;

    const answer = await signInThroughBrowser({ id: "user", email });

    expect(new URL(answer.opened).origin + new URL(answer.opened).pathname).toBe(`${site}/signin.html`);
    expect(answer).toMatchObject({ status: 303, location: adopted ? `${site}/auth/voice-done` : `${site}/auth/voice-done?failed=1` });
    await vi.waitFor(() => expect(settingsState().signIn.waiting).toBe(false));
    expect(settingsState().email).toBe(adopted ? email : null);
    expect(settingsState().signIn.problem).toBe(adopted ? null : "That account can't sign in with debug mode set as it is now. Change debug mode, then try again.");
    expect(app.credential !== null).toBe(adopted);
    expect(app.requests.filter((url) => url.includes("/auth/v1/"))).toEqual([]);
  });

  /** While the browser has the sign-in, Settings says so with Cancel; Cancel, a sign-out, and a browser that
   * would not open each end it, and say why only when something went wrong. */
  test("a sign-in waiting for the browser can be cancelled, and one whose browser would not open says so", async () => {
    const settingsState = () => app.handlers.get(channels.getState)?.({}, "settings") as SettingsState;
    await launch("darwin");
    const pushed = recordSignInPushes();
    expect(await send({ type: "startSignIn" })).toEqual({ error: null });
    expect(settingsState().signIn).toEqual({ waiting: true, problem: null });
    await vi.waitFor(() => expect(app.opened).toHaveLength(1));
    expect(app.opened[0]?.startsWith(`${config.productionAuth.siteURL}/signin.html?client=voice&port=`)).toBe(true);

    expect(await send({ type: "cancelSignIn" })).toEqual({ error: null });
    await vi.waitFor(() => expect(settingsState().signIn).toEqual({ waiting: false, problem: null }));

    expect(await send({ type: "startSignIn" })).toEqual({ error: null });
    await vi.waitFor(() => expect(app.opened).toHaveLength(2));
    expect(await send({ type: "signOut" })).toEqual({ error: null });
    await vi.waitFor(() => expect(settingsState().signIn).toEqual({ waiting: false, problem: null }));

    app.openFailure = new Error("no browser");
    expect(await send({ type: "startSignIn" })).toEqual({ error: null });
    await vi.waitFor(() => expect(settingsState().signIn).toEqual({ waiting: false, problem: "Couldn't open your browser." }));
    expect(settingsState().email).toBeNull();
    // Settings was told of each start and each end, as it happened.
    const waiting = { waiting: true, problem: null };
    const idle = { waiting: false, problem: null };
    expect(pushed).toEqual([waiting, idle, waiting, idle, waiting, { waiting: false, problem: "Couldn't open your browser." }]);
  });

  /** A sign-in that ended is not overwritten by the one before it: starting again while one waits ends the first,
   * and only the second's end is shown. */
  test("starting a sign-in again shows only the newer sign-in's end", async () => {
    const settingsState = () => app.handlers.get(channels.getState)?.({}, "settings") as SettingsState;
    await launch("darwin");
    const pushed = recordSignInPushes();
    expect(await send({ type: "startSignIn" })).toEqual({ error: null });
    await vi.waitFor(() => expect(app.opened).toHaveLength(1));
    expect(await send({ type: "startSignIn" })).toEqual({ error: null });
    await vi.waitFor(() => expect(app.opened).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 0));

    // The first sign-in ended (the second start cancelled it); the second still waits, and Settings says so.
    expect(settingsState().signIn).toEqual({ waiting: true, problem: null });
    expect(pushed).toEqual([{ waiting: true, problem: null }]);

    const session = { access_token: "access-signed-in", refresh_token: "refresh-signed-in", expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: "user", email: "person@example.com" } };
    expect((await handBack(app.opened[1] ?? "", session)).status).toBe(303);
    await vi.waitFor(() => expect(settingsState().email).toBe("person@example.com"));
    await vi.waitFor(() => expect(settingsState().signIn).toEqual({ waiting: false, problem: null }));
    expect(pushed).toEqual([{ waiting: true, problem: null }, { waiting: false, problem: null }]);
  });

  /** A debug switch change that moves the signed-in account to the other environment signs it out first, so
   * its tokens never go to the other environment's servers (ADR-DESK-018, dev environment). Signed out with
   * the switch left on, the switch is shown and anyone can turn it off; turning it on needs an allowed
   * account signed in. */
  test("switching debug mode signs the account out, and a switch left on can be turned off while signed out", async () => {
    const settingsState = () => app.handlers.get(channels.getState)?.({}, "settings") as { debugAllowed: boolean; debugMode: boolean; email: string | null };
    // Device Sync on: a pass request to the dev relay would show in `app.passRequests`.
    app.stored.set("hasConsentedToDictationData", true);
    app.credential = JSON.stringify({ access_token: "access", refresh_token: "refresh", expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: "user", email: "tester@tabmail.ai" } });
    await launch("darwin");
    const sentBefore = app.requests.length;

    // Allowed and signed in at production: switching on signs out first, and nothing went to the dev servers.
    expect(await send({ type: "setDebugMode", value: true })).toEqual({ error: null });
    expect([app.credential, app.stored.get("debugModeDevProject")]).toEqual([null, true]);
    expect(settingsState()).toMatchObject({ debugAllowed: true, debugMode: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(app.requests.slice(sentBefore).filter((url) => url.includes("tabmail.dev") || url.startsWith(config.developmentAuth.baseURL))).toEqual([]);
    expect(app.passRequests.filter((request) => request.url.includes("tabmail.dev"))).toEqual([]);

    // Signed out: turning it on again is refused (no change), turning it off is accepted.
    expect(await send({ type: "setDebugMode", value: false })).toEqual({ error: null });
    expect([app.stored.get("debugModeDevProject"), settingsState().debugAllowed]).toEqual([false, false]);
    expect(await send({ type: "setDebugMode", value: true })).toEqual({ error: null });
    expect(app.stored.get("debugModeDevProject")).toBe(false);

    // The next sign-in of the staff email goes to production.
    const answer = await signInThroughBrowser({ id: "user", email: "tester@tabmail.ai" });
    expect([answer.opened.startsWith(`${config.productionAuth.siteURL}/signin.html?`), answer.location]).toEqual([true, `${config.productionAuth.siteURL}/auth/voice-done`]);
  });

  /** Only a change of environment signs out: the same value again, or an account not allowed debug mode
   * turning the switch off, keeps the sign-in. */
  test.each([
    { stored: true, email: "tester@tabmail.ai", value: true },
    { stored: false, email: "tester@tabmail.ai", value: false },
    { stored: true, email: "tester@example.com", value: false },
  ] as const)("debug mode $stored set to $value by $email keeps the sign-in", async ({ stored, email, value }) => {
    app.stored.set("debugModeDevProject", stored);
    app.credential = JSON.stringify({ access_token: "access", refresh_token: "refresh", expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: "user", email } });
    await launch("darwin");
    expect(await send({ type: "setDebugMode", value })).toEqual({ error: null });
    expect([app.credential !== null, app.stored.get("debugModeDevProject")]).toEqual([true, value]);
  });

  /** The switch is not changed when the sign-out cannot clear the saved sign-in: the account stays signed in where
   * it signed in, and the switch where it was (ADR-DESK-018, dev environment). */
  test("a switch whose sign-out cannot clear the saved sign-in is not made", async () => {
    app.credential = JSON.stringify({ access_token: "access", refresh_token: "refresh", expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: "user", email: "tester@tabmail.ai" } });
    await launch("darwin");
    app.refusesDelete = true;
    await send({ type: "setDebugMode", value: true });
    app.refusesDelete = false;
    expect(app.stored.get("debugModeDevProject")).not.toBe(true);
    expect(app.credential).not.toBeNull();
  });

  /** Who sees the switch: an allowed account signed in, and anyone signed out while it is on (so it can be turned
   * off); never a signed-in account debug mode is not allowed for. */
  test.each([
    { email: "tester@tabmail.ai", stored: true, allowed: true },
    { email: "tester@tabmail.ai", stored: false, allowed: true },
    { email: "tester@example.com", stored: true, allowed: false },
    { email: "tester@example.com", stored: false, allowed: false },
    { email: null, stored: true, allowed: true },
    { email: null, stored: false, allowed: false },
  ] as const)("signed in as $email with the switch $stored, the switch is shown: $allowed", async ({ email, stored, allowed }) => {
    app.stored.set("debugModeDevProject", stored);
    if (email) app.credential = JSON.stringify({ access_token: "access", refresh_token: "refresh", expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: "user", email } });
    await launch("darwin");
    const state = app.handlers.get(channels.getState)?.({}, "settings") as { debugAllowed: boolean };
    expect(state.debugAllowed).toBe(allowed);
  });

  /** An install that had debug mode on before it signed in at the dev project holds a production sign-in. The
   * earlier switch is not read, so after the update debug mode is off: nothing goes to the development servers
   * until the switch is turned on again, which signs out first. */
  test("a debug switch stored before the dev project sends nothing to the development servers", async () => {
    app.stored.set("debugMode", true);
    app.stored.set("hasConsentedToDictationData", true);
    app.credential = JSON.stringify({ access_token: "access", refresh_token: "refresh", expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: "user", email: "tester@tabmail.ai" } });
    await launch("darwin");
    await vi.waitFor(() => expect(app.syncSockets.map((socket) => socket.url.split("?")[0])).toEqual([config.deviceSyncURL]));
    expect(app.passRequests).toEqual([{ url: "https://sync.tabmail.ai/ws/pass", authorization: "Bearer access" }]);
    expect(app.requests.filter((url) => url.includes("tabmail.dev") || url.startsWith(config.developmentAuth.baseURL))).toEqual([]);
    expect((app.handlers.get(channels.getState)?.({}, "settings") as { debugMode: boolean }).debugMode).toBe(false);
  });

  /** Debug mode's Device Sync relay is the development one (ADR-DESK-066). */
  test("Device Sync connects to the development relay in debug mode", async () => {
    app.stored.set("hasConsentedToDictationData", true);
    app.stored.set("debugModeDevProject", true);
    app.credential = JSON.stringify({ access_token: "access", refresh_token: "refresh", expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: "user", email: "tester@tabmail.ai" } });
    await launch("darwin");
    await vi.waitFor(() => expect(app.syncSockets.map((socket) => socket.url.split("?")[0])).toEqual([config.deviceSyncDevelopmentURL]));
    expect(app.passRequests).toEqual([{ url: "https://sync.tabmail.dev/ws/pass", authorization: "Bearer access" }]);
  });

  /** The debug items and the recordings follow debug mode in a packaged build (ADR-DESK-018,
   * amended 2026-10-27 and 2026-10-29): the menu shows them while it is on, a dictation keeps its audio
   * (each in its own file) only if it started with it on, and no recording outlives debug mode or the
   * app's run: switching it off, signing out, quitting and launching all empty the folder. */
  describe("debug mode in a packaged build", () => {
    let folder: string;
    /** The app's own data folder and Node's temporary folder, where earlier versions kept the file:
     * apart, so a recording in the wrong one shows. */
    const userData = () => join(folder, "user-data");
    const nodeTemp = () => join(folder, "node-temp");
    const recordings = () => join(userData(), config.debugRecordingsFolderName);
    const kept = () => (existsSync(recordings()) ? readdirSync(recordings()) : []);
    const earlierFile = () => join(nodeTemp(), config.earlierDebugRecordingFileName);
    /** Deletes wait while `holdDeletes.on` until `holdDeletes.release()`. */
    const holdDeletes = { on: false, release: () => {} };
    const quit = (prevented: number[], request: number) => app.appEvents.get("before-quit")?.({ preventDefault: () => void prevented.push(request) });
    const signIn = (email: string) => {
      app.credential = JSON.stringify({ access_token: "access", refresh_token: "refresh", expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: "user", email } });
    };
    const menuDebugMode = () => (app.trayState?.() as unknown as { debugMode: boolean }).debugMode;
    const gone = () => vi.waitFor(() => expect(kept()).toEqual([]));
    /** A recording an earlier run left behind (a crash or a force-quit). */
    const leftBehind = () => {
      mkdirSync(recordings(), { recursive: true });
      writeFileSync(join(recordings(), "left-behind.wav"), "audio");
    };

    beforeEach(() => {
      folder = mkdtempSync(join(tmpdir(), "voice-debug-mode-"));
      mkdirSync(userData());
      mkdirSync(nodeTemp());
      app.userData = userData();
      vi.doMock("node:os", async () => ({ ...await vi.importActual<typeof import("node:os")>("node:os"), tmpdir: () => nodeTemp() }));
      holdDeletes.on = false;
      const gate = new Promise<void>((resolve) => {
        holdDeletes.release = resolve;
      });
      vi.doMock("node:fs/promises", async () => {
        const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
        return {
          ...actual,
          rm: async (...args: Parameters<typeof actual.rm>) => {
            if (holdDeletes.on) await gate;
            return actual.rm(...args);
          },
        };
      });
      app.packaged = true;
      Object.defineProperty(process, "resourcesPath", { value: "/nonexistent", configurable: true });
    });

    afterEach(() => {
      holdDeletes.release();
      vi.doUnmock("node:os");
      vi.doUnmock("node:fs/promises");
      rmSync(folder, { recursive: true, force: true });
    });

    test("on: the menu shows the debug items and each dictation keeps its recording, the newest played", async () => {
      app.stored.set("debugModeDevProject", true);
      signIn("tester@tabmail.ai");
      await launch("darwin");
      expect(menuDebugMode()).toBe(true);
      expect(app.dictationSettings?.().keepsRecording).toBe(true);
      expect(app.trayActions?.debug.hasLastRecording()).toBe(false);

      app.trayActions?.debug.playLastRecording();
      expect(app.openedFiles).toEqual([]);

      app.keepRecording?.(Uint8Array.from([1, 2, 3]));
      app.keepRecording?.(Uint8Array.from([4, 5]));
      await vi.waitFor(() => expect(kept()).toHaveLength(2));
      expect(kept().map((name) => readFileSync(join(recordings(), name)).toString("hex")).sort()).toEqual(["010203", "0405"]);
      expect(readdirSync(nodeTemp())).toEqual([]);
      await vi.waitFor(() => expect(app.trayActions?.debug.hasLastRecording()).toBe(true));

      app.trayActions?.debug.playLastRecording();
      expect(app.openedFiles).toHaveLength(1);
      expect(readFileSync(app.openedFiles[0] ?? "").toString("hex")).toBe("0405");
    });

    test("switching it off hides the items, keeps no more and deletes every recording; on again, signed in afresh, keeps again", async () => {
      app.stored.set("debugModeDevProject", true);
      signIn("tester@tabmail.ai");
      await launch("darwin");
      app.keepRecording?.(Uint8Array.from([1]));
      await vi.waitFor(() => expect(kept()).toHaveLength(1));

      expect(await send({ type: "setDebugMode", value: false })).toEqual({ error: null });
      expect(menuDebugMode()).toBe(false);
      expect(app.dictationSettings?.().keepsRecording).toBe(false);
      await gone();
      expect(app.trayActions?.debug.hasLastRecording()).toBe(false);

      // Switching on signs the production session out; signed in again (at the dev project), it keeps again.
      signIn("tester@tabmail.ai");
      await launch("darwin");
      expect(await send({ type: "setDebugMode", value: true })).toEqual({ error: null });
      expect([app.credential, menuDebugMode()]).toEqual([null, false]);
      signIn("tester@tabmail.ai");
      await launch("darwin");
      expect(menuDebugMode()).toBe(true);
      expect(app.dictationSettings?.().keepsRecording).toBe(true);
    });

    /** Everything behind the debug items goes when debug mode does: the sample tip, the last screen
     * context (and the window showing it is redrawn), and a recording whose dictation started in
     * debug mode but ends after it went off. */
    test("switching it off clears the smoke tip and the last screen context, and keeps no recording still in progress", async () => {
      app.stored.set("debugModeDevProject", true);
      signIn("tester@tabmail.ai");
      await launch("darwin");
      const contextShown = () => (app.handlers.get(channels.getState)?.({}, "contextDebug") as { context: unknown }).context;
      app.helpers.get("voice-screen-reader")!.replies.set("readScreen", () => blankScreen({ appName: "Shown", renderedText: "Shown" }));
      const controller = app.controller as unknown as { captureContext: (policy: { apps: string[]; sites: string[] }) => Promise<unknown> };
      await controller.captureContext({ apps: [], sites: [] });
      expect(contextShown()).not.toBeNull();
      app.trayActions?.debug.toggleSmokeTip();
      expect(app.trayActions?.debug.showsSmokeTip()).toBe(true);
      const pushed: string[] = [];
      app.listeners.set("voice:state", [...(app.listeners.get("voice:state") ?? []), (...args: unknown[]) => void pushed.push(String(args[1]))]);

      expect(await send({ type: "setDebugMode", value: false })).toEqual({ error: null });
      expect(contextShown()).toBeNull();
      expect(app.trayActions?.debug.showsSmokeTip()).toBe(false);
      expect(pushed).toEqual(expect.arrayContaining(["contextDebug", "overlay"]));

      // The dictation that started with debug mode on ends now: nothing is kept.
      app.keepRecording?.(Uint8Array.from([1]));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(kept()).toEqual([]);
    });

    test("on: an unrelated settings change keeps this run's recordings", async () => {
      app.stored.set("debugModeDevProject", true);
      signIn("tester@tabmail.ai");
      await launch("darwin");
      app.keepRecording?.(Uint8Array.from([1]));
      await vi.waitFor(() => expect(kept()).toHaveLength(1));
      expect(await send({ type: "setSmartDictation", value: true })).toEqual({ error: null });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(kept()).toHaveLength(1);
      expect(app.trayActions?.debug.hasLastRecording()).toBe(true);
    });

    test("signing out deletes every recording: no account is allowed debug mode", async () => {
      app.stored.set("debugModeDevProject", true);
      signIn("tester@tabmail.ai");
      await launch("darwin");
      app.keepRecording?.(Uint8Array.from([1]));
      await vi.waitFor(() => expect(kept()).toHaveLength(1));

      expect(await send({ type: "signOut" })).toEqual({ error: null });
      expect(menuDebugMode()).toBe(false);
      await gone();
    });

    /** The app goes only once its recordings are deleted: every quit asked for meanwhile waits too,
     * and the one after that goes through. */
    test("quitting deletes every recording before the app goes", async () => {
      app.stored.set("debugModeDevProject", true);
      signIn("tester@tabmail.ai");
      await launch("darwin");
      app.keepRecording?.(Uint8Array.from([1]));
      app.keepRecording?.(Uint8Array.from([2]));
      await vi.waitFor(() => expect(kept()).toHaveLength(2));

      holdDeletes.on = true;
      const prevented: number[] = [];
      quit(prevented, 1);
      await new Promise((resolve) => setTimeout(resolve, 50));
      quit(prevented, 2);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(prevented).toEqual([1, 2]);
      expect(app.quits).toBe(0);
      expect(kept()).toHaveLength(2);

      holdDeletes.release();
      await vi.waitFor(() => expect(app.quits).toBe(1));
      expect(kept()).toEqual([]);
      quit(prevented, 3);
      expect(prevented).toEqual([1, 2]);
    });

    test("a delete that never finishes holds quitting only up to its bound", async () => {
      app.stored.set("debugModeDevProject", true);
      signIn("tester@tabmail.ai");
      await launch("darwin");
      app.keepRecording?.(Uint8Array.from([1]));
      await vi.waitFor(() => expect(kept()).toHaveLength(1));

      holdDeletes.on = true;
      quit([], 1);
      await new Promise((resolve) => setTimeout(resolve, config.recordingsDeleteAtQuitTimeout / 2));
      expect(app.quits).toBe(0);
      await vi.waitFor(() => expect(app.quits).toBe(1), { timeout: config.recordingsDeleteAtQuitTimeout * 2 });
    });

    /** Quit's delete is final: debug mode told "on" again while quitting (any settings change does)
     * keeps nothing for a dictation that ends then. */
    test("once quitting, nothing is kept again, even with debug mode told on", async () => {
      app.stored.set("debugModeDevProject", true);
      signIn("tester@tabmail.ai");
      await launch("darwin");
      quit([], 1);
      expect(await send({ type: "setSmartDictation", value: true })).toEqual({ error: null });
      app.keepRecording?.(Uint8Array.from([9]));
      await vi.waitFor(() => expect(app.quits).toBe(1));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(kept()).toEqual([]);
    });

    /** Whatever debug mode is at launch, what an earlier run left (a crash or a force-quit) is
     * deleted, and so is the file earlier versions kept the last recording in. */
    test("launching deletes what an earlier run left, whatever debug mode is", async () => {
      for (const [email, switchOn] of [["tester@tabmail.ai", true], ["tester@tabmail.ai", false], ["tester@example.com", true]] as const) {
        leftBehind();
        writeFileSync(earlierFile(), "audio");
        app.stored.set("debugModeDevProject", switchOn);
        signIn(email);
        await launch("darwin");
        expect(menuDebugMode()).toBe(switchOn && email.endsWith("@tabmail.ai"));
        await gone();
        await vi.waitFor(() => expect(existsSync(earlierFile())).toBe(false));
        expect(app.trayActions?.debug.hasLastRecording()).toBe(false);
      }
    });
  });

  /** Settings › General shows the app's own version. */
  test("the settings state carries the app's version", async () => {
    app.version = "9.8.7";
    await launch("darwin");
    expect((app.handlers.get(channels.getState)?.({}, "settings") as { version: string }).version).toBe("9.8.7");
  });

  /** Settings › Dictionary's commands change the stored dictionary and the learning switch, which the
   * state shows; learning is offered where the native helper reads the field (ADR-DESK-038). */
  test.each(["darwin", "win32", "linux"] as const)("the dictionary's commands and state, on %s", async (platform) => {
    await launch(platform);
    const state = () => app.handlers.get(channels.getState)?.({}, "settings") as { dictionary: unknown; learnsWords: boolean; canLearnWords: boolean };
    expect(state()).toMatchObject({ dictionary: [], learnsWords: true, canLearnWords: true });

    expect(await send({ type: "addDictionaryWord", word: " Xyvora " })).toEqual({ error: null });
    expect(await send({ type: "addDictionaryWord", word: "TabMail" })).toEqual({ error: null });
    expect(await send({ type: "removeDictionaryWord", word: "TabMail" })).toEqual({ error: null });
    expect(await send({ type: "setLearnsWords", value: false })).toEqual({ error: null });

    expect(state()).toMatchObject({ dictionary: [{ word: "Xyvora", learned: false, lastUsed: 1 }], learnsWords: false });
    expect(app.stored.get("dictionary")).toEqual([{ word: "Xyvora", learned: false, lastUsed: 1 }]);
    expect(app.stored.get("learnsWords")).toBe(false);
  });

  /** On every platform the correction watch reads the field through `voice-field-reader`, never the
   * main helper that pastes, and learns into the stored dictionary. */
  test.each([
    ["darwin", "voice-macos", "voice-field-reader"],
    ["win32", "voice-windows", "voice-field-reader.exe"],
    ["linux", "voice-linux", "voice-field-reader"],
  ] as const)("the correction watch's wiring, on %s", async (platform, mainName, executable) => {
    await launch(platform);
    const reader = app.helpers.get("voice-field-reader")!;
    const main = app.helpers.get(mainName)!;
    expect(reader.options).toMatchObject({ stopTimeout: config.helperStopTimeout });
    expect(reader.options.args ?? []).toEqual([]);
    expect(basename(reader.options.executable)).toBe(executable);
    expect(dirname(reader.options.executable)).toBe(dirname(main.options.executable));
    expect(reader.lifecycle).toEqual(["start"]);
    // Its two dependencies, as the watch calls them, on the paste's own target: the app or window the
    // main helper names at key-down, which the field reader names by the identity both share (the
    // process on macOS and Linux, where the main helper's window token is its own; the window's handle
    // on Windows).
    const watch = app.corrections as unknown as { field: { value: (target: number, exclusions: { apps: string[]; sites: string[] }) => Promise<string | null> }; learn: (words: string[]) => void };
    app.helpers.get(platform === "darwin" ? "voice-screen-reader" : mainName)!.replies.set("captureTarget", { window: platform === "darwin" ? "00000000-0000-0000-0000-000000000001" : 42, pid: platform === "linux" ? 4242 : 42 });
    const target = await app.frontmostApp!();
    expect(target).toBe(1);
    await watch.field.value(target!, { apps: ["org.example.vault"], sites: ["example.com"] });
    expect(reader.requests.filter((request) => request.method === "focusedFieldValue").map((request) => request.params)).toStrictEqual([
      { ...{ darwin: { pid: 42 }, win32: { window: 42 }, linux: { pid: 4242 } }[platform], maxLength: config.correctionMaxFieldLength, excludedAppIDs: ["org.example.vault"], excludedHosts: ["example.com"] },
    ]);
    if (platform === "linux") {
      // A token the main helper did not name last has no process here: nothing is read.
      expect(await watch.field.value(43, { apps: [], sites: [] })).toBeNull();
      expect(reader.requests.filter((request) => request.method === "focusedFieldValue")).toHaveLength(1);
    }
    expect(reader.requests.some((request) => request.method === "frontmostApp")).toBe(false);
    expect(main.requests.some((request) => request.method === "focusedFieldValue")).toBe(false);
    watch.learn(["Xyvora"]);
    expect(app.stored.get("dictionary")).toEqual([{ word: "Xyvora", learned: true, lastUsed: 1 }]);

    app.appEvents.get("before-quit")?.({ preventDefault() {} });
    await vi.waitFor(() => expect(reader.lifecycle).toEqual(["start", "stop"]));
    await vi.waitFor(() => expect(app.quits).toBe(1));
  });

  /** A dictation's text reaches the settings, marking the dictionary's words in it used (ADR-DESK-038,
   * Amendment 2026-10-02): unwired, a full dictionary would drop the words the user says most. */
  test("the controller marks the dictionary's words used in the settings", async () => {
    await launch("darwin");
    (app.corrections as unknown as { learn: (words: string[]) => void }).learn(["Xyvora"]);
    app.useWords?.(["ask xyvora about it"]);
    expect(app.stored.get("dictionary")).toEqual([{ word: "Xyvora", learned: true, lastUsed: 2 }]);
  });

  /** The apps and websites a dictation excludes from screen reading reach `voice-screen-reader` with the screen
   * read, as the controller hands them over (ADR-DESK-045, ADR-DESK-047): dropped anywhere on the way, the
   * helper would read a password manager in front. */
  test("the screen read carries the dictation's excluded apps and websites to voice-screen-reader", async () => {
    await launch("darwin");
    const controller = app.controller as unknown as { captureContext: (exclusions: { apps: string[]; sites: string[] }) => Promise<unknown> | null };
    const helper = app.helpers.get("voice-screen-reader");
    helper?.replies.set("readScreen", null);

    expect(await controller.captureContext({ apps: ["com.example.vault", "org.example.bank"], sites: ["example.com"] })).toBeNull();

    expect(helper?.requests.filter((request) => request.method === "readScreen").map((request) => request.params)).toStrictEqual([
      { excludedAppIDs: ["com.example.vault", "org.example.bank"], excludedHosts: ["example.com"], read: 1, wholeWindow: false },
    ]);
  });

  /** Once the screen read has answered, the whole window is read (ADR-DESK-016, 2026-10-25), numbered
   * after it, with the same exclusions, bound to the window that read read (`sameWindowAs`); the
   * controller reaches it through `captureWindow`. */
  test("the whole window is read by voice-screen-reader after the screen read", async () => {
    await launch("darwin");
    const controller = app.controller as unknown as {
      captureContext: (exclusions: { apps: string[]; sites: string[] }) => Promise<unknown> | null;
      captureWindow: (capture: Promise<unknown>) => Promise<unknown> | null;
    };
    const helper = app.helpers.get("voice-screen-reader")!;
    const shown = { ...blankScreen({ appName: "Example Notes" }), renderedText: "Shown" };
    helper.replies.set("readScreen", shown);
    const capture = controller.captureContext({ apps: [], sites: ["example.com"] })!;
    const window = controller.captureWindow(capture);

    expect(await window).toEqual(shown);
    expect(helper.requests.map((request) => request.params)).toStrictEqual([
      { excludedAppIDs: [], excludedHosts: ["example.com"], read: 1, wholeWindow: false },
      { excludedAppIDs: [], excludedHosts: ["example.com"], read: 2, wholeWindow: true, sameWindowAs: 1 },
    ]);
  });

  /** A dictation that stops waiting for its screen read asks `voice-screen-reader` for what that read,
   * by its number, has read so far (ADR-DESK-053), and the capture yields the answer. */
  test("a stopped screen read asks voice-screen-reader for what it has read so far", async () => {
    await launch("darwin");
    const controller = app.controller as unknown as {
      captureContext: (exclusions: { apps: string[]; sites: string[] }) => Promise<unknown> | null;
      stopContext: (read: Promise<unknown>) => void;
    };
    const helper = app.helpers.get("voice-screen-reader")!;
    helper.replies.set("readScreen", null);
    helper.hold = true;
    const capture = controller.captureContext({ apps: [], sites: [] })!;
    controller.stopContext(capture);

    expect(helper.requests.map((request) => [request.method, request.params])).toStrictEqual([
      ["readScreen", { excludedAppIDs: [], excludedHosts: [], read: 1, wholeWindow: false }],
      ["readScreenStop", { read: 1 }],
    ]);
    for (const { answer } of helper.unanswered) answer();
    expect(await capture).toBeNull();
  });

  /** Settings › Privacy's commands (ADR-DESK-045): Add App… asks for an app in the Applications
   * folder and excludes the one picked, by the identifier and name `voice-macos` gives for it; an app
   * is removed by its identifier; the state lists the user's apps. Offered on macOS only. */
  test("the excluded apps' commands and state, on macOS", async () => {
    await launch("darwin");
    const state = () => app.handlers.get(channels.getState)?.({}, "settings") as { excludedApps: unknown; canExcludeApps: boolean };
    const helper = app.helpers.get("voice-macos");
    expect(state()).toMatchObject({ excludedApps: [], canExcludeApps: true });

    // Canceled: nothing asked of the helper, nothing stored.
    expect(await send({ type: "excludeApp" })).toEqual({ error: null });
    expect(app.openDialogs).toEqual([expect.objectContaining({ defaultPath: config.applicationsDirectory, properties: ["openFile"], filters: [{ name: "Applications", extensions: ["app"] }] })]);
    expect(helper?.requests.some((request) => request.method === "appInfo")).toBe(false);
    expect(state()).toMatchObject({ excludedApps: [] });

    app.pickedPath = "/Applications/Example Bank.app";
    helper?.replies.set("appInfo", { bundleIdentifier: "org.example.bank", name: "Example Bank", path: app.pickedPath });
    expect(await send({ type: "excludeApp" })).toEqual({ error: null });
    expect(helper?.requests.filter((request) => request.method === "appInfo").map((request) => request.params)).toEqual([{ path: "/Applications/Example Bank.app" }]);
    expect(state()).toMatchObject({ excludedApps: [{ bundleIdentifier: "org.example.bank", name: "Example Bank" }] });
    expect(app.stored.get("excludedApps")).toEqual([{ bundleIdentifier: "org.example.bank", name: "Example Bank" }]);

    // What was picked is no app, or one that can't be stored: the pane is told why.
    helper?.replies.set("appInfo", null);
    expect(await send({ type: "excludeApp" })).toEqual({ error: "That app can't be excluded: its application identifier could not be read." });
    helper?.replies.set("appInfo", { bundleIdentifier: "org.example.notes", name: "", path: app.pickedPath });
    expect(await send({ type: "excludeApp" })).toEqual({ error: "That app can't be excluded." });
    expect(state()).toMatchObject({ excludedApps: [{ bundleIdentifier: "org.example.bank", name: "Example Bank" }] });

    expect(await send({ type: "removeExcludedApp", bundleIdentifier: "ORG.example.bank" })).toEqual({ error: null });
    expect(state()).toMatchObject({ excludedApps: [] });
    expect(app.stored.get("excludedApps")).toEqual([]);
  });

  /** On Windows the app could stay running after quitting, by our reading when a helper ended as it quit
   * (ADR-DESK-053): on every platform the last quit goes through only once every helper has ended, whichever is last,
   * and a pause has passed. */
  test.each(["darwin", "win32", "linux"] as const)("on %s quitting waits for every helper to end, then pauses", async (platform) => {
    await launch(platform);
    const names = [...app.helpers.keys()].filter((name) => app.helpers.get(name)!.lifecycle.includes("start"));
    expect(names).toEqual(expect.arrayContaining(["voice-hotkey", "voice-screen-reader", "voice-field-reader", "voice-microphone", { darwin: "voice-macos", win32: "voice-windows", linux: "voice-linux" }[platform]]));
    if (platform === "win32") expect(names).toContain("voice-accessibility-activator");
    for (const last of [...names, "memory"]) {
      app.quits = 0;
      await launch(platform);
      const helpers = [...names.map((name) => app.helpers.get(name)!), app.memory!];
      const ends = helpers.map((helper) => {
        let end = () => {};
        helper.ended = new Promise<void>((resolve) => {
          end = resolve;
        });
        return () => end();
      });
      app.appEvents.get("before-quit")?.({ preventDefault() {} });
      const at = last === "memory" ? helpers.length - 1 : names.indexOf(last);
      ends.forEach((end, index) => index !== at && end());
      await new Promise((resolve) => setTimeout(resolve, config.quitPause * 3));
      expect(app.quits, `${last} still runs`).toBe(0);
      const from = performance.now();
      ends[at]!();
      await vi.waitFor(() => expect(app.quits).toBe(1), { interval: 5 });
      // Timers may fire a millisecond early by this clock.
      expect(performance.now() - from, last).toBeGreaterThan(config.quitPause - 2);
    }
  });

  /** One limit for all of them together: a helper that never ends holds quitting only up to it. */
  test("helpers that never end hold quitting only up to the one limit", async () => {
    await launch("win32");
    for (const helper of [...app.helpers.values(), app.memory!]) helper.ended = new Promise<void>(() => {});
    const from = performance.now();
    app.appEvents.get("before-quit")?.({ preventDefault() {} });
    await new Promise((resolve) => setTimeout(resolve, config.helperStopTimeout / 2));
    expect(app.quits).toBe(0);
    await vi.waitFor(() => expect(app.quits).toBe(1), { timeout: config.helperStopTimeout * 2, interval: 10 });
    expect(performance.now() - from).toBeLessThan(config.helperStopTimeout * 1.5);
  });

  /** Waited for side by side, so the helpers' limit never makes the longest quit longer. */
  test("the helpers' limit is within the recordings' at quit", () => {
    expect(config.helperStopTimeout).toBeLessThanOrEqual(config.recordingsDeleteAtQuitTimeout);
  });

  /** A slow screen read must never hold up a paste: on every platform it runs in voice-screen-reader,
   * a program of its own (ADR-DESK-053), started with the app and ended when the app quits;
   * the main helper, which pastes, is never asked to read the screen. */
  test.each([
    ["darwin", "voice-macos", "voice-screen-reader"],
    ["win32", "voice-windows", "voice-screen-reader.exe"],
    ["linux", "voice-linux", "voice-screen-reader"],
  ] as const)("on %s the screen is read by its own program, never the one that pastes", async (platform, mainName, executable) => {
    await launch(platform);
    const reader = app.helpers.get("voice-screen-reader")!;
    const main = app.helpers.get(mainName)!;
    expect(reader.options).toMatchObject({ stopTimeout: config.helperStopTimeout });
    expect(reader.options.args ?? []).toEqual([]);
    expect(basename(reader.options.executable)).toBe(executable);
    expect(dirname(reader.options.executable)).toBe(dirname(main.options.executable));
    expect(reader.lifecycle).toEqual(["start"]);

    reader.replies.set("readScreen", { hidden: true });
    const controller = app.controller as unknown as { captureContext: (exclusions: { apps: string[]; sites: string[] }) => Promise<unknown> | null };
    expect(await controller.captureContext({ apps: [], sites: [] })).toEqual({ hidden: true });
    expect(main.requests.some((request) => request.method === "readScreen")).toBe(false);

    app.appEvents.get("before-quit")?.({ preventDefault() {} });
    await vi.waitFor(() => expect(reader.lifecycle).toEqual(["start", "stop"]));
    await vi.waitFor(() => expect(app.quits).toBe(1));
  });

  test("Windows privacy picks an executable and passes native IDs through screen and correction reads", async () => {
    await launch("win32");
    const state = () => app.handlers.get(channels.getState)?.({}, "settings") as { canExcludeApps: boolean; builtInExcludedApps: unknown };
    expect(state()).toMatchObject({ canExcludeApps: true, builtInExcludedApps: config.windowsBuiltInExcludedApps });
    expect(await send({ type: "excludeApp" })).toEqual({ error: null });
    expect(app.openDialogs).toEqual([expect.objectContaining({ filters: [{ name: "Applications", extensions: ["exe"] }] })]);
    const helper = app.helpers.get("voice-windows");
    expect(helper?.requests.some((request) => request.method === "appInfo")).toBe(false);
    app.pickedPath = "C:\\Apps\\Example.exe";
    helper?.replies.set("appInfo", { bundleIdentifier: "Example.exe", name: "Example", path: app.pickedPath });
    expect(await send({ type: "excludeApp" })).toEqual({ error: null });
    expect(app.stored.get("excludedApps")).toEqual([{ bundleIdentifier: "Example.exe", name: "Example" }]);
    expect(helper?.requests.filter((request) => request.method === "appInfo").map((request) => request.params)).toEqual([{ path: app.pickedPath }]);
    const controller = app.controller as unknown as { captureContext: (exclusions: { apps: string[]; sites: string[] }) => Promise<unknown> | null };
    const reader = app.helpers.get("voice-screen-reader");
    reader?.replies.set("readScreen", null);
    await controller.captureContext({ apps: ["Example.exe"], sites: ["example.com"] });
    expect(reader?.requests.filter((request) => request.method === "readScreen").map((request) => request.params)).toEqual([{ excludedAppIDs: ["Example.exe"], excludedHosts: ["example.com"], read: 1, wholeWindow: false }]);
    expect(helper?.requests.some((request) => request.method === "readScreen")).toBe(false);
    expect(await send({ type: "removeExcludedApp", bundleIdentifier: "example.EXE" })).toEqual({ error: null });
    expect(app.stored.get("excludedApps")).toEqual([]);
    expect(app.helpers.get("voice-macos")?.requests.some((request) => request.method === "appInfo")).not.toBe(true);
  });

  test("no more apps are excluded once the list is full, and one short of it takes one", async () => {
    app.stored.set("excludedApps", Array.from({ length: config.exclusionsMax - 1 }, (_, index) => ({ bundleIdentifier: `org.example.app${index}`, name: `App ${index}` })));
    await launch("darwin");
    app.pickedPath = "/Applications/Example Bank.app";
    app.helpers.get("voice-macos")?.replies.set("appInfo", { bundleIdentifier: "org.example.bank", name: "Example Bank", path: app.pickedPath });

    expect(await send({ type: "excludeApp" })).toEqual({ error: null });
    app.pickedPath = "/Applications/Example Notes.app";
    app.helpers.get("voice-macos")?.replies.set("appInfo", { bundleIdentifier: "org.example.notes", name: "Example Notes", path: app.pickedPath });
    expect(await send({ type: "excludeApp" })).toEqual({ error: `At most ${config.exclusionsMax} apps can be excluded. Remove one to add another.` });
    expect((app.stored.get("excludedApps") as { bundleIdentifier: string }[]).map((one) => one.bundleIdentifier).slice(-1)).toEqual(["org.example.bank"]);
    expect((app.stored.get("excludedApps") as unknown[]).length).toBe(config.exclusionsMax);
  });

  /** Settings › Privacy's website commands (ADR-DESK-047): a site is added by its address and kept by
   * its host, removed by its host, and the pane is told why one couldn't be added. */
  test("the excluded websites' commands and state", async () => {
    await launch("darwin");
    const state = () => app.handlers.get(channels.getState)?.({}, "settings") as { excludedSites: unknown };
    expect(state()).toMatchObject({ excludedSites: [] });

    expect(await send({ type: "excludeSite", site: "https://Mail.Example.com/inbox" })).toEqual({ error: null });
    expect(await send({ type: "excludeSite", site: "example.org" })).toEqual({ error: null });
    expect(state()).toMatchObject({ excludedSites: ["mail.example.com", "example.org"] });
    expect(app.stored.get("excludedSites")).toEqual(["mail.example.com", "example.org"]);

    expect(await send({ type: "excludeSite", site: "not a site" })).toEqual({ error: "That isn't a website's address." });
    expect(state()).toMatchObject({ excludedSites: ["mail.example.com", "example.org"] });

    expect(await send({ type: "removeExcludedSite", host: "Mail.Example.com" })).toEqual({ error: null });
    expect(state()).toMatchObject({ excludedSites: ["example.org"] });
    expect(app.stored.get("excludedSites")).toEqual(["example.org"]);
  });

  /** An exclusion or a removal that could not be written to disk did not happen: the command says
   * so, and the state is as it was. */
  test("an exclusion that could not be saved says so, added or removed, and the lists are as they were", async () => {
    await launch("darwin");
    const state = () => app.handlers.get(channels.getState)?.({}, "settings") as { excludedSites: unknown; excludedApps: unknown };
    const unsaved = "This couldn't be saved, so it is not excluded. Check the disk and try again.";
    const unremoved = "This couldn't be saved, so it is still excluded. Check the disk and try again.";
    app.pickedPath = "/Applications/Example Bank.app";
    app.helpers.get("voice-macos")?.replies.set("appInfo", { bundleIdentifier: "org.example.bank", name: "Example Bank", path: app.pickedPath });
    app.savesFail = true;

    expect(await send({ type: "excludeSite", site: "example.org" })).toEqual({ error: unsaved });
    expect(await send({ type: "excludeApp" })).toEqual({ error: unsaved });
    expect(state()).toMatchObject({ excludedSites: [], excludedApps: [] });

    app.savesFail = false;
    expect(await send({ type: "excludeSite", site: "example.org" })).toEqual({ error: null });
    expect(await send({ type: "excludeApp" })).toEqual({ error: null });

    app.savesFail = true;
    expect(await send({ type: "removeExcludedSite", host: "example.org" })).toEqual({ error: unremoved });
    expect(await send({ type: "removeExcludedApp", bundleIdentifier: "org.example.bank" })).toEqual({ error: unremoved });
    expect(state()).toMatchObject({ excludedSites: ["example.org"], excludedApps: [{ bundleIdentifier: "org.example.bank" }] });
    // Nothing is unsaved for one that is not there.
    expect(await send({ type: "removeExcludedSite", host: "example.net" })).toEqual({ error: null });

    app.savesFail = false;
    expect(await send({ type: "removeExcludedSite", host: "example.org" })).toEqual({ error: null });
    expect(await send({ type: "removeExcludedApp", bundleIdentifier: "org.example.bank" })).toEqual({ error: null });
    expect(state()).toMatchObject({ excludedSites: [], excludedApps: [] });
  });

  test("no more websites are excluded once the list is full, and one short of it takes one", async () => {
    app.stored.set("excludedSites", Array.from({ length: config.exclusionsMax - 1 }, (_, index) => `site${index}.example.com`));
    await launch("darwin");

    expect(await send({ type: "excludeSite", site: "example.org" })).toEqual({ error: null });
    expect(await send({ type: "excludeSite", site: "example.net" })).toEqual({ error: `At most ${config.exclusionsMax} websites can be excluded. Remove one to add another.` });
    expect((app.stored.get("excludedSites") as string[]).slice(-1)).toEqual(["example.org"]);
    expect((app.stored.get("excludedSites") as unknown[]).length).toBe(config.exclusionsMax);
  });

  test("Linux exclusions use desktop app identity and its application picker", async () => {
    await launch("linux");
    const state = () => app.handlers.get(channels.getState)?.({}, "settings") as { canExcludeApps: boolean; excludedApps: unknown };
    expect(state().canExcludeApps).toBe(true);
    const helper = app.helpers.get("voice-linux")!;
    app.pickedPath = "/usr/share/applications/example.desktop";
    helper.replies.set("appInfo", { bundleIdentifier: "example.desktop", name: "Example", path: app.pickedPath });
    expect(await send({ type: "excludeApp" })).toEqual({ error: null });
    expect(app.openDialogs).toEqual([expect.objectContaining({ filters: [{ name: "Applications", extensions: ["desktop"] }] })]);
    expect(helper.requests.filter((request) => request.method === "appInfo").map((request) => request.params)).toEqual([{ path: app.pickedPath }]);
    expect(state().excludedApps).toEqual([{ bundleIdentifier: "example.desktop", name: "Example" }]);
  });

  /** On macOS the name offered is the account's full name from `voice-macos`, and Next on the
   * wizard's name step, left as offered, stores it. */
  test("on macOS, the wizard offers the full name, and Next stores it", async () => {
    app.fullName = " Alex Example ";
    await launch("darwin");
    const state = (name: "settings" | "welcome") => app.handlers.get(channels.getState)?.({}, name) as { userName: string | null; suggestedName: string; step: string };
    expect(await eventually(() => state("settings").suggestedName === "Alex Example")).toBe(true);
    expect(state("welcome").suggestedName).toBe("Alex Example");

    app.trayActions?.showWelcome();
    expect(await send({ type: "setConsent", value: true })).toEqual({ error: null });
    await send({ type: "welcomeNext" });
    expect(state("welcome").step).toBe("name");
    expect(app.stored.get("userName")).toBeUndefined();
    await send({ type: "welcomeNext" });
    expect(state("welcome").step).not.toBe("name");
    expect(app.stored.get("userName")).toBe("Alex Example");
    expect(state("settings").userName).toBe("Alex Example");
  });

  /** Files reads the home folder as `~`: a found item's path is given to the model with it, and a
   * `~` path the model gives back opens the item there. */
  test("Files reads the home folder as ~", async () => {
    // This launch models macOS, even when the test runner itself is on Windows.
    const home = "/Users/example";
    vi.doMock("node:os", async () => ({ ...await vi.importActual<typeof import("node:os")>("node:os"), homedir: () => home }));
    try {
      await launch("darwin");
      const macHelper = app.helpers.get("voice-macos");
      macHelper?.replies.set("filesSearch", { items: [{ path: `${home}/Documents/Tax return.pdf`, name: "Tax return.pdf", kind: "PDF document", changed: null, subject: null, authors: [], isEmail: false }] });
      macHelper?.replies.set("fileOpen", { opened: true });

      expect(await app.connectorTools.find((tool) => tool.name === "files_search")?.run({ query: "tax" }, signal, toolSettings, testRecorder())).toContain(": ~/Documents/Tax return.pdf");
      expect(await app.connectorTools.find((tool) => tool.name === "file_open")?.run({ path: "~/Documents/Tax return.pdf" }, signal, toolSettings, testRecorder())).toBe("Opened Tax return.pdf.");
      expect(macHelper?.requests.find((request) => request.method === "fileOpen")?.params).toEqual({ path: `${home}/Documents/Tax return.pdf`, reveal: false });
    } finally {
      vi.doUnmock("node:os");
    }
  });

  /** A draft opens with the app macOS opens `mailto:` links with, named in the result; with none, the
   * tool says so and opens nothing. */
  test("a draft opens in the default email app", async () => {
    await launch("darwin");
    const compose = app.connectorTools.find((tool) => tool.name === "email_compose");
    const args = { to: ["sam@example.com"], subject: "Lunch", body: "Friday?" };
    const macHelper = app.helpers.get("voice-macos");

    // `launch` loads the app afresh, so the failure is its own module's class: matched by name.
    await expect(compose?.run(args, signal, toolSettings, testRecorder())).rejects.toMatchObject({ name: "NoEmailAppError" });
    expect(app.opened).toEqual([]);

    macHelper?.replies.set("emailApps", { systemDefault: { bundleIdentifier: "com.example.mail", name: "Example Mail" }, installed: [] });
    expect(await compose?.run(args, signal, toolSettings, testRecorder())).toBe("Opened a new email to sam@example.com in Example Mail, for the user to review and send. Nothing was sent.");
    expect(app.opened).toEqual([mailtoURL({ to: ["sam@example.com"], cc: [], bcc: [], subject: "Lunch", body: "Friday?" })]);
    expect(macHelper?.requests.filter((request) => request.method === "emailApps").at(-1)?.params).toEqual({ bundleIdentifiers: [] });

    // An app that fails to launch fails the call, so the model never says it opened.
    app.openFailure = new Error("Failed to open URL");
    await expect(compose?.run(args, signal, toolSettings, testRecorder())).rejects.toThrow("Failed to open URL");
  });

  test.each(["win32", "linux"] as const)("shared Answer tools and switches work on %s", async (platform) => {
    await launch(platform);
    const state = (name: string) => app.handlers.get(channels.getState)?.({}, name) as { connectors: string[] };
    expect(app.connectorTools.map((tool) => tool.name)).toEqual(["calendar_read", "calendar_event_create", ...(platform === "linux" ? ["calendar_event_read", "calendar_event_edit", "calendar_event_delete", "reminders_read", "reminder_create"] : []), "contacts_search", "contacts_add", "files_search", "file_open", "file_read_pdf", "email_compose", ...(platform === "linux" ? ["notes_search", "notes_create"] : []), "web_read", "web_open", "change_setting"]);
    if (platform === "win32") {
      const create = app.connectorTools.find((tool) => tool.name === "calendar_event_create");
      const confirmation = await create?.confirmation({ title: "Synthetic event", start_iso: "2027-05-12" }, signal, toolSettings);
      // The words name where it goes, and so does the card the window draws.
      expect(typeof confirmation === "object" && confirmation !== null ? confirmation.text : confirmation).toContain("Destination: TabMail Voice calendar (local to this PC)");
      expect(typeof confirmation === "object" && confirmation !== null ? confirmation.event.lines[0] : null).toEqual({ icon: "calendar", text: "TabMail Voice calendar (local to this PC)", detail: null, tone: "plain" });
    }
    const expectedConnectors = ["calendar", ...(platform === "linux" ? ["reminders"] : []), "contacts", "files", "email", ...(platform === "linux" ? ["notes"] : []), "web", "settings"];
    expect(state("settings").connectors).toEqual(expectedConnectors);
    expect(state("welcome").connectors).toEqual(expectedConnectors);
    const web = app.connectorTools.find((tool) => tool.name === "web_open");
    expect(web).toBeDefined();
    expect(await web?.run({ url: "https://example.com/page" }, signal, toolSettings, testRecorder())).toContain("Opened");
    const compose = app.connectorTools.find((tool) => tool.name === "email_compose");
    expect(compose).toBeDefined();
    const args = { to: ["sam@example.com"], subject: "Lunch", body: "Friday?" };
    app.emailHandler = "";
    await expect(compose?.run(args, signal, toolSettings, testRecorder())).rejects.toMatchObject({ name: "NoEmailAppError" });
    expect(app.opened).toEqual(["https://example.com/page"]);
    app.emailHandler = "Example Mail";
    expect(await compose?.run(args, signal, toolSettings, testRecorder())).toContain("Example Mail");
    expect(app.opened.at(-1)).toBe(mailtoURL({ to: args.to, cc: [], bcc: [], subject: args.subject, body: args.body }));
    app.openFailure = new Error("Failed to open URL");
    await expect(compose?.run(args, signal, toolSettings, testRecorder())).rejects.toThrow("Failed to open URL");
    // These shared tools never invoke AppleScript or the macOS native connector APIs.
    expect(app.scripts).toEqual([]);
    const forbidden = ["calendarEvents", "contactsSearch", "filesSearch", "emailApps"];
    expect(app.helpers.get("voice-macos")?.requests.some((request) => forbidden.includes(request.method))).toBe(false);
  });

  /** On macOS, VS Code settings that hide the caret are offered for fixing in the welcome wizard and
   * Settings: the fix sets `editor.editContext` false in the file, keeping its comments, and both
   * open windows are shown it done. Settings that are fine, and every other platform, are never offered or written,
   * and pressing the button there shows nothing new. */
  test("the welcome wizard and Settings fix VS Code settings that hide the caret, on macOS only", async () => {
    app.appData = mkdtempSync(join(tmpdir(), "voice-appdata-"));
    const file = join(app.appData, "Code", "User", "settings.json");
    mkdirSync(join(app.appData, "Code", "User"), { recursive: true });
    const hiding = '{\n    // off on purpose\n    "editor.accessibilitySupport": "off"\n}\n';
    // Settings and the welcome wizard show the same.
    const state = () => {
      const [welcome, settings] = ["welcome", "settings"].map((name) => (app.handlers.get(channels.getState)?.({}, name) as { vscodeFix: string }).vscodeFix);
      expect(settings).toBe(welcome);
      return welcome;
    };
    const pushed: string[] = [];
    // Records afresh from here: launching pushes the windows too (the name the wizard offers, once read).
    const listen = () => {
      pushed.length = 0;
      app.listeners.set("voice:state", [
        (_event, name, pushedState) => {
          if (name === "welcome" || name === "settings") pushed.push(`${String(name)} ${(pushedState as { vscodeFix: string }).vscodeFix}`);
        },
      ]);
    };

    writeFileSync(file, hiding);
    await launch("linux");
    listen();
    expect(state()).toBe("notNeeded");
    expect(await send({ type: "fixVSCodeSettings" })).toEqual({ error: null });
    expect(readFileSync(file, "utf8")).toBe(hiding);
    expect(pushed).toEqual([]);

    await launch("darwin");
    listen();
    expect(state()).toBe("needed");
    expect(await send({ type: "fixVSCodeSettings" })).toEqual({ error: null });
    expect(pushed).toEqual(["welcome done", "settings done"]);
    expect(readFileSync(file, "utf8")).toBe('{\n    "editor.editContext": false,\n    // off on purpose\n    "editor.accessibilitySupport": "off"\n}\n');
    expect(state()).toBe("done");

    // Settings changed back by hand are offered again; settings that were always fine never are.
    writeFileSync(file, hiding);
    expect(state()).toBe("needed");
    const fine = '{ "editor.accessibilitySupport": "auto" }';
    writeFileSync(file, fine);
    await launch("darwin");
    pushed.length = 0;
    listen();
    expect(state()).toBe("notNeeded");
    expect(await send({ type: "fixVSCodeSettings" })).toEqual({ error: null });
    expect(readFileSync(file, "utf8")).toBe(fine);
    expect(pushed).toEqual([]);
  });

  /** The hotkey helper hears that nothing listens hands-free, so it stops keeping Space and Escape
   * from the app in front: when a dictation ends without the hotkey, and when a double tap's release
   * finds no hands-free dictation listening; never while one arms or listens. */
  test("the hotkey helper is told when nothing listens hands-free", async () => {
    await launch("darwin");
    const helper = app.helpers.get("voice-hotkey");
    const controller = app.controller;
    expect(controller).not.toBeNull();
    const ended = () => helper?.requests.filter((request) => request.method === "dictationEnded").length;

    controller?.onPhaseChange?.({ kind: "arming" });
    controller?.onPhaseChange?.({ kind: "listening" });
    expect(ended()).toBe(0);
    controller?.onPhaseChange?.({ kind: "transcribing" });
    expect(ended()).toBe(1);
    controller?.onNothingListening?.();
    expect(ended()).toBe(2);
  });

  /** Settings › Memory (ADR-DESK-061): memory is in the app's own folder, read only once something
   * was kept there, and each command of the section reaches it. */
  test("Settings › Memory's commands reach memory in the app's own folder", async () => {
    app.userData = mkdtempSync(join(tmpdir(), "voice-user-data-"));
    await launch("darwin");
    const memory = app.memory;
    if (memory === null) throw new Error("no memory");
    const directory = join(app.userData, "memory");
    expect(memory.options.directory).toBe(directory);
    const page = () => (app.handlers.get(channels.getState)?.({}, "settings") as { memory: MemoryPageState }).memory;
    // The Settings window learns the page's state only by push.
    const pushed: MemoryPageState[] = [];
    app.listeners.set("voice:state", [
      (_event, name, state) => {
        if (name === "settings") pushed.push((state as { memory: MemoryPageState }).memory);
      },
    ]);
    const now = Date.now();
    memory.rows.push(memoryRow("asked about Friday", "the review", now - 1_000, "1"), memoryRow("other", "reply", now - 2_000, "2"));

    // Nothing kept on disk yet: nothing is asked of memory.
    await send({ type: "loadMemory" });
    expect(page().usage).toEqual({ docs: 0, usedBytes: 0 });
    expect(memory.searches).toEqual([]);

    const database = memoryFolders(directory).databaseFile;
    mkdirSync(dirname(database), { recursive: true });
    writeFileSync(database, "");
    await send({ type: "loadMemory" });
    expect(page().usage?.docs).toBe(2);
    expect(pushed.at(-1)?.usage?.docs).toBe(2);
    expect(page().entries.map((entry) => entry.memId)).toEqual(["turn:1", "turn:2"]);

    await send({ type: "searchMemory", query: "friday" });
    expect(memory.searches.at(-1)?.query).toBe("friday");
    expect(page().entries.map((entry) => entry.memId)).toEqual(["turn:1"]);

    const trim = vi.spyOn(memory, "trim");
    const limit = config.memorySizeLimitChoices[0] ?? 0;
    await send({ type: "setMemorySizeLimit", value: limit });
    expect(app.stored.get("memorySizeLimit")).toBe(limit);
    expect(trim).toHaveBeenCalledWith(limit);

    await send({ type: "removeMemory", memId: "turn:2" });
    expect(memory.rows.map((row) => row.memId)).toEqual(["turn:1"]);

    await send({ type: "removeOldMemory", days: 1 });
    expect(page().status).toBe("No requests older than 1 day.");

    await send({ type: "clearMemory" });
    expect(memory.rows).toEqual([]);
    expect(page().status).toBe("Memory cleared.");
    expect(pushed.at(-1)?.status).toBe("Memory cleared.");
  });

  /** A search in Settings › Memory also sends the keyed ids its words stand under, under the signed-in account's key,
   * so it finds an exchange that keeps the value as its id; signed out, it sends none (ADR-DESK-061, 2026-12-19). */
  test.each([true, false])("Settings › Memory's search sends the ids of what is typed when signed in (%s)", async (signedIn) => {
    const key = Uint8Array.from({ length: 32 }, (_, i) => i + 7);
    if (signedIn) {
      signInStored("user");
      app.privacyKeys.set("user", JSON.stringify({ key: Buffer.from(key).toString("base64"), created: 1_000 }));
    }
    app.userData = mkdtempSync(join(tmpdir(), "voice-user-data-"));
    await launch("darwin");
    const memory = app.memory;
    if (memory === null) throw new Error("no memory");
    const database = memoryFolders(join(app.userData, "memory")).databaseFile;
    mkdirSync(dirname(database), { recursive: true });
    writeFileSync(database, "");
    const id = keyedId(key, "CODE", "482193", bundledEngine().config.id) as string;
    memory.rows.push(memoryRow("what was it?", `It was [CODE_${id}].`, Date.now(), "coded", [{ kind: "CODE", id, value: "482193" }]));
    const page = () => (app.handlers.get(channels.getState)?.({}, "settings") as { memory: MemoryPageState }).memory;

    await send({ type: "searchMemory", query: "482193" });
    expect(memory.searches.at(-1)?.query).toBe("482193");
    if (signedIn) {
      expect(memory.searches.at(-1)?.ids).toContain(id);
      expect(page().entries.map((entry) => entry.content)).toEqual(["[USER]: what was it?\n\n[AGENT]: It was 482193."]);
    } else {
      expect(memory.searches.at(-1)?.ids ?? []).toEqual([]);
      expect(page().entries).toEqual([]);
    }
  });

  /** The default event duration (owner, 2026-10-18): Settings shows it, and both its menu and agent
   * mode's `change_setting` store it, pushing the new value to the Settings window; one the file
   * can't keep is reported, not claimed. */
  test.each(["darwin", "win32", "linux"] as const)("the default event duration is set from Settings and by change_setting, on %s", async (platform) => {
    await launch(platform);
    const state = () => app.handlers.get(channels.getState)?.({}, "settings") as { eventDuration: number };
    const pushed: number[] = [];
    app.listeners.set("voice:state", [
      (_event, name, pushedState) => {
        if (name === "settings") pushed.push((pushedState as { eventDuration: number }).eventDuration);
      },
    ]);
    expect(state().eventDuration).toBe(config.eventDurationDefault);

    expect(await send({ type: "setEventDuration", value: 90 })).toEqual({ error: null });
    expect(app.stored.get("eventDurationMinutes")).toBe(90);
    expect(state().eventDuration).toBe(90);
    expect(pushed.at(-1)).toBe(90);
    expect(await send({ type: "setEventDuration", value: config.eventDurationMax + 1 })).toEqual({ error: expect.any(String) });
    expect(state().eventDuration).toBe(90);

    const change = app.connectorTools.find((tool) => tool.name === "change_setting");
    await expect(change?.run({ setting: "calendar.default_event_duration_minutes", value: 50 }, signal, toolSettings, testRecorder())).resolves.toContain("50 min");
    expect(app.stored.get("eventDurationMinutes")).toBe(50);
    expect(state().eventDuration).toBe(50);
    expect(pushed.at(-1)).toBe(50);

    app.savesFail = true;
    expect(await send({ type: "setEventDuration", value: 30 })).toEqual({ error: "The default event duration couldn't be saved. Check the disk and try again." });
    await expect(change?.run({ setting: "calendar.default_event_duration_minutes", value: 30 }, signal, toolSettings, testRecorder())).rejects.toThrow("The setting couldn't be saved. Nothing was changed.");
    expect(state().eventDuration).toBe(50);
  });

  /** A file there at launch that couldn't be read (ADR-DESK-063) is never saved to: the user is told
   * at once how to fix it by hand, its Fix item stays in the menu, and every change it would have kept
   * says how to fix it. The app itself never resets, moves or writes over it. */
  test("a knowledge base file that couldn't be read is told of at launch, and nothing is saved to it", async () => {
    const path = join(app.userData, "userPrompts.json");
    app.problems.set(path, { kind: "damaged", path, code: "invalid" });
    app.dialogResponse = 2;
    await launch("darwin");

    // Told once launch is done, on a task of its own.
    expect(await eventually(() => app.dialogs.length === 1)).toBe(true);
    expect(app.dialogsAfterLaunch).toEqual([true]);
    expect(app.dialogs[0]).toMatchObject({ type: "warning", message: "TabMail Voice's knowledge base file is damaged.", buttons: ["Show File", "Reset to Defaults…", "Close"], cancelId: 2 });
    expect(app.dialogs[0]?.detail).toContain(path);
    expect(app.trayState?.().fileProblems).toEqual(["knowledgeBase"]);
    expect((app.handlers.get(channels.getState)?.({}, "settings") as SettingsState).fileProblems).toEqual(["knowledgeBase"]);

    const page = () => (app.handlers.get(channels.getState)?.({}, "settings") as { personalization: PersonalizationState }).personalization;
    const defaults = page().knowledgeBase;
    for (const command of [
      { type: "editKnowledgeBase", shown: defaults, bullets: [...texts(defaults), "Prefers short replies."] },
      { type: "editWritingStyle", section: "language", shown: page().writingStyle.find((one) => one.section === "language")?.bullets, bullets: ["I write in German."] },
      { type: "resetKnowledgeBase" },
      { type: "resetWritingStyle" },
      { type: "restorePromptHistory", id: "no-such-entry" },
    ]) {
      expect(await send(command), command.type).toEqual({ error: unsavedBecauseOf("knowledgeBase") });
    }
    // The settings file read, so a setting is saved as ever.
    expect(await send({ type: "setSmartDictation", value: false })).toEqual({ error: null });
    expect(app.files.get(path)?.size).toBe(0);
    expect(page().knowledgeBase).toEqual(defaults);

    // The menu's Fix item tells it again, and Show File shows it; Close does nothing more.
    app.dialogResponse = 0;
    app.trayActions?.showFileProblem("knowledgeBase");
    expect(await eventually(() => app.shownFiles.length > 0)).toBe(true);
    expect(app.shownFiles).toEqual([path]);
    expect(app.dialogs).toHaveLength(2);
  });

  /** Every command that keeps a choice in the settings file says, each time, that it wasn't saved and
   * how to fix the file; what it changed holds until quit, and the file is never written. */
  test("a settings file that couldn't be read is told of at launch, and every setting changed says how to fix it", async () => {
    const path = join(app.userData, "settings.json");
    app.problems.set(path, { kind: "permission", path, code: "EACCES" });
    app.stored.set("readsScreen", false);
    app.dialogResponse = 2;
    await launch("darwin");

    expect(await eventually(() => app.dialogs.length === 1)).toBe(true);
    expect(app.dialogs[0]).toMatchObject({ message: "TabMail Voice doesn't have permission to read its settings file." });
    expect(app.trayState?.().fileProblems).toEqual(["settings"]);
    const settingsState = () => app.handlers.get(channels.getState)?.({}, "settings") as SettingsState;
    expect(settingsState().fileProblems).toEqual(["settings"]);

    for (const command of [
      { type: "setHotkey", hotkey: "rightOption" },
      { type: "setReadsScreen", value: false },
      { type: "setUserName", value: "Sam Example" },
      { type: "addDictionaryWord", word: "Xyvora" },
      { type: "removeDictionaryWord", word: "Xyvora" },
      { type: "setLearnsWords", value: false },
      { type: "setSmartDictation", value: false },
      { type: "setOptsOutOfAI", value: true },
      { type: "setClosesChatElsewhere", value: false },
      { type: "setEventDuration", value: 30 },
      { type: "excludeApp" },
      { type: "removeExcludedApp", bundleIdentifier: "com.example.app" },
      { type: "excludeSite", site: "example.com" },
      { type: "removeExcludedSite", host: "example.com" },
      { type: "setEmailClient", bundleIdentifier: null },
      { type: "setAgentToolEnabled", tool: "compose", value: false },
      { type: "setConnectorEnabled", connector: "notes", value: false },
      { type: "setDebugMode", value: true },
      { type: "setMemorySizeLimit", value: config.memorySizeLimitChoices.find((value) => value !== config.memorySizeLimitDefault) ?? 0 },
      { type: "setConsent", value: true },
      { type: "welcomeNext" },
      { type: "dismissTip", tip: "doubleTap" },
    ]) {
      expect(await send(command), command.type).toEqual({ error: unsavedBecauseOf("settings") });
    }
    // What a command changed holds until quit; the file is as it was.
    expect(settingsState().smartDictation).toBe(false);
    expect([...app.stored.entries()]).toEqual([["readsScreen", false]]);
    // A command that keeps nothing in it answers as ever, never with the fix.
    expect(await send({ type: "keepChatOpen" })).toEqual({ error: null });
    // Every one `commandWrites` gives no file: signing in, above all, must still work.
    for (const command of [
      { type: "startSignIn" },
      { type: "cancelSignIn" },
      { type: "signOut" },
      { type: "setOpenAtLogin", value: true },
      { type: "loadMemory" },
      { type: "searchMemory", query: "example" },
      { type: "removeMemory", memId: "example" },
      { type: "removeOldMemory", days: 30 },
      { type: "clearMemory" },
      { type: "requestMicrophone" },
      { type: "requestAccessibility" },
      { type: "enableGnomeIntegration" },
      { type: "checkForUpdates" },
      { type: "installUpdate" },
      { type: "welcomeBack" },
      { type: "welcomeGoTo", index: 0 },
      { type: "fixVSCodeSettings" },
      { type: "openURL", url: "https://example.com" },
      { type: "keepChatOpen" },
      { type: "closeChat" },
      { type: "openChatLink", url: "https://example.com" },
      { type: "answerConfirmation", confirmed: false },
      { type: "chatHeight", height: 100 },
      { type: "overlayDrawn", reveal: 1 },
      { type: "pointerOver", over: false },
      { type: "chatDragStart" },
      { type: "dragChat", dx: 0, dy: 0 },
      { type: "copyNotPasted" },
      { type: "dismissNotPasted" },
      { type: "copyHistoryEntry", id: 0 },
      { type: "closeHistory" },
      { type: "historyHeight", height: 100 },
    ]) {
      expect(await send(command), command.type).not.toEqual({ error: unsavedBecauseOf("settings") });
    }

    const change = app.connectorTools.find((tool) => tool.name === "change_setting");
    await expect(change?.run({ setting: "calendar.default_event_duration_minutes", value: 30 }, signal, toolSettings, testRecorder())).rejects.toThrow(unsavedBecauseOf("settings"));
  });

  test("files that read show no notice and no Fix item", async () => {
    await launch("darwin");
    expect(app.dialogs).toEqual([]);
    expect(app.trayState?.().fileProblems).toEqual([]);
  });

  /** Root ADR-035: the app's data folder is made the user's alone at launch. */
  test("launch makes the data folder the user's alone", async () => {
    await launch("darwin");
    expect(app.restrictedFolders).toEqual([app.userData]);
  });

  /** Root ADR-035 (owner, 2026-10-29: "App is device-user tied"): the texts are the computer user's.
   * While signed out Settings shows them and its commands change them; another account signing in finds
   * them as they were, nothing wiped. */
  test("signed out, Settings shows and changes the texts, and another account's sign-in keeps them", async () => {
    signInStored("user-1", "first@example.com");
    await launch("darwin");
    const page = () => app.handlers.get(channels.getState)?.({}, "settings") as { personalization: PersonalizationState; email: string | null };
    expect(await send({ type: "editKnowledgeBase", shown: page().personalization.knowledgeBase, bullets: [...texts(page().personalization.knowledgeBase), "First note."] })).toEqual({ error: null });

    expect(await send({ type: "signOut" })).toEqual({ error: null });
    expect(page().email).toBeNull();
    expect(texts(page().personalization.knowledgeBase)).toContain("First note.");
    expect(await send({ type: "editKnowledgeBase", shown: page().personalization.knowledgeBase, bullets: [...texts(page().personalization.knowledgeBase), "Typed while signed out."] })).toEqual({ error: null });
    expect(await send({ type: "resetWritingStyle" })).toEqual({ error: null });

    expect((await signInThroughBrowser({ id: "user-2", email: "second@example.com" })).status).toBe(303);
    await vi.waitFor(() => expect(page().email).toBe("second@example.com"));
    expect(texts(page().personalization.knowledgeBase)).toEqual(expect.arrayContaining(["First note.", "Typed while signed out."]));
    const stored = JSON.stringify([...(app.files.get(join(app.userData, "userPrompts.json"))?.entries() ?? [])]);
    expect(stored).toContain("First note.");
    expect(stored).toContain("Typed while signed out.");
  });

  /** Settings › Personalization's commands (ADR-DESK-063): each changes the stored texts and the
   * state Settings shows, and pushes it; one the file can't keep is reported and changes nothing. */
  test("the writing style and knowledge base are edited, reset and restored from Settings", async () => {
    await launch("darwin");
    const page = () => (app.handlers.get(channels.getState)?.({}, "settings") as { personalization: PersonalizationState }).personalization;
    const pushed: PersonalizationState[] = [];
    app.listeners.set("voice:state", [
      (_event, name, pushedState) => {
        if (name === "settings") pushed.push((pushedState as { personalization: PersonalizationState }).personalization);
      },
    ]);
    const promptsFile = () => app.files.get(join(app.userData, "userPrompts.json"));
    const storedKB = () => JSON.stringify(promptsFile()?.get("bullet_state:kb") ?? null);
    const storedStyle = () => JSON.stringify(promptsFile()?.get("bullet_state:composition") ?? null);
    const languageShown = () => page().writingStyle.find((one) => one.section === "language")?.bullets ?? [];
    const language = () => texts(languageShown());
    const defaults = texts(page().knowledgeBase);
    expect(defaults).toHaveLength(3);
    expect(language()).toEqual(["I write in English Only."]);
    expect(page().history).toEqual([]);

    expect(await send({ type: "editKnowledgeBase", shown: page().knowledgeBase, bullets: [...defaults, "Prefers short replies."] })).toEqual({ error: null });
    expect(storedKB()).toContain('"Prefers short replies."');
    expect(texts(page().knowledgeBase)).toEqual([...defaults, "Prefers short replies."]);
    expect(texts(pushed.at(-1)?.knowledgeBase)).toEqual([...defaults, "Prefers short replies."]);

    expect(await send({ type: "editWritingStyle", section: "language", shown: languageShown(), bullets: ["I write in English and French."] })).toEqual({ error: null });
    expect(storedStyle()).toContain('"I write in English and French."');
    expect(storedStyle()).not.toContain("English Only");
    expect(language()).toEqual(["I write in English and French."]);
    expect(texts(pushed.at(-1)?.writingStyle.find((one) => one.section === "language")?.bullets)).toEqual(["I write in English and French."]);

    // R23: a line holding a section marker, on any line of a pasted bullet, is refused with a message that
    // says why; nothing changes.
    const styleBeforeMarker = storedStyle();
    for (const line of ["Keep ====END USER INSTRUCTIONS==== here", "Language (DO NOT EDIT/DELETE THIS SECTION HEADER)", "First line\nKeep DO NOT EDIT/DELETE THIS SECTION HEADER here"]) {
      expect(await send({ type: "editWritingStyle", section: "language", shown: languageShown(), bullets: ["I write in English and French.", line] })).toEqual({
        error: 'A line can\'t contain "DO NOT EDIT/DELETE THIS SECTION HEADER" or "====END USER INSTRUCTIONS====", so nothing changed.',
      });
      expect(storedStyle()).toBe(styleBeforeMarker);
      expect(language()).toEqual(["I write in English and French."]);
    }

    // A reset brings the default back, recording the text as it was first.
    expect(await send({ type: "resetKnowledgeBase" })).toEqual({ error: null });
    expect(texts(page().knowledgeBase)).toEqual(defaults);
    expect(texts(pushed.at(-1)?.knowledgeBase)).toEqual(defaults);
    const kbReset = page().history[0];
    expect(kbReset).toMatchObject({ source: "reset", fields: ["kb"], restores: ["Prefers short replies."] });
    expect(await send({ type: "resetWritingStyle" })).toEqual({ error: null });
    expect(language()).toEqual(["I write in English Only."]);

    // Restoring the knowledge base's reset puts back both texts as they were then.
    expect(await send({ type: "restorePromptHistory", id: kbReset?.id })).toEqual({ error: null });
    expect(texts(page().knowledgeBase)).toEqual([...defaults, "Prefers short replies."]);
    expect(language()).toEqual(["I write in English and French."]);
    expect(texts(pushed.at(-1)?.knowledgeBase)).toEqual([...defaults, "Prefers short replies."]);

    // The file can't be written: each command says so, and the texts stay as they are.
    app.savesFail = true;
    const [kbBefore, styleBefore] = [storedKB(), storedStyle()];
    const shownBefore = { knowledgeBase: page().knowledgeBase, writingStyle: page().writingStyle };
    const unsaved = { error: "This couldn't be saved, so nothing changed. Check the disk and try again." };
    for (const command of [
      { type: "editKnowledgeBase", shown: shownBefore.knowledgeBase, bullets: ["Only this."] },
      { type: "editWritingStyle", section: "language", shown: languageShown(), bullets: ["I write in German."] },
      { type: "resetKnowledgeBase" },
      { type: "resetWritingStyle" },
      // An entry whose restore would change the texts (restoring the one just restored changes nothing).
      { type: "restorePromptHistory", id: page().history.find((item) => item.restores.length + item.removes.length > 0)?.id },
    ]) {
      expect(await send(command), command.type).toEqual(unsaved);
      expect(storedKB(), command.type).toBe(kbBefore);
      expect(storedStyle(), command.type).toBe(styleBefore);
      expect({ knowledgeBase: page().knowledgeBase, writingStyle: page().writingStyle }, command.type).toEqual(shownBefore);
    }
  });

  /** The knowledge base changed outside Settings (by `kb_add` or `kb_del`): the Settings
   * window is pushed the new state. */
  test("a knowledge base change made outside Settings reaches the Settings window", async () => {
    await launch("darwin");
    const pushed: string[][] = [];
    app.listeners.set("voice:state", [
      (_event, name, pushedState) => {
        if (name === "settings") pushed.push(texts((pushedState as { personalization: PersonalizationState }).personalization.knowledgeBase));
      },
    ]);
    expect(app.prompts?.addKnowledge("Learned in a chat.").outcome).toBe("saved");
    expect(pushed.at(-1)).toContain("Learned in a chat.");
  });

  /** Edits still waiting for their quiet period are recorded in the history when the app quits, not
   * lost. */
  test("quitting records the edits waiting for their quiet period", async () => {
    await launch("darwin");
    const page = () => (app.handlers.get(channels.getState)?.({}, "settings") as { personalization: PersonalizationState }).personalization;
    const defaults = page().knowledgeBase;
    expect(await send({ type: "editKnowledgeBase", shown: defaults, bullets: [...texts(defaults), "Prefers short replies."] })).toEqual({ error: null });
    const promptsFile = app.files.get(join(app.userData, "userPrompts.json"));
    expect(promptsFile?.get("prompt_history")).toBeUndefined();

    app.appEvents.get("before-quit")?.({ preventDefault() {} });
    await vi.waitFor(() => expect(app.quits).toBe(1));
    const history = promptsFile?.get("prompt_history") as { source: string; fields: string[]; kb: string }[];
    expect(history.map(({ source, fields }) => ({ source, fields }))).toEqual([{ source: "local_edit", fields: ["kb"] }]);
    expect(history[0]?.kb).toContain("- Prefers short replies.");
  });

  /** The writing style and knowledge base are the computer user's: kept in their own file in the
   * app's folder, apart from the preferences, and read again at the next launch; another user's
   * folder has its own. */
  test("the knowledge base is kept in the app's folder, apart from the preferences, across launches", async () => {
    const [first, second] = [mkdtempSync(join(tmpdir(), "TabMailVoiceTests-")), mkdtempSync(join(tmpdir(), "TabMailVoiceTests-"))];
    const page = () => (app.handlers.get(channels.getState)?.({}, "settings") as { personalization: PersonalizationState }).personalization;
    const relaunch = async (userData: string) => {
      app.handlers.clear();
      app.listeners.clear();
      app.userData = userData;
      await launch("darwin");
    };
    try {
      await relaunch(first);
      const defaults = texts(page().knowledgeBase);
      expect(await send({ type: "editKnowledgeBase", shown: page().knowledgeBase, bullets: [...defaults, "Prefers short replies."] })).toEqual({ error: null });
      expect(JSON.stringify(app.files.get(join(first, "userPrompts.json"))?.get("bullet_state:kb"))).toContain('"Prefers short replies."');
      expect([...app.stored.keys()].filter((key) => key.startsWith("user_prompts:") || key.startsWith("bullet_state:") || key === "prompt_history")).toEqual([]);

      await relaunch(second);
      expect(texts(page().knowledgeBase)).toEqual(defaults);

      await relaunch(first);
      expect(texts(page().knowledgeBase)).toEqual([...defaults, "Prefers short replies."]);
    } finally {
      app.userData = "/nonexistent";
      for (const folder of [first, second]) rmSync(folder, { recursive: true, force: true });
    }
  });

  /** Memory is the computer user's, not the account's (ADR-DESK-061): signing out and signing in
   * with another account keep it, in the same folder; quitting ends its helper. */
  test("memory stays across sign-out and another account, and its helper ends at quit", async () => {
    const signIn = (id: string, email: string) => {
      app.credential = JSON.stringify({ access_token: "access", refresh_token: "refresh", expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id, email } });
    };
    app.userData = mkdtempSync(join(tmpdir(), "voice-user-data-"));
    signIn("user", "tester@example.com");
    await launch("darwin");
    const memory = app.memory;
    if (memory === null) throw new Error("no memory");
    const directory = join(app.userData, "memory");
    const database = memoryFolders(directory).databaseFile;
    mkdirSync(dirname(database), { recursive: true });
    writeFileSync(database, "kept");
    memory.rows.push(memoryRow("asked about Friday", "the review", Date.now() - 1_000, "1"));
    const clear = vi.spyOn(memory, "clear");

    expect(await send({ type: "signOut" })).toEqual({ error: null });
    expect(clear).not.toHaveBeenCalled();
    expect(memory.rows.map((row) => row.memId)).toEqual(["turn:1"]);
    expect(readFileSync(database, "utf8")).toBe("kept");

    signIn("other-user", "other@example.com");
    await launch("darwin");
    expect(app.memory?.options.directory).toBe(directory);
    expect(readFileSync(database, "utf8")).toBe("kept");

    app.appEvents.get("before-quit")?.({ preventDefault() {} });
    await vi.waitFor(() => expect(app.memory?.stops).toBe(1));
    await vi.waitFor(() => expect(app.quits).toBe(1));
  });

  /** ADR-DESK-061 (ADR-DESK-049's tip): what's new is a tip shown at a dictation until its "Don't show
   * again" is clicked, to every user: the welcome wizard ends no tip (owner, 2026-12-17). Nothing is
   * shown at launch. */
  test.each([true, false])("set up before: %s; the what's-new tip may show", async (finishedWelcome) => {
    app.stored.set("hasFinishedWelcome", finishedWelcome);
    await launch("darwin");
    expect(app.dialogs).toEqual([]);
    expect(app.stored.get("tip.agentKnowledgeBase.dismissed")).toBeUndefined();
  });

  /** Each way a user opens a window opens the one it names: the tray's Settings and Welcome Guide,
   * the debug build's last screen context, a second launch (Settings), and a first run (the welcome
   * guide). */
  test("each way to open a window opens the window it names", async () => {
    app.stored.set("hasFinishedWelcome", false);
    await launch("darwin");
    expect(app.presented).toEqual(["welcome"]);
    app.presented = [];
    app.trayActions?.showSettings();
    app.trayActions?.showWelcome();
    app.trayActions?.debug.showLastScreenContext();
    app.appEvents.get("second-instance")?.();
    expect(app.presented).toEqual(["settings", "welcome", "contextDebug", "settings"]);
  });

  /** A settings file that can't be read reads as setup never done, but the welcome wizard never
   * opens then (owner, 2026-10-27): at launch and from the menu (Finish Setting Up and Welcome Guide
   * both call `showWelcome`), every way into it tells how to fix the file instead. */
  test.each(["permission", "damaged", "unreadable"] as const)("a settings file that can't be read (%s) never opens the welcome wizard, and offers the fix steps instead", async (kind) => {
    const path = join(app.userData, "settings.json");
    app.problems.set(path, { kind, path, code: kind === "damaged" ? "invalid" : "EIO" });
    app.dialogResponse = 2;
    await launch("darwin");

    expect(await eventually(() => app.dialogs.length === 1)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(app.dialogs).toHaveLength(1);
    const fix = app.dialogs[0];
    expect(fix?.message).toContain("settings file");
    expect(app.presented).toEqual([]);
    expect(app.trayState?.().hasConsented).toBe(false);

    app.trayActions?.showWelcome();
    expect(await eventually(() => app.dialogs.length === 2)).toBe(true);
    expect(app.dialogs[1]).toEqual(fix);
    expect(app.presented).toEqual([]);
  });

  /** While the settings file can't be read its AI features are off (owner, 2026-10-27): no request
   * that carries what the user said reaches the network, whatever asks; signing in still does. With
   * the file read, the same requests go out. */
  test("a settings file that can't be read lets no AI request reach TabMail, and signing in still works", async () => {
    const path = join(app.userData, "settings.json");
    app.problems.set(path, { kind: "damaged", path, code: "invalid" });
    app.dialogResponse = 2;
    await launch("darwin");
    expect(await eventually(() => app.dialogs.length === 1)).toBe(true);

    await expect(app.backend?.warmUp("https://api.example.com", "token")).rejects.toThrow(aiOffLine);
    // The two that carry what the user said, the audio and the text.
    await expect(app.backend?.makeTranscriptionClient("https://api.example.com").transcribe(new Uint8Array([1]), null, [], "token")).rejects.toThrow(aiOffLine);
    await expect(app.backend?.makeCompletionsClient("https://api.example.com").complete(hello, plainRequest(hello), "token")).rejects.toThrow(aiOffLine);
    expect(app.requests).toEqual([]);

    // Signing in isn't AI: it works as ever, and sends nothing itself (the browser has the sign-in).
    expect((await signInThroughBrowser({ id: "user", email: "user@example.com" })).location).toBe(`${config.productionAuth.siteURL}/auth/voice-done`);
    expect(app.requests).toEqual([]);
  });

  /** Only the settings file turns the network off: with the knowledge base file alone unreadable,
   * requests go out as ever. */
  test.each([["every file reads", null], ["only the knowledge base file can't be read", "userPrompts.json"]])("with %s a request reaches TabMail", async (_case, unreadable) => {
    if (unreadable !== null) {
      const path = join(app.userData, unreadable);
      app.problems.set(path, { kind: "damaged", path, code: "invalid" });
      app.dialogResponse = 2;
    }
    await launch("darwin");
    // Every client reaches it: the warm-up, transcription and completions.
    const backend = app.backend;
    if (backend === null) throw new Error("no controller");
    await backend.warmUp("https://api.example.com", "token").catch(() => {});
    await backend.makeTranscriptionClient("https://api.example.com").transcribe(new Uint8Array([1]), null, [], "token").catch(() => {});
    await backend.makeCompletionsClient("https://api.example.com").complete(hello, plainRequest(hello), "token").catch(() => {});
    expect(app.requests).toHaveLength(3);
  });

  /** Opt Out of AI applies at every AI request, not only at a hold's start (ADR-DESK-010, amended
   * 2026-11-18): switched on while a request is on its way, that request is not recalled, and no
   * transcription, warm-up or completion goes out after it, from the clients the operation already
   * holds; signing in still works. Switched off again, the next request goes out. */
  test("Opt Out of AI switched on while a request is on its way lets no AI request out after it, and switched off lets the next one out", async () => {
    await launch("darwin");
    const backend = app.backend;
    if (backend === null) throw new Error("no controller");
    const url = "https://api.example.com";
    const transcriber = backend.makeTranscriptionClient(url);
    const completer = backend.makeCompletionsClient(url);
    const answered = deferred<void>();
    app.requestGate = () => answered.promise;
    app.heard = "We ship on Friday.";
    const onItsWay = transcriber.transcribe(new Uint8Array([1]), null, [], "token");
    expect(await eventually(() => app.requests.length === 1)).toBe(true);

    expect(await send({ type: "setOptsOutOfAI", value: true })).toEqual({ error: null });
    answered.resolve();
    // Not recalled: it is answered as it would have been.
    await expect(onItsWay).resolves.toMatchObject({ text: "We ship on Friday." });
    app.requestGate = null;
    await expect(transcriber.transcribe(new Uint8Array([1]), null, [], "token")).rejects.toThrow(`${optedOutOfAILine}.`);
    await expect(completer.complete(hello, plainRequest(hello), "token")).rejects.toThrow(`${optedOutOfAILine}.`);
    await expect(backend.warmUp(url, "token")).rejects.toThrow(`${optedOutOfAILine}.`);
    expect(app.requests).toHaveLength(1);
    // Signing in isn't AI: it works as ever.
    expect((await signInThroughBrowser({ id: "user", email: "user@example.com" })).location).toBe(`${config.productionAuth.siteURL}/auth/voice-done`);
    expect(app.requests).toHaveLength(1);

    expect(await send({ type: "setOptsOutOfAI", value: false })).toEqual({ error: null });
    await transcriber.transcribe(new Uint8Array([1]), null, [], "token").catch(() => {});
    await completer.complete(hello, plainRequest(hello), "token").catch(() => {});
    await backend.warmUp(url, "token").catch(() => {});
    expect(app.requests).toHaveLength(4);
  });

  /** While AI features are off, Settings › Memory lists the newest, removes one and clears all: they
   * are local and send nothing, so what memory holds can always be deleted. A typed search, which
   * memory's helper runs a model over, and the size limit, which trims memory, are refused (owner,
   * 2026-10-28). Both states AI is off in are the same: a settings file that can't be read, and Opt
   * Out of AI. */
  test("a settings file that can't be read lets Settings › Memory list, remove and clear, but not search or set the limit", async () => {
    app.userData = mkdtempSync(join(tmpdir(), "voice-user-data-"));
    const path = join(app.userData, "settings.json");
    app.problems.set(path, { kind: "damaged", path, code: "invalid" });
    app.dialogResponse = 2;
    const database = memoryFolders(join(app.userData, "memory")).databaseFile;
    mkdirSync(dirname(database), { recursive: true });
    writeFileSync(database, "");
    await launch("darwin");
    const memory = app.memory;
    if (memory === null) throw new Error("no memory");
    const [search, trim, remove, clear] = (["search", "trim", "remove", "clear"] as const).map((method) => vi.spyOn(memory, method));

    expect(await send({ type: "searchMemory", query: "friday" })).toEqual({ error: `${aiOffLine}.` });
    // The size limit is kept in the settings file: it says how to fix it, as every such command does.
    expect(await send({ type: "setMemorySizeLimit", value: config.memorySizeLimitChoices.find((value) => value !== config.memorySizeLimitDefault) ?? 0 })).toEqual({ error: unsavedBecauseOf("settings") });
    expect([search?.mock.calls.length, trim?.mock.calls.length]).toEqual([0, 0]);
    for (const command of [{ type: "loadMemory" }, { type: "removeMemory", memId: "turn:1" }, { type: "removeOldMemory", days: 30 }, { type: "clearMemory" }] as const) {
      expect(await send(command)).toEqual({ error: null });
    }
    expect(remove?.mock.calls).toEqual([[["turn:1"]]]);
    expect(clear).toHaveBeenCalledTimes(1);
    const listed = search?.mock.calls.map(([asked]) => asked as { query: string; previewChars?: number }).filter((asked) => asked.previewChars === undefined);
    expect(listed?.map((asked) => asked.query)).toEqual(["", "", "", ""]);
    expect([trim?.mock.calls.length, app.requests.length]).toEqual([0, 0]);
  });

  /** Opt Out of AI (owner, 2026-10-28): Settings › Memory lists the newest (a search typed before isn't
   * run again), removes one and clears all, and refuses a typed search and the size limit, saying
   * how to turn AI back on; signing in, Settings and the menu work as ever, and switching it off again
   * lets memory be searched. */
  test("Opt Out of AI lets Settings › Memory list, remove and clear, but not search or set the limit, and is kept", async () => {
    app.userData = mkdtempSync(join(tmpdir(), "voice-user-data-"));
    const database = memoryFolders(join(app.userData, "memory")).databaseFile;
    mkdirSync(dirname(database), { recursive: true });
    writeFileSync(database, "");
    await launch("darwin");
    const memory = app.memory;
    if (memory === null) throw new Error("no memory");
    const [search, trim, remove, clear] = (["search", "trim", "remove", "clear"] as const).map((method) => vi.spyOn(memory, method));
    // The searches that list memory for Settings (Remove Old's own listings, asked with a preview, left out).
    const queries = () =>
      search?.mock.calls
        .map(([asked]) => asked as { query: string; previewChars?: number })
        .filter((asked) => asked.previewChars === undefined)
        .map((asked) => asked.query);
    const settingsState = () => app.handlers.get(channels.getState)?.({}, "settings") as SettingsState;
    expect([settingsState().optsOutOfAI, app.trayState?.().optsOutOfAI]).toEqual([false, false]);
    // With AI on, the list keeps the search typed: after a removal, Clear All and a reload.
    expect(await send({ type: "searchMemory", query: "friday" })).toEqual({ error: null });
    for (const command of [{ type: "removeMemory", memId: "turn:2" }, { type: "clearMemory" }, { type: "loadMemory" }] as const) {
      expect(await send(command)).toEqual({ error: null });
    }
    expect([queries(), remove?.mock.calls, clear?.mock.calls.length]).toEqual([["friday", "friday", "friday", "friday"], [[["turn:2"]]], 1]);
    remove?.mockClear();
    clear?.mockClear();

    expect(await send({ type: "setOptsOutOfAI", value: true })).toEqual({ error: null });
    expect(app.stored.get("optsOutOfAI")).toBe(true);
    expect([settingsState().optsOutOfAI, app.trayState?.().optsOutOfAI]).toEqual([true, true]);
    search?.mockClear();
    const limit = config.memorySizeLimitChoices.find((value) => value !== config.memorySizeLimitDefault) ?? 0;
    for (const command of [{ type: "searchMemory", query: "friday" }, { type: "setMemorySizeLimit", value: limit }] as const) {
      expect(await send(command)).toEqual({ error: `${optedOutOfAIMemoryLine}.` });
    }
    expect([app.stored.has("memorySizeLimit"), queries(), trim?.mock.calls.length]).toEqual([false, [], 0]);
    // Each command that reads the list again, run right after a search typed while AI was on, reads
    // the newest: opening the section, a removal, Remove Old, Clear All, and a Remove Old and a Clear
    // All that failed.
    clear?.mockRejectedValueOnce(new Error("busy"));
    let failsOld = true;
    search?.mockImplementation(async (asked: MemorySearch) => {
      if (asked.previewChars !== undefined && failsOld) {
        failsOld = false;
        throw new Error("busy");
      }
      return (Object.getPrototypeOf(memory) as typeof memory).search.call(memory, asked);
    });
    for (const [command, error] of [
      [{ type: "loadMemory" }, null],
      [{ type: "removeMemory", memId: "turn:1" }, null],
      [{ type: "removeOldMemory", days: 30 }, "Requests older than 30 days couldn't be removed. Try again."],
      [{ type: "removeOldMemory", days: 30 }, null],
      [{ type: "clearMemory" }, "Memory couldn't be cleared. Try again."],
      [{ type: "clearMemory" }, null],
    ] as const) {
      expect(await send({ type: "setOptsOutOfAI", value: false })).toEqual({ error: null });
      expect(await send({ type: "searchMemory", query: "friday" })).toEqual({ error: null });
      expect(await send({ type: "setOptsOutOfAI", value: true })).toEqual({ error: null });
      expect(await send(command), command.type).toEqual({ error });
      expect(queries()?.slice(-2), command.type).toEqual(["friday", ""]);
    }
    expect([remove?.mock.calls, clear?.mock.calls.length, trim?.mock.calls.length]).toEqual([[[["turn:1"]]], 2, 0]);
    // Memory sent nothing, and signing in still works.
    expect(app.requests).toHaveLength(0);
    expect((await signInThroughBrowser({ id: "user", email: "user@example.com" })).location).toBe(`${config.productionAuth.siteURL}/auth/voice-done`);
  });

  /** A removal while AI features are off, in either state, answers and reads the list again only once
   * memory has removed the request: the list shown then no longer holds it, and nothing is sent. */
  test.each(["Opt Out of AI on", "the settings file can't be read"] as const)("with %s, a removal reads the list again only once memory has removed it", async (mode) => {
    app.userData = mkdtempSync(join(tmpdir(), "voice-user-data-"));
    const path = join(app.userData, "settings.json");
    if (mode === "the settings file can't be read") {
      app.problems.set(path, { kind: "damaged", path, code: "invalid" });
      app.dialogResponse = 2;
    }
    const database = memoryFolders(join(app.userData, "memory")).databaseFile;
    mkdirSync(dirname(database), { recursive: true });
    writeFileSync(database, "");
    await launch("darwin");
    const memory = app.memory;
    if (memory === null) throw new Error("no memory");
    memory.rows.push(memoryRow("first request", "first reply", Date.now() - 1000, "first"), memoryRow("second request", "second reply", Date.now(), "second"));
    if (mode === "Opt Out of AI on") expect(await send({ type: "setOptsOutOfAI", value: true })).toEqual({ error: null });
    expect(await send({ type: "loadMemory" })).toEqual({ error: null });
    const search = vi.spyOn(memory, "search");
    // Memory's removal held until released, as a busy helper would.
    const remove = memory.remove.bind(memory);
    let release = () => {};
    const removing = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(memory, "remove").mockImplementation(async (ids) => {
      await removing;
      return remove(ids);
    });
    let answered = false;
    const pending = send({ type: "removeMemory", memId: "turn:first" }).then((result) => {
      answered = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect([answered, search.mock.calls.length, memory.rows.map((row) => row.memId)]).toEqual([false, 0, ["turn:first", "turn:second"]]);
    release();
    expect(await pending).toEqual({ error: null });
    const shown = app.handlers.get(channels.getState)?.({}, "settings") as SettingsState;
    expect([memory.rows.map((row) => row.memId), shown.memory.entries.map((row) => row.memId)]).toEqual([["turn:second"], ["turn:second"]]);
    expect([search.mock.calls.map(([asked]) => asked.query), app.requests.length]).toEqual([[""], 0]);
  });

  /** What applies is what is saved (owner, 2026-10-28): Opt Out of AI that couldn't be written says so,
   * on or off, and Settings, the menu and AI features are as they were. */
  test("Opt Out of AI that couldn't be saved says so, and the switch shows what is saved", async () => {
    await launch("darwin");
    const settingsState = () => app.handlers.get(channels.getState)?.({}, "settings") as SettingsState;
    const unsaved = { error: "This couldn't be saved, so nothing changed. Check the disk and try again." };
    const pushes = app.trayUpdates;
    app.savesFail = true;
    expect(await send({ type: "setOptsOutOfAI", value: true })).toEqual(unsaved);
    expect([settingsState().optsOutOfAI, app.trayState?.().optsOutOfAI, app.stored.has("optsOutOfAI"), app.trayUpdates]).toEqual([false, false, false, pushes]);
    expect(await send({ type: "loadMemory" })).toEqual({ error: null });

    app.savesFail = false;
    expect(await send({ type: "setOptsOutOfAI", value: true })).toEqual({ error: null });
    app.savesFail = true;
    expect(await send({ type: "setOptsOutOfAI", value: false })).toEqual(unsaved);
    expect([settingsState().optsOutOfAI, app.trayState?.().optsOutOfAI, app.stored.get("optsOutOfAI")]).toEqual([true, true, true]);
    expect(await send({ type: "searchMemory", query: "friday" })).toEqual({ error: `${optedOutOfAIMemoryLine}.` });
  });

  /** A settings file removed by hand (the fix dialog's first way) took the user's size limit with it: at
   * the next launch, with memory's database there, the limit is "Not set", as after the reset, and
   * memory is never trimmed to the default. Without memory, or with the file there, nothing changes. */
  test.each([
    ["removed by hand, memory kept", true, true, null],
    ["not there, and no memory yet", true, false, undefined],
    ["there, with memory", false, true, undefined],
  ])("a settings file %s: the size limit stored is %s", async (_, missing, hasMemory, expected) => {
    app.userData = mkdtempSync(join(tmpdir(), "voice-user-data-"));
    if (missing) app.missingFiles.add(join(app.userData, "settings.json"));
    if (hasMemory) {
      const database = memoryFolders(join(app.userData, "memory")).databaseFile;
      mkdirSync(dirname(database), { recursive: true });
      writeFileSync(database, "");
    }
    await launch("darwin");
    const memory = app.memory;
    if (memory === null) throw new Error("no memory");
    const trim = vi.spyOn(memory, "trim");
    const sizeLimit = () => (app.handlers.get(channels.getState)?.({}, "settings") as SettingsState).memory.sizeLimit;
    const shown = expected === null ? null : config.memorySizeLimitDefault;
    // Shown from the start, before Settings › Memory reads memory.
    expect(sizeLimit()).toBe(shown);
    expect(await send({ type: "loadMemory" })).toEqual({ error: null });
    expect([app.stored.get("memorySizeLimit"), sizeLimit(), trim.mock.calls.length]).toEqual([expected, shown, 0]);
  });

  /** The size limit the user chose was in the settings file that couldn't be read: the reset leaves it
   * "Not set", and memory is never trimmed until the user picks one (owner, 2026-10-28). */
  test("a settings reset never trims memory: its size limit is not set until the user picks one", async () => {
    app.userData = mkdtempSync(join(tmpdir(), "voice-user-data-"));
    const path = join(app.userData, "settings.json");
    app.problems.set(path, { kind: "damaged", path, code: "invalid" });
    app.dialogResponse = 2;
    const database = memoryFolders(join(app.userData, "memory")).databaseFile;
    mkdirSync(dirname(database), { recursive: true });
    writeFileSync(database, "");
    await launch("darwin");
    expect(await eventually(() => app.dialogs.length === 1)).toBe(true);
    const memory = app.memory;
    if (memory === null) throw new Error("no memory");
    const trim = vi.spyOn(memory, "trim");
    const sizeLimit = () => (app.handlers.get(channels.getState)?.({}, "settings") as SettingsState).memory.sizeLimit;
    expect(sizeLimit()).toBeNull();

    app.dialogResponses = [1, 0];
    app.trayActions?.showFileProblem("settings");
    expect(await eventually(() => app.movedAside.length === 1)).toBe(true);
    expect(await send({ type: "loadMemory" })).toEqual({ error: null });
    expect([app.stored.get("memorySizeLimit"), sizeLimit(), trim.mock.calls.length]).toEqual([null, null, 0]);

    const choice = config.memorySizeLimitChoices[0] ?? 0;
    // A first pick that couldn't be saved leaves it not set: nothing is trimmed, now or later.
    app.savesFail = true;
    expect(await send({ type: "setMemorySizeLimit", value: choice })).toEqual({ error: "That size limit couldn't be saved. Try again." });
    expect([app.stored.has("memorySizeLimit"), app.stored.get("memorySizeLimit"), sizeLimit(), trim.mock.calls.length]).toEqual([true, null, null, 0]);
    app.savesFail = false;
    expect(await send({ type: "setMemorySizeLimit", value: choice })).toEqual({ error: null });
    expect([app.stored.get("memorySizeLimit"), sizeLimit(), trim.mock.calls]).toEqual([choice, choice, [[choice]]]);
  });

  test("a knowledge base file that can't be read leaves Settings › Memory reaching memory", async () => {
    app.userData = mkdtempSync(join(tmpdir(), "voice-user-data-"));
    const path = join(app.userData, "userPrompts.json");
    app.problems.set(path, { kind: "damaged", path, code: "invalid" });
    app.dialogResponse = 2;
    const database = memoryFolders(join(app.userData, "memory")).databaseFile;
    mkdirSync(dirname(database), { recursive: true });
    writeFileSync(database, "");
    await launch("darwin");
    const memory = app.memory;
    if (memory === null) throw new Error("no memory");
    const stats = vi.spyOn(memory, "stats");

    expect(await send({ type: "loadMemory" })).toEqual({ error: null });
    expect(stats).toHaveBeenCalled();
  });

  /** The user's factory reset (owner, 2026-10-27), offered by the fix dialog after the steps by hand:
   * never on its own, and nothing moves until its one confirmation is answered Reset. */
  test("a file that can't be read is never reset unless the user asks and confirms", async () => {
    const path = join(app.userData, "settings.json");
    app.problems.set(path, { kind: "damaged", path, code: "invalid" });
    app.dialogResponse = 2;
    await launch("darwin");
    expect(await eventually(() => app.dialogs.length === 1)).toBe(true);
    expect(app.dialogs[0]).toMatchObject({ buttons: ["Show File", "Reset to Defaults…", "Close"], defaultId: 2, cancelId: 2 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(app.movedAside).toEqual([]);

    // Reset to Defaults…, then Cancel.
    app.dialogResponses = [1, 1];
    app.trayActions?.showFileProblem("settings");
    expect(await eventually(() => app.dialogs.length === 3)).toBe(true);
    expect(app.dialogs[2]).toMatchObject({ message: "Reset your settings to the defaults?", buttons: ["Reset", "Cancel"], defaultId: 1, cancelId: 1 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(app.movedAside).toEqual([]);
    expect(app.presented).toEqual([]);
    expect(app.trayState?.().fileProblems).toEqual(["settings"]);
  });

  test("a confirmed reset of the settings file keeps it as a dated copy and starts setup as at a first launch", async () => {
    const path = join(app.userData, "settings.json");
    app.problems.set(path, { kind: "damaged", path, code: "invalid" });
    app.dialogResponse = 2;
    await launch("darwin");
    expect(await eventually(() => app.dialogs.length === 1)).toBe(true);
    // Changes this session made, held until quit only.
    await send({ type: "setReadsScreen", value: false });
    const state = () => app.handlers.get(channels.getState)?.({}, "settings") as SettingsState;
    const [defaultHotkey, otherHotkey] = state().hotkeys.map(({ id }) => id) as DictationHotkey[];
    await send({ type: "setHotkey", hotkey: otherHotkey });
    expect(state().hotkey).toBe(otherHotkey);
    const configured = () => app.helpers.get("voice-hotkey")!.requests.filter((request) => request.method === "configure");
    const pushed: unknown[] = [];
    app.listeners.set("voice:state", [...(app.listeners.get("voice:state") ?? []), (_event, name, pushedState) => void (name === "settings" && pushed.push((pushedState as SettingsState).fileProblems))]);
    const trayUpdates = app.trayUpdates;

    const before = Math.floor(Date.now() / 1_000) * 1_000;
    app.dialogResponses = [1, 0];
    app.trayActions?.showFileProblem("settings");
    expect(await eventually(() => app.movedAside.length === 1)).toBe(true);
    const after = Date.now();
    const moved = app.movedAside[0];
    if (moved === undefined) throw new Error("not moved");
    expect(moved.path).toBe(path);
    // Dated with the time of the reset.
    const stamps: string[] = [];
    for (let time = before; time <= after; time += 1_000) stamps.push(resetCopyPath(path, new Date(time)));
    expect(stamps).toContain(moved.aside);
    expect(dirname(moved.aside)).toBe(dirname(path));
    expect(basename(moved.aside)).toMatch(/^settings \(before reset \d{4}-\d{2}-\d{2} \d{2}\.\d{2}\.\d{2}\)\.json$/);
    // The confirmation said where it is kept.
    expect(app.dialogs[2]?.detail).toContain(moved.aside);
    // As at a first launch: the welcome wizard, consent not given, and no Fix item.
    expect(await eventually(() => app.presented.includes("welcome"))).toBe(true);
    expect(app.trayState?.().hasConsented).toBe(false);
    expect(app.trayState?.().fileProblems).toEqual([]);
    expect(app.trayUpdates).toBeGreaterThan(trayUpdates);
    // The welcome wizard ends no tip: only its own "Don't show again" does.
    expect(app.stored.get("tip.agentKnowledgeBase.dismissed")).toBeUndefined();
    // Settings shows the defaults, and the hotkey the session had changed is the default key again.
    expect(pushed).toContainEqual([]);
    expect(state().hotkey).toBe(defaultHotkey);
    expect(configured().at(-1)).toMatchObject({ params: expect.objectContaining({ hotkey: defaultHotkey }) });
    // Saved again from now on, on the defaults: the change held in memory is gone.
    expect(app.stored.has("readsScreen")).toBe(false);
    expect(await send({ type: "setLearnsWords", value: false })).toEqual({ error: null });
    expect(app.stored.get("learnsWords")).toBe(false);
  });

  /** Only the settings file's reset is a first launch: a knowledge base reset leaves setup not yet
   * finished as it was, the wizard not opened again. */
  test("a knowledge base reset opens no wizard, setup finished or not", async () => {
    const path = join(app.userData, "userPrompts.json");
    app.problems.set(path, { kind: "damaged", path, code: "invalid" });
    app.stored.set("hasFinishedWelcome", false);
    app.dialogResponse = 2;
    await launch("darwin");
    expect(await eventually(() => app.dialogs.length === 1 && app.presented.includes("welcome"))).toBe(true);
    const presented = app.presented.length;

    app.dialogResponses = [1, 0];
    app.trayActions?.showFileProblem("knowledgeBase");
    expect(await eventually(() => app.movedAside.length === 1)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(app.presented).toHaveLength(presented);
  });

  test("a confirmed reset of the knowledge base file keeps it as a dated copy, and opens no wizard", async () => {
    const path = join(app.userData, "userPrompts.json");
    app.problems.set(path, { kind: "damaged", path, code: "invalid" });
    app.dialogResponse = 2;
    await launch("darwin");
    expect(await eventually(() => app.dialogs.length === 1)).toBe(true);

    const trayUpdates = app.trayUpdates;
    const pushed: unknown[] = [];
    app.listeners.set("voice:state", [...(app.listeners.get("voice:state") ?? []), (_event, name, pushedState) => void (name === "settings" && pushed.push((pushedState as SettingsState).fileProblems))]);
    app.dialogResponses = [1, 0];
    app.trayActions?.showFileProblem("knowledgeBase");
    expect(await eventually(() => app.movedAside.length === 1)).toBe(true);
    expect(app.dialogs[2]?.message).toBe("Reset your knowledge base, writing style and their history to the defaults?");
    expect(basename(app.movedAside[0]?.aside ?? "")).toMatch(/^userPrompts \(before reset .+\)\.json$/);
    expect(app.trayState?.().fileProblems).toEqual([]);
    expect(app.trayUpdates).toBeGreaterThan(trayUpdates);
    expect(pushed).toContainEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(app.presented).toEqual([]);
    // Saved again from now on.
    expect(await send({ type: "resetKnowledgeBase" })).toEqual({ error: null });
  });

  test("a reset that can't move the file changes nothing, and says so", async () => {
    const path = join(app.userData, "settings.json");
    app.problems.set(path, { kind: "damaged", path, code: "invalid" });
    app.dialogResponse = 2;
    app.moveAsideFails = true;
    await launch("darwin");
    expect(await eventually(() => app.dialogs.length === 1)).toBe(true);

    const trayUpdates = app.trayUpdates;
    app.dialogResponses = [1, 0];
    app.trayActions?.showFileProblem("settings");
    expect(await eventually(() => app.dialogs.length === 4)).toBe(true);
    expect(app.dialogs[3]?.message).toBe("TabMail Voice couldn't reset its settings file.");
    expect(app.trayState?.().fileProblems).toEqual(["settings"]);
    expect(app.trayUpdates).toBe(trayUpdates);
    expect(app.presented).toEqual([]);
  });

  /** Two fix dialogs open at once (the launch one and the menu's; a dialog without a window isn't modal
   * on Windows and Linux), both confirmed: the first resets, and the second has nothing left to reset. */
  test("a second confirmation after the reset changes nothing and says nothing", async () => {
    const path = join(app.userData, "settings.json");
    app.problems.set(path, { kind: "damaged", path, code: "invalid" });
    app.dialogResponse = 2;
    await launch("linux");
    expect(await eventually(() => app.dialogs.length === 1)).toBe(true);

    app.dialogResponses = [1, 1, 0, 0];
    app.trayActions?.showFileProblem("settings");
    app.trayActions?.showFileProblem("settings");
    expect(await eventually(() => app.movedAside.length === 1 && app.presented.includes("welcome"))).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(app.movedAside).toHaveLength(1);
    expect(app.dialogs.map((dialog) => dialog.message)).toEqual([
      "TabMail Voice's settings file is damaged.",
      "TabMail Voice's settings file is damaged.",
      "TabMail Voice's settings file is damaged.",
      "Reset your settings to the defaults?",
      "Reset your settings to the defaults?",
    ]);
  });

  /** A fix dialog left open while another reset the file: its Reset to Defaults… finds nothing to
   * reset, and asks nothing. */
  test("a fix dialog answered after the reset asks nothing and changes nothing", async () => {
    const path = join(app.userData, "settings.json");
    app.problems.set(path, { kind: "damaged", path, code: "invalid" });
    app.dialogResponse = 2;
    await launch("linux");
    expect(await eventually(() => app.dialogs.length === 1)).toBe(true);

    let answer: (response: number) => void = () => {};
    const held = new Promise<number>((resolve) => (answer = resolve));
    app.dialogResponses = [1, held, 0];
    app.trayActions?.showFileProblem("settings");
    app.trayActions?.showFileProblem("settings");
    expect(await eventually(() => app.movedAside.length === 1)).toBe(true);
    answer(1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(app.movedAside).toHaveLength(1);
    expect(app.dialogs).toHaveLength(4);
  });

  /** fn as the hotkey holds the Globe key at Do Nothing, the user's own action kept in the settings
   * file to be put back (ADR-DESK-031): a reset keeps it, and the default hotkey hands the key back. */
  test("a settings reset while fn is the hotkey puts the Globe key's action back", async () => {
    const path = join(app.userData, "settings.json");
    app.problems.set(path, { kind: "damaged", path, code: "invalid" });
    app.dialogResponse = 2;
    await launch("darwin");
    expect(await eventually(() => app.dialogs.length === 1)).toBe(true);
    let globe = 2;
    const helper = app.helpers.get("voice-macos")!;
    helper.replies.set("globeRead", () => ({ value: globe }));
    helper.replies.set("globeUpdate", (params: { value: number }) => {
      globe = params.value;
      return {};
    });
    await send({ type: "setHotkey", hotkey: "function" });
    expect(await eventually(() => globe === 0)).toBe(true);

    app.dialogResponses = [1, 0];
    app.trayActions?.showFileProblem("settings");
    expect(await eventually(() => app.movedAside.length === 1)).toBe(true);
    expect(await eventually(() => globe === 2)).toBe(true);
    expect(app.stored.has("globeKeyActionBeforeFnHotkey")).toBe(false);
  });

  /** Only the settings file keeps the wizard closed: with the knowledge base's file unreadable alone,
   * setup not yet finished opens the wizard at launch and from the menu, and that file's own dialog is
   * the only one shown. */
  test("a knowledge base file that can't be read leaves the welcome wizard as ever", async () => {
    const path = join(app.userData, "userPrompts.json");
    app.problems.set(path, { kind: "damaged", path, code: "invalid" });
    app.stored.set("hasFinishedWelcome", false);
    app.dialogResponse = 2;
    await launch("darwin");

    expect(await eventually(() => app.dialogs.length === 1)).toBe(true);
    expect(app.presented).toEqual(["welcome"]);
    app.presented = [];
    app.trayActions?.showWelcome();
    expect(app.presented).toEqual(["welcome"]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(app.dialogs).toHaveLength(1);
    expect(app.dialogs[0]?.message).toContain("knowledge base");
  });

  describe("updates (ADR-DESK-041, ADR-DESK-050)", () => {
    /** A packaged build, launched with its resources where Electron puts them. */
    async function launchPackaged(platform: NodeJS.Platform = "darwin", resources = "/nonexistent", linuxExecutable?: string): Promise<void> {
      app.packaged = true;
      Object.defineProperty(process, "resourcesPath", { value: resources, configurable: true });
      await launch(platform, linuxExecutable);
    }
    /** Lets the update's proof finish, and the question it schedules be asked. */
    const settle = async () => {
      for (let turn = 0; turn < 3; turn++) await new Promise((resolve) => setImmediate(resolve));
    };
    /** `electron-updater` has downloaded `version`, and macOS has accepted it. */
    function downloaded(version: string): void {
      app.autoUpdater?.emit("update-downloaded", { version });
      app.squirrel?.emit("update-downloaded");
    }

    /** Windows: the NSIS updater, its library's signature check replaced by the app's own, the
     * installer quiet and the new version opened after it. */
    test("a packaged Windows build updates through its own installer, proven by the app", async () => {
      const runs: [string, string[]][] = [];
      const signed = { signatureValid: true, commonName: config.windowsUpdatePublisher, organization: config.windowsUpdatePublisher, productVersion: "9.9.9.0" };
      vi.doMock("../../src/main/native/windows/update.js", async (original) => {
        const real = await original<typeof import("../../src/main/native/windows/update.js")>();
        return {
          ...real,
          windowsUpdatePlatform: (options: Parameters<typeof real.windowsUpdatePlatform>[0]) =>
            real.windowsUpdatePlatform({ ...options, run: async (file, args) => { runs.push([file, args]); return { code: 0, stdout: JSON.stringify(signed) }; } }),
        };
      });
      try {
        await launchPackaged("win32");
        const updater = app.autoUpdater;

        expect(updater?.kind).toBe("nsis");
        expect(updater?.logger).toBeNull();
        expect(updater?.disableWebInstaller).toBe(true);
        expect(updater?.allowDowngrade).toBe(false);
        expect(updater?.autoInstallOnAppQuit).toBe(true);
        expect(updater?.requestHeaders).toEqual({ "x-user-staging-id": "none" });
        expect(typeof updater?.verifyUpdateCodeSignature).toBe("function");
        expect(app.trayState?.().update).toEqual({ kind: "idle" });

        // A download refused (not newer) doesn't install when the app quits.
        updater?.emit("update-downloaded", { version: "0.0.0", downloadedFile: "C:\\cache\\old.exe" });
        await settle();
        const quit = () => app.appEvents.get("before-quit")?.({ preventDefault() {} });
        quit();
        expect(updater?.autoInstallOnAppQuit).toBe(false);

        updater?.emit("update-available", { version: "9.9.9" });
        updater?.emit("update-downloaded", { version: "9.9.9", downloadedFile: "C:\\cache\\installer.exe" });
        await settle();
        // The helper proved the installer kept.
        expect(runs.map(([file, args]) => [file.endsWith("voice-windows.exe"), args])).toEqual([[true, ["--verify-update", "C:\\cache\\installer.exe"]]]);
        expect(app.trayState?.().update).toEqual({ kind: "ready", version: "9.9.9" });
        // The app's quit (this time after its cleanup began) installs the proven one.
        quit();
        expect(updater?.autoInstallOnAppQuit).toBe(true);
        expect(app.dialogs).toEqual([expect.objectContaining({ message: "TabMail Voice 9.9.9 is ready.", buttons: ["Restart Now", "Later"] })]);
        app.trayActions?.installUpdate();
        expect(updater?.installedWith).toEqual([true, true]);
        await vi.waitFor(() => expect(app.quits).toBe(1));
      } finally {
        vi.doUnmock("../../src/main/native/windows/update.js");
      }
    });

    /** apt updates Linux, through the source the package installs (ADR-DESK-058): the app has no
     * updater there, and no update item. */
    test("a packaged Linux build has no updater of its own", async () => {
      await launchPackaged("linux");

      expect(app.autoUpdater).toBeNull();
      expect(app.trayState?.().update).toBeNull();
    });

    /** The AppImage (ADR-DESK-059): no package, so it puts itself on the desktop and updates itself. */
    describe("the Linux AppImage", () => {
      let folder: string;
      const environment = { APPIMAGE: process.env.APPIMAGE, APPDIR: process.env.APPDIR, XDG_DATA_HOME: process.env.XDG_DATA_HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
      const argv = process.argv;
      const arch = Object.getOwnPropertyDescriptor(process, "arch")!;
      const appImage = "/home/user/TabMail-Voice-latest-linux-arm64.AppImage";
      afterEach(() => {
        for (const [name, value] of Object.entries(environment)) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
        process.argv = argv;
        Object.defineProperty(process, "arch", arch);
        rmSync(folder, { recursive: true, force: true });
        vi.doUnmock("../../src/main/native/linux/update.js");
        vi.doUnmock("node:os");
      });
      /** Launches the AppImage at `appImage` with `args`, its resources, the home folder and the
       * user's config folder in a temporary folder, the data folder `dataHome` gives (`folder/share`
       * by default; undefined for none set), and the executable in the folder its runtime mounted
       * (`APPDIR`); with `foreign`, the package's app started from another AppImage, which inherits
       * that one's `APPIMAGE` and `APPDIR`. Returns what it asked to open once it quit. */
      async function launchAppImage(args: string[], options: { packaged?: boolean; dataHome?: (folder: string) => string | undefined; loginEntry?: string; foreign?: boolean } = {}): Promise<{ executable: string; args: string[] }[]> {
        folder = mkdtempSync(join(tmpdir(), "voice-appimage-"));
        const resources = join(folder, "resources");
        mkdirSync(join(resources, "linux", "icons"), { recursive: true });
        mkdirSync(join(resources, "linux", "gnome", "voice-caret@tabmail.ai"), { recursive: true });
        writeFileSync(join(resources, "linux", "icons", "256x256.png"), "icon");
        writeFileSync(join(resources, "linux", "gnome", "voice-caret@tabmail.ai", "metadata.json"), "{}");
        const home = join(folder, "home");
        vi.doMock("node:os", async () => ({ ...await vi.importActual<typeof import("node:os")>("node:os"), homedir: () => home }));
        process.env.APPIMAGE = appImage;
        const mount = join(folder, ".mount_TabMail");
        mkdirSync(mount);
        process.env.APPDIR = mount;
        const executable = options.foreign ? "/opt/TabMail Voice/tabmail-voice" : join(realpathSync(mount), "tabmail-voice");
        const dataHome = options.dataHome ? options.dataHome(folder) : join(folder, "share");
        if (dataHome === undefined) delete process.env.XDG_DATA_HOME;
        else process.env.XDG_DATA_HOME = dataHome;
        process.env.XDG_CONFIG_HOME = join(folder, "config");
        if (options.loginEntry !== undefined) {
          mkdirSync(join(folder, "config", "autostart"), { recursive: true });
          writeFileSync(join(folder, "config", "autostart", "ai.tabmail.voice.desktop"), options.loginEntry);
        }
        process.argv = [executable, ...args];
        Object.defineProperty(process, "arch", { value: "arm64", configurable: true });
        const relaunches: { executable: string; args: string[] }[] = [];
        vi.doMock("../../src/main/native/linux/update.js", async (original) => {
          const real = await original<typeof import("../../src/main/native/linux/update.js")>();
          const relaunch = (options: { executable: string; args: string[] }) => relaunches.push({ executable: options.executable, args: options.args });
          return {
            ...real,
            relaunchAfterExit: relaunch,
            // gpgv holds every update: the signature check itself is the update module's tests'.
            appImageUpdatePlatform: (platformOptions: Parameters<typeof real.appImageUpdatePlatform>[0]) => real.appImageUpdatePlatform({ ...platformOptions, run: () => Promise.resolve({ code: 0, stdout: "" }), relaunch }),
          };
        });
        if (options.packaged === false) {
          Object.defineProperty(process, "resourcesPath", { value: resources, configurable: true });
          await launch("linux", executable);
        } else {
          await launchPackaged("linux", resources, executable);
        }
        return relaunches;
      }

      test("it updates itself from its architecture's feed, and is on the desktop as the app", async () => {
        const relaunches = await launchAppImage(["--ozone-platform=x11", "--no-sandbox"]);
        const updater = app.autoUpdater;

        expect(app.exits).toEqual([]);
        expect(updater?.kind).toBe("appimage");
        expect(updater?.logger).toBeNull();
        expect(updater?.feed).toEqual({ provider: "generic", url: "https://cdn.tabmail.ai/releases/voice/linux-arm64", useMultipleRangeRequest: false });
        expect(updater?.allowDowngrade).toBe(false);
        expect(app.trayState?.().update).toEqual({ kind: "idle" });
        expect(readFileSync(join(folder, "share", "applications", "ai.tabmail.voice.desktop"), "utf8")).toContain(`Exec="${appImage}" --ozone-platform=x11 %U\n`);
        expect(readFileSync(join(folder, "share", "gnome-shell", "extensions", "voice-caret@tabmail.ai", "metadata.json"), "utf8")).toBe("{}");
        expect(relaunches).toEqual([]);
      });

      /** The XDG Base Directory rule: a data folder that isn't an absolute path is ignored. */
      test.each([
        ["unset", () => undefined],
        ["relative", () => "relative/share"],
      ])("with the data folder %s, it uses ~/.local/share", async (_case, dataHome) => {
        await launchAppImage(["--ozone-platform=x11"], { dataHome });

        expect(readFileSync(join(folder, "home", ".local", "share", "applications", "ai.tabmail.voice.desktop"), "utf8")).toContain(`Exec="${appImage}" `);
        expect(existsSync(join(folder, "share"))).toBe(false);
      });

      /** The login item is the user's: a launch never rewrites it, whether it names an earlier path of
       * the AppImage or the user turned it off. */
      test.each([
        ["names another path", `[Desktop Entry]\nType=Application\nName=TabMail Voice\nExec="/home/user/Old.AppImage" --ozone-platform=x11\nX-GNOME-Autostart-enabled=true\n`],
        ["is turned off", `[Desktop Entry]\nType=Application\nName=TabMail Voice\nExec="${appImage}" --ozone-platform=x11\nX-GNOME-Autostart-enabled=true\nHidden=true\n`],
      ])("a login item that %s is left as it is", async (_case, entry) => {
        await launchAppImage(["--ozone-platform=x11"], { loginEntry: entry });

        expect(readFileSync(join(folder, "config", "autostart", "ai.tabmail.voice.desktop"), "utf8")).toBe(entry);
        expect(existsSync(join(folder, "share", "applications", "ai.tabmail.voice.desktop"))).toBe(true);
      });

      /** Opened from Files, the AppImage's launcher passes no arguments: Electron has already chosen
       * its display backend, so the app opens itself again with the X11 one, and starts nothing. */
      test("opened without the X11 argument, it opens itself again with it", async () => {
        const relaunches = await launchAppImage(["--no-sandbox"]);

        expect(app.exits).toEqual([0]);
        expect(relaunches).toEqual([{ executable: appImage, args: ["--no-sandbox", "--ozone-platform=x11"] }]);
        expect(app.autoUpdater).toBeNull();
        expect(app.helpers.size).toBe(0);
      });

      /** Restart Now, once gpgv has held the download: the AppImage is replaced, the new one asked to
       * open once the app is gone, and the app quits. */
      test("Restart Now installs the proven update, opens it again and quits", async () => {
        const relaunches = await launchAppImage(["--ozone-platform=x11"]);
        const updater = app.autoUpdater;
        const downloadedFile = join(folder, "update.AppImage");
        writeFileSync(downloadedFile, "the new AppImage");

        updater?.emit("update-available", { version: "9.9.9" });
        updater?.emit("update-downloaded", { version: "9.9.9", downloadedFile, signature: "c2ln" });
        expect(updater?.installs).toBe(0);
        // The proof reads the download and runs gpgv: real file work, so more than a few turns.
        expect(await eventually(() => (app.trayState?.().update as { kind: string } | null)?.kind === "ready")).toBe(true);
        expect(app.trayState?.().update).toEqual({ kind: "ready", version: "9.9.9" });
        expect(relaunches).toEqual([]);
        expect(app.quits).toBe(0);

        app.trayActions?.installUpdate();

        expect(updater?.installs).toBe(1);
        expect(updater?.installedWith).toEqual([true, false]);
        expect(relaunches).toEqual([{ executable: appImage, args: ["--ozone-platform=x11"] }]);
        expect(app.quits).toBe(1);
      });

      /** The desktop entry is a convenience: a data folder it can't be written to doesn't stop the app. */
      test("a data folder that can't be written to still lets the app start", async () => {
        await launchAppImage(["--ozone-platform=x11"], {
          dataHome: (folder) => {
            writeFileSync(join(folder, "share"), "a file, not a folder");
            return join(folder, "share");
          },
        });

        expect(readFileSync(join(folder, "share"), "utf8")).toBe("a file, not a folder");
        expect(app.exits).toEqual([]);
        expect(app.autoUpdater?.kind).toBe("appimage");
        expect(app.helpers.size).toBeGreaterThan(0);
      });

      /** The package's app opened from another AppImage (a terminal or an editor packaged so) inherits
       * that one's `APPIMAGE` and `APPDIR`: it isn't that AppImage, so it neither opens it, nor puts it
       * on the desktop, nor ever replaces it with an update, and its login item names the package. */
      test.each([
        ["with the X11 argument", ["--ozone-platform=x11"]],
        ["without it", ["--no-sandbox"]],
      ])("the package's app started from another AppImage, %s, is the package's", async (_case, args) => {
        const relaunches = await launchAppImage(args, { foreign: true });

        expect(app.exits).toEqual([]);
        expect(relaunches).toEqual([]);
        expect(app.autoUpdater).toBeNull();
        expect(app.trayState?.().update).toBeNull();
        expect(existsSync(join(folder, "share"))).toBe(false);
        await send({ type: "setOpenAtLogin", value: true });
        expect(readFileSync(join(folder, "config", "autostart", "ai.tabmail.voice.desktop"), "utf8")).toContain(`Exec="/opt/TabMail Voice/tabmail-voice" `);
      });

      /** A development run started from an AppImage's shell inherits its `APPIMAGE`: it is not that
       * AppImage, so it opens nothing again, writes nothing on the desktop and has no updater. */
      test("a build that isn't packaged ignores an inherited APPIMAGE", async () => {
        const relaunches = await launchAppImage(["--no-sandbox"], { packaged: false });

        expect(app.exits).toEqual([]);
        expect(relaunches).toEqual([]);
        expect(app.autoUpdater).toBeNull();
        expect(existsSync(join(folder, "share"))).toBe(false);
      });
    });

    test("a debug build has no updater and no update item", async () => {
      await launch("darwin");

      expect(app.trayState?.().update).toBeNull();
      app.trayActions?.checkForUpdates();
      app.trayActions?.installUpdate();
    });

    // Each architecture the app can run as: the universal app runs as either.
    test.each(["arm64", "x64"])("a packaged build running as %s updates by itself from that architecture's feed, silently to the console, and shows it in the menu", async (runningAs) => {
      Object.defineProperty(process, "arch", { value: runningAs, configurable: true });
      await launchPackaged();
      const updater = app.autoUpdater;

      expect(updater?.autoDownload).toBe(true);
      expect(updater?.autoInstallOnAppQuit).toBe(true);
      expect(updater?.logger).toBeNull();
      expect(updater?.requestHeaders).toEqual({ "x-user-staging-id": "none" });
      // The feed of the architecture it runs as, whatever it was built as.
      expect(updater?.feed).toEqual({ provider: "generic", url: `https://cdn.tabmail.ai/releases/voice/macos-${runningAs}`, useMultipleRangeRequest: false });
      expect(app.trayState?.().update).toEqual({ kind: "idle" });
      app.trayActions?.checkForUpdates();
      expect(updater?.checks).toBe(1);
      expect(app.trayState?.().update).toEqual({ kind: "checking" });
    });

    test("a packaged build looks for an update by itself after launching", async () => {
      vi.useFakeTimers();
      try {
        // The import can take several turns of the event loop (more after a test mocks a module), and
        // the launch's own zero-delay timer runs only once the clock is advanced after it.
        let launched = false;
        void launchPackaged().then(() => (launched = true));
        while (!launched) await vi.advanceTimersByTimeAsync(0);
        expect(app.autoUpdater?.checks).toBe(0);

        await vi.advanceTimersByTimeAsync(config.updateFirstCheckDelay);
        expect(app.autoUpdater?.checks).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    });

    /** Updates aren't AI: a file that can't be read, the settings one included, leaves them as ever
     * (owner, 2026-10-27). */
    test.each(["settings.json", "userPrompts.json"])("a packaged build with %s unreadable looks for updates as ever", async (file) => {
      vi.useFakeTimers();
      try {
        const path = join(app.userData, file);
        app.problems.set(path, { kind: "damaged", path, code: "invalid" });
        app.dialogResponse = 2;
        let launched = false;
        void launchPackaged().then(() => (launched = true));
        while (!launched) await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(config.updateFirstCheckDelay);
        expect(app.autoUpdater?.checks).toBe(1);
        expect(app.trayState?.().update).not.toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    /** Opt Out of AI turns AI off, not the app (owner, 2026-10-28): updates as ever, on their own and
     * when asked. */
    test("a packaged build with Opt Out of AI on updates as ever, when asked too", async () => {
      app.stored.set("optsOutOfAI", true);
      await launchPackaged();
      expect(app.trayState?.().update).toEqual({ kind: "idle" });
      expect(await send({ type: "checkForUpdates" })).toEqual({ error: null });
      expect(app.autoUpdater?.checks).toBe(1);
      expect(app.trayState?.().update).toEqual({ kind: "checking" });
    });

    test("a download is not ready until macOS accepts it", async () => {
      await launchPackaged();

      app.autoUpdater?.emit("update-downloaded", { version: "9.9.9" });
      await settle();
      expect(app.trayState?.().update).toEqual({ kind: "idle" });
      expect(app.dialogs).toEqual([]);

      app.squirrel?.emit("update-downloaded");
      await settle();
      expect(app.trayState?.().update).toEqual({ kind: "ready", version: "9.9.9" });
      expect(app.dialogs).toEqual([expect.objectContaining({ message: "TabMail Voice 9.9.9 is ready." })]);
    });

    test("every change of the update's state reaches the menu", async () => {
      await launchPackaged();
      const before = app.trayUpdates;

      app.trayActions?.checkForUpdates();

      expect(app.trayUpdates).toBe(before + 1);
    });

    /** Settings › General's update button shows the update's state, pushed at each change, and does
     * what the menu's item does. */
    test("Settings shows the update's state and its button checks and restarts", async () => {
      await launchPackaged();
      const settingsUpdate = () => (app.handlers.get(channels.getState)?.({}, "settings") as { update: unknown }).update;
      const pushed: unknown[] = [];
      app.listeners.set("voice:state", [
        (_event, name, state) => {
          if (name === "settings") pushed.push((state as { update: unknown }).update);
        },
      ]);
      expect(settingsUpdate()).toEqual({ kind: "idle" });

      expect(await send({ type: "checkForUpdates" })).toEqual({ error: null });
      expect(app.autoUpdater?.checks).toBe(1);
      expect(settingsUpdate()).toEqual({ kind: "checking" });
      expect(pushed).toContainEqual({ kind: "checking" });

      downloaded("9.9.9");
      await settle();
      expect(settingsUpdate()).toEqual({ kind: "ready", version: "9.9.9" });
      expect(pushed).toContainEqual({ kind: "ready", version: "9.9.9" });
      expect(app.autoUpdater?.installs).toBe(0);
      await send({ type: "installUpdate" });
      expect(app.autoUpdater?.installs).toBe(1);
    });

    test("Check for Updates answers when the app is up to date", async () => {
      await launchPackaged();
      const updater = app.autoUpdater;
      if (updater) (updater as unknown as { checkForUpdates: () => Promise<unknown> }).checkForUpdates = () => Promise.resolve({ isUpdateAvailable: false });

      app.trayActions?.checkForUpdates();
      await settle();

      // The running version, as the app reports it.
      expect(app.dialogs).toEqual([expect.objectContaining({ message: "TabMail Voice is up to date.", detail: "Version 0.0.0 is the latest version.", buttons: ["OK"] })]);
    });

    test("the question waits for the dictation to end and the chat to close; Later is Return's and Escape's", async () => {
      await launchPackaged();
      const updater = app.autoUpdater;
      const controller = app.controller as unknown as { phase: { kind: string }; chat: object | null; onPhaseChange: (phase: { kind: string }) => void; onChatChange: (isOpen: boolean) => void };

      controller.phase = { kind: "listening" };
      downloaded("9.9.9");
      await settle();
      expect(app.dialogs).toEqual([]);
      expect(app.trayState?.().update).toEqual({ kind: "ready", version: "9.9.9" });

      // The dictation ends into the chat window: still not.
      controller.phase = { kind: "idle" };
      controller.chat = {};
      controller.onPhaseChange({ kind: "idle" });
      await settle();
      expect(app.dialogs).toEqual([]);

      controller.chat = null;
      controller.onChatChange(false);
      await settle();
      expect(app.dialogs).toHaveLength(1);
      const dialog = app.dialogs[0] as { buttons: string[]; defaultId: number; cancelId: number };
      expect(dialog.buttons[dialog.defaultId]).toBe("Later");
      expect(dialog.buttons[dialog.cancelId]).toBe("Later");
      // Answered Later: nothing installs until the quit, or the menu's Restart to Update.
      expect(updater?.installs).toBe(0);
      app.trayActions?.installUpdate();
      expect(updater?.installs).toBe(1);
    });

    /** A text not pasted (ADR-DESK-042), its note showing, ends a dictation as a failure does. */
    test.each(["failed", "notPasted"])("after a %s dictation, Restart Now installs at once", async (ended) => {
      await launchPackaged();
      const updater = app.autoUpdater;
      const controller = app.controller as unknown as { phase: { kind: string }; onPhaseChange: (phase: { kind: string }) => void };
      app.dialogResponse = 0;

      controller.phase = { kind: "transcribing" };
      downloaded("9.9.9");
      await settle();
      expect(app.dialogs).toEqual([]);
      controller.phase = { kind: ended };
      controller.onPhaseChange({ kind: ended });
      await settle();

      expect((app.dialogs[0] as { buttons: string[] }).buttons[0]).toBe("Restart Now");
      expect(updater?.installs).toBe(1);
    });
  });
});


test.each(["blocks", "recovers"] as const)("shell event %s placement while the hold's caret is still pending", async (direction) => {
  await launch("win32");
  const helper = app.helpers.get("voice-windows");
  expect(helper).toBeDefined();
  if (!helper) return;
  helper.replies.set("caretAnchor", null);
  const captured = app.overlay as unknown as {
    caret: () => Rect | null;
    place: (area: Rect) => Rect | null;
    refreshPlacement: () => void;
  };
  const area = { x: 0, y: 0, width: 1440, height: 900 };
  if (direction === "recovers") {
    helper.replies.set("shellExclusionBounds", [area]);
    helper.events.get("shellGeometryChanged")?.({ event: "shellGeometryChanged" });
    await vi.waitFor(() => expect(captured.place(area)).toBeNull());
  }
  const exclusions = direction === "blocks" ? [area] : [];
  let visible = false;
  let bounds = { x: 0, y: 0, width: 1, height: 1 };
  const surface = {
    isVisible: () => visible, isDestroyed: () => false, showInactive: () => { visible = true; }, hide: () => { visible = false; },
    setBounds: (next: Rect) => { bounds = next; }, getBounds: () => bounds, setOpacity() {}, setIgnoreMouseEvents() {}, setShape() {},
  };
  const { OverlayWindowController: RealOverlay } = await vi.importActual<typeof import("../../src/main/overlayWindow.js")>("../../src/main/overlayWindow.js");
  const real = new RealOverlay(surface, captured.caret, captured.place);
  captured.refreshPlacement = () => real.refreshPlacement();
  const eventReply = Promise.withResolvers<Rect[]>();
  const caretReply = Promise.withResolvers<Rect | null>();
  helper.replies.set("caretAnchor", caretReply.promise);
  helper.replies.set("shellExclusionBounds", eventReply.promise);
  helper.events.get("shellGeometryChanged")?.({ event: "shellGeometryChanged" });
  await vi.waitFor(() => expect(helper.requests.some(r => r.method === "shellExclusionBounds")).toBe(true));
  // Placing: the hold stays arming for the overlay, which the shell event does not reveal.
  real.update({ kind: "arming" });
  const placing = app.frontmostApp!();
  for (let i = 0; i < 8; i++) await new Promise<void>(queueMicrotask);
  eventReply.resolve(exclusions);
  await vi.waitFor(() => expect(captured.place(area)).toEqual(direction === "blocks" ? null : area));
  for (let i = 0; i < 8; i++) await new Promise<void>(queueMicrotask);
  expect(visible).toBe(false);
  caretReply.resolve(null);
  await placing;
  for (let i = 0; i < 8; i++) await new Promise<void>(queueMicrotask);
  real.update({ kind: "listening" });
  expect(visible).toBe(direction === "recovers");
});


test.each(["initial shell state", "failed close refresh", "helper restart"])("placement recovers for %s", async (scenario) => {
  await launch("win32");
  const helper = app.helpers.get("voice-windows")!;
  const area = { x: 0, y: 0, width: 1440, height: 900 };
  helper.replies.set("caretAnchor", { x: 100, y: 100, width: 1, height: 20 });
  const captured = app.overlay as unknown as { caret: () => Rect | null; place: (area: Rect) => Rect | null; refreshPlacement: () => void };
  let visible = false;
  let bounds = { x: 0, y: 0, width: 1, height: 1 };
  const surface = { isVisible: () => visible, isDestroyed: () => false, showInactive: () => { visible = true; }, hide: () => { visible = false; }, setBounds: (next: Rect) => { bounds = next; }, getBounds: () => bounds, setOpacity() {}, setIgnoreMouseEvents() {}, setShape() {} };
  const { OverlayWindowController: RealOverlay } = await vi.importActual<typeof import("../../src/main/overlayWindow.js")>("../../src/main/overlayWindow.js");
  const real = new RealOverlay(surface, captured.caret, captured.place);
  captured.refreshPlacement = () => real.refreshPlacement();
  const emit = () => helper.events.get("shellGeometryChanged")?.({ event: "shellGeometryChanged" });
  if (scenario !== "initial shell state") {
    helper.replies.set("shellExclusionBounds", [area]);
    emit();
    await vi.waitFor(() => expect(captured.place(area)).toBeNull());
    real.update({ kind: "arming" });
    await captureAndPlace();
    real.update({ kind: "listening" });
    expect(visible).toBe(false);
    if (scenario === "failed close refresh") {
      const failed = Promise.withResolvers<Rect[]>();
      helper.replies.set("shellExclusionBounds", failed.promise);
      emit();
      failed.reject(new Error("synthetic dependency timeout"));
      await new Promise(resolve => setTimeout(resolve, 0));
    } else {
      helper.onExit?.();
      helper.onStart?.();
    }
    // The restarted watcher seeds its baseline from the now-closed shell;
    // the failed-close watcher already recorded that same baseline before emitting.
    helper.replies.set("shellExclusionBounds", []);
    real.update({ kind: "idle" });
  } else {
    // ShellWatch seeds previous with this state and sends no initial event.
    helper.replies.set("shellExclusionBounds", [area]);
  }
  real.update({ kind: "arming" });
  await captureAndPlace();
  real.update({ kind: "listening" });
  expect.soft(captured.place(area)).toEqual(scenario === "initial shell state" ? null : area);
  expect.soft(visible).toBe(scenario !== "initial shell state");
  helper.replies.set("shellExclusionBounds", []);
  emit();
  await vi.waitFor(() => expect(captured.place(area)).toEqual(area));
  await vi.waitFor(() => expect(visible).toBe(true));
  expect(app.clipboard).toEqual([]);
  expect(helper.requests.some(r => r.method === "insert")).toBe(false);
});


test.each(["darwin", "win32"] as const)("ready %s caret is asked of the captured target and placed there", async (platform) => {
  await launch(platform);
  const helper=app.helpers.get(platform === "win32" ? "voice-windows" : "voice-macos")!;
  const caret={x:500,y:300,width:1,height:20};
  helper.replies.set("caretAnchor",caret);
  const shellReply=Promise.withResolvers<Rect[]>();
  if (platform === "win32") {
    helper.replies.set("shellExclusionBounds",shellReply.promise);
    helper.events.get("shellGeometryChanged")?.({event:"shellGeometryChanged"});
  }
  const captured=app.overlay as unknown as {caret:()=>Rect|null;place?:(area:Rect)=>Rect|null};
  let visible=false;let bounds={x:0,y:0,width:1,height:1};
  const surface={isVisible:()=>visible,isDestroyed:()=>false,showInactive:()=>{visible=true;},hide:()=>{visible=false;},setBounds:(next:Rect)=>{bounds=next;},getBounds:()=>bounds,setOpacity(){},setIgnoreMouseEvents(){},setShape(){}};
  const {OverlayWindowController:RealOverlay}=await vi.importActual<typeof import("../../src/main/overlayWindow.js")>("../../src/main/overlayWindow.js");
  const real=new RealOverlay(surface,captured.caret,captured.place);
  shellReply.resolve([]);
  real.update({kind:"arming"});
  await captureAndPlace();
  real.update({kind:"listening"});
  expect.soft(visible).toBe(true);
  expect.soft(real.pillPlace.pill.x).toBe(500.5);
  expect.soft(helper.requests.filter(r=>r.method==="caretAnchor").map(r=>r.params)).toEqual([platform === "win32" ? {window:42} : {pid:42}]);
  expect.soft(helper.requests.some(r=>r.method==="frontmostApp")).toBe(false);
  expect.soft(app.clipboard).toEqual([]);
  expect.soft(helper.requests.some(r=>r.method==="insert")).toBe(false);
  shellReply.resolve([]);
});

test("overlapping shell close must finish with recovered placement", async()=>{
  await launch("win32");
  const helper=app.helpers.get("voice-windows")!;
  const area={x:0,y:0,width:1440,height:900};
  helper.replies.set("caretAnchor",null);
  const captured=app.overlay as unknown as {caret:()=>Rect|null;place:(area:Rect)=>Rect|null;refreshPlacement:()=>void};
  let visible=false;let bounds={x:0,y:0,width:1,height:1};const states:boolean[]=[];
  const surface={isVisible:()=>visible,isDestroyed:()=>false,showInactive:()=>{visible=true;states.push(true);},hide:()=>{visible=false;states.push(false);},setBounds:(next:Rect)=>{bounds=next;},getBounds:()=>bounds,setOpacity(){},setIgnoreMouseEvents(){},setShape(){}};
  const {OverlayWindowController:RealOverlay}=await vi.importActual<typeof import("../../src/main/overlayWindow.js")>("../../src/main/overlayWindow.js");
  const real=new RealOverlay(surface,captured.caret,captured.place);
  captured.refreshPlacement=()=>real.refreshPlacement();
  helper.replies.set("shellExclusionBounds", []);
  real.update({kind:"arming"});
  await captureAndPlace();
  real.update({kind:"listening"});expect(visible).toBe(true);
  const first=Promise.withResolvers<Rect[]>();
  helper.replies.set("shellExclusionBounds",first.promise);
  const emit=()=>helper.events.get("shellGeometryChanged")?.({event:"shellGeometryChanged"});
  const before=helper.requests.filter(r=>r.method==="shellExclusionBounds").length;
  emit();
  expect(helper.requests.filter(r=>r.method==="shellExclusionBounds")).toHaveLength(before+1);
  helper.replies.set("shellExclusionBounds",[]);
  emit();
  first.resolve([area]);
  for(let i=0;i<24;i++) await new Promise<void>(queueMicrotask);
  expect.soft(states).toContain(false);
  expect.soft(captured.place(area)).toEqual(area);
  expect.soft(visible).toBe(true);
  expect.soft(helper.requests.filter(r=>r.method==="shellExclusionBounds")).toHaveLength(before+2);
  expect.soft(helper.requests.some(r=>r.method==="insert")).toBe(false);
});

test.each([null,{},Array(17).fill({x:0,y:0,width:1,height:1}),[null],[{x:NaN,y:0,width:10,height:10}],[{x:0,y:0,width:0,height:10}]])("malformed shell input retains exclusions then accepts a valid event %j",async(invalid)=>{
  await launch("win32");
  const helper=app.helpers.get("voice-windows")!;
  const area={x:0,y:0,width:1440,height:900};
  const captured=app.overlay as unknown as {place:(area:Rect)=>Rect|null};
  const emit=()=>helper.events.get("shellGeometryChanged")?.({event:"shellGeometryChanged"});
  helper.replies.set("shellExclusionBounds",[area]);emit();
  await vi.waitFor(()=>expect(captured.place(area)).toBeNull());
  helper.replies.set("shellExclusionBounds",invalid);emit();
  await new Promise(resolve=>setTimeout(resolve,0));
  expect(captured.place(area)).toBeNull();
  helper.replies.set("shellExclusionBounds",[]);emit();
  await vi.waitFor(()=>expect(captured.place(area)).toEqual(area));
  expect(app.clipboard).toEqual([]);
});



test("slow shell geometry must not withhold an immediately available caret", async () => {
  await launch("win32");
  const helper = app.helpers.get("voice-windows")!;
  helper.replies.set("caretAnchor", { x: 500, y: 300, width: 1, height: 20 });
  const shellReply = Promise.withResolvers<Rect[]>();
  helper.replies.set("shellExclusionBounds", shellReply.promise);
  const captured = app.overlay as unknown as { caret: () => Rect | null; place: (area: Rect) => Rect | null; refreshPlacement: () => void };
  let visible = false;
  let bounds = { x: 0, y: 0, width: 1, height: 1 };
  const surface = { isVisible: () => visible, isDestroyed: () => false, showInactive: () => { visible = true; }, hide: () => { visible = false; }, setBounds: (next: Rect) => { bounds = next; }, getBounds: () => bounds, setOpacity() {}, setIgnoreMouseEvents() {}, setShape() {} };
  const { OverlayWindowController: RealOverlay } = await vi.importActual<typeof import("../../src/main/overlayWindow.js")>("../../src/main/overlayWindow.js");
  const real = new RealOverlay(surface, captured.caret, captured.place);
  captured.refreshPlacement = () => real.refreshPlacement();
  real.update({ kind: "arming" });
  await captureAndPlace();
  real.update({ kind: "listening" });
  expect.soft(visible).toBe(true);
  expect.soft(real.pillPlace.pill.x).toBe(500.5);
  const atReveal = { ...bounds };
  shellReply.resolve([]);
  for (let i = 0; i < 24; i++) await new Promise<void>(queueMicrotask);
  expect.soft(bounds).toEqual(atReveal);
  expect.soft(helper.requests.filter(r => r.method === "caretAnchor").map(r => r.params)).toEqual([{ window: 42 }]);
  expect.soft(app.clipboard).toEqual([]);
  expect.soft(helper.requests.some(r => r.method === "insert")).toBe(false);
});


test.each(["rejected", "malformed", "no foreground"])("key-down refresh %s preserves usable state", async scenario => {
  await launch("win32");
  const helper = app.helpers.get("voice-windows")!;
  const caret = { x: 800, y: 300, width: 1, height: 20 };
  helper.replies.set("caretAnchor", caret);
  const captured = app.overlay as unknown as { caret: () => Rect | null; place: (area: Rect) => Rect | null; refreshPlacement: () => void };
  const area = { x: 0, y: 0, width: 1440, height: 900 };
  helper.replies.set("shellExclusionBounds", [{ x: 0, y: 0, width: 400, height: 900 }]);
  helper.events.get("shellGeometryChanged")!({ event: "shellGeometryChanged" });
  await vi.waitFor(() => expect(captured.place(area)).toEqual({ x: 424, y: 0, width: 1016, height: 900 }));
  const saved = captured.place(area);
  const reply = Promise.withResolvers<Rect[]>();
  helper.replies.set("shellExclusionBounds", scenario === "malformed" ? [null] : reply.promise);
  // No window in front: nothing captured, so no caret or geometry is asked and the hold is placed at
  // once, at the pointer, with the geometry it had.
  if (scenario === "no foreground") helper.replies.set("captureTarget", null);
  await captureAndPlace();
  if (scenario === "rejected") reply.reject(new Error("synthetic failure"));
  expect(captured.caret()).toEqual(scenario === "no foreground" ? null : caret);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(captured.place(area)).toEqual(saved);
  expect(helper.requests.filter(r => r.method === "caretAnchor")).toHaveLength(scenario === "no foreground" ? 0 : 1);
  helper.replies.set("captureTarget", { window: 42, pid: 42 });
  helper.replies.set("shellExclusionBounds", []);
  await captureAndPlace();
  await vi.waitFor(() => expect(captured.place(area)).toEqual(area));
  expect(helper.requests.filter(r => r.method === "shellExclusionBounds")).toHaveLength(scenario === "no foreground" ? 2 : 3);
  expect(app.clipboard).toEqual([]);
  expect(helper.requests.some(r => r.method === "insert" || r.method === "readScreen")).toBe(false);
});

test("an old shell reply cannot revive a canceled hold or overwrite newer geometry", async () => {
  await launch("win32");
  const helper = app.helpers.get("voice-windows")!;
  helper.replies.set("caretAnchor", { x: 800, y: 300, width: 1, height: 20 });
  const captured = app.overlay as unknown as { caret: () => Rect | null; place: (area: Rect) => Rect | null; refreshPlacement: () => void };
  let visible = false; let bounds = { x: 0, y: 0, width: 1, height: 1 };
  const surface = { isVisible: () => visible, isDestroyed: () => false, showInactive: () => { visible = true; }, hide: () => { visible = false; }, setBounds: (next: Rect) => { bounds = next; }, getBounds: () => bounds, setOpacity() {}, setIgnoreMouseEvents() {}, setShape() {} };
  const { OverlayWindowController: RealOverlay } = await vi.importActual<typeof import("../../src/main/overlayWindow.js")>("../../src/main/overlayWindow.js");
  const real = new RealOverlay(surface, captured.caret, captured.place);
  captured.refreshPlacement = () => real.refreshPlacement();
  const old = Promise.withResolvers<Rect[]>();
  helper.replies.set("shellExclusionBounds", old.promise);
  real.update({ kind: "arming" });
  await captureAndPlace();
  real.update({ kind: "idle" });
  helper.replies.set("shellExclusionBounds", []);
  helper.events.get("shellGeometryChanged")!({ event: "shellGeometryChanged" });
  for (let i = 0; i < 16; i++) await new Promise<void>(queueMicrotask);
  const area = { x: 0, y: 0, width: 1440, height: 900 };
  old.resolve([area]);
  for (let i = 0; i < 24; i++) await new Promise<void>(queueMicrotask);
  expect(visible).toBe(false);
  expect(captured.place(area)).toEqual(area);
  real.update({ kind: "arming" });
  await captureAndPlace();
  real.update({ kind: "listening" });
  expect(visible).toBe(true);
  expect(real.pillPlace.pill.x).toBe(800.5);
  expect(app.clipboard).toEqual([]);
  expect(helper.requests.some(r => r.method === "insert")).toBe(false);
});


test("Windows asks the captured window's caret, with no foreground request, and reads the screen elsewhere", async () => {
  await launch("win32");
  const helper = app.helpers.get("voice-windows")!;
  const reader = app.helpers.get("voice-screen-reader")!;
  helper.replies.set("caretAnchor", { x: 500, y: 300, width: 1, height: 20 });
  // A window handle and a process id that differ: the caret is asked of the window.
  helper.replies.set("captureTarget", { window: 42, pid: 4343 });
  reader.replies.set("readScreen", null);
  const before = helper.requests.length;
  await captureAndPlace();
  const capture = app.controller as unknown as { captureContext: (exclusions: { apps: string[]; sites: string[] }) => Promise<unknown> };
  await capture.captureContext({ apps: [], sites: [] });
  const dispatched = helper.requests.slice(before);
  expect.soft(dispatched.map(request => request.method)).toEqual(expect.arrayContaining(["captureTarget", "caretAnchor"]));
  expect.soft(dispatched.find(request => request.method === "caretAnchor")?.params).toEqual({ window: 42 });
  expect.soft(dispatched.map(request => request.method)).not.toContain("frontmostApp");
  expect.soft(dispatched.map(request => request.method)).not.toContain("readScreen");
  expect.soft(reader.requests.map(request => request.method)).toEqual(["readScreen"]);
  expect(app.overlay!.caret()).toEqual({ x: 500, y: 300, width: 1, height: 20 });
});


test("Linux helper exit invalidates established permission readiness", async () => {
  vi.doUnmock("../../src/core/onboarding/permissions.js");
  // Outside GNOME: GNOME integration is not part of the permission there.
  vi.stubEnv("XDG_CURRENT_DESKTOP", "KDE");
  await launch("linux");
  const insertion = app.helpers.get("voice-linux")!;
  const shortcut = app.helpers.get("voice-hotkey")!;
  const asked = shortcut.requests.filter(({ method }) => method === "configure").at(-1)?.params as { hotkey: string };
  shortcut.events.get("hotkeyState")!({ hotkey: asked.hotkey, held: true });
  insertion.events.get("insertionPermissionChanged")!({ granted: true });
  expect((app.trayState?.() as unknown as { accessibilityTrusted: boolean }).accessibilityTrusted).toBe(true);
  insertion.onExit!();
  expect((app.trayState?.() as unknown as { accessibilityTrusted: boolean }).accessibilityTrusted).toBe(false);
  vi.unstubAllEnvs();
});

test("Linux readiness follows voice-hotkey's hold answers, whichever comes last, and its exit", async () => {
  vi.doUnmock("../../src/core/onboarding/permissions.js");
  // Outside GNOME: GNOME integration is not part of the permission there.
  vi.stubEnv("XDG_CURRENT_DESKTOP", "KDE");
  try {
    await launch("linux");
    const insertion = app.helpers.get("voice-linux")!;
    const shortcut = app.helpers.get("voice-hotkey")!;
    const trusted = () => (app.trayState?.() as unknown as { accessibilityTrusted: boolean }).accessibilityTrusted;
    const asked = shortcut.requests.filter(({ method }) => method === "configure").at(-1)?.params as { hotkey: string };
    // The paste grant first; the key held last is what makes it ready.
    insertion.events.get("insertionPermissionChanged")!({ granted: true });
    expect(trusted()).toBe(false);
    shortcut.events.get("hotkeyState")!({ hotkey: asked.hotkey, held: true });
    expect(trusted()).toBe(true);
    // The portal let the key go.
    shortcut.events.get("hotkeyState")!({ hotkey: asked.hotkey, held: false, reason: "needsShortcutPermission" });
    expect(trusted()).toBe(false);
    // Held again, then the helper exits: it holds nothing until it is asked again.
    shortcut.events.get("hotkeyState")!({ hotkey: asked.hotkey, held: true });
    expect(trusted()).toBe(true);
    shortcut.onExit!();
    expect(trusted()).toBe(false);
  } finally { vi.unstubAllEnvs(); }
});

test("outside GNOME, Linux offers F8 and F9, with Shift for agent mode", async () => {
  vi.stubEnv("XDG_CURRENT_DESKTOP", "KDE");
  try {
    await launch("linux");
    const settings = app.handlers.get(channels.getState)?.({}, "settings") as { hotkey: string; hotkeys: { id: string }[]; keyboardPermission: { agentShortcut?: string; instructions: string } };
    expect(settings.hotkeys.map(({ id }) => id)).toEqual(["F8", "F9"]);
    expect(settings.hotkey).toBe("F8");
    expect(settings.keyboardPermission.agentShortcut).toBe("Shift+F8");
    expect(settings.keyboardPermission.instructions).toBe("Approve the dictation shortcut, then allow keyboard interaction in the next system prompt.");
    expect(settings.keyboardPermission).toMatchObject({ description: "Allows the dictation shortcut and pasting." });
    expect(app.helpers.get("voice-hotkey")!.requests).toContainEqual(expect.objectContaining({ method: "configure", params: expect.objectContaining({ hotkey: "F8" }) }));
    // No GNOME Shell to hold it here: `configure` names no holder, so the helper's portal holds F8 (ADR-DESK-069).
    const configures = app.helpers.get("voice-hotkey")!.requests.filter(({ method }) => method === "configure");
    expect(configures.length).toBeGreaterThan(0);
    for (const { params } of configures) expect(params).not.toHaveProperty("shell");
  } finally {
    vi.unstubAllEnvs();
  }
});

/** Right Alt needs the extension, which supports GNOME 50 only: elsewhere the dictation key is F8
 * (owner, 2026-10-05). */
test("on a GNOME the integration doesn't support, the dictation key is F8 and Right Alt isn't offered", async () => {
  vi.stubEnv("XDG_CURRENT_DESKTOP", "ubuntu:GNOME");
  let shell = "GNOME Shell 49.2";
  vi.doMock("../../src/main/native/linux/gnomeIntegration.js", async (original) => {
    const { GnomeIntegration } = await original<typeof import("../../src/main/native/linux/gnomeIntegration.js")>();
    return { GnomeIntegration: class extends GnomeIntegration {
      constructor(helper: ConstructorParameters<typeof GnomeIntegration>[0]) {
        super(helper, async () => shell);
      }
    } };
  });
  try {
    app.stored.set("dictationHotkey", "rightAlt");
    await launch("linux");
    const state = (name: string) => app.handlers.get(channels.getState)?.({}, name);
    const configured = () => app.helpers.get("voice-hotkey")!.requests.filter((request) => request.method === "configure");
    await vi.waitFor(() => expect(state("settings")).toMatchObject({ gnomeIntegration: "unsupported" }));
    expect(state("settings")).toMatchObject({ hotkey: "F8", hotkeys: [{ id: "F8", name: expect.any(String) }, { id: "F9", name: expect.any(String) }] });
    // There the portal holds it.
    expect(configured().at(-1)).toMatchObject({ params: expect.objectContaining({ hotkey: "F8", shell: false }) });
    // The welcome guide says what holds here: no GNOME integration to turn on, Shift for agent mode.
    expect((state("welcome") as { keyboardPermission: unknown }).keyboardPermission).toMatchObject({
      agentShortcut: "Shift+F8",
      description: "Allows the dictation shortcut and pasting.",
      instructions: "Approve the dictation shortcut, then allow keyboard interaction in the next system prompt.",
    });
    await send({ type: "setHotkey", hotkey: "rightAlt" });
    expect(state("settings")).toMatchObject({ hotkey: "F8" });
    expect(app.stored.get("dictationHotkey")).toBe("rightAlt");
    // Once GNOME integration is supported, the stored Right Alt is the key again.
    shell = "GNOME Shell 50.1";
    app.appEvents.get("second-instance")?.();
    await vi.waitFor(() => expect(state("settings")).toMatchObject({ hotkey: "rightAlt", hotkeys: [{ id: "rightAlt", name: expect.any(String) }, { id: "F8", name: expect.any(String) }, { id: "F9", name: expect.any(String) }] }));
    expect(configured().at(-1)).toMatchObject({ params: expect.objectContaining({ hotkey: "rightAlt", shell: true }) });
  } finally {
    vi.unstubAllEnvs();
    vi.doUnmock("../../src/main/native/linux/gnomeIntegration.js");
  }
});

/** F8 kept as the key while the holder changes (ADR-DESK-069): the integration holds it on a GNOME it supports (and while
 * that is being checked), the portal on one it doesn't, so the key is configured again when the holder changes. */
test("F8 is configured again when GNOME integration's support decides who holds it", async () => {
  vi.stubEnv("XDG_CURRENT_DESKTOP", "ubuntu:GNOME");
  let shell = "GNOME Shell 49.2";
  // Each GNOME integration check asks for the Shell's version once.
  let asked = 0;
  vi.doMock("../../src/main/native/linux/gnomeIntegration.js", async (original) => {
    const { GnomeIntegration } = await original<typeof import("../../src/main/native/linux/gnomeIntegration.js")>();
    return { GnomeIntegration: class extends GnomeIntegration {
      constructor(helper: ConstructorParameters<typeof GnomeIntegration>[0]) {
        super(helper, async () => { asked += 1; return shell; });
      }
    } };
  });
  try {
    app.stored.set("dictationHotkey", "F8");
    await launch("linux");
    const state = (name: string) => app.handlers.get(channels.getState)?.({}, name);
    const holders = () => app.helpers.get("voice-hotkey")!.requests.filter((request) => request.method === "configure")
      .map(({ params }) => [(params as { hotkey: string }).hotkey, (params as { shell?: boolean }).shell]);
    await vi.waitFor(() => expect(state("settings")).toMatchObject({ gnomeIntegration: "unsupported" }));
    expect(holders()[0]).toEqual(["F8", true]);
    expect(holders().at(-1)).toEqual(["F8", false]);
    const count = holders().length;
    shell = "GNOME Shell 50.1";
    app.appEvents.get("second-instance")?.();
    await vi.waitFor(() => expect(state("settings")).toMatchObject({ gnomeIntegration: "available" }));
    // Configured once more, for the new holder; the key stays F8.
    expect(holders().slice(count)).toEqual([["F8", true]]);
    expect(state("settings")).toMatchObject({ hotkey: "F8" });
    // Checked again with the holder unchanged (as each Settings opening does): not configured again.
    const askedBefore = asked;
    app.appEvents.get("second-instance")?.();
    await vi.waitFor(() => expect(asked).toBeGreaterThan(askedBefore));
    expect(holders().slice(count)).toEqual([["F8", true]]);
  } finally {
    vi.unstubAllEnvs();
    vi.doUnmock("../../src/main/native/linux/gnomeIntegration.js");
  }
});

/** Exercise the real GNOME adapter through its main-process consumer; only the
 * desktop command boundary and native IPC transport are stand-ins. */
test("GNOME activation, readiness hints and recording ownership are wired to the hotkey helper", async () => {
  const commands: [string, readonly string[]][] = [];
  vi.stubEnv("XDG_CURRENT_DESKTOP", "ubuntu:GNOME");
  vi.doMock("../../src/main/native/linux/gnomeIntegration.js", async (original) => {
    const { GnomeIntegration } = await original<typeof import("../../src/main/native/linux/gnomeIntegration.js")>();
    return { GnomeIntegration: class extends GnomeIntegration {
      constructor(helper: ConstructorParameters<typeof GnomeIntegration>[0]) {
        super(helper, async (file, args) => { commands.push([file, args]); return "GNOME Shell 50.1"; });
      }
    } };
  });
  try {
    vi.doUnmock("../../src/core/onboarding/permissions.js");
    await launch("linux");
    const state = (name: string) => app.handlers.get(channels.getState)?.({}, name);
    await vi.waitFor(() => expect(state("settings")).toMatchObject({ gnomeIntegration: "available" }));
    expect(state("overlay")).toMatchObject({ gnomeRecordingKeys: false });
    // Right Alt is GNOME's default, held by the integration; Space switches modes, so no Shift shortcut.
    expect(state("settings")).toMatchObject({ hotkey: "rightAlt", hotkeys: [{ id: "rightAlt", name: "Right Alt (Alt)" }, { id: "F8", name: "F8" }, { id: "F9", name: "F9" }] });
    const hotkey = app.helpers.get("voice-hotkey")!;
    expect(hotkey.requests).toContainEqual(expect.objectContaining({ method: "configure", params: expect.objectContaining({ hotkey: "rightAlt", shell: true }) }));
    const keyboard = () => (state("welcome") as { keyboardPermission: { agentShortcut?: string; description: string; instructions: string } }).keyboardPermission;
    expect(keyboard().agentShortcut).toBeUndefined();
    expect(keyboard().description).toBe("Turns on GNOME integration and allows the dictation key and pasting.");
    expect(keyboard().instructions).toBe("This turns on GNOME integration; then allow keyboard interaction in the next system prompt.");
    // F8 or F9 on a supported GNOME is held by the integration too, never the portal: no shortcut to approve (ADR-DESK-069).
    await send({ type: "setHotkey", hotkey: "F8" });
    expect(hotkey.requests.filter(({ method }) => method === "configure").at(-1)).toMatchObject({ params: expect.objectContaining({ hotkey: "F8", shell: true }) });
    expect(keyboard().instructions).toBe("This turns on GNOME integration; then allow keyboard interaction in the next system prompt.");
    await send({ type: "setHotkey", hotkey: "rightAlt" });
    // GNOME integration is part of the keyboard permission.
    hotkey.events.get("hotkeyState")!({ hotkey: "rightAlt", held: true });
    app.helpers.get("voice-linux")!.events.get("insertionPermissionChanged")!({ granted: true });
    expect((app.trayState?.() as unknown as { accessibilityTrusted: boolean }).accessibilityTrusted).toBe(false);
    // Turned on but not yet loaded by the Shell: only a new session finishes it.
    hotkey.replies.set("gnomeIntegration", false);
    const welcomePushed: string[] = [];
    app.listeners.set("voice:state", [(_event, name, pushedState) => {
      if (name === "welcome") welcomePushed.push((pushedState as { keyboardPermission: { instructions: string } }).keyboardPermission.instructions);
    }]);
    await send({ type: "enableGnomeIntegration" });
    expect(state("settings")).toMatchObject({ gnomeIntegration: "restart" });
    // The open welcome guide is told at once, not only when it next asks.
    expect(welcomePushed.at(-1)).toBe("Log out of Ubuntu and back in to finish turning on GNOME integration, then allow keyboard control here.");
    expect(keyboard().instructions).toBe("Log out of Ubuntu and back in to finish turning on GNOME integration, then allow keyboard control here.");
    // Right Alt stays offered and in use whatever state a supported GNOME's integration is in.
    const rightAltKept = () => {
      expect(state("settings")).toMatchObject({ hotkey: "rightAlt", hotkeys: [{ id: "rightAlt", name: expect.any(String) }, { id: "F8", name: expect.any(String) }, { id: "F9", name: expect.any(String) }] });
      expect(hotkey.requests.filter(({ method }) => method === "configure").at(-1)).toMatchObject({ params: expect.objectContaining({ hotkey: "rightAlt" }) });
    };
    rightAltKept();
    hotkey.replies.set("gnomeIntegration", true);
    await send({ type: "enableGnomeIntegration" });
    expect(commands).toContainEqual(["gnome-extensions", ["enable", "voice-caret@tabmail.ai"]]);
    expect(state("settings")).toMatchObject({ gnomeIntegration: "ready" });
    expect(state("overlay")).toMatchObject({ gnomeRecordingKeys: true });
    expect((app.trayState?.() as unknown as { accessibilityTrusted: boolean }).accessibilityTrusted).toBe(true);
    rightAltKept();
    hotkey.requests.length = 0;
    app.controller!.onPhaseChange!({ kind: "arming" });
    app.controller!.onPhaseChange!({ kind: "listening" });
    app.controller!.onPhaseChange!({ kind: "idle" });
    expect(hotkey.requests.filter(({ method }) => method === "setRecording").map(({ params }) => params)).toEqual([{ active: true }, { active: true }]);
    expect(hotkey.requests.some(({ method }) => method === "dictationEnded")).toBe(true);
    expect(app.helpers.get("voice-linux")!.requests.some(({ method }) => method === "setRecording" || method === "gnomeIntegration")).toBe(false);
  } finally {
    vi.unstubAllEnvs();
    vi.doUnmock("../../src/main/native/linux/gnomeIntegration.js");
  }
});
