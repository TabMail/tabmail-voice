// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import CVoiceCore
import Carbon.HIToolbox
import CoreGraphics
import Foundation

/// Why a captured key can't be the dictation key.
public enum CaptureRefusal: String, Sendable {
    /// Space or Escape: the gestures use them while the key is held.
    case gestureKey
    /// Several modifiers, pressed and released with no other key.
    case modifiersOnly
    /// A key whose release macOS never reports (Caps Lock).
    case notHoldable
}

/// How a capture ended.
public enum CaptureEnd: Equatable, Sendable {
    /// A key that is no modifier, with the modifiers pressed during the capture and still held.
    case key(keyCode: UInt16, modifiers: UInt32)
    /// A modifier key (or fn) pressed and released alone.
    case modifierKey(keyCode: UInt16)
    case refused(CaptureRefusal)
    /// Escape, or the app's `captureCancel` (or a newer `captureKey`).
    case cancel
    case deadline
    /// A key went to another app than Voice: the capture let it through.
    case focusLost
    /// No event tap: Accessibility isn't granted.
    case unavailable
}

/// One capture: feeds the shared core's rule (`voice_core_capture_*`) what the tap observed and tells when the capture
/// ends and as what. fn, which the core has no slot for, is a key when pressed and released alone.
struct KeyCapture {
    private var state = VoiceCaptureState()
    /// fn went down before anything else in this capture, and nothing else since.
    private var fnAlone = false
    private var fedAny = false

    mutating func flagsChanged(keyCode: UInt16, flags: CGEventFlags) -> CaptureEnd? {
        if let refusal = RecordedKey.refusal(keyCode) { return .refused(refusal) }
        if keyCode == UInt16(kVK_Function) {
            if flags.contains(.maskSecondaryFn) {
                fnAlone = !fedAny
                fedAny = true
                return nil
            }
            return fnAlone ? .modifierKey(keyCode: keyCode) : nil
        }
        guard let side = RecordedKey.sides[keyCode] else { return nil }
        fedAny = true
        fnAlone = false
        let outcome = voice_core_capture_modifier(&state, side.slot, flags.rawValue & side.flag != 0 ? 1 : 0)
        switch outcome {
        case UInt32(VoiceCaptureLoneModifier.rawValue): return .modifierKey(keyCode: keyCode)
        case UInt32(VoiceCaptureRefusedModifiersOnly.rawValue): return .refused(.modifiersOnly)
        default: return nil
        }
    }

    mutating func keyDown(keyCode: UInt16, isRepeat: Bool) -> CaptureEnd? {
        // Above the keys a binding can name: the Globe key's own key-down after an fn release, and Apple keyboards'
        // Mission Control and Launchpad keys. Kept from the app like every key, never recorded.
        guard keyCode <= RecordedKey.maxKeyCode else { return nil }
        fedAny = true
        fnAlone = false
        let kind: UInt32 = keyCode == UInt16(kVK_Space) ? 1 : keyCode == UInt16(kVK_Escape) ? 2 : 0
        switch voice_core_capture_key(&state, kind, isRepeat ? 1 : 0) {
        case UInt32(VoiceCaptureKey.rawValue):
            let modifiers = withUnsafePointer(to: state) { voice_core_capture_mask($0) }
            return .key(keyCode: keyCode, modifiers: modifiers)
        case UInt32(VoiceCaptureCancel.rawValue): return .cancel
        case UInt32(VoiceCaptureRefusedGestureKey.rawValue): return .refused(.gestureKey)
        default: return nil
        }
    }
}
