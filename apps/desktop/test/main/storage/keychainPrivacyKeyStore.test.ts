// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as config from "../../../src/core/config.js";
import { log } from "../../../src/core/log.js";
import { PrivacyKeys } from "../../../src/core/privacyFilter/privacyKey.js";
import { KeychainPrivacyKeyStore, KeychainSessionStore } from "../../../src/main/storage/keychainSessionStore.js";
import { Fixtures } from "../../support/stubs.js";

/** The system's credential store, in memory: one item per service and account, as the real one keeps them, and
 * a switch to refuse a write. The real one is never touched. */
const credentials = vi.hoisted(() => ({ items: new Map<string, string>(), refusesSave: false }));
vi.mock("@napi-rs/keyring", () => ({
  Entry: class {
    private readonly name: string;
    constructor(service: string, account: string) {
      this.name = `${service}\u0000${account}`;
    }
    getPassword(): string | null {
      return credentials.items.get(this.name) ?? null;
    }
    setPassword(value: string): void {
      if (credentials.refusesSave) throw new Error("denied");
      credentials.items.set(this.name, value);
    }
    deletePassword(): boolean {
      return credentials.items.delete(this.name);
    }
  },
}));

const record = { key: Buffer.alloc(32, 7).toString("base64"), created: 1_700_000_000_000 };

beforeEach(() => {
  credentials.items.clear();
  credentials.refusesSave = false;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("KeychainPrivacyKeyStore", () => {
  test("keeps each account's key in its own item of the privacy key service, beside the sign-in", () => {
    const session = Fixtures.session({ access: "access-a", refresh: "refresh-a" });
    new KeychainSessionStore("darwin").save(session);
    new KeychainPrivacyKeyStore().save("account-a", record);

    expect([...credentials.items.keys()].filter((name) => name.startsWith(`${config.privacyKeyKeychainService}\u0000`)))
      .toEqual([`${config.privacyKeyKeychainService}\u0000account-a`]);
    expect(config.privacyKeyKeychainService).not.toBe(config.keychainService);
    // The sign-in is untouched, and the key reads back as it was saved, under its account only.
    expect(new KeychainSessionStore("darwin").load()?.accessToken).toBe("access-a");
    expect(new KeychainPrivacyKeyStore().load("account-a")).toEqual(record);
    expect(new KeychainPrivacyKeyStore().load("account-b")).toBeNull();
  });

  test("the same key comes back at every read, across stores", () => {
    const account = { session: Fixtures.session({ access: "access-a", refresh: "refresh-a" }) };
    const first = new PrivacyKeys(new KeychainPrivacyKeyStore(), account).key();
    const again = new PrivacyKeys(new KeychainPrivacyKeyStore(), account).key();
    expect(first).toHaveLength(32);
    expect(again).toEqual(first);
  });

  test("an unreadable item reads as no key, logged without its text", () => {
    const logged = vi.spyOn(log, "error").mockImplementation(() => {});
    credentials.items.set(`${config.privacyKeyKeychainService}\u0000account-a`, "{not json");
    expect(new KeychainPrivacyKeyStore().load("account-a")).toBeNull();
    expect(logged).toHaveBeenCalledTimes(1);
    expect(String(logged.mock.calls[0]?.[0])).not.toContain("not json");
  });

  test("a refused save throws and leaves nothing stored", () => {
    vi.spyOn(log, "error").mockImplementation(() => {});
    credentials.refusesSave = true;
    expect(() => new KeychainPrivacyKeyStore().save("account-a", record)).toThrow();
    expect(credentials.items.size).toBe(0);
  });
});
