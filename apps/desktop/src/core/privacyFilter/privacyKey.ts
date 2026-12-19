// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

// The TabMail account's privacy key (the add-on's privacyKey.js): 256 random bits the filter issues keyed ids with
// (module/privacyFilter/keyedId.js), the same on every device of the account, so a hidden value keeps one id everywhere.
// Kept in the system's credential store under the account id, as `{ key, created }`: the key in standard base64,
// `created` in milliseconds since the epoch. Made here, in the main process, the first time the signed-in account needs
// one. Shared over Device Sync (`privacy_key`): the oldest key wins (the earlier `created`, then the smaller SHA-256 of
// the key bytes), an adopting device keeps the winner's `created` and sends nothing back, and a device answers once with
// its own key only when its own wins, so the exchange always ends. Never logged, and never sent in anything but its own
// `privacy_key` message.

import type { AccountModel } from "../backend/account.js";
import { PrivacyFilterError } from "./module/privacyFilter/config.js";
import { KEY_BYTES } from "./module/privacyFilter/context.js";
import { sha256 } from "./module/privacyFilter/keyedId.js";

/** The Device Sync message type that carries a key. */
export const privacyKeyMessageType = "privacy_key";

/** A key as stored and sent: the bytes in standard base64, and when it was made. */
export interface PrivacyKeyRecord {
  key: string;
  created: number;
}

export interface PrivacyKeyMessage extends PrivacyKeyRecord {
  type: typeof privacyKeyMessageType;
}

/** Where each account's key is kept: the system's credential store (`KeychainPrivacyKeyStore`); tests use
 * `InMemoryPrivacyKeyStore`. `load` gives what is stored, unread (null when nothing is, or it cannot be read); `save`
 * throws when the store refuses it. */
export interface PrivacyKeyStore {
  load(accountID: string): unknown;
  save(accountID: string, record: PrivacyKeyRecord): void;
}

interface ReadRecord extends PrivacyKeyRecord {
  bytes: Uint8Array;
}

/** `text` (standard base64, padded) as the key's bytes, or null when it is not exactly `KEY_BYTES` bytes or not the one
 * spelling of them: `atob` also takes unpadded text, spare bits and whitespace, which the other apps refuse (the shared
 * Device Sync vectors). */
function keyBytes(text: unknown): Uint8Array | null {
  if (typeof text !== "string") return null;
  let binary: string;
  try {
    binary = atob(text);
  } catch {
    return null;
  }
  if (binary.length !== KEY_BYTES || btoa(binary) !== text) return null;
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

function base64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

/** A stored or received record read as `{ key, created, bytes }`, or null when its key is not 32 bytes in padded standard
 * base64 or `created` is not a whole number of milliseconds above 0. */
export function readKeyRecord(record: unknown): ReadRecord | null {
  if (record === null || typeof record !== "object") return null;
  const { key, created } = record as Record<string, unknown>;
  const bytes = keyBytes(key);
  if (bytes === null || typeof created !== "number" || !Number.isSafeInteger(created) || created <= 0) return null;
  return { key: base64(bytes), created, bytes };
}

/** Whether key record `a` wins over a different key `b`: the earlier `created`, and on equal times the smaller SHA-256 of
 * the key bytes, compared byte by byte. */
export function keyWins(a: ReadRecord, b: ReadRecord): boolean {
  if (a.created !== b.created) return a.created < b.created;
  const left = sha256(a.bytes) as Uint8Array, right = sha256(b.bytes) as Uint8Array;
  for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return left[i]! < right[i]!;
  return false;
}

/** What a received key did: adopted, answered with this device's own (which wins), the same key, or not a key. */
export type PrivacyKeyOutcome = "adopted" | "answered" | "same" | "ignored";

/** The signed-in account's privacy key, made when it has none, and its Device Sync exchange. */
export class PrivacyKeys {
  constructor(
    private readonly store: PrivacyKeyStore,
    private readonly account: Pick<AccountModel, "session">,
    private readonly now: () => number = Date.now,
    private readonly random: (length: number) => Uint8Array = (length) => crypto.getRandomValues(new Uint8Array(length)),
  ) {}

  /** `accountID`'s key, made (256 random bits, `created` now) when it has none. Throws when the store refuses it. */
  private record(accountID: string): ReadRecord {
    const stored = readKeyRecord(this.store.load(accountID));
    if (stored !== null) return stored;
    const bytes = this.random(KEY_BYTES);
    const made = { key: base64(bytes), created: this.now(), bytes };
    this.store.save(accountID, { key: made.key, created: made.created });
    return made;
  }

  /** The signed-in account's key bytes. Throws `noKey` when signed out or the key cannot be kept: a request is not sent
   * without one. */
  key(): Uint8Array {
    const accountID = this.account.session?.userID;
    if (accountID === undefined) throw new PrivacyFilterError("noKey");
    try {
      return this.record(accountID).bytes;
    } catch {
      throw new PrivacyFilterError("noKey");
    }
  }

  /** The `privacy_key` message for `accountID`'s key, made when it has none. Throws when the store refuses it. */
  message(accountID: string): PrivacyKeyMessage {
    const own = this.record(accountID);
    return { type: privacyKeyMessageType, key: own.key, created: own.created };
  }

  /** A received `privacy_key` for `accountID`. Adopts it (keeping its `created`) when the account has no key or the
   * received key wins; answers with this device's own message when its own key wins, the one answer; nothing for an
   * equal key or a message that does not read as a key. Throws when the store refuses an adopted key. */
  receive(accountID: string, message: unknown): { outcome: PrivacyKeyOutcome; answer: PrivacyKeyMessage | null } {
    const received = readKeyRecord(message);
    if (received === null) return { outcome: "ignored", answer: null };
    const own = readKeyRecord(this.store.load(accountID));
    if (own !== null && own.key === received.key) return { outcome: "same", answer: null };
    if (own !== null && keyWins(own, received)) {
      return { outcome: "answered", answer: { type: privacyKeyMessageType, key: own.key, created: own.created } };
    }
    this.store.save(accountID, { key: received.key, created: received.created });
    return { outcome: "adopted", answer: null };
  }
}
