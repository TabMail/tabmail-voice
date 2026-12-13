// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import * as config from "../../core/config.js";
import { PasteTargetError } from "../../core/dictation/targetWindow.js";
import { elapsed, errorName, log } from "../../core/log.js";
import type { Rect } from "../../core/ui/overlayGeometry.js";
import { CancellationError } from "../../core/util/timeout.js";
import { type HelperClient } from "./helperClient.js";
import { type ScreenReader } from "./screenReader.js";

/** OS identity shared by a target's readers and paste. macOS's string is reader-instance scoped;
 * Linux additionally names the exact AT-SPI frame by its bus and object path. No user text. */
export interface NativeTargetWindow {
  window: number | string;
  pid: number;
  bus?: string;
  path?: string;
}

/** One operation's native target. The core carries only this instance's numeric handle.
 *
 * A hold's capture at key-down also finds where its pill goes: the caret of the target it captured
 * (`caretOf`), asked once the target is known. The hold is placing until that caret answers (a caret,
 * none or an error) or `caretPlacingTimeout` from the capture's start passes, whichever is first; a
 * newer capture supersedes it. The overlay reads the place (`caret`) and never looks it up itself. */
export class TargetWindows {
  private sequence = 0;
  private current: { handle: number; target: NativeTargetWindow } | null = null;
  private placing: { sequence: number; started: number; timer: ReturnType<typeof setTimeout> } | null = null;
  private placedCaret: Rect | null = null;
  /** The hold's place is known: its caret answered, or the wait for it ended. */
  onPlaced: (() => void) | undefined;

  constructor(
    private readonly system: HelperClient,
    private readonly reader: ScreenReader,
    private readonly platform: NodeJS.Platform,
    /** The caret of a captured target, in top-left screen points; null when it has none. */
    private readonly caretOf?: (target: NativeTargetWindow) => Promise<Rect | null>,
  ) {}

  /** Whether the latest hold's place is still being found. */
  get isPlacing(): boolean {
    return this.placing !== null;
  }

  /** The caret of the latest hold's target, once found; null while placing, or without one. */
  get caret(): Rect | null {
    return this.placing === null ? this.placedCaret : null;
  }

  async capture(): Promise<number | null> {
    const handle = ++this.sequence;
    this.current = null;
    this.placedCaret = null;
    if (this.placing !== null) clearTimeout(this.placing.timer);
    this.placing = { sequence: handle, started: performance.now(), timer: setTimeout(() => this.placed(handle, null, "no answer in time"), config.caretPlacingTimeout) };
    let target: NativeTargetWindow | null;
    try {
      target = await this.reader.captureTarget(this.platform === "darwin" ? undefined : this.system);
    } catch (error) {
      this.placed(handle, null, `no target (${errorName(error)})`);
      throw error;
    }
    if (handle !== this.sequence || target === null || !Number.isSafeInteger(target.pid) || target.pid <= 0 ||
        !(typeof target.window === "string" ? target.window.length > 0 : Number.isSafeInteger(target.window) && target.window > 0)) {
      this.placed(handle, null, "no target");
      return null;
    }
    this.current = { handle, target };
    if (this.caretOf === undefined) this.placed(handle, null, "no caret lookup");
    else {
      void this.caretOf(target).then(
        (caret) => this.placed(handle, caret, caret === null ? "no caret" : "a caret"),
        (error: unknown) => this.placed(handle, null, `an error (${errorName(error)})`),
      );
    }
    return handle;
  }

  /** The hold `handle`'s place is known, unless a newer capture superseded it or its place already was. */
  private placed(handle: number, caret: Rect | null, answer: string): void {
    const placing = this.placing;
    if (placing === null || placing.sequence !== handle) {
      log.debug(() => `TargetWindows: the caret answered ${answer} after its hold was placed or superseded`);
      return;
    }
    clearTimeout(placing.timer);
    this.placing = null;
    this.placedCaret = caret;
    log.debug(() => `TargetWindows: placed with ${answer} ${elapsed(placing.started)} after key-down`);
    this.onPlaced?.();
  }

  native(handle: number | null): NativeTargetWindow | null {
    return this.current?.handle === handle ? this.current.target : null;
  }

  /** The correction reader's identity, on the platforms where a process names its field. */
  appOf(handle: number): number | null { return this.native(handle)?.pid ?? null; }
  windowOf(handle: number): number | null {
    const window = this.native(handle)?.window;
    return typeof window === "number" ? window : null;
  }

  async paste(text: string, signal: AbortSignal, handle: number): Promise<void> {
    const target = this.native(handle);
    if (signal.aborted) throw new CancellationError();
    if (!target) throw new PasteTargetError();
    const deadline = Date.now() + config.helperRequestTimeout;
    if (this.platform !== "darwin") {
      try {
        await this.system.request("insert", { text, target, deadline }, config.helperRequestTimeout + config.insertionReplyGrace, signal);
      } catch (error) {
        if (signal.aborted) throw new CancellationError();
        log.debug(`TargetWindows: native paste refused: ${errorName(error)}`);
        throw new PasteTargetError();
      }
      return;
    }
    // Clipboard ownership stays in the system helper. The reader that retains the AX window does
    // the final check and posts the keys, without an IPC gap between those two operations.
    const finish = () => this.system.request("finishPaste", { operation: handle }).catch((error: unknown) => {
      log.debug(`TargetWindows: clipboard finish failed: ${errorName(error)}`);
    });
    const cancel = () => { void finish(); };
    signal.addEventListener("abort", cancel, { once: true });
    let prepared = false;
    try {
      const { transaction } = await this.system.request<{ transaction: number }>("preparePaste", { text, operation: handle, deadline }, config.helperRequestTimeout, signal);
      prepared = true;
      if (signal.aborted) throw new CancellationError();
      await this.reader.pasteTarget(target, transaction, deadline, signal);
    } catch (error) {
      if (signal.aborted) throw new CancellationError();
      if (!prepared) throw error;
      log.debug(`TargetWindows: target could not receive paste: ${errorName(error)}`);
      throw new PasteTargetError();
    } finally {
      signal.removeEventListener("abort", cancel);
      // The operation id is known before preparation: even an unknown/late acknowledgement is
      // finished. Native expiry independently cleans up if this message cannot be delivered.
      await finish();
    }
  }
}
