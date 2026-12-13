// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import CVoiceCore
import Carbon.HIToolbox
import Foundation
import VoiceHelperSupport

/// `voice-hotkey`'s requests, over `HelperChannel`:
/// - `configure {hotkey, tapMaxDuration, doubleTapWindow}` (seconds) → `{hotkey, held, canRecord}`, with
///   `reason: "needsAccessibility"` when not held (no event tap without the grant): sets the gesture
///   and (re)installs the tap; call it again once Accessibility is granted. `hotkey` is a built-in id or a
///   binding a `captureKey` reply gave. The same answer goes out first as a `{"event": "hotkeyState", …}`,
///   which the app reads (ADR-DESK-069).
/// - `captureKey {deadline}` (seconds) → once the capture ends (`captureReply`): records one key while Voice is in
///   front, then holds the configured key again (ADR-DESK-069).
/// - `captureCancel` → `{}`: the capture under way ends, its `captureKey` answering `{ended: "cancel"}`.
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
            guard let raw = params["hotkey"]?.string, let binding = HotkeyBinding(wire: raw),
                  let tapMaxDuration = params["tapMaxDuration"]?.number,
                  let doubleTapWindow = params["doubleTapWindow"]?.number else {
                throw HelperError("configure needs hotkey, tapMaxDuration and doubleTapWindow")
            }
            return await MainActor.run {
                monitor.configure(PushToTalkGesture(binding: binding, tapMaxDuration: tapMaxDuration, doubleTapWindow: doubleTapWindow))
                if !monitor.isInstalled { monitor.install() }
                let answer = holdAnswer(hotkey: raw, held: monitor.isInstalled)
                channel.emit("hotkeyState", answer)
                return .object(answer)
            }
        }
        channel.on("captureKey") { params in
            guard let deadline = params["deadline"]?.number, deadline.isFinite, deadline > 0 else {
                throw HelperError("captureKey needs a deadline")
            }
            let end = await withCheckedContinuation { (continuation: CheckedContinuation<CaptureEnd, Never>) in
                Task { @MainActor in
                    // No tap, no capture: Accessibility isn't granted.
                    guard monitor.isInstalled else { return continuation.resume(returning: .unavailable) }
                    monitor.capture(deadline: deadline) { continuation.resume(returning: $0) }
                }
            }
            return await MainActor.run { .object(captureReply(end, typed: typedText)) }
        }
        channel.on("captureCancel") { _ in
            await MainActor.run { monitor.captureCancel() }
            return [:]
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
    /// It can always record: a capture without the grant answers `unavailable`.
    static func holdAnswer(hotkey: String, held: Bool) -> [String: JSON] {
        var answer: [String: JSON] = ["hotkey": .string(hotkey), "held": .bool(held), "canRecord": true]
        if !held { answer["reason"] = .string("needsAccessibility") }
        return answer
    }

    /// What `captureKey` answers, from how the capture ended (`typed`: what a key types with the given modifiers):
    /// - `{ended: "key", hotkey, keyCode, modifiers, modifierKey, held, loses, label?, types?}`: `hotkey` is what
    ///   `configure` takes (a built-in id for Right Option or fn alone, else the binding); `keyCode` and `modifiers`
    ///   (Control 1, Option 2, Shift 4, Command 8) name it; `label` is what the key types alone and `types` what it
    ///   types with its modifiers, each only when printable; `held` is true, as the tap that saw the key holds it;
    ///   `loses` lists the gestures it can't have (`shiftAgent`).
    /// - `{ended: "refused", refusal}`: `gestureKey`, `modifiersOnly` or `notHoldable`.
    /// - `{ended: "cancel" | "deadline" | "focusLost"}`, or `{ended: "unavailable", reason: "needsAccessibility"}`.
    static func captureReply(_ end: CaptureEnd, typed: (UInt16, UInt32) -> String?) -> [String: JSON] {
        let key: RecordedKey
        switch end {
        case .key(let keyCode, let modifiers): key = RecordedKey(keyCode: keyCode, modifiers: modifiers)
        case .modifierKey(let keyCode): key = RecordedKey(keyCode: keyCode, modifiers: 0)
        case .refused(let refusal): return ["ended": "refused", "refusal": .string(refusal.rawValue)]
        case .cancel: return ["ended": "cancel"]
        case .deadline: return ["ended": "deadline"]
        case .focusLost: return ["ended": "focusLost"]
        case .unavailable: return ["ended": "unavailable", "reason": "needsAccessibility"]
        }
        let builtIn = key.modifiers == 0 ? DictationHotkey.allCases.first { $0.keyCode == key.keyCode } : nil
        let modifierKey = key.isModifierKey || key.keyCode == UInt16(kVK_Function)
        let loses = voice_core_capture_loses(key.modifiers, key.isShift ? 1 : 0) & UInt32(VoiceLosesShiftAgent) != 0
        var reply: [String: JSON] = [
            "ended": "key", "hotkey": .string(builtIn?.rawValue ?? key.wire), "keyCode": .number(Double(key.keyCode)),
            "modifiers": .number(Double(key.modifiers)), "modifierKey": .bool(modifierKey), "held": true,
            "loses": .array(loses ? ["shiftAgent"] : []),
        ]
        if !modifierKey {
            if let label = typed(key.keyCode, 0) { reply["label"] = .string(label) }
            if let types = typed(key.keyCode, key.modifiers) { reply["types"] = .string(types) }
        }
        return reply
    }
}
