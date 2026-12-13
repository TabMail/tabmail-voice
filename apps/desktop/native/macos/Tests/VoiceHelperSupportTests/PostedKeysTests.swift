// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import Carbon.HIToolbox
import CoreGraphics
import Testing
@testable import VoiceHelperSupport

/// The helpers' stamp on the keys they post: only a marked event reads as ours. Events are made, never posted.
struct PostedKeysTests {
    private func key() -> CGEvent? {
        CGEvent(keyboardEventSource: nil, virtualKey: CGKeyCode(kVK_ANSI_V), keyDown: true)
    }

    @Test func onlyAMarkedEventIsOurs() throws {
        let event = try #require(key())
        #expect(!PostedKeys.isOurs(event), "an event no helper marked")
        PostedKeys.mark(event)
        #expect(PostedKeys.isOurs(event))
        // Another program's own mark. (CoreGraphics keeps the first non-zero value written to this field and
        // ignores later writes, so this is a fresh event, not the one marked above.)
        let theirs = try #require(key())
        theirs.setIntegerValueField(.eventSourceUserData, value: 7)
        #expect(!PostedKeys.isOurs(theirs), "another program's own mark")
    }
}
