// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts", "test/**/*.test.tsx", "test/**/*.test.js"],
    environment: "node",
    restoreMocks: true,
    // Vitest's 5 s default is too short on the CI runners: a test that runs real tools or first imports a large
    // module (clang, electron-builder's own modules) has taken over 5 s there while taking 0.1 s on a Mac. Every
    // test gets this margin, so no test has to be found and given one; a test that needs longer sets its own.
    testTimeout: 30_000,
  },
});
