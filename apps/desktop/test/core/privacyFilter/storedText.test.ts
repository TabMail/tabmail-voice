// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { describe, expect, test } from "vitest";
import { bundledEngine, PrivacyFilterError } from "../../../src/core/privacyFilter/loop.js";
import { keyedId } from "../../../src/core/privacyFilter/module/privacyFilter/keyedId.js";
import { decodedText, searchIds, storedArgument, storedPiece, storedValues } from "../../../src/core/privacyFilter/storedText.js";
import { testPrivacyKey, testRecorder } from "../../support/stubs.js";

const config = bundledEngine().config as { kinds: string[]; id: unknown };
const idOf = (kind: string, value: string) => keyedId(testPrivacyKey, kind, value, config.id) as string;
const signedIn = { key: () => testPrivacyKey };

/** Stored AI text read back: decoded for a screen from its own entries, recorded for a tool with them, and the ids a
 * user's search of a value stands under. */
describe("stored text", () => {
  test("a search's ids are the whole query's and each word's, under every kind, each once", () => {
    const ids = searchIds(signedIn, "  482193 ");
    expect(ids).toEqual(config.kinds.map((kind) => idOf(kind, "482193")));
    const two = searchIds(signedIn, "code 482193");
    expect(new Set(two)).toEqual(new Set(["code 482193", "code", "482193"].flatMap((value) => config.kinds.map((kind) => idOf(kind, value)))));
    expect(two).toHaveLength(new Set(two).size);
    expect(ids.every((id) => /^[0-9a-z]{10}$/.test(id))).toBe(true);
  });

  test("signed out, a search has no ids; any other key failure is not hidden", () => {
    expect(searchIds({ key: () => { throw new PrivacyFilterError("noKey"); } }, "482193")).toEqual([]);
    expect(() => searchIds({ key: () => { throw new Error("keyring"); } }, "482193")).toThrow("keyring");
  });

  test("decodes the ids its own entries name, and leaves any other id as it is", () => {
    const values = [{ kind: "CODE", id: "a1b2c3d4e5", value: "482193" }];
    expect(decodedText("Code [CODE_a1b2c3d4e5], not [CODE_zzzzzzzzzz].", values)).toBe("Code 482193, not [CODE_zzzzzzzzzz].");
    expect(decodedText("Code [CODE_a1b2c3d4e5].", [])).toBe("Code [CODE_a1b2c3d4e5].");
  });

  test("a text with entries is recorded for the round; one with none is written as it is", () => {
    const recorder = testRecorder();
    const values = [{ kind: "CODE", id: "a1b2c3d4e5", value: "482193" }];
    expect(storedPiece(recorder, "Code [CODE_a1b2c3d4e5].", [])).toBe("Code [CODE_a1b2c3d4e5].");
    expect(recorder.registrationCount).toBe(0);
    expect(storedPiece(recorder, "Code [CODE_a1b2c3d4e5].", values)).not.toContain("CODE_");
    expect(recorder.registrationCount).toBe(1);
  });

  test("a tool's argument is stored in the model's form with the chain's entries; an unrestored call as written", () => {
    const values = [{ kind: "CODE", id: "a1b2c3d4e5", value: "482193" }];
    const asked: string[][] = [];
    const privacy = { values: (texts: readonly string[]) => (asked.push([...texts]), values) };
    expect(storedArgument({ statement: "Code [CODE_a1b2c3d4e5]" }, privacy, "statement", "Code 482193")).toEqual({ text: "Code [CODE_a1b2c3d4e5]", values });
    expect(asked).toEqual([["Code [CODE_a1b2c3d4e5]"]]);
    expect(storedArgument(undefined, privacy, "statement", "Code 482193")).toEqual({ text: "Code 482193", values: [] });
    expect(() => storedArgument({ other: "x" }, privacy, "statement", "Code 482193")).toThrow("noModelForm");
    expect(() => storedArgument({ statement: 1 }, privacy, "statement", "Code 482193")).toThrow("noModelForm");
    expect(() => storedArgument({ statement: "Code [CODE_a1b2c3d4e5]" }, undefined, "statement", "Code 482193")).toThrow("noRecorder");
  });

  test("reads malformed entries as none", () => {
    expect(storedValues("x")).toEqual([]);
    expect(storedValues([{ kind: "CODE", id: "A1B2C3D4E5", value: "1" }])).toEqual([{ kind: "CODE", id: "a1b2c3d4e5", value: "1" }]);
    expect(storedValues([{ kind: "CODE", id: "a1b2c3d4e5", value: "1" }, { kind: "CODE", id: "a1b2c3d4e5", value: "2" }])).toEqual([]);
  });
});
