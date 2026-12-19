// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { configureLog, observeContent } from "../../../src/core/log.js";
import { PrivacyFilterError } from "../../../src/core/privacyFilter/loop.js";
import { sha256 } from "../../../src/core/privacyFilter/module/privacyFilter/keyedId.js";
import { keyWins, PrivacyKeys, readKeyRecord } from "../../../src/core/privacyFilter/privacyKey.js";
import { FakeRelay, VoiceDevice } from "../../support/fakeDeviceSync.js";
import { Fixtures, InMemoryPrivacyKeyStore, signedIn } from "../../support/stubs.js";

const bytes = (fill: number) => new Uint8Array(32).fill(fill);
const b64 = (data: Uint8Array) => btoa(String.fromCharCode(...data));
const record = (fill: number, created: number) => ({ key: b64(bytes(fill)), created });

/** Two key records with the same time, the first with the smaller SHA-256. */
function tied(created: number): [{ key: string; created: number }, { key: string; created: number }] {
  const [a, b] = [bytes(1), bytes(2)];
  const [ha, hb] = [sha256(a) as Uint8Array, sha256(b) as Uint8Array];
  const i = ha.findIndex((value, k) => value !== hb[k]);
  return ha[i]! < hb[i]! ? [{ key: b64(a), created }, { key: b64(b), created }] : [{ key: b64(b), created }, { key: b64(a), created }];
}

function keys(store = new InMemoryPrivacyKeyStore(), session = Fixtures.session(), fill = 7, now = 1_000) {
  const account = signedIn(undefined, session);
  return { store, account, keys: new PrivacyKeys(store, account, () => now, (length) => new Uint8Array(length).fill(fill)) };
}

describe("the account's privacy key", () => {
  test("reads a record only with a 32-byte key in padded standard base64 and a whole created above 0", () => {
    expect(readKeyRecord(record(3, 5))).toMatchObject({ key: b64(bytes(3)), created: 5 });
    // atob also takes these spellings of the same 32 bytes: unpadded, non-zero spare bits, embedded whitespace.
    const key = b64(bytes(1));
    const spareBits = key.replace(/E=$/, "F=");
    const spaced = `${key.slice(0, 20)} ${key.slice(20)}`;
    expect(atob(spareBits)).toBe(atob(key));
    expect(atob(spaced)).toBe(atob(key));
    for (const refused of [{ key: key.replace(/=+$/, ""), created: 5 }, { key: spareBits, created: 5 }, { key: spaced, created: 5 }, { key, created: 0 }]) {
      expect(readKeyRecord(refused), JSON.stringify(refused)).toBeNull();
    }
    expect(readKeyRecord({ key: b64(new Uint8Array(31)), created: 5 })).toBeNull();
    expect(readKeyRecord({ key: "not base64!", created: 5 })).toBeNull();
    expect(readKeyRecord({ key: b64(bytes(3)), created: -1 })).toBeNull();
    expect(readKeyRecord({ key: b64(bytes(3)), created: 1.5 })).toBeNull();
    expect(readKeyRecord({ key: b64(bytes(3)), created: "5" })).toBeNull();
    expect(readKeyRecord(null)).toBeNull();
    expect(readKeyRecord("key")).toBeNull();
  });

  test("lets the earlier key win, and on equal times the smaller SHA-256 of the key", () => {
    const older = readKeyRecord(record(9, 1))!, newer = readKeyRecord(record(1, 2))!;
    expect(keyWins(older, newer)).toBe(true);
    expect(keyWins(newer, older)).toBe(false);
    const [small, large] = tied(3).map((r) => readKeyRecord(r)!);
    expect(keyWins(small!, large!)).toBe(true);
    expect(keyWins(large!, small!)).toBe(false);
  });

  test("is made once for the signed-in account, under its id, and read the same after", () => {
    const { store, keys: k } = keys();
    expect(k.key()).toEqual(bytes(7));
    expect(store.records.get(Fixtures.userID)).toEqual({ key: b64(bytes(7)), created: 1_000 });
    const again = new PrivacyKeys(store, signedIn(undefined, Fixtures.session()), () => 2_000, () => bytes(8));
    expect(again.key()).toEqual(bytes(7));
    expect(store.records.size).toBe(1);
  });

  test("gives no key while signed out, or when the store refuses it: nothing is sent", () => {
    const { store, keys: k } = keys(undefined, null as never);
    expect(() => k.key()).toThrow(PrivacyFilterError);
    expect(() => k.key()).toThrow(expect.objectContaining({ code: "noKey" }));
    expect(store.records.size).toBe(0);
    const refusing = new InMemoryPrivacyKeyStore();
    refusing.save = () => {
      throw new Error("refused");
    };
    expect(() => keys(refusing).keys.key()).toThrow(expect.objectContaining({ code: "noKey" }));
  });

  test("replaces a stored record that does not read as a key", () => {
    const store = new InMemoryPrivacyKeyStore();
    store.records.set(Fixtures.userID, { key: "short", created: 1 });
    expect(keys(store).keys.key()).toEqual(bytes(7));
  });

  test("adopts a key on an empty account with the sender's time, and answers nothing", () => {
    const { store, keys: k } = keys();
    expect(k.receive(Fixtures.userID, { type: "privacy_key", ...record(4, 50) })).toEqual({ outcome: "adopted", answer: null });
    expect(store.records.get(Fixtures.userID)).toEqual(record(4, 50));
  });

  test("answers once with its own key when its own wins, adopts a winning key, and does nothing for its own key", () => {
    const { store, keys: k } = keys();
    store.records.set(Fixtures.userID, record(5, 100));
    expect(k.receive(Fixtures.userID, record(6, 200))).toEqual({ outcome: "answered", answer: { type: "privacy_key", ...record(5, 100) } });
    expect(store.records.get(Fixtures.userID)).toEqual(record(5, 100));
    expect(k.receive(Fixtures.userID, record(5, 100))).toEqual({ outcome: "same", answer: null });
    expect(k.receive(Fixtures.userID, record(6, 50))).toEqual({ outcome: "adopted", answer: null });
    expect(store.records.get(Fixtures.userID)).toEqual(record(6, 50));
  });

  test("breaks a tie of equal times by the smaller SHA-256, from either side", () => {
    const [small, large] = tied(10);
    const own = keys();
    own.store.records.set(Fixtures.userID, small);
    expect(own.keys.receive(Fixtures.userID, large).outcome).toBe("answered");
    const other = keys();
    other.store.records.set(Fixtures.userID, large);
    expect(other.keys.receive(Fixtures.userID, small).outcome).toBe("adopted");
    expect(other.store.records.get(Fixtures.userID)).toEqual(small);
  });

  test("ignores a message that does not read as a key, and stores nothing", () => {
    const { store, keys: k } = keys();
    for (const message of [{ type: "privacy_key" }, { key: b64(new Uint8Array(8)), created: 1 }, { key: b64(bytes(1)), created: -5 }, { key: b64(bytes(1)), created: 0 }]) {
      expect(k.receive(Fixtures.userID, message)).toEqual({ outcome: "ignored", answer: null });
    }
    expect(store.records.size).toBe(0);
  });
});

describe("the exchange between devices", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.now());
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function joined(relay: FakeRelay, name: string, stored?: { key: string; created: number }, userID = Fixtures.userID): Promise<VoiceDevice> {
    const device = new VoiceDevice(relay, undefined, name, userID);
    if (stored !== undefined) device.keys.records.set(userID, stored);
    device.sync.update();
    await relay.settle();
    return device;
  }

  test("converges two devices on the older key: each sends its key on connect, the older answers once, the adopter sends nothing", async () => {
    const relay = new FakeRelay();
    const older = await joined(relay, "older", record(1, 100));
    const newer = await joined(relay, "newer", record(2, 200));
    await relay.settle();
    expect(newer.keys.records.get(Fixtures.userID)).toEqual(record(1, 100));
    expect(older.keys.records.get(Fixtures.userID)).toEqual(record(1, 100));
    expect(relay.messages("older", "privacy_key")).toEqual([{ type: "privacy_key", ...record(1, 100) }, { type: "privacy_key", ...record(1, 100) }]);
    expect(relay.messages("newer", "privacy_key")).toEqual([{ type: "privacy_key", ...record(2, 200) }]);
  });

  test("converges three devices on the oldest key, whatever order they connect in", async () => {
    for (const order of [[0, 1, 2], [2, 1, 0], [1, 2, 0]]) {
      const relay = new FakeRelay();
      const records = [record(1, 100), record(2, 200), record(3, 300)];
      const devices: VoiceDevice[] = [];
      for (const i of order) devices.push(await joined(relay, `d${i}`, records[i]));
      await relay.settle();
      for (const device of devices) expect(device.keys.records.get(Fixtures.userID), order.join()).toEqual(record(1, 100));
    }
  });

  test("gives a device with no key the account's key: it sends the key it made, then adopts the older one", async () => {
    const relay = new FakeRelay();
    const holder = await joined(relay, "holder", record(1, 100));
    const fresh = await joined(relay, "fresh");
    await relay.settle();
    expect(fresh.keys.records.get(Fixtures.userID)).toEqual(record(1, 100));
    expect(fresh.privacyKeys.key()).toEqual(bytes(1));
    expect(relay.messages("fresh", "privacy_key")).toHaveLength(1);
    expect(holder.keys.records.get(Fixtures.userID)).toEqual(record(1, 100));
  });

  test("never sends another account's key, and stores a received key under the signed-in account only", async () => {
    const relay = new FakeRelay();
    const peer = relay.peer("peer");
    const voice = await joined(relay, "voice", record(5, 500));
    expect(relay.messages("voice", "privacy_key")).toEqual([{ type: "privacy_key", ...record(5, 500) }]);
    voice.account.adopt(Fixtures.session({ access: "access-user-2", refresh: "refresh-user-2", userID: "user-2" }));
    await vi.waitFor(() => expect(voice.account.session?.userID).toBe("user-2"));
    await relay.settle();
    // Once more, with the new account's own key (made on its first read), never the first account's.
    const sent = relay.messages("voice", "privacy_key");
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual({ type: "privacy_key", ...(voice.keys.records.get("user-2") as object) });
    expect(sent[1]?.key).not.toBe(record(5, 500).key);
    relay.send(peer, JSON.stringify({ type: "privacy_key", ...record(1, 1) }));
    await relay.settle();
    expect(voice.keys.records.get("user-2")).toEqual(record(1, 1));
    expect(voice.keys.records.get(Fixtures.userID)).toEqual(record(5, 500));
  });

  /** Every connection sends the key again, so a device that joined while this one was away (asleep, offline) still
   * converges on one key with it. */
  test("sends the key again on every reconnect and on a wake", async () => {
    const relay = new FakeRelay();
    const voice = await joined(relay, "voice", record(5, 500));
    expect(relay.messages("voice", "privacy_key")).toHaveLength(1);
    relay.close("voice", 1006);
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
      expect(relay.isConnected("voice")).toBe(true);
    });
    await relay.settle();
    expect(relay.messages("voice", "privacy_key")).toEqual([{ type: "privacy_key", ...record(5, 500) }, { type: "privacy_key", ...record(5, 500) }]);
    relay.close("voice", 1006);
    voice.sync.wake();
    await vi.advanceTimersByTimeAsync(0);
    await relay.settle();
    expect(relay.isConnected("voice")).toBe(true);
    expect(relay.messages("voice", "privacy_key")).toHaveLength(3);
  });

  test("logs no key: neither in the debug log nor in the content log", async () => {
    const lines: string[] = [];
    configureLog({ isDebugBuild: true, sinks: { file: (_level, text) => lines.push(text), error: (text) => lines.push(text) } });
    const content: string[] = [];
    const stop = observeContent((label, text) => content.push(`${label} ${text}`));
    try {
      const relay = new FakeRelay();
      await joined(relay, "older", record(1, 100));
      await joined(relay, "newer", record(2, 200));
      await relay.settle();
    } finally {
      stop();
      configureLog({ isDebugBuild: false, sinks: { error: () => {} } });
    }
    for (const fill of [1, 2]) {
      expect(lines.join("\n")).not.toContain(b64(bytes(fill)));
      expect(content.join("\n")).not.toContain(b64(bytes(fill)));
    }
    expect(lines.some((line) => line.includes("privacy key received (adopted)"))).toBe(true);
  });
});
