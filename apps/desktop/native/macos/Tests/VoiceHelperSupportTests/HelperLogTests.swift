// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import Foundation
import Testing
@testable import VoiceHelperSupport

/// The helpers' diagnostics reach the app's log as stderr lines.
struct HelperLogTests {
    /// A debug line is written in every build, with nothing in the environment to turn it on: the
    /// app decides whether to keep it, since a release build logs while debug mode is on. Written in
    /// a process of its own, whose stderr is read whole: pointed elsewhere in the process the tests
    /// share, stderr would lose the results the other tests print meanwhile.
    @Test func aDebugLineIsWrittenWithoutASwitch() async throws {
        #expect(ProcessInfo.processInfo.environment["TABMAIL_VOICE_DEBUG"] == nil)
        let marker = UUID().uuidString
        let result = try await #require(processExitsWith: .success, observing: [\.standardErrorContent]) { [marker = marker as String] in
            HelperLog.debug("probe \(marker)")
        }

        #expect(String(decoding: result.standardErrorContent, as: UTF8.self).split(separator: "\n").contains("debug probe \(marker)"))
    }
}
