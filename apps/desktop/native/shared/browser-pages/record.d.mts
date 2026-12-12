// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

// The types of `record.mjs`, for the tests that import it.
export function recordingName(recording: { browser: string; page: string; case: { name: string } }): string;
export function treeRecorder(options: { program: string; folder: string; deadline: number }): (recorded: {
  browser: string; page: string; testCase: { name: string }; report: unknown; screen: unknown; target: unknown; url: string;
}) => void;
