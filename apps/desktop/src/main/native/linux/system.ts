// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import * as config from "../../../core/config.js";
import { errorName, log } from "../../../core/log.js";
import type { Rect } from "../../../core/ui/overlayGeometry.js";
import { HelperError, type HelperClient } from "../helperClient.js";
import { keyboardLanguageCode } from "../keyboardLanguage.js";

/** Native Ubuntu device and focused-field operations, through voice-linux. */
export class LinuxSystem {
  constructor(private readonly helper: HelperClient, private readonly geometryHelper: HelperClient = helper) {}

  /** Saves the clipboard in the helper, in the background, for the next paste to put back after its
   * keys (ADR-DESK-002). Never waited for: a save that fails leaves the paste's text on the clipboard. */
  saveClipboard(): void {
    this.helper.request("clipboardSave").catch((error: unknown) => {
      log.debug(`LinuxSystem: clipboard save failed: ${errorName(error)}`);
    });
  }

  /** Inserts only into the original positive target; the native helper revalidates it. */
  async paste(text: string, signal: AbortSignal, window: number): Promise<void> {
    if (!Number.isSafeInteger(window) || window <= 0) throw new HelperError("failed", "insert", "invalid target");
    await this.helper.request("insert", { text, window, deadline: Date.now() + config.helperRequestTimeout }, config.helperRequestTimeout + config.insertionReplyGrace, signal);
  }

  async keyboardLanguage(): Promise<string | null> {
    const reply = await this.helper.request<{ code?: unknown } | null>("keyboardLanguage");
    return keyboardLanguageCode(reply?.code);
  }

  async fullUserName(): Promise<string> {
    const reply = await this.helper.request<{ name?: unknown } | null>("fullUserName");
    if (typeof reply?.name !== "string") throw new HelperError("failed", "fullUserName", "no name in reply");
    return reply.name;
  }

  /** The executable picked for screen-reading exclusion; never launches the app. */
  appInfo(path: string): Promise<{ bundleIdentifier: string; name: string; path: string } | null> {
    return this.helper.request("appInfo", { path });
  }

  /** The caret of `window`, a hold's `captureTarget` window, while it is still the target (both
   * helpers check, so a window clicked since, or Voice's own, never places it): the focused element's
   * own caret, which the optional GNOME extension places on the screen (logical coordinates); where
   * the app reports none, the extension's input-method rectangle, which some apps don't keep at the
   * caret (LibreOffice gives the start of the sentence, a GTK 4 terminal the caret before its last
   * output). Both are asked at once. */
  async caretAnchor(window: number): Promise<Rect | null> {
    const accessible = this.helper.request<Rect | null>("caretAnchor", { window }, config.linuxCaretRequestTimeout);
    // Settled at once: a compositor failing while the accessible caret is still pending must not
    // be an unhandled rejection; its failure counts only where its rectangle is needed.
    const compositor = this.geometryHelper.request<Rect | null>("caretAnchor", { window }, config.linuxCaretRequestTimeout)
      .then((rect) => ({ rect }), (error: unknown) => ({ error }));
    const caret = usable(await accessible.catch(() => null));
    if (caret) return caret;
    const answer = await compositor;
    if ("error" in answer) throw answer.error;
    return usable(answer.rect);
  }
}

function usable(rect: Rect | null): Rect | null {
  if (!rect || ![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) || rect.width <= 0 || rect.height <= 0) return null;
  return rect;
}
