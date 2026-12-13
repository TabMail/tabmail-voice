// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import Testing
@testable import VoiceMacOSKit

/// The key-down requests' main-actor timing: logged, and the work's answer passed on unchanged.
struct MainActorTimingTests {
    private struct Refused: Error {}

    /// The line names the request and the two times, and nothing it answered.
    @Test func theLineHoldsTheNameAndBothTimesOnly() {
        #expect(MainActorTiming.line("captureTarget", waited: .milliseconds(480), took: .microseconds(2_600))
            == "captureTarget: waited 480ms for the main actor, took 3ms there")
    }

    @Test func theWorkRunsOnTheMainActorAndItsAnswerIsPassedOn() async {
        let answer = await MainActorTiming.run("frontmostApp") { () -> Bool in
            MainActor.assertIsolated()
            return true
        }
        #expect(answer)
    }

    @Test func theWorksErrorIsPassedOn() async {
        await #expect(throws: Refused.self) {
            try await MainActorTiming.run("keyboardLanguage") { () throws -> Int in throw Refused() }
        }
    }
}
