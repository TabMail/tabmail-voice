// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { BackendError } from "./errors.js";
import * as config from "../config.js";
import type { HTTPTransport } from "./http.js";
import { elapsed, errorName, log } from "../log.js";
import { Observable } from "../util/observable.js";

/** A Supabase session (same model as iOS `TabMailSession`). */
export interface TabMailSession {
  accessToken: string;
  refreshToken: string;
  /** Seconds since 1970. */
  expiresAt: number;
  userID: string;
  userEmail: string;
}

export function expiresWithin(session: TabMailSession, seconds: number, now: number = Date.now()): boolean {
  return session.expiresAt <= Math.floor(now / 1000) + seconds;
}

/** The wire shape GoTrue returns, and the one the session is stored in. */
export function sessionFromWire(value: unknown): TabMailSession {
  if (!value || typeof value !== "object") throw new AuthError("failed", "Invalid response.");
  const wire = value as { access_token?: unknown; refresh_token?: unknown; expires_at?: unknown; user?: { id?: unknown; email?: unknown } };
  if (typeof wire.access_token !== "string" || typeof wire.refresh_token !== "string" || typeof wire.expires_at !== "number"
    || !Number.isInteger(wire.expires_at) || typeof wire.user?.id !== "string") {
    throw new AuthError("failed", "Invalid response.");
  }
  return {
    accessToken: wire.access_token,
    refreshToken: wire.refresh_token,
    expiresAt: wire.expires_at,
    userID: wire.user.id,
    userEmail: typeof wire.user.email === "string" ? wire.user.email : "",
  };
}

export function sessionToWire(session: TabMailSession): Record<string, unknown> {
  return {
    access_token: session.accessToken,
    refresh_token: session.refreshToken,
    expires_at: session.expiresAt,
    user: { id: session.userID, email: session.userEmail },
  };
}

export type AuthErrorKind = "refreshRejected" | "failed";

export class AuthError extends Error {
  constructor(
    readonly kind: AuthErrorKind,
    /** For `failed`: what went wrong, as shown. */
    detail?: string,
  ) {
    super(
      kind === "refreshRejected" ? "Your session has ended. Please sign in again." : (detail ?? ""),
    );
    this.name = "AuthError";
  }
}

/** Supabase GoTrue token refresh and session end (same flow as iOS `TabMailAuthService`); signing in goes through
 * the website (ADR-DESK-070). Each goes to the project `projectFor` names for the session's own email. */
export class AuthClient {
  constructor(
    private readonly transport: HTTPTransport,
    private readonly projectFor: (email: string) => config.AuthProject = () => config.productionAuth,
  ) {}

  async refresh(session: TabMailSession): Promise<TabMailSession> {
    return this.refreshAt(this.projectFor(session.userEmail), session);
  }

  /** Ends `session` at the sign-in service. `scope=local` leaves the account's other sessions (the browser,
   * other devices) signed in. The service takes only a valid access token, so one that expires soon is
   * refreshed first; the project is read once, before that. */
  async endSession(session: TabMailSession): Promise<void> {
    const project = this.projectFor(session.userEmail);
    const { accessToken } = expiresWithin(session, config.tokenRefreshLeewaySeconds) ? await this.refreshAt(project, session) : session;
    const { status } = await this.post(project, "auth/v1/logout?scope=local", {}, accessToken);
    if (status !== 204) throw new AuthError("failed", `Couldn't end your session (HTTP ${status}).`);
  }

  private async refreshAt(project: config.AuthProject, session: TabMailSession): Promise<TabMailSession> {
    const { body, status } = await this.post(project, "auth/v1/token?grant_type=refresh_token", { refresh_token: session.refreshToken });
    if (status === 400 && hasErrorCode(parse(body))) throw new AuthError("refreshRejected");
    if (status !== 200) throw new AuthError("failed", `Couldn't refresh your session (HTTP ${status}).`);
    const refreshed = sessionFromWire(parse(body));
    if (refreshed.userID !== session.userID) throw new AuthError("refreshRejected");
    return refreshed;
  }

  private async post(project: config.AuthProject, path: string, body: Record<string, unknown>, bearer = project.publishableKey): Promise<{ body: string; status: number }> {
    const response = await this.transport({
      method: "POST",
      url: `${project.baseURL.replace(/\/+$/, "")}/${path}`,
      timeout: config.authRequestTimeout,
      headers: {
        "Content-Type": "application/json",
        apikey: project.publishableKey,
        Authorization: `Bearer ${bearer}`,
      },
      body: JSON.stringify(body),
    });
    return { body: response.body, status: response.status };
  }
}

function parse(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

/** The sign-in service refuses a session with a 400 that carries an `error_code`. Any other failed answer
 * (a proxy page, a refused public key, a rate limit) says nothing about the session, which is kept. */
function hasErrorCode(answer: unknown): boolean {
  return typeof (answer as { error_code?: unknown } | null | undefined)?.error_code === "string";
}

/** Where the signed-in session is kept. */
export interface SessionStore {
  /** Null when nothing is saved. Throws when the read fails: a sign-in may be saved all the same. */
  load(): TabMailSession | null;
  save(session: TabMailSession): void;
  clear(): void;
}

/** The signed-in TabMail account and its access token. */
export class AccountModel extends Observable {
  private current: TabMailSession | null;
  /** Whether the saved sign-in is still to be read: the last read failed, and nobody has signed in or out since. */
  private isUnread = false;
  /** Supabase refresh tokens are single-use: concurrent refreshes would invalidate each other, so
   * every caller awaits the one in flight, and gets what it gave its own caller. */
  private refreshing: Promise<string | null> | null = null;
  /** Called as the account changes (signed out, or another one signed in), not for a refreshed
   * token: the dictation controller ends its conversation there. */
  onAccountChange: (() => void) | undefined;

  constructor(
    private readonly client: AuthClient,
    private readonly store: SessionStore,
  ) {
    super();
    this.current = this.readSaved();
  }

  /** Reads the saved sign-in again if the last read failed (the credential store was locked, or refused), and signs
   * in with it. Called where the user next needs the account: as a dictation starts and as Settings opens. */
  readSavedAgain(): void {
    if (!this.isUnread) return;
    const saved = this.readSaved();
    if (saved) this.set(saved);
  }

  private readSaved(): TabMailSession | null {
    try {
      const saved = this.store.load();
      this.isUnread = false;
      return saved;
    } catch {
      // The store logged it.
      this.isUnread = true;
      return null;
    }
  }

  get session(): TabMailSession | null {
    return this.current;
  }

  get isSignedIn(): boolean {
    return this.current !== null;
  }

  get email(): string | null {
    return this.current?.userEmail ?? null;
  }

  /** Signs in with `session`, a session the app already checked (one the website handed back,
   * ADR-DESK-070): saves it, then makes it current. Throws the store's error, and is then
   * not signed in with it. */
  adopt(session: TabMailSession): void {
    this.store.save(session);
    this.set(session);
  }

  /** Signs out in the app, then removes the saved sign-in. Throws the store's error when it refuses:
   * the app is signed out all the same, but that sign-in may be back at the next launch (owner,
   * 2026-09-27: sign out, and say so). Either way the session then ends at the sign-in service, best
   * effort: nothing waits for it. */
  signOut(): void {
    const ended = this.current;
    try {
      this.forget();
    } finally {
      if (ended) void this.endAtService(ended);
    }
  }

  private async endAtService(session: TabMailSession): Promise<void> {
    try {
      await this.client.endSession(session);
      log.debug("AccountModel: session ended at the sign-in service");
    } catch (error) {
      log.debug(`AccountModel: session not ended at the sign-in service (${errorName(error)})`);
    }
  }

  private forget(): void {
    this.refreshing = null;
    this.set(null);
    this.store.clear();
  }

  /** A usable access token, refreshing first if it expires soon (or `forceRefresh`). Null when
   * signed out; signs out only when the sign-in service refuses the refresh token. */
  async validToken(forceRefresh = false): Promise<string | null> {
    if (this.refreshing) return this.refreshing;
    const current = this.current;
    if (!current) return null;
    if (!forceRefresh && !expiresWithin(current, config.tokenRefreshLeewaySeconds)) return current.accessToken;

    const task = this.refresh(current);
    this.refreshing = task;
    try {
      return await task;
    } finally {
      if (this.refreshing === task) this.refreshing = null;
    }
  }

  /** Refreshes `session`, and keeps the result only while `session` is still the one signed in: a
   * sign-out, or a sign-in afresh (even as the same user), while it refreshed leaves this refresh's
   * answer, token or rejection, to the session it was for. */
  private async refresh(session: TabMailSession): Promise<string | null> {
    // A round trip a dictation can wait on (a request answered 401, or a refresh still running when it
    // uploads): timed so the debug log shows where the time went.
    const started = performance.now();
    try {
      const refreshed = await this.client.refresh(session);
      log.debug(`AccountModel: token refreshed in ${elapsed(started)}`);
      if (this.current !== session) return null;
      this.store.save(refreshed);
      this.set(refreshed);
      return refreshed.accessToken;
    } catch (error) {
      log.debug(`AccountModel: token refresh failed (${errorName(error)}) after ${elapsed(started)}`);
      if (this.current !== session) return null;
      if (error instanceof AuthError && error.kind === "refreshRejected") {
        log.debug("AccountModel: refresh rejected; signing out");
        try {
          this.forget();
        } catch (clearError) {
          // Signed out all the same; the rejection is what this refresh reports.
          log.error(`AccountModel: saved sign-in not removed: ${errorName(clearError)}`);
        }
      }
      throw error;
    }
  }

  private set(session: TabMailSession | null): void {
    const previousUser = this.current?.userID ?? null;
    this.current = session;
    this.isUnread = false;
    if ((session?.userID ?? null) !== previousUser) this.onAccountChange?.();
    this.changed();
  }
}

/** Runs a backend call with a valid token of the account `userID`; one retry with a forced refresh
 * if the backend says the token is no longer valid. Throws `unauthorized` when that account is no
 * longer the one signed in, so a dictation never continues under another account. */
export async function withFreshToken<T>(account: AccountModel, userID: string | null, call: (token: string) => Promise<T>): Promise<T> {
  const token = await account.validToken();
  if (token === null || (account.session?.userID ?? null) !== userID) throw new BackendError("unauthorized");
  try {
    return await call(token);
  } catch (error) {
    if (!(error instanceof BackendError) || error.kind !== "unauthorized") throw error;
    const fresh = await account.validToken(true);
    if (fresh === null || (account.session?.userID ?? null) !== userID) throw new BackendError("unauthorized");
    return await call(fresh);
  }
}

/** Which signed-in accounts may use debug mode: the same accounts as iOS `DebugModeManager`. */
export const DebugAccess = {
  /** Every account on this domain is allowed. */
  allowedEmailDomain: "tabmail.ai",
  /** Individual accounts outside `allowedEmailDomain`. Keep short: each one bypasses the domain check. */
  allowedEmails: new Set(["tabmail.ai@gmail.com"]),

  allows(email: string | null | undefined): boolean {
    if (email === null || email === undefined) return false;
    const lower = email.toLowerCase();
    return lower.endsWith(`@${DebugAccess.allowedEmailDomain}`) || DebugAccess.allowedEmails.has(lower);
  },
};

