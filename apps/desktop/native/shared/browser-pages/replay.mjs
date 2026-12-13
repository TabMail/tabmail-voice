// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

// The browser pages as recorded in a test machine (`run.mjs --record`, `record.mjs`), read again by
// the helpers over each recording and judged as the live pages are (`checks.mjs`). The Linux unit
// tests run it over the real helper mains (`../../linux/tests/browser-replay.mjs`); the tests here
// give stand-ins.
import { setTimeout as delay } from "node:timers/promises";
import { checkAnchors, checkField, checkIdentity, checkScreen, verdict } from "./checks.mjs";
import { cases, lines } from "./document.mjs";
import { fieldMaxLength, pages, RequestTimeoutError, timing } from "./driver.mjs";
import { recordingName } from "./record.mjs";

const policy = { excludedAppIDs: [], excludedHosts: [] };
/** The replay's own failure: a helper that cannot start, ends, or does not answer as it must. */
class ReplayError extends Error {}

/** The recordings to replay, from `files` (`[name, text]`): exactly one of every case of every page
 * (`document.mjs`) in each of `browsers`, each under its own name and recorded for the case as it is
 * now, with the page's scale. Gives them in that order; throws, naming every file wrong or missing,
 * before anything is replayed: a recording missing would otherwise leave its reads unjudged. */
export function checkCorpus(files, browsers) {
  const wrong = [];
  const recordings = new Map();
  for (const [name, text] of files) {
    let recording = null;
    try { recording = JSON.parse(text); } catch { /* judged below */ }
    if (typeof recording?.browser !== "string" || typeof recording?.page !== "string" || typeof recording?.case?.name !== "string" || !Array.isArray(recording?.nodes)) {
      wrong.push(`${name} is not a recording`);
      continue;
    }
    if (recordingName(recording) !== name) wrong.push(`${name} holds ${recordingName(recording)}`);
    else recordings.set(name, recording);
  }
  const wanted = browsers.flatMap((browser) => pages.flatMap((page) => cases(page).map((testCase) => ({ name: recordingName({ browser, page, case: testCase }), testCase }))));
  for (const { name, testCase } of wanted) {
    const recording = recordings.get(name);
    if (!recording) wrong.push(`${name} is missing`);
    else if (JSON.stringify(recording.case) !== JSON.stringify(testCase)) wrong.push(`${name} was recorded for another version of its case`);
    else if (typeof recording.report?.scale !== "number") wrong.push(`${name} has no page scale`);
  }
  for (const name of recordings.keys()) if (!wanted.some((each) => each.name === name)) wrong.push(`${name} is not a case to replay`);
  if (wrong.length) throw new Error(`the recordings are not the cases: ${wrong.join("; ")}`);
  return wanted.map(({ name }) => recordings.get(name));
}

/** Replays each recording with helpers of its own: `startHelpers(recording)` gives `main`, `reader`
 * and `fieldReader` (each with `request`), `stop()`, and `ended`, which rejects if a helper cannot
 * start or ends. Each is asked as the driver asks it, once the main helper names the app in front
 * (its start reads the recorded window first). A reply refusing a read is that read failing, judged
 * as the live run judges it; a helper that cannot start, ends or does not answer in time is the
 * replay's own failure, written as an ERROR, never judged (so never taken as a recorded issue).
 * Each page's carets are judged against each other, by browser, page and size, as on Wayland.
 * Writes one line a read; resolves with the run's exit status: 1 for any error, or any read that
 * fails (or is recorded as failing and passes). */
export async function replayAll({ recordings, startHelpers, write, times = timing, wait = delay }) {
  const results = [];
  let errors = 0;
  function judge(key, wrong) {
    const outcome = verdict("linux", key, wrong);
    results.push(outcome);
    write(`${outcome.toUpperCase()} ${key}${wrong.length ? `: ${wrong.join("; ")}` : ""}\n`);
  }

  async function replay(recording) {
    const helpers = startHelpers(recording);
    const ended = helpers.ended.then(() => { throw new ReplayError("a helper ended"); }, (error) => { throw new ReplayError(error?.message ?? String(error)); });
    ended.catch(() => undefined);
    try {
      const ask = async (helper, method, params) => {
        try { return await Promise.race([helper.request(method, params), ended]); }
        catch (error) {
          if (error instanceof RequestTimeoutError || error instanceof ReplayError) throw error;
          return null;
        }
      };
      let front = null;
      for (let tries = 0; tries < times.front && typeof front?.pid !== "number"; ++tries) {
        if (tries) await wait(times.retry);
        front = await ask(helpers.main, "captureTarget", {});
      }
      if (typeof front?.pid !== "number") throw new ReplayError("the main helper never named the window in front");
      const screen = await ask(helpers.reader, "readScreen", { ...policy, read: 1 });
      const field = await ask(helpers.fieldReader, "focusedFieldValue", { ...policy, pid: front.pid, maxLength: fieldMaxLength });
      // The main helper's anchor alone: the Shell's input-method caret, which the live run takes
      // where the main helper gives none, is not in a recording.
      const anchor = await ask(helpers.main, "caretAnchor", { window: front.window });
      return { screen, field, anchor };
    } finally {
      helpers.stop();
    }
  }

  const anchors = new Map();
  for (const recording of recordings) {
    const { browser, page, case: testCase, report } = recording;
    const key = `${browser} ${page} ${testCase.name}`;
    let reads;
    try { reads = await replay(recording); }
    catch (error) {
      errors += 1;
      write(`ERROR ${key}: ${error.message}\n`);
      continue;
    }
    const documentLines = lines(page, testCase.size);
    judge(`${key} readScreen`, [...checkIdentity(browser, reads.screen), ...checkScreen(documentLines, testCase, reads.screen)]);
    judge(`${key} focusedFieldValue`, checkField(documentLines, testCase, reads.field));
    const group = `${browser} ${page} ${testCase.size}`;
    anchors.set(group, [...(anchors.get(group) ?? []), { name: testCase.name, report, anchor: reads.anchor }]);
  }
  for (const [group, entries] of anchors) {
    const [browser, page] = group.split(" ");
    const wrong = checkAnchors(entries, { onScreen: false });
    for (const { name } of entries) judge(`${browser} ${page} ${name} caretAnchor`, wrong.filter((each) => each.name === name).map(({ why }) => why));
  }
  const failed = results.filter((outcome) => outcome === "fail" || outcome === "fixed").length;
  write(`${results.length - failed} of ${results.length} replayed reads as expected${errors ? `; ${errors} recordings could not be replayed` : ""}\n`);
  return errors || failed ? 1 : 0;
}
