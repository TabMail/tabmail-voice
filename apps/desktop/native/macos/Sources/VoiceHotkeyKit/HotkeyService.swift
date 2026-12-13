// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import Foundation
import VoiceHelperSupport

/// `voice-hotkey`'s requests, over `HelperChannel`:
/// - `configure {hotkey, tapMaxDuration, doubleTapWindow}` (seconds) → `{hotkey, held}`, with
///   `reason: "needsAccessibility"` when not held (no event tap without the grant): sets the gesture
///   and (re)installs the tap; call it again once Accessibility is granted. The same answer goes out
///   first as a `{"event": "hotkeyState", …}`, which the app reads (ADR-DESK-069).
/// - `dictationEnded` → `{}`: nothing listens hands-free (the dictation ended without the hotkey, or a
///   double tap's release found no dictation listening).
/// - `setChatOpen {isOpen}` → `{}`: the chat window opened or closed (Escape closes it while open).
/// and its events `{"event": "action", "action": "start" | "startHandsFree" | "startAgent" | "startAgentHandsFree" | "listenHandsFree" | "finish" | "cancel" | "toggleMode" | "closeChat" | "showHistory"}`,
/// and, while the chat window is open, `{"event": "chatMouseDown"}` (a click anywhere) and
/// `{"event": "chatFocusChanged"}` (another app came to the front).
public enum HotkeyService {
    @MainActor
    public static func register(on channel: HelperChannel) -> HotkeyMonitor {
        let monitor = HotkeyMonitor(
            gesture: PushToTalkGesture(hotkey: .rightOption, tapMaxDuration: 0, doubleTapWindow: 0),
            onAction: { action in channel.emit("action", ["action": .string(action.rawValue)]) },
            onChatEvent: { event in channel.emit(event.rawValue, [:]) }
        )
        channel.on("configure") { params in
            guard let raw = params["hotkey"]?.string, let hotkey = DictationHotkey(rawValue: raw),
                  let tapMaxDuration = params["tapMaxDuration"]?.number,
                  let doubleTapWindow = params["doubleTapWindow"]?.number else {
                throw HelperError("configure needs hotkey, tapMaxDuration and doubleTapWindow")
            }
            return await MainActor.run {
                monitor.configure(PushToTalkGesture(hotkey: hotkey, tapMaxDuration: tapMaxDuration, doubleTapWindow: doubleTapWindow))
                if !monitor.isInstalled { monitor.install() }
                let answer = holdAnswer(hotkey: raw, held: monitor.isInstalled)
                channel.emit("hotkeyState", answer)
                return .object(answer)
            }
        }
        channel.on("dictationEnded") { _ in
            await MainActor.run { monitor.dictationEnded() }
            return [:]
        }
        channel.on("setChatOpen") { params in
            guard let isOpen = params["isOpen"]?.bool else { throw HelperError("setChatOpen needs isOpen") }
            await MainActor.run { monitor.setChatOpen(isOpen) }
            return [:]
        }
        return monitor
    }

    /// Whether the tap holds `hotkey`, as `configure` answers it: with no tap, Accessibility isn't granted.
    static func holdAnswer(hotkey: String, held: Bool) -> [String: JSON] {
        var answer: [String: JSON] = ["hotkey": .string(hotkey), "held": .bool(held)]
        if !held { answer["reason"] = .string("needsAccessibility") }
        return answer
    }
}
