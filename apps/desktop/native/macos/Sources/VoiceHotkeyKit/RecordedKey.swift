// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import Carbon.HIToolbox
import CoreGraphics
import Foundation

/// What the user holds to dictate: a built-in modifier, or a key this helper recorded (ADR-DESK-069).
public enum HotkeyBinding: Equatable, Sendable {
    case builtIn(DictationHotkey)
    case recorded(RecordedKey)

    /// The key `configure` names: a built-in id, or a binding a `captureKey` reply gave. Nil for anything else.
    public init?(wire: String) {
        if let hotkey = DictationHotkey(rawValue: wire) {
            self = .builtIn(hotkey)
        } else if let key = RecordedKey(wire: wire) {
            self = .recorded(key)
        } else {
            return nil
        }
    }
}

/// A key this helper recorded: the virtual key code it observed and the modifiers held as it went down (the shared
/// core's bits, `voice_core_hotkey_match`). A modifier key is held alone, by its own side's flag.
public struct RecordedKey: Equatable, Sendable {
    public let keyCode: UInt16
    public let modifiers: UInt32

    public init(keyCode: UInt16, modifiers: UInt32) {
        self.keyCode = keyCode
        self.modifiers = modifiers
    }

    /// The binding's own words, handed back unchanged at `configure`: `macos:<key code>:<modifiers>`.
    public var wire: String { "macos:\(keyCode):\(modifiers)" }

    /// A binding this helper could have recorded, else nil: a key a keyboard sends that is no gesture key and
    /// can be held, with known modifier bits, and none with a modifier key; never fn, which is the built-in `function`.
    init?(wire: String) {
        let parts = wire.split(separator: ":", omittingEmptySubsequences: false)
        guard parts.count == 3, parts[0] == "macos", let code = UInt16(parts[1]), let modifiers = UInt32(parts[2]),
              String(code) == parts[1], String(modifiers) == parts[2], code <= Self.maxKeyCode, modifiers & ~Self.modifierMask == 0,
              Self.refusal(code) == nil, code != UInt16(kVK_Function), !Self.isSidedModifier(code) || modifiers == 0 else { return nil }
        self.init(keyCode: code, modifiers: modifiers)
    }

    public var isModifierKey: Bool { Self.isSidedModifier(keyCode) }
    /// A Shift key held alone can't also be agent mode's Shift.
    var isShift: Bool { keyCode == UInt16(kVK_Shift) || keyCode == UInt16(kVK_RightShift) }

    /// Whether this modifier key is down, from a `flagsChanged` event's flags.
    func isDown(_ flags: CGEventFlags) -> Bool {
        guard let side = Self.sides[keyCode] else { return false }
        return flags.rawValue & side.flag != 0
    }

    /// The highest virtual key code a keyboard sends, and every modifier bit together.
    static let maxKeyCode: UInt16 = 0x7F
    static let modifierMask: UInt32 = 0b1111

    /// Each modifier key's shared-core slot (`2 * bit index + side`) and its own side's flag (IOKit's
    /// `NX_DEVICE…KEYMASK`), so the left and right keys are told apart.
    static let sides: [UInt16: (slot: UInt32, flag: UInt64)] = [
        UInt16(kVK_Control): (0, 0x0001), UInt16(kVK_RightControl): (1, 0x2000),
        UInt16(kVK_Option): (2, 0x0020), UInt16(kVK_RightOption): (3, 0x0040),
        UInt16(kVK_Shift): (4, 0x0002), UInt16(kVK_RightShift): (5, 0x0004),
        UInt16(kVK_Command): (6, 0x0008), UInt16(kVK_RightCommand): (7, 0x0010),
    ]

    static func isSidedModifier(_ keyCode: UInt16) -> Bool { sides[keyCode] != nil }

    /// Why a key can't be the dictation key, whatever is held with it: Space and Escape are the gestures' own,
    /// and Caps Lock tells only that it toggled, never its release.
    static func refusal(_ keyCode: UInt16) -> CaptureRefusal? {
        switch Int(keyCode) {
        case kVK_Space: .gestureKey
        case kVK_Escape: .gestureKey
        case kVK_CapsLock: .notHoldable
        default: nil
        }
    }

    /// The modifiers held, as the shared core's bits.
    static func held(_ flags: CGEventFlags) -> UInt32 {
        (flags.contains(.maskControl) ? 1 : 0) | (flags.contains(.maskAlternate) ? 2 : 0)
            | (flags.contains(.maskShift) ? 4 : 0) | (flags.contains(.maskCommand) ? 8 : 0)
    }
}

/// What a key types on the current keyboard layout with the given modifiers (the shared core's bits), or nil when it
/// types nothing printable (Return, Tab, a function key). `UCKeyTranslate`, dead keys giving their own character.
@MainActor
func typedText(keyCode: UInt16, modifiers: UInt32) -> String? {
    guard let source = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue(),
          let property = TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData) else { return nil }
    let data = Unmanaged<CFData>.fromOpaque(property).takeUnretainedValue()
    guard let bytes = CFDataGetBytePtr(data) else { return nil }
    // Carbon's modifier state, shifted as UCKeyTranslate takes it.
    let carbon = (modifiers & 1 != 0 ? controlKey : 0) | (modifiers & 2 != 0 ? optionKey : 0)
        | (modifiers & 4 != 0 ? shiftKey : 0) | (modifiers & 8 != 0 ? cmdKey : 0)
    var deadKeyState: UInt32 = 0
    var length = 0
    var characters = [UniChar](repeating: 0, count: 4)
    let status = bytes.withMemoryRebound(to: UCKeyboardLayout.self, capacity: 1) { layout in
        UCKeyTranslate(layout, keyCode, UInt16(kUCKeyActionDown), UInt32(carbon >> 8) & 0xFF, UInt32(LMGetKbdType()),
                       OptionBits(kUCKeyTranslateNoDeadKeysMask), &deadKeyState, characters.count, &length, &characters)
    }
    guard status == noErr else { return nil }
    return printable(String(utf16CodeUnits: characters, count: length))
}

/// `text` when it is something a person reads: no control character, no function-key code point, not blank.
func printable(_ text: String) -> String? {
    let unprintable = CharacterSet.controlCharacters.union(CharacterSet(charactersIn: "\u{F700}"..."\u{F8FF}"))
    guard !text.trimmingCharacters(in: .whitespaces).isEmpty,
          text.unicodeScalars.allSatisfy({ !unprintable.contains($0) }) else { return nil }
    return text
}
