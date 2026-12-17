// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { join } from "node:path";
import { app, BrowserWindow, type BrowserWindowConstructorOptions, nativeTheme } from "electron";
import * as config from "../core/config.js";
import { palette } from "../core/palette.js";
import { log } from "../core/log.js";
import type { Rect } from "../core/ui/overlayGeometry.js";
import { channels, type WindowName, type WindowStates } from "../shared/ipc.js";

/** The renderer page of each window, built by Vite into `dist/renderer`. */
const pages: Record<WindowName | "audio", string> = {
  overlay: "overlay/index.html",
  settings: "settings/index.html",
  welcome: "welcome/index.html",
  contextDebug: "contextDebug/index.html",
  history: "history/index.html",
  audio: "audio/index.html",
};

/** The app's own windows, opened from the menu: on macOS the app is in the Dock while one is open
 * (ADR-DESK-065). The overlay and the paste history float over other apps and keep it out. */
const presentedWindows = ["settings", "welcome", "contextDebug"] as const satisfies readonly WindowName[];
type PresentedWindow = (typeof presentedWindows)[number];

/** Where the built app lives: the main script is `dist/node/main/index.js`. */
const distDirectory = join(__dirname, "../..");

/** Chromium's net error for a load that a newer load of the same page replaced (`ERR_ABORTED`): the
 * page is not dead, the newer load goes on. */
const loadReplacedErrorCode = -3;

/** Every window the app opens: at most one of each, locked down (context isolation, a sandboxed
 * preload, no navigation, no new windows), each drawing the state the main process pushes. */
export class Windows {
  private readonly open = new Map<WindowName | "audio", BrowserWindow>();
  /** While the app is in the Dock (macOS): when its icon was asked to show, and that show, which
   * every window presented meanwhile waits for, so they come forward in the order they were asked;
   * a hide waiting for its turn. */
  private dock: { shownAt: number; shown: Promise<void> } | null = null;
  private dockHideTimer: NodeJS.Timeout | null = null;
  /** The overlay's page died (`watchPage`): it is loaded again at the next hold (`reloadDeadOverlay`). */
  private overlayPageDead = false;

  constructor(private readonly state: <Name extends WindowName>(name: Name) => WindowStates[Name]) {}

  /** The overlay: transparent, never focused, above everything, on every Space, click-through
   * except over the chat window, whose first click counts (its close button, a link), the note for a
   * text not pasted, and a tip's "Don't show again". */
  overlay(): BrowserWindow {
    return this.window("overlay", {
      ...config.overlayCanvasSize,
      type: "panel",
      frame: false,
      transparent: true,
      hasShadow: false,
      resizable: false,
      movable: false,
      focusable: false,
      acceptFirstMouse: true,
      skipTaskbar: true,
      alwaysOnTop: true,
      show: false,
    }, (window) => {
      window.setAlwaysOnTop(true, "status");
      window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
      // Click-through, but the pointer's moves still reach the page: a bubble shows what it is on hover.
      window.setIgnoreMouseEvents(true, { forward: true });
    });
  }

  /** Loads the overlay's page again if it died (`watchPage`). Called as each hold starts, the next
   * time the overlay is needed, so a page that dies as it loads is tried once a hold, never in a
   * loop. The window stays: `OverlayWindowController` keeps it for the app's life. The reloaded page
   * asks for its state, as every page does when it loads, so it draws the hold it is shown for. */
  reloadDeadOverlay(): void {
    const window = this.open.get("overlay");
    if (!this.overlayPageDead || !window || window.isDestroyed()) return;
    this.overlayPageDead = false;
    log.debug("windows: overlay page loaded again");
    void window.loadFile(join(distDirectory, "renderer", pages.overlay));
  }

  /** The hidden window that owns the microphone (`getUserMedia` needs a renderer). */
  audio(): BrowserWindow {
    return this.window("audio", { show: false, width: 1, height: 1, skipTaskbar: true, webPreferences: { backgroundThrottling: false } });
  }

  isAudioWindow(contents: Electron.WebContents): boolean {
    return this.open.get("audio")?.webContents === contents;
  }

  /** Settings: on macOS the title bar gives way to the sidebar, which shows the frosted material
   * behind the window, as System Settings does; elsewhere the window has its own color. */
  showSettings(): void {
    const look: BrowserWindowConstructorOptions =
      process.platform === "darwin"
        ? { titleBarStyle: "hiddenInset", vibrancy: "sidebar", visualEffectState: "followWindow", backgroundColor: "#00000000" }
        : { backgroundColor: nativeTheme.shouldUseDarkColors ? palette.dark.window : palette.light.window };
    this.present("settings", { ...config.settingsWindowSize, ...look, title: "TabMail Voice Settings", minWidth: config.settingsWindowMinSize.width, minHeight: config.settingsWindowMinSize.height, minimizable: false, maximizable: false, fullscreenable: false });
  }

  showWelcome(): void {
    this.present("welcome", { ...config.welcomeWindowSize, title: "Welcome to TabMail Voice", resizable: false, minimizable: false, maximizable: false, fullscreenable: false });
  }

  showContextDebug(): void {
    this.present("contextDebug", { ...config.contextDebugWindowSize, title: "Last Screen Context" });
  }

  /** The paste history (ADR-DESK-043) at `bounds`: a small frameless window over every other, on
   * the Space in front, brought forward with the app so Escape reaches it; `onBlur` as it loses
   * focus (the user clicked elsewhere); `onClose` as it closes, however it is closed (Escape, a click
   * on an entry, Cmd-W), with whether it still had the focus. Transparent, without the system's shadow, on every platform:
   * its page draws a card of the overlay's glass, with its glow, inside it. Made hidden: it shows once
   * its list has measured itself (`fitHistory`), so it never opens at another height. Open already, it
   * moves to `bounds`. */
  showHistory(bounds: Rect, onBlur: () => void, onClose: (focused: boolean) => void): void {
    const look: BrowserWindowConstructorOptions = { transparent: true, hasShadow: false, backgroundColor: "#00000000" };
    const existing = this.open.get("history");
    if (existing && !existing.isDestroyed()) {
      existing.setBounds(bounds);
      app.focus({ steal: true });
      existing.focus();
      return;
    }
    this.window("history", {
      ...bounds,
      ...look,
      type: "panel",
      frame: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      show: false,
    }, (window) => {
      window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
      window.on("blur", onBlur);
      window.on("close", () => onClose(window.isFocused()));
    });
  }

  /** The paste history at `bounds`, its list measured: shown, with the focus, the first time. */
  fitHistory(bounds: Rect): void {
    const window = this.open.get("history");
    if (!window || window.isDestroyed()) return;
    window.setBounds(bounds);
    if (window.isVisible()) return;
    app.focus({ steal: true });
    window.show();
  }

  isOpen(name: WindowName): boolean {
    const window = this.open.get(name);
    return window !== undefined && !window.isDestroyed();
  }

  close(name: WindowName): void {
    this.open.get(name)?.close();
  }

  /** Sends `name`'s window its state, if it is open. */
  push(name: WindowName): void {
    const window = this.open.get(name);
    if (window && !window.isDestroyed()) window.webContents.send(channels.state, name, this.state(name));
  }

  /** A menu-bar app isn't active on its own, so its window would open behind the frontmost app:
   * bring the app and the window forward. On macOS the app is in the Dock while such a window is
   * open (ADR-DESK-065); showing the icon moves the focus, so the window comes forward once it shows. */
  private present(name: PresentedWindow, options: BrowserWindowConstructorOptions): void {
    const docked = this.showInDock();
    const existing = this.open.get(name);
    if (existing && !existing.isDestroyed()) {
      void docked.then(() => {
        if (existing.isDestroyed()) return;
        app.focus({ steal: true });
        existing.show();
        existing.focus();
      });
      return;
    }
    const window = this.window(name, { ...options, show: false, useContentSize: true });
    window.on("closed", () => this.leaveDockUnlessPresenting());
    window.once("ready-to-show", () => {
      void docked.then(() => {
        if (window.isDestroyed()) return;
        app.focus({ steal: true });
        window.show();
      });
    });
  }

  /** Shows the app in the Dock on macOS, if it isn't already, and cancels a hide still waiting.
   * Returns the icon's show, the one still in progress if there is one (Electron's resolves once the
   * app is shown). */
  private showInDock(): Promise<void> {
    if (this.dockHideTimer) {
      clearTimeout(this.dockHideTimer);
      this.dockHideTimer = null;
    }
    if (process.platform !== "darwin" || !app.dock) return Promise.resolve();
    this.dock ??= { shownAt: Date.now(), shown: app.dock.show() };
    return this.dock.shown;
  }

  /** Once none of the windows the Dock is shown for is open, the app leaves the Dock: no sooner than
   * `dockHideAfterShowDelay` after the icon was shown, and only if none has opened since. */
  private leaveDockUnlessPresenting(): void {
    const shownAt = this.dock?.shownAt;
    if (shownAt === undefined || this.dockHideTimer || presentedWindows.some((name) => this.isOpen(name))) return;
    this.dockHideTimer = setTimeout(() => {
      this.dockHideTimer = null;
      if (presentedWindows.some((name) => this.isOpen(name))) return;
      this.dock = null;
      app.dock?.hide();
    }, Math.max(0, shownAt + config.dockHideAfterShowDelay - Date.now()));
  }

  private window(name: WindowName | "audio", options: BrowserWindowConstructorOptions, configure?: (window: BrowserWindow) => void): BrowserWindow {
    const existing = this.open.get(name);
    if (existing && !existing.isDestroyed()) return existing;
    const window = new BrowserWindow({
      ...(process.platform === "linux" ? {
        icon: join(app.isPackaged ? process.resourcesPath : join(app.getAppPath(), "resources"), "icon.png"),
      } : {}),
      ...options,
      webPreferences: {
        ...options.webPreferences,
        preload: join(distDirectory, "node/preload/index.js"),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        spellcheck: false,
      },
    });
    configure?.(window);
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.webContents.on("will-navigate", (event) => event.preventDefault());
    this.watchPage(name, window);
    window.on("closed", () => {
      if (this.open.get(name) === window) this.open.delete(name);
    });
    this.open.set(name, window);
    void window.loadFile(join(distDirectory, "renderer", pages[name]));
    return window;
  }

  /** A page whose renderer died, or that failed to load, stays dead: nothing in it draws or answers
   * again. It is logged in every build and replaced the next time it is needed. The overlay is loaded
   * again at the next hold (`reloadDeadOverlay`); every other window is dropped, so the next use
   * opens a fresh one (the audio page at the next dictation's command, Settings at its next
   * opening). A page that stops answering is logged; it may answer again. Without this a dead
   * overlay left dictation working with no pill, and its windows unable to show, until a relaunch. */
  private watchPage(name: WindowName | "audio", window: BrowserWindow): void {
    const dead = (what: string) => {
      log.error(`windows: ${name} page ${what}`);
      if (name === "overlay") this.overlayPageDead = true;
      else if (!window.isDestroyed()) window.destroy();
    };
    window.webContents.on("render-process-gone", (_event, details) => {
      dead(`gone (${details.reason}, exit code ${details.exitCode})`);
    });
    window.webContents.on("did-fail-load", (_event, errorCode, errorDescription, _url, isMainFrame) => {
      if (isMainFrame && errorCode !== loadReplacedErrorCode) dead(`failed to load (${errorCode} ${errorDescription})`);
    });
    window.on("unresponsive", () => log.error(`windows: ${name} page not answering`));
    window.on("responsive", () => log.debug(`windows: ${name} page answering again`));
  }
}
