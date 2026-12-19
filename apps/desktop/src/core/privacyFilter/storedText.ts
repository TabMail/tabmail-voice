// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

// storedText.ts - reading stored AI text back (the Thunderbird add-on's agent/modules/storedText.js). Stored AI text
// (memory rows) is kept encoded, each hidden value as its keyed id, with its own entries (`values`) beside it. A screen
// decodes it here, from those entries; a tool writes it into its result through the round's recorder (`storedPiece`),
// so its own ids are carried and a bare value is hidden again. `values` hold real values: never logged.

import { keyedId } from "./module/privacyFilter/keyedId.js";
import { readValues } from "./module/privacyFilter/encoded.js";
import { bundledEngine, PrivacyFilterError, type PrivacyToolLoop, type PrivacyToolRound } from "./loop.js";
import type { PrivacyKeys } from "./privacyKey.js";

/** One entry of stored AI text: the value a keyed id `[KIND_id]` in it stands for. */
export interface PrivacyValue {
  kind: string;
  id: string;
  value: string;
}

/** Stored AI text and the entries of the ids in it. */
export interface StoredText {
  text: string;
  values: PrivacyValue[];
}

/** `raw` (entries read back from storage or the memory helper) as entries: a malformed field or entry reads as none. */
export function storedValues(raw: unknown): PrivacyValue[] {
  return readValues(raw) as PrivacyValue[];
}

/** A stored text, with its `values`, as a tool writes it into its result: through the round's privacy recorder, which
 * returns the handle to write in its place, so its own ids are carried. A text with no entries is fresh text, written
 * as it is. */
export function storedPiece(recorder: PrivacyToolRound, text: string, values: readonly PrivacyValue[]): string {
  if (text === "" || storedValues(values).length === 0) return text;
  return recorder.encoded(text, values);
}

/** A tool's argument `name` as it stores it (TB `storedArgument`): on a flagged call (`forwarded`, the call's model-form
 * arguments, given), the model's own form, its ids in place, with the chain context's entries for them
 * (`privacy.values`); on an unflagged call, `restored` (the call as written: nothing in it was hidden), with no entries.
 * A flagged call without the model form, or without its chain, fails closed. */
export function storedArgument(
  forwarded: Record<string, unknown> | undefined,
  privacy: Pick<PrivacyToolLoop, "values"> | undefined,
  name: string,
  restored: string,
): StoredText {
  if (forwarded === undefined) return { text: restored, values: [] };
  const text = forwarded[name];
  if (typeof text !== "string") throw new PrivacyFilterError("noModelForm");
  if (privacy === undefined) throw new PrivacyFilterError("noRecorder");
  return { text, values: privacy.values([text]) };
}

/** A stored text as a screen shows it: each id with an entry in `values` written as its value; any other id stays an id
 * (visible, never its value). */
export function decodedText(text: string, values: readonly PrivacyValue[]): string {
  if (storedValues(values).length === 0) return text;
  return bundledEngine().decode(text, values) as string;
}

/** The keyed ids a user's search `query` may stand under in stored AI text: the whole query's and each word's, under
 * every kind, so a search of a value also finds the rows that hold it as an id (the memory helper ORs them into its
 * keyword search). `keys` gives the account key; signed out (`noKey`) there are none, and the search runs on its words
 * alone. */
export function searchIds(keys: Pick<PrivacyKeys, "key">, query: string): string[] {
  let key: Uint8Array;
  try {
    key = keys.key();
  } catch (error) {
    if (error instanceof PrivacyFilterError && error.code === "noKey") return [];
    throw error;
  }
  const engine = bundledEngine();
  const whole = query.trim();
  const values = new Set([whole, ...whole.split(/\s+/)].filter((value) => value !== ""));
  const config = engine.config as { kinds: string[]; id: unknown };
  return [...new Set([...values].flatMap((value) => config.kinds.map((kind) => keyedId(key, kind, value, config.id) as string)))];
}

/** The ids standing in a model's search `query` as written (its model form), lower case, each once: a search ORs them
 * into its words (the memory helper's `ids`), as it does a user's `searchIds`, so it finds the stored texts that hold a
 * value as its id and the ones that hold it plain. */
export function modelFormIds(query: string): string[] {
  return [...new Set((bundledEngine().patterns.tokens(query) as { id: string }[]).map(({ id }) => id))];
}
