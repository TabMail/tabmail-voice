// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { beforeEach, describe, expect, test, vi } from "vitest";
import { AccountModel, AuthClient } from "../../../src/core/backend/account.js";
import { KeychainSessionStore, saveFailedMessage, savedSignInKeptMessage } from "../../../src/main/storage/keychainSessionStore.js";
import { Fixtures, StubTransport } from "../../support/stubs.js";

/** The system's credential store, in memory: one item, and a switch each to refuse a read, a write or a
 * delete. The real one is never touched. */
const credentials = vi.hoisted(() => ({ stored: null as string | null, refusesRead: false, refusesSave: false, refusesDelete: false }));
vi.mock("@napi-rs/keyring", () => ({
  Entry: class {
    getPassword(): string | null {
      if (credentials.refusesRead) throw new Error("locked");
      return credentials.stored;
    }
    getSecret(): number[] | null {
      if (credentials.refusesRead) throw new Error("locked");
      const stored = credentials.stored;
      if (stored === null) return null;
      return [...(stored.startsWith("binary:") ? Buffer.from(stored.slice(7), "base64") : Buffer.from(stored, "utf16le"))];
    }
    setSecret(value: Uint8Array): void {
      if (credentials.refusesSave) throw new Error("denied");
      credentials.stored = `binary:${Buffer.from(value).toString("base64")}`;
    }
    setPassword(value: string): void {
      if (credentials.refusesSave) throw new Error("denied");
      credentials.stored = value;
    }
    deletePassword(): boolean {
      if (credentials.refusesDelete) throw new Error("denied");
      const had = credentials.stored !== null;
      credentials.stored = null;
      return had;
    }
  },
}));

beforeEach(() => {
  credentials.stored = null;
  credentials.refusesRead = false;
  credentials.refusesSave = false;
  credentials.refusesDelete = false;
});

function account(stub: StubTransport): AccountModel {
  return new AccountModel(new AuthClient(stub.transport, () => ({ baseURL: "https://auth.example.com", publishableKey: "pk", siteURL: "https://site.example.com" })), new KeychainSessionStore());
}

const signedInSession = () => Fixtures.session({ access: "access-a", refresh: "refresh-a" });

describe("KeychainSessionStore", () => {
  test("a sign-in is there at the next launch, and a sign-out is not", async () => {
    const model = account(new StubTransport());
    model.adopt(signedInSession());
    expect(new KeychainSessionStore().load()?.accessToken).toBe("access-a");

    expect(() => model.signOut()).not.toThrow();
    expect(new KeychainSessionStore().load()).toBeNull();
    expect(account(new StubTransport()).isSignedIn).toBe(false);
  });

  /** A refused read says nothing about what is saved: it throws, where an empty store answers null, and leaves the
   * stored item as it was. The account then signs in with it once a read succeeds. */
  test.each(["darwin", "win32", "linux"] as const)("on %s a read the store refuses throws, and the sign-in is kept for a later one", (platform) => {
    expect(new KeychainSessionStore(platform).load()).toBeNull();
    new KeychainSessionStore(platform).save(signedInSession());
    const stored = credentials.stored;
    credentials.refusesRead = true;

    expect(() => new KeychainSessionStore(platform).load()).toThrow("locked");
    const model = new AccountModel(new AuthClient(new StubTransport().transport), new KeychainSessionStore(platform));
    model.readSavedAgain();
    expect([model.isSignedIn, credentials.stored]).toEqual([false, stored]);

    credentials.refusesRead = false;
    model.readSavedAgain();
    expect([model.session?.accessToken, credentials.stored]).toEqual(["access-a", stored]);
  });

  test("signing out with nothing stored is no failure", () => {
    expect(() => new KeychainSessionStore().clear()).not.toThrow();
  });

  /** A session the store refused would be gone at the next launch: the sign-in fails instead, saying
   * so in words, not the credential library's. */
  test("a sign-in the store refuses fails and signs nothing in", async () => {
    credentials.refusesSave = true;
    const model = account(new StubTransport());

    expect(() => model.adopt(signedInSession())).toThrow(new Error(saveFailedMessage));

    expect(model.isSignedIn).toBe(false);
    expect(new KeychainSessionStore().load()).toBeNull();
  });

  /** The app signs out all the same, and says, in the app's words (the Settings reply carries this
   * error's message), that the saved sign-in is still there, to come back at the next launch (owner,
   * 2026-09-27). */
  test("a sign-out the store refuses still signs out, and says the sign-in was kept", async () => {
    const model = account(new StubTransport());
    model.adopt(signedInSession());
    credentials.refusesDelete = true;

    expect(() => model.signOut()).toThrow(new Error(savedSignInKeptMessage));

    expect(model.isSignedIn).toBe(false);
    expect(await model.validToken()).toBeNull();
    expect(new KeychainSessionStore().load()?.accessToken).toBe("access-a");
  });
});
