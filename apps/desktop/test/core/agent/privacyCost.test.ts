// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { keyedEngine } from "../../support/stubs.js";
import { afterAll, describe, expect, test } from "vitest";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { DesktopAgent } from "../../../src/core/agent/requests.js";
import { filteredDictation, filteredFitting, scanText } from "../../../src/core/dictation/cleanupPrivacy.js";
import { PrivacyFilterError, PrivacyLoopScope, PrivacySessionContext, PrivacyToolLoop } from "../../../src/core/privacyFilter/loop.js";
import { PrivacyExchange, TEXT_READER } from "../../../src/core/privacyFilter/module/privacyFilter/exchange.js";
import { screen } from "../../support/screens.js";

// The privacy filter's cost on the main process, where `src/core` runs: the largest screen reads the helper returns
// (its `SCREEN_BYTES`, 1 MiB) through the agent's message and through a tool round, hostile and link-dense. An opt-in
// measurement, outside the default run so a slow shared machine never fails the suite: run it with
// `VOICE_PRIVACY_COST=1 npx vitest run test/core/agent/privacyCost.test.ts`. A run with the switch on that measures
// no row fails.
const measuring = process.env.VOICE_PRIVACY_COST === "1";
/** The hostile-input time budget the shared module's tests hold the filter to. */
const BUDGET_MS = 5000;
/** A test runs up to three budgeted steps; the budget is held per step, not by the runner's default timeout. */
const TEST_TIMEOUT_MS = 4 * BUDGET_MS;
// Heap is reported, not gated: the filter runs synchronously, so no peak can be sampled beside it, and V8's heap at its
// end holds garbage not yet collected. iOS holds the shared module to its heap-in-use budget (64 MiB), as the add-on's
// tests leave it to iOS.
setFlagsFromString("--expose_gc");
const collect = runInNewContext("gc") as () => void;
/** The screen helper's `SCREEN_BYTES`. */
const SCREEN_BYTES = 1024 * 1024;

/** `piece` repeated, numbered so no two repeats are the same value, up to `SCREEN_BYTES` of UTF-8. */
function screenOf(piece: (index: number) => string): string {
  let text = "## Example\n» ";
  for (let index = 0; Buffer.byteLength(text) < SCREEN_BYTES - 200; index += 1) text += piece(index);
  return text;
}

const screens: [string, string][] = [
  ["hostile codes", screenOf((index) => `Your code is ${String(100000 + (index % 900000))}. `)],
  ["link-dense", screenOf((index) => `https://example.com/reset?token=Ab${index}Cd${index}Ef `)],
  ["passwords", screenOf((index) => `Password: Xq${index}vR${index}tLm `)],
  ["ordinary text with a few values", screenOf((index) => (index % 2000 === 0 ? `Your code is ${String(100000 + index)}. ` : `The meeting moved to the afternoon, room ${index % 40}. `))],
];

let measured = 0;

describe.runIf(measuring)("the privacy filter's cost on a full screen read", () => {
  afterAll(() => {
    expect(measured).toBeGreaterThan(0);
  });

  /** Runs `body`, which may end at the context's bound (the refusal the design accepts), inside the time budget.
   * Returns whether it was sent (not refused). */
  function withinBudget(name: string, body: () => void): boolean {
    collect();
    const heapBefore = process.memoryUsage().heapUsed;
    const started = performance.now();
    let outcome = "sent";
    try {
      body();
    } catch (error) {
      if (!(error instanceof PrivacyFilterError) || error.code !== "contextBound") throw error;
      outcome = "refused at the bound";
    }
    const elapsed = performance.now() - started;
    const mebibytes = (bytes: number) => Math.round(bytes / 1024 / 1024);
    const atEnd = process.memoryUsage().heapUsed - heapBefore;
    collect();
    const kept = process.memoryUsage().heapUsed - heapBefore;
    process.stdout.write(`${name}: ${outcome} in ${Math.round(elapsed)} ms; heap +${mebibytes(atEnd)} MiB at its end, +${mebibytes(kept)} MiB kept\n`);
    measured += 1;
    expect(elapsed).toBeLessThan(BUDGET_MS);
    return outcome === "sent";
  }

  test.each(screens)("%s through the agent's message", (name, rendered) => {
    const message = DesktopAgent.message("Read it", screen({ appName: "Example Notes", renderedText: rendered }), false, "", "", { knowledgeBase: "", writingStyle: "" }, []);
    const loop = new PrivacyToolLoop(PrivacyLoopScope.session(new PrivacySessionContext(keyedEngine())));
    withinBudget(`${name}, message`, () => loop.prepare(message, [], ["screen_text"]));
  }, TEST_TIMEOUT_MS);

  test.each(screens)("%s as a screen_read output through the round's central step", (name, rendered) => {
    const loop = new PrivacyToolLoop(PrivacyLoopScope.session(new PrivacySessionContext(keyedEngine())));
    loop.prepare({ role: "system", content: "system_prompt_example", vars: { user_request: "Read it" } });
    withinBudget(`${name}, round`, () => loop.round([rendered], loop.recorder(), [0]));
  }, TEST_TIMEOUT_MS);

  // A request as the agent runs it: the message with the screen, then a round whose screen_read reads the screen again,
  // then the message sent once more for the next turn (the chain's check of every text it sent). Each step is one
  // synchronous block on the main process, so each is held to the budget on its own.
  test.each(screens)("%s through a whole tool round: message, screen_read round, resend", (name, rendered) => {
    const message = DesktopAgent.message("Read it", screen({ appName: "Example Notes", renderedText: rendered }), false, "", "", { knowledgeBase: "", writingStyle: "" }, []);
    const loop = new PrivacyToolLoop(PrivacyLoopScope.session(new PrivacySessionContext(keyedEngine())));
    if (!withinBudget(`${name}, sequence message`, () => loop.prepare(message, [], ["screen_text"]))) return;
    if (!withinBudget(`${name}, sequence round`, () => loop.round([rendered], loop.recorder(), [0]))) return;
    withinBudget(`${name}, sequence resend`, () => loop.prepare(message, [], ["screen_text"]));
  }, TEST_TIMEOUT_MS);

  // A dictation's upload as `prepareUpload` builds it: the cleanup's fields and vocabulary, with the shown read and
  // the whole window as scan-only texts (past the bound, the dictation without the screen, `filteredFitting`), with and without a
  // selection; then its long dictation's polish, a fresh context over the reads the upload kept.
  test.each(screens)("%s through a dictation's upload and polish", (name, rendered) => {
    for (const [label, focused, selectedText] of [["upload", "» Reply: ‸", ""], ["upload with a selection", "» Reply ‸hi‸ there", "hi"]] as const) {
      const shown = screen({ appName: "Example Notes", windowTitle: "Notes", renderedText: `${rendered}\n${focused}`, selectedText });
      const reads = [scanText(shown), scanText(screen({ appName: "Example Notes", windowTitle: "Notes", renderedText: rendered }))];
      const inputs = { cleanup: { context: shown, dictionary: ["Xyvora"] }, vocabulary: ["Xyvora", "Brevalle"] };
      let scanOnly: readonly string[] = [];
      if (!withinBudget(`${name}, dictation ${label}`, () => {
        scanOnly = filteredFitting(inputs, keyedEngine(), reads, { cleanup: { context: null, dictionary: ["Xyvora"] }, vocabulary: ["Xyvora"] }).scanOnly;
      })) continue;
      withinBudget(`${name}, dictation polish after the ${label}`, () => filteredDictation(inputs, new PrivacyExchange(TEXT_READER, keyedEngine(), [...scanOnly]), "Part zero. Part one."));
    }
  }, 2 * TEST_TIMEOUT_MS);
});
