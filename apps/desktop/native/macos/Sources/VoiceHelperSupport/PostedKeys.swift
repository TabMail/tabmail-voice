// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import CoreGraphics

/// The key events the helpers post themselves (the paste, an agent tool's keystroke). Each carries one stamp in
/// `eventSourceUserData`, which reaches every event tap unchanged (in another process too), so voice-hotkey's tap
/// passes a key of ours on untouched: it never cancels a hold or undoes a pending tap.
public enum PostedKeys {
    /// "VOIC": no value macOS itself writes there.
    public static let stamp: Int64 = 0x564F_4943

    public static func mark(_ event: CGEvent) {
        event.setIntegerValueField(.eventSourceUserData, value: stamp)
    }

    public static func isOurs(_ event: CGEvent) -> Bool {
        event.getIntegerValueField(.eventSourceUserData) == stamp
    }
}
