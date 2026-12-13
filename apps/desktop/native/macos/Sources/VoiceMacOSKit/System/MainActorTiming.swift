// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import Foundation
import VoiceHelperSupport

/// A request's work on the main actor, with a debug line of how long it waited for the main actor and
/// how long it took there. The key-down requests (`captureTarget`, `frontmostApp`, `keyboardLanguage`)
/// run this way, to learn whether a main-actor hop in a helper is what makes them slow under load.
enum MainActorTiming {
    static func run<T: Sendable>(_ name: String, _ work: @MainActor @Sendable () throws -> T) async rethrows -> T {
        let asked = ContinuousClock.now
        return try await MainActor.run {
            let began = ContinuousClock.now
            defer { HelperLog.debug(line(name, waited: began - asked, took: ContinuousClock.now - began)) }
            return try work()
        }
    }

    /// Times only: the request's name, never what it answered. Whole milliseconds, as the app writes them.
    static func line(_ name: String, waited: Duration, took: Duration) -> String {
        "\(name): waited \(milliseconds(waited)) for the main actor, took \(milliseconds(took)) there"
    }

    private static func milliseconds(_ duration: Duration) -> String {
        "\(Int((duration / .milliseconds(1)).rounded()))ms"
    }
}
