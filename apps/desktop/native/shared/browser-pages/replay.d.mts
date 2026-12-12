// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

// The types of `replay.mjs`, for the tests that import it.
import type { Timing } from "./driver.mjs";

export interface Recording { browser: string; page: string; case: { name: string; size: string; line: number; from: number; to: number }; report: unknown; app: unknown; nodes: unknown[] }
interface Requester { request(method: string, params?: object): Promise<unknown> }
export interface ReplayHelpers { main: Requester; reader: Requester; fieldReader: Requester; stop(): void; ended: Promise<never> }
export function checkCorpus(files: [string, string][], browsers: string[]): Recording[];
export function replayAll(options: {
  recordings: Recording[];
  startHelpers: (recording: Recording) => ReplayHelpers;
  write: (line: string) => void;
  times?: Timing;
  wait?: (ms: number) => Promise<unknown>;
}): Promise<number>;
