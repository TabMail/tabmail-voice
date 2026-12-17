// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

// Sign-in through the website (ADR-DESK-070). The app opens the user's browser at the website's sign-in page
// with the port of a loopback listener and a one-time P-256 public key; the website signs in, encrypts the session
// to that key and navigates to http://127.0.0.1:<port>/callback?c=<envelope>. Only a request that decrypts under
// the key is answered; the session is checked, held to the project the sign-in started at, and adopted before the
// browser gets its answer. Every exit closes the listener and drops the key.

import { createDecipheriv, createECDH, hkdfSync, type ECDH } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { sessionFromWire, type TabMailSession } from "../core/backend/account.js";
import * as config from "../core/config.js";
import { errorName, log } from "../core/log.js";

/** How a sign-in through the website ended. */
export type BrowserSignInOutcome =
  /** Signed in. */
  | "adopted"
  /** The website handed back something that is not a session. */
  | "refused"
  /** A session of an account that does not use the project the sign-in started at (debug mode changed while it
   * ran, or an account debug mode is not allowed for, signed in at the dev project). */
  | "otherProject"
  /** The session could not be saved (the OS credential store refused it). */
  | "saveFailed"
  /** The browser could not be opened. */
  | "browserFailed"
  /** The listener could not be opened. */
  | "listenFailed"
  /** No answer within `config.browserSignInTimeout`. */
  | "timedOut"
  /** Cancelled, replaced by a newer sign-in, or ended by a sign-out. */
  | "cancelled";

export interface BrowserSignInDependencies {
  /** Opens `url` in the user's browser (`shell.openExternal`). */
  openBrowser(url: string): Promise<void>;
  /** The project a signed-in `email` uses now (the debug switch and `DebugAccess`). */
  projectFor(email: string): config.AuthProject;
  /** Signs in with the session (`AccountModel.adopt`); throws when it cannot be saved. */
  adopt(session: TabMailSession): void;
  /** For tests: the time limit. */
  timeout?: number;
}

/** The envelope's parts (ADR-DESK-070; the website's `js/voice-signin.js` makes it). */
const envelopeInfo = "tabmail-voice-signin-v1";
const pointLength = 65;
const ivLength = 12;
const tagLength = 16;

/** Opens `envelope` with the app's key: null when it does not split into its parts or fails to decrypt. */
export function openEnvelope(envelope: string, key: ECDH): unknown {
  if (!/^[A-Za-z0-9_-]+$/.test(envelope)) return null;
  const bytes = Buffer.from(envelope, "base64url");
  if (bytes.length < pointLength + ivLength + tagLength) return null;
  const appPoint = key.getPublicKey();
  try {
    const shared = key.computeSecret(bytes.subarray(0, pointLength));
    const aesKey = Buffer.from(hkdfSync("sha256", shared, Buffer.alloc(0), envelopeInfo, 32));
    const decipher = createDecipheriv("aes-256-gcm", aesKey, bytes.subarray(pointLength, pointLength + ivLength), { authTagLength: tagLength });
    decipher.setAAD(appPoint);
    decipher.setAuthTag(bytes.subarray(bytes.length - tagLength));
    const plain = Buffer.concat([decipher.update(bytes.subarray(pointLength + ivLength, bytes.length - tagLength)), decipher.final()]);
    try {
      return JSON.parse(plain.toString("utf8")) as unknown;
    } catch {
      // Decrypted, so it came from the website: not JSON is a refusal, not a stray request.
      return undefined;
    }
  } catch {
    return null;
  }
}

/** What Settings says when a sign-in through the website ended without signing in; null when it signed in or was
 * cancelled. */
export function signInProblem(outcome: BrowserSignInOutcome): string | null {
  switch (outcome) {
    case "adopted":
    case "cancelled":
      return null;
    case "refused":
      return "Sign-in didn't finish. Try again.";
    case "otherProject":
      return "That account can't sign in with debug mode set as it is now. Change debug mode, then try again.";
    case "saveFailed":
      return "Signed in, but the sign-in couldn't be saved on this computer. Try again.";
    case "browserFailed":
      return "Couldn't open your browser.";
    case "listenFailed":
      return "Couldn't start signing in on this computer. Try again.";
    case "timedOut":
      return "Sign-in took too long. Try again.";
  }
}

/** One sign-in through the website at a time. */
export class BrowserSignIn {
  private pending: Pending | null = null;

  constructor(private readonly deps: BrowserSignInDependencies) {}

  /** Whether a sign-in is waiting for the browser. */
  get isPending(): boolean {
    return this.pending !== null;
  }

  /** Starts a sign-in at `project` (the caller's snapshot of the project), ending any earlier one as
   * `cancelled`. Resolves when it ends. */
  start(project: config.AuthProject): Promise<BrowserSignInOutcome> {
    this.cancel();
    const pending = new Pending(project, this.deps, () => {
      if (this.pending === pending) this.pending = null;
    });
    this.pending = pending;
    void pending.open();
    return pending.outcome;
  }

  /** Ends the sign-in waiting for the browser, if any, as `cancelled`. */
  cancel(): void {
    this.pending?.end("cancelled");
  }
}

class Pending {
  readonly outcome: Promise<BrowserSignInOutcome>;
  private resolve!: (outcome: BrowserSignInOutcome) => void;
  private key: ECDH | null = createECDH("prime256v1");
  private readonly server: Server;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private ended = false;

  constructor(
    private readonly project: config.AuthProject,
    private readonly deps: BrowserSignInDependencies,
    private readonly onEnd: () => void,
  ) {
    this.outcome = new Promise((resolve) => (this.resolve = resolve));
    this.key!.generateKeys();
    this.server = createServer((request, response) => this.handle(request, response));
  }

  async open(): Promise<void> {
    const listening = new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, config.browserSignInHost, () => resolve());
    });
    try {
      await listening;
    } catch (error) {
      log.error(`BrowserSignIn: listener not opened: ${errorName(error)}`);
      this.end("listenFailed");
      return;
    }
    if (this.ended) return;
    // A socket error after the listener opened would otherwise go unhandled (Electron's main-process error dialog).
    this.server.on("error", (error) => log.error(`BrowserSignIn: listener error: ${errorName(error)}`));
    this.timer = setTimeout(() => this.end("timedOut"), this.deps.timeout ?? config.browserSignInTimeout);
    const port = (this.server.address() as AddressInfo).port;
    const query = new URLSearchParams({ client: "voice", port: String(port), key: this.key!.getPublicKey().toString("base64url") });
    log.debug("BrowserSignIn: waiting for the browser");
    try {
      await this.deps.openBrowser(`${this.project.siteURL}/signin.html?${query.toString()}`);
    } catch (error) {
      log.error(`BrowserSignIn: browser not opened: ${errorName(error)}`);
      this.end("browserFailed");
    }
  }

  /** Answers only `GET /callback?c=<envelope>` that decrypts under the key; anything else, and anything
   * after the end (the key is dropped), gets 404 and the sign-in keeps waiting. Runs from the decrypt to the adoption without yielding. Never logs the
   * address (it holds the envelope). */
  private handle(request: IncomingMessage, response: ServerResponse): void {
    // `URL.parse`, not `new URL`: a malformed request target ("//") must get a 404, never throw in the main process.
    const url = URL.parse(request.url ?? "", `http://${config.browserSignInHost}`);
    const envelope = url?.searchParams.get("c") ?? null;
    const payload = this.key !== null && request.method === "GET" && url?.pathname === config.browserSignInPath && envelope !== null
      ? openEnvelope(envelope, this.key)
      : null;
    if (payload === null) {
      response.writeHead(404, { "Content-Type": "text/plain", "Cache-Control": "no-store" }).end();
      return;
    }
    const outcome = this.adopt(payload);
    const done = `${this.project.siteURL}/auth/voice-done${outcome === "adopted" ? "" : "?failed=1"}`;
    response.writeHead(303, { Location: done, "Cache-Control": "no-store", Connection: "close" }).end();
    this.end(outcome);
  }

  private adopt(payload: unknown): BrowserSignInOutcome {
    let session: TabMailSession;
    try {
      session = sessionFromWire(payload);
    } catch {
      log.error("BrowserSignIn: refused: not a session");
      return "refused";
    }
    if (this.deps.projectFor(session.userEmail) !== this.project) {
      log.error("BrowserSignIn: refused: a session of another project");
      return "otherProject";
    }
    try {
      this.deps.adopt(session);
    } catch (error) {
      log.error(`BrowserSignIn: session not saved: ${errorName(error)}`);
      return "saveFailed";
    }
    log.debug("BrowserSignIn: signed in");
    return "adopted";
  }

  /** Ends the sign-in once: drops the key, stops the timer and the listener (`close` also ends idle
   * keep-alive connections; an answer being written goes out, then its connection closes), and reports
   * `outcome`. */
  end(outcome: BrowserSignInOutcome): void {
    if (this.ended) return;
    this.ended = true;
    this.key = null;
    if (this.timer !== null) clearTimeout(this.timer);
    this.server.close();
    this.onEnd();
    if (outcome !== "adopted") log.debug(`BrowserSignIn: ended (${outcome})`);
    this.resolve(outcome);
  }
}
