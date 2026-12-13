// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import type { PermissionSystem } from "../../../core/onboarding/permissions.js";
import { errorName, log } from "../../../core/log.js";
import type { HelperClient } from "../helperClient.js";
import type { GnomeIntegrationState } from "../../../shared/ipc.js";
import type { HotkeyHold } from "../../../core/hotkey/hold.js";

/** GNOME integration, which Ubuntu requires: it holds Right Alt and the recording keys. */
export interface GnomeRequirement {
  readonly state: GnomeIntegrationState;
  enable(): Promise<void>;
}

/** Ubuntu uses the compositor's keyboard and clipboard portals for insertion, and, on GNOME,
 * GNOME integration for the keys. */
export class LinuxPermissions implements PermissionSystem {
  private granted = false;
  private requesting = false;
  onChange: (() => void) | undefined;

  /** `hold`: whether `voice-hotkey` holds the dictation key, as it last answered (the app keeps it). */
  constructor(private readonly helper: HelperClient, private readonly hotkey: HelperClient, private readonly hold: HotkeyHold, private readonly parentWindow: () => string = () => "", private readonly gnome: GnomeRequirement | null = null) {
    helper.on("insertionPermissionChanged", (message) => this.update(message.granted === true));
  }

  readMicrophone(): "granted" { return "granted"; }
  readAccessibility(): boolean { return this.granted && this.held() && this.gnomeReady(); }
  async askForMicrophone(): Promise<void> {}
  askForAccessibility(): boolean {
    if (!this.readAccessibility() && !this.requesting) {
      this.requesting = true;
      const parent = this.parentWindow();
      (async () => {
        if (!this.gnomeReady()) {
          // Enabling may need a log-out and in first; the Shell then asks the helper for its keys.
          await this.gnome?.enable();
          if (!this.gnomeReady()) return;
        }
        if (!this.held()) {
          // The helper's `hotkeyState` event, written before this reply, has already said.
          await this.hotkey.request("requestHotkey", { parent }, 185000);
          if (!this.held()) return;
        }
        if (!this.granted) await this.helper.request("requestInsertion", { parent }, 185000);
      })().catch((error: unknown) => {
        log.error(`LinuxPermissions: keyboard permission failed: ${errorName(error)}`);
      }).finally(() => { this.requesting = false; });
    }
    return this.readAccessibility();
  }
  restore(): void {
    this.helper.request("restoreInsertion", {}, 185000).catch((error: unknown) => {
      log.error(`LinuxPermissions: keyboard restoration failed: ${errorName(error)}`);
    });
  }
  openSettings(): void {}
  /** GNOME releases older than the extension supports go without it. */
  private gnomeReady(): boolean { return this.gnome === null || this.gnome.state === "ready" || this.gnome.state === "unsupported"; }
  reset(): void { this.update(false); }
  private held(): boolean { return this.hold.state?.held === true; }
  private update(value: boolean): void {
    if (this.granted === value) return;
    this.granted = value;
    this.onChange?.();
  }
}
