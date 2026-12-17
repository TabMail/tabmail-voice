// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

#if DEBUG
import AppKit
import Testing
@testable import VoiceMacOSKit

/// The debug helpers' app read as in front for the Mac browser-page tests.
struct BackgroundTestAppTests {
    /// A named browser that has ended (it crashed, or was closed mid-run) leaves no app in front: the
    /// app really in front, whoever uses the Mac, is never read in its place.
    @Test
    func anEndedNamedAppLeavesNoAppInFront() throws {
        let ended = Process()
        ended.executableURL = URL(fileURLWithPath: "/usr/bin/true")
        try ended.run()
        ended.waitUntilExit()
        BackgroundTestApp.name(ended.processIdentifier)
        #expect(NSRunningApplication(processIdentifier: ended.processIdentifier) == nil)
        #expect(BackgroundTestApp.frontmost() == nil)
    }
}
#endif
