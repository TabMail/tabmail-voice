// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import Carbon.HIToolbox
import CoreGraphics
import Foundation
import Testing
import VoiceHelperSupport
@testable import VoiceHotkeyKit

/// The shared capture cases (`native/shared/hotkey/capture-cases.json`, ADR-DESK-069) as the tap sees them: each
/// modifier slot as its own macOS key with its side's flag, every other key as D, Space or Escape.
struct SharedCaptureCaseTests {
    struct Cases: Decodable {
        struct Step: Decodable {
            let event: String
            let slot: UInt32?
            let key: String?
            let down: Bool?
            let repeat_: Bool?
            let outcome: String?
            let mask: UInt32
            enum CodingKeys: String, CodingKey { case event, slot, key, down, outcome, mask, repeat_ = "repeat" }
        }
        struct Capture: Decodable { let name: String; let steps: [Step] }
        struct PressStep: Decodable {
            let down: Bool
            let repeat_: Bool?
            let held: UInt32
            let event: String
            enum CodingKeys: String, CodingKey { case down, held, event, repeat_ = "repeat" }
        }
        struct Press: Decodable { let name: String; let modifiers: UInt32; let steps: [PressStep] }
        let capture: [Capture]
        let press: [Press]
    }

    static func cases() throws -> Cases {
        let native = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent()
        return try JSONDecoder().decode(Cases.self, from: Data(contentsOf: native.appendingPathComponent("shared/hotkey/capture-cases.json")))
    }

    /// The flags a `flagsChanged` event carries with these slots held.
    static func flags(_ held: Set<UInt32>) -> CGEventFlags {
        var flags = CGEventFlags()
        for (_, side) in RecordedKey.sides where held.contains(side.slot) {
            flags.insert(CGEventFlags(rawValue: side.flag))
            flags.insert([.maskControl, .maskAlternate, .maskShift, .maskCommand][Int(side.slot / 2)])
        }
        return flags
    }

    static func keyCode(slot: UInt32) -> UInt16 { RecordedKey.sides.first { $0.value.slot == slot }!.key }

    static func name(_ end: CaptureEnd?) -> String? {
        switch end {
        case .key: "key"
        case .modifierKey: "loneModifier"
        case .refused(let refusal): refusal.rawValue
        case .cancel: "cancel"
        default: end.map { "\($0)" }
        }
    }

    @Test func eachSharedCaptureCaseEndsAsTheCoreSays() throws {
        let cases = try Self.cases().capture
        #expect(cases.count >= 20)
        for test in cases {
            var capture = KeyCapture()
            var held = Set<UInt32>()
            for (index, step) in test.steps.enumerated() {
                let end: CaptureEnd?
                if step.event == "modifier", let slot = step.slot, let down = step.down {
                    if down { held.insert(slot) } else { held.remove(slot) }
                    end = capture.flagsChanged(keyCode: Self.keyCode(slot: slot), flags: Self.flags(held))
                    if case .modifierKey(let keyCode) = end { #expect(keyCode == Self.keyCode(slot: slot), "\(test.name) step \(index)") }
                } else {
                    let keyCode = step.key == "space" ? UInt16(kVK_Space) : step.key == "escape" ? UInt16(kVK_Escape) : UInt16(kVK_ANSI_D)
                    end = capture.keyDown(keyCode: keyCode, isRepeat: step.repeat_ ?? false)
                    if case .key(let code, let modifiers) = end {
                        #expect(code == keyCode && modifiers == step.mask, "\(test.name) step \(index)")
                    }
                }
                #expect(Self.name(end) == step.outcome, "\(test.name) step \(index)")
            }
        }
    }

    /// A recorded key's press cases, through the monitor holding `macos:<D>:<modifiers>`: the press starts a
    /// dictation (agent mode with Shift) and is kept from the app with its repeats and release; typing goes on.
    @MainActor
    @Test func eachSharedPressCaseHoldsTheRecordedKey() async throws {
        let letterD = UInt16(kVK_ANSI_D)
        let cases = try Self.cases().press
        #expect(cases.count >= 9)
        for test in cases {
            var actions: [PushToTalkGesture.Action] = []
            let binding = try #require(HotkeyBinding(wire: "macos:\(letterD):\(test.modifiers)"))
            let monitor = HotkeyMonitor(gesture: PushToTalkGesture(binding: binding, tapMaxDuration: tapMaxDuration, doubleTapWindow: doubleTapWindow)) { actions.append($0) }
            let clock = Ticker()
            var expected: [PushToTalkGesture.Action] = []
            for (index, step) in test.steps.enumerated() {
                let flags = Self.flags(Set((0..<4).filter { step.held & (1 << $0) != 0 }.map { UInt32($0 * 2) }))
                let passes = monitor.handle(step.down ? .keyDown : .keyUp, keyCode: letterD, flags: flags, isRepeat: step.repeat_ ?? false, at: clock.tick())
                #expect(passes == (step.event == "typing"), "\(test.name) step \(index)")
                switch step.event {
                case "press": expected.append(.start)
                case "pressAgent": expected.append(.startAgent)
                case "release": expected.append(.finish)
                default: break
                }
            }
            await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in DispatchQueue.main.async { done.resume() } }
            #expect(actions == expected, "\(test.name)")
        }
    }
}

/// `HotkeyMonitor`'s capture, fed events directly with no event tap: every key goes to the capture and is kept from
/// the app while Voice is in front; the capture ends once, and the configured key is held again after.
@MainActor
@Suite(.serialized)
struct HotkeyMonitorCaptureTests {
    final class Recorder {
        var actions: [PushToTalkGesture.Action] = []
        var ends: [CaptureEnd] = []
        var inFront = true
    }

    private let clock = Ticker()
    private let letterD = UInt16(kVK_ANSI_D)
    private let command = UInt16(kVK_Command)
    private let rightOption = UInt16(kVK_RightOption)

    private func makeMonitor(_ binding: HotkeyBinding = .builtIn(.rightOption)) -> (HotkeyMonitor, Recorder) {
        let recorder = Recorder()
        let monitor = HotkeyMonitor(
            gesture: PushToTalkGesture(binding: binding, tapMaxDuration: tapMaxDuration, doubleTapWindow: doubleTapWindow),
            onAction: { recorder.actions.append($0) }, isVoiceInFront: { recorder.inFront }
        )
        return (monitor, recorder)
    }

    private func start(_ monitor: HotkeyMonitor, _ recorder: Recorder, deadline: TimeInterval = 60) {
        monitor.capture(deadline: deadline) { recorder.ends.append($0) }
    }

    private func flags(_ keyCode: UInt16, down: Bool) -> CGEventFlags {
        down ? SharedCaptureCaseTests.flags([RecordedKey.sides[keyCode]!.slot]) : []
    }

    private func modifier(_ monitor: HotkeyMonitor, _ keyCode: UInt16, down: Bool) -> Bool {
        monitor.handle(.flagsChanged, keyCode: keyCode, flags: flags(keyCode, down: down), isRepeat: false, at: clock.tick())
    }

    private func key(_ monitor: HotkeyMonitor, _ type: CGEventType, _ keyCode: UInt16, flags: CGEventFlags = [], ours: Bool = false,
                     isRepeat: Bool = false) -> Bool {
        monitor.handle(type, keyCode: keyCode, flags: flags, isRepeat: isRepeat, at: clock.tick(), ours: ours)
    }

    private func recorded(_ keyCode: UInt16, _ modifiers: UInt32) -> PushToTalkGesture {
        PushToTalkGesture(binding: .recorded(RecordedKey(keyCode: keyCode, modifiers: modifiers)), tapMaxDuration: tapMaxDuration, doubleTapWindow: doubleTapWindow)
    }

    private func dispatched() async {
        await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in DispatchQueue.main.async { done.resume() } }
    }

    @Test func aCaptureKeepsEveryKeyAndEndsOnTheKeyWithItsModifiers() async {
        let (monitor, recorder) = makeMonitor()
        start(monitor, recorder)
        #expect(!modifier(monitor, command, down: true), "the modifier reached the app")
        #expect(!key(monitor, .keyDown, letterD, flags: .maskCommand), "the key reached the app")
        #expect(recorder.ends == [.key(keyCode: letterD, modifiers: 8)])
        #expect(!monitor.isCapturing)
        // Its key-up goes where its key-down went; the modifier, pressed during the capture, is released to the app.
        #expect(!key(monitor, .keyUp, letterD, flags: .maskCommand))
        #expect(modifier(monitor, command, down: false))
        #expect(key(monitor, .keyDown, letterD), "a key after the capture was kept")
        await dispatched()
        #expect(recorder.actions.isEmpty)
    }

    @Test func eachEndingOfACapture() {
        let fn = UInt16(kVK_Function)
        let cases: [(String, (HotkeyMonitor) -> Void, CaptureEnd)] = [
            ("a modifier alone", { m in _ = modifier(m, UInt16(kVK_RightCommand), down: true); _ = modifier(m, UInt16(kVK_RightCommand), down: false) },
             .modifierKey(keyCode: UInt16(kVK_RightCommand))),
            ("the built-in Right Option alone", { m in _ = modifier(m, rightOption, down: true); _ = modifier(m, rightOption, down: false) },
             .modifierKey(keyCode: rightOption)),
            ("fn alone", { m in _ = m.handle(.flagsChanged, keyCode: fn, flags: .maskSecondaryFn, isRepeat: false, at: clock.tick())
                _ = m.handle(.flagsChanged, keyCode: fn, flags: [], isRepeat: false, at: clock.tick()) }, .modifierKey(keyCode: fn)),
            ("fn with a key is the key", { m in _ = m.handle(.flagsChanged, keyCode: fn, flags: .maskSecondaryFn, isRepeat: false, at: clock.tick())
                _ = key(m, .keyDown, UInt16(kVK_F5), flags: .maskSecondaryFn) }, .key(keyCode: UInt16(kVK_F5), modifiers: 0)),
            ("Caps Lock", { m in _ = m.handle(.flagsChanged, keyCode: UInt16(kVK_CapsLock), flags: .maskAlphaShift, isRepeat: false, at: clock.tick()) },
             .refused(.notHoldable)),
            ("Escape", { m in _ = key(m, .keyDown, UInt16(kVK_Escape)) }, .cancel),
            ("Space", { m in _ = key(m, .keyDown, UInt16(kVK_Space)) }, .refused(.gestureKey)),
            ("two modifiers alone", { m in _ = modifier(m, command, down: true)
                _ = m.handle(.flagsChanged, keyCode: UInt16(kVK_Shift), flags: SharedCaptureCaseTests.flags([4, 6]), isRepeat: false, at: clock.tick())
                _ = m.handle(.flagsChanged, keyCode: UInt16(kVK_Shift), flags: SharedCaptureCaseTests.flags([6]), isRepeat: false, at: clock.tick())
                _ = modifier(m, command, down: false) }, .refused(.modifiersOnly)),
            ("the app calls it off", { m in m.captureCancel() }, .cancel),
            ("a newer capture", { m in m.capture(deadline: 60) { _ in } }, .cancel),
        ]
        for (name, events, end) in cases {
            let (monitor, recorder) = makeMonitor()
            start(monitor, recorder)
            events(monitor)
            #expect(recorder.ends == [end], "\(name)")
        }
    }

    @Test func aKeyAimedAtAnotherAppEndsTheCaptureAndGoesOn() async {
        let (monitor, recorder) = makeMonitor()
        start(monitor, recorder)
        recorder.inFront = false
        #expect(modifier(monitor, rightOption, down: true), "the key was kept from the other app")
        #expect(recorder.ends == [.focusLost])
        #expect(modifier(monitor, rightOption, down: false))
        await dispatched()
        #expect(recorder.actions == [.start, .finish], "the configured key was not held after the capture")
    }

    @Test func theDeadlineEndsACaptureOnce() async throws {
        let (monitor, recorder) = makeMonitor()
        start(monitor, recorder, deadline: 0.05)
        try await Task.sleep(for: .milliseconds(300))
        #expect(recorder.ends == [.deadline])
        #expect(key(monitor, .keyDown, letterD), "a key after the deadline was kept")
        // A deadline belongs to its own capture: an earlier one's never ends a later capture.
        let (other, otherRecorder) = makeMonitor()
        start(other, otherRecorder, deadline: 0.05)
        other.captureCancel()
        start(other, otherRecorder, deadline: 60)
        try await Task.sleep(for: .milliseconds(300))
        #expect(otherRecorder.ends == [.cancel])
        #expect(other.isCapturing)
        other.captureCancel()
        other.captureCancel()
        #expect(otherRecorder.ends == [.cancel, .cancel])
    }

    @Test func theConfiguredKeyIsNoHotkeyDuringACaptureAndIsAgainAfter() async {
        let (monitor, recorder) = makeMonitor()
        #expect(modifier(monitor, rightOption, down: true))
        // The press and the capture request are two turns of the main queue.
        await dispatched()
        start(monitor, recorder)
        #expect(recorder.actions == [.start, .cancel], "a dictation under way was not canceled")
        #expect(!modifier(monitor, rightOption, down: false))
        #expect(!modifier(monitor, rightOption, down: true))
        #expect(!key(monitor, .keyDown, UInt16(kVK_Escape)))
        #expect(recorder.ends == [.cancel])
        _ = key(monitor, .keyUp, UInt16(kVK_Escape))
        #expect(modifier(monitor, rightOption, down: false))
        #expect(modifier(monitor, rightOption, down: true))
        #expect(modifier(monitor, rightOption, down: false))
        await dispatched()
        #expect(recorder.actions == [.start, .cancel, .start, .finish])
    }

    @Test func theHelpersOwnKeysPassACaptureUntouched() {
        let (monitor, recorder) = makeMonitor()
        start(monitor, recorder)
        #expect(key(monitor, .keyDown, letterD, ours: true))
        #expect(key(monitor, .keyUp, letterD, ours: true))
        #expect(monitor.isCapturing && recorder.ends.isEmpty)
    }

    /// A recorded key down as a capture starts is no press after it: its next press starts a dictation.
    @Test func aCaptureStartsTheRecordedKeysPressOver() async {
        let (monitor, recorder) = makeMonitor(.recorded(RecordedKey(keyCode: letterD, modifiers: 0)))
        #expect(!key(monitor, .keyDown, letterD))
        await dispatched()
        start(monitor, recorder)
        #expect(!key(monitor, .keyUp, letterD))
        _ = key(monitor, .keyDown, UInt16(kVK_Escape))
        _ = key(monitor, .keyUp, UInt16(kVK_Escape))
        #expect(!key(monitor, .keyDown, letterD))
        #expect(!key(monitor, .keyUp, letterD))
        await dispatched()
        #expect(recorder.actions == [.start, .cancel, .start, .finish])
    }

    /// A recorded modifier key is held by its own side: the other side is another key; Shift with it is agent mode,
    /// unless it is a Shift key itself.
    @Test func aRecordedModifierKeyIsHeldByItsOwnSide() async {
        let (monitor, recorder) = makeMonitor(.recorded(RecordedKey(keyCode: command, modifiers: 0)))
        #expect(modifier(monitor, UInt16(kVK_RightCommand), down: true))
        #expect(modifier(monitor, UInt16(kVK_RightCommand), down: false))
        _ = monitor.handle(.flagsChanged, keyCode: UInt16(kVK_Shift), flags: SharedCaptureCaseTests.flags([4]), isRepeat: false, at: clock.tick())
        #expect(monitor.handle(.flagsChanged, keyCode: command, flags: SharedCaptureCaseTests.flags([4, 6]), isRepeat: false, at: clock.tick()))
        #expect(monitor.handle(.flagsChanged, keyCode: command, flags: SharedCaptureCaseTests.flags([4]), isRepeat: false, at: clock.tick()))
        let (shiftMonitor, shiftRecorder) = makeMonitor(.recorded(RecordedKey(keyCode: UInt16(kVK_RightShift), modifiers: 0)))
        _ = modifier(shiftMonitor, UInt16(kVK_RightShift), down: true)
        _ = modifier(shiftMonitor, UInt16(kVK_RightShift), down: false)
        await dispatched()
        #expect(recorder.actions == [.startAgent, .finish])
        #expect(shiftRecorder.actions == [.start, .finish])
    }

    /// A key held as a capture ends on it, still held as it becomes the dictation key: its auto-repeat is no press
    /// (the shared core's press latch: a repeat with no press seen) and stays kept from the app, as its key-down was.
    @Test func aKeyHeldAsItIsRecordedStartsNothingOnItsRepeats() async {
        let (monitor, recorder) = makeMonitor(.recorded(RecordedKey(keyCode: letterD, modifiers: 0)))
        start(monitor, recorder)
        #expect(!key(monitor, .keyDown, letterD))
        #expect(recorder.ends == [.key(keyCode: letterD, modifiers: 0)])
        #expect(!key(monitor, .keyDown, letterD, isRepeat: true), "the repeat reached the app")
        #expect(!key(monitor, .keyDown, letterD, isRepeat: true))
        #expect(!key(monitor, .keyUp, letterD))
        await dispatched()
        #expect(recorder.actions.isEmpty, "the repeat started a dictation")
        // The next press is a press.
        #expect(!key(monitor, .keyDown, letterD))
        #expect(!key(monitor, .keyUp, letterD))
        await dispatched()
        #expect(recorder.actions == [.start, .finish])
    }

    /// A capture ends on a key the user still holds, the built-in key still configured (a first recording; a refusal
    /// or Escape leaves it so): each repeat stays kept from the app, as its key-down was, and starts nothing.
    @Test func theRepeatsOfTheKeyACaptureEndedOnAreKept() async {
        for (keyCode, end) in [(letterD, CaptureEnd.key(keyCode: letterD, modifiers: 0)), (UInt16(kVK_Space), .refused(.gestureKey)),
                               (UInt16(kVK_Escape), .cancel)] {
            let (monitor, recorder) = makeMonitor()
            start(monitor, recorder)
            #expect(!key(monitor, .keyDown, keyCode))
            #expect(recorder.ends == [end])
            #expect(!key(monitor, .keyDown, keyCode, isRepeat: true), "a repeat of \(keyCode) reached the app")
            #expect(!key(monitor, .keyDown, keyCode, isRepeat: true))
            #expect(!key(monitor, .keyUp, keyCode))
            await dispatched()
            #expect(recorder.actions.isEmpty, "\(keyCode): \(recorder.actions)")
        }
    }

    /// A key pressed before the capture began went to the app: its key-up goes there too, and ends nothing.
    @Test func aKeyUpWhoseKeyDownWentToTheAppPassesACapture() {
        let (monitor, recorder) = makeMonitor()
        #expect(key(monitor, .keyDown, letterD))
        start(monitor, recorder)
        #expect(key(monitor, .keyUp, letterD), "the key-up was kept")
        #expect(monitor.isCapturing && recorder.ends.isEmpty)
    }

    /// The app saves the recorded key while it is still held: its repeats start nothing, kept where its key-down went
    /// (kept by the capture; let through when it was typing).
    @Test func aKeyConfiguredWhileHeldStartsNothingOnItsRepeats() async {
        let (monitor, recorder) = makeMonitor()
        start(monitor, recorder)
        #expect(!key(monitor, .keyDown, letterD))
        monitor.configure(recorded(letterD, 0))
        #expect(!key(monitor, .keyDown, letterD, isRepeat: true), "the repeat reached the app")
        #expect(!key(monitor, .keyUp, letterD))
        let letterF = UInt16(kVK_ANSI_F)
        #expect(key(monitor, .keyDown, letterF), "typing was kept")
        monitor.configure(recorded(letterF, 0))
        #expect(key(monitor, .keyDown, letterF, isRepeat: true), "a typed key's repeat was kept")
        #expect(key(monitor, .keyUp, letterF))
        await dispatched()
        #expect(recorder.actions.isEmpty, "a repeat started a dictation")
    }

    /// A dictation on the recorded key, a capture started and called off with Escape while the key is still down: its
    /// repeats start nothing and stay kept, and its release finishes nothing.
    @Test func aKeyStillDownAfterAnEscapedCaptureStartsNothing() async {
        let (monitor, recorder) = makeMonitor(.recorded(RecordedKey(keyCode: letterD, modifiers: 0)))
        #expect(!key(monitor, .keyDown, letterD))
        await dispatched()
        start(monitor, recorder)
        _ = key(monitor, .keyDown, UInt16(kVK_Escape))
        _ = key(monitor, .keyUp, UInt16(kVK_Escape))
        #expect(recorder.ends == [.cancel])
        #expect(!key(monitor, .keyDown, letterD, isRepeat: true))
        #expect(!key(monitor, .keyUp, letterD))
        await dispatched()
        #expect(recorder.actions == [.start, .cancel])
    }

    /// One recorded key after another: the new modifiers are the ones held, Command among them.
    @Test func aSecondRecordedKeyTakesOver() async {
        let (monitor, recorder) = makeMonitor(.recorded(RecordedKey(keyCode: letterD, modifiers: 0)))
        monitor.configure(recorded(letterD, 8))
        #expect(monitor.binding == .recorded(RecordedKey(keyCode: letterD, modifiers: 8)))
        #expect(key(monitor, .keyDown, letterD), "D alone is typing now")
        #expect(key(monitor, .keyUp, letterD))
        #expect(!key(monitor, .keyDown, letterD, flags: .maskCommand))
        #expect(!key(monitor, .keyUp, letterD, flags: .maskCommand))
        await dispatched()
        #expect(recorder.actions == [.start, .finish])
    }

    /// A recorded left Command is let go while the right one is still held: the hold finishes.
    @Test func aRecordedModifierKeyIsLetGoByItsOwnSide() async {
        let (monitor, recorder) = makeMonitor(.recorded(RecordedKey(keyCode: command, modifiers: 0)))
        let right = UInt16(kVK_RightCommand)
        _ = modifier(monitor, right, down: true)
        _ = monitor.handle(.flagsChanged, keyCode: command, flags: SharedCaptureCaseTests.flags([6, 7]), isRepeat: false, at: clock.tick())
        _ = monitor.handle(.flagsChanged, keyCode: command, flags: SharedCaptureCaseTests.flags([7]), isRepeat: false, at: clock.tick())
        await dispatched()
        #expect(recorder.actions == [.start, .finish])
    }

    /// fn goes down after another key and comes up, and the Globe key's own key-down follows: neither ends the capture.
    @Test func fnAfterAnotherKeyAndTheGlobeKeyAreNoKey() {
        let (monitor, recorder) = makeMonitor()
        start(monitor, recorder)
        let fn = UInt16(kVK_Function)
        _ = monitor.handle(.flagsChanged, keyCode: UInt16(kVK_Shift), flags: SharedCaptureCaseTests.flags([4]), isRepeat: false, at: clock.tick())
        _ = monitor.handle(.flagsChanged, keyCode: fn, flags: SharedCaptureCaseTests.flags([4]).union(.maskSecondaryFn), isRepeat: false, at: clock.tick())
        _ = monitor.handle(.flagsChanged, keyCode: fn, flags: SharedCaptureCaseTests.flags([4]), isRepeat: false, at: clock.tick())
        #expect(recorder.ends.isEmpty, "fn after Shift ended the capture")
        #expect(!key(monitor, .keyDown, DictationHotkey.globeKeyCode, flags: .maskShift))
        #expect(recorder.ends.isEmpty, "the Globe key ended the capture")
        _ = monitor.handle(.flagsChanged, keyCode: UInt16(kVK_Shift), flags: [], isRepeat: false, at: clock.tick())
        #expect(recorder.ends == [.modifierKey(keyCode: UInt16(kVK_Shift))])
    }

    /// fn first, then another modifier, fn let go first: fn was not alone, and the other modifier is the key.
    @Test func fnWithAnotherModifierIsNotFnAlone() {
        var capture = KeyCapture()
        let fn = UInt16(kVK_Function)
        let shift = CGEventFlags(rawValue: 0x2).union(.maskShift)
        #expect(capture.flagsChanged(keyCode: fn, flags: .maskSecondaryFn) == nil)
        #expect(capture.flagsChanged(keyCode: UInt16(kVK_Shift), flags: shift.union(.maskSecondaryFn)) == nil)
        #expect(capture.flagsChanged(keyCode: fn, flags: shift) == nil, "fn with Shift recorded as fn alone")
        #expect(capture.flagsChanged(keyCode: UInt16(kVK_Shift), flags: []) == .modifierKey(keyCode: UInt16(kVK_Shift)))
    }

    /// Typing on the recorded key with other modifiers is typing to the gesture: between two taps it breaks the
    /// double tap (ADR-DESK-031).
    @Test func typingOnTheRecordedKeyBreaksADoubleTap() async {
        let (monitor, recorder) = makeMonitor(.recorded(RecordedKey(keyCode: letterD, modifiers: 0)))
        for (type, flags, time) in [(CGEventType.keyDown, CGEventFlags(), 0.0), (.keyUp, [], 0.05), (.keyDown, .maskControl, 0.1),
                                    (.keyUp, .maskControl, 0.12), (.keyDown, [], 0.15)] {
            _ = monitor.handle(type, keyCode: letterD, flags: flags, isRepeat: false, at: time)
        }
        await dispatched()
        #expect(!recorder.actions.contains(.startHandsFree), "\(recorder.actions)")
        #expect(recorder.actions.last == .start)
    }

    /// A new key carries the chat window's state over: Escape still closes it.
    @Test func configuringKeepsTheChatWindowOpen() async {
        let (monitor, recorder) = makeMonitor()
        monitor.setChatOpen(true)
        monitor.configure(PushToTalkGesture(binding: .recorded(RecordedKey(keyCode: letterD, modifiers: 8)), tapMaxDuration: tapMaxDuration, doubleTapWindow: doubleTapWindow))
        #expect(!key(monitor, .keyDown, UInt16(kVK_Escape)))
        monitor.setChatOpen(false)
        await dispatched()
        #expect(recorder.actions == [.closeChat])
    }
}

/// Each modifier key as the hardware reports it (IOKit's `NX_DEVICE…KEYMASK` side flags, literal here): pressed with
/// D it is that modifier's bit, and alone it is that key.
struct ModifierSideTests {
    @Test func eachModifierKeyIsItsOwnSideAndBit() {
        let keys: [(Int, UInt64, CGEventFlags, UInt32)] = [
            (kVK_Control, 0x1, .maskControl, 1), (kVK_RightControl, 0x2000, .maskControl, 1),
            (kVK_Option, 0x20, .maskAlternate, 2), (kVK_RightOption, 0x40, .maskAlternate, 2),
            (kVK_Shift, 0x2, .maskShift, 4), (kVK_RightShift, 0x4, .maskShift, 4),
            (kVK_Command, 0x8, .maskCommand, 8), (kVK_RightCommand, 0x10, .maskCommand, 8),
        ]
        for (code, side, mask, bit) in keys {
            let keyCode = UInt16(code)
            let flags = CGEventFlags(rawValue: side).union(mask)
            var withKey = KeyCapture()
            #expect(withKey.flagsChanged(keyCode: keyCode, flags: flags) == nil)
            #expect(withKey.keyDown(keyCode: UInt16(kVK_ANSI_D), isRepeat: false) == .key(keyCode: UInt16(kVK_ANSI_D), modifiers: bit), "\(code)")
            var alone = KeyCapture()
            _ = alone.flagsChanged(keyCode: keyCode, flags: flags)
            #expect(alone.flagsChanged(keyCode: keyCode, flags: []) == .modifierKey(keyCode: keyCode), "\(code)")
            #expect(RecordedKey(keyCode: keyCode, modifiers: 0).isDown(flags), "\(code)")
            #expect(!RecordedKey(keyCode: keyCode, modifiers: 0).isDown(mask), "\(code) read without its side")
        }
    }
}

/// What the wire takes and gives for a recorded key.
struct RecordedKeyWireTests {
    @Test func aBindingIsReadBackOnlyAsThisHelperWritesIt() {
        #expect(HotkeyBinding(wire: "rightOption") == .builtIn(.rightOption))
        #expect(HotkeyBinding(wire: "macos:2:8") == .recorded(RecordedKey(keyCode: 2, modifiers: 8)))
        #expect(HotkeyBinding(wire: "macos:55:0") == .recorded(RecordedKey(keyCode: 55, modifiers: 0)))
        #expect(RecordedKey(keyCode: 2, modifiers: 8).wire == "macos:2:8")
        for refused in ["macos:49:0", "macos:53:1", "macos:57:0", "macos:55:8", "macos:2:16", "macos:128:0", "macos:02:0",
                        "macos:2:+1", "macos:2", "macos:2:0:0", "windows:2:0", "macos::0", "macos:63:0", "none", ""] {
            #expect(HotkeyBinding(wire: refused) == nil, "\(refused)")
        }
    }

    @Test func onlyPrintableTextIsTyped() {
        #expect(printable("d") == "d")
        #expect(printable("é") == "é")
        #expect(printable("\r") == nil)
        #expect(printable("\t") == nil)
        #expect(printable("\u{F708}") == nil)
        #expect(printable(" ") == nil)
        #expect(printable("") == nil)
    }

    /// On any layout, Return and a function key type nothing printable.
    @MainActor
    @Test func theLayoutTypesNothingForReturnOrF5() {
        #expect(typedText(keyCode: UInt16(kVK_Return), modifiers: 0) == nil)
        #expect(typedText(keyCode: UInt16(kVK_F5), modifiers: 0) == nil)
    }

    @Test func aCaptureEndsAsOneReply() {
        let typed: (UInt16, UInt32) -> String? = { keyCode, modifiers in keyCode == 2 ? (modifiers & 4 != 0 ? "D" : "d") : nil }
        #expect(HotkeyService.captureReply(.key(keyCode: 2, modifiers: 12), typed: typed) == [
            "ended": "key", "hotkey": "macos:2:12", "keyCode": 2, "modifiers": 12, "modifierKey": false, "held": true,
            "loses": ["shiftAgent"], "label": "d", "types": "D",
        ])
        #expect(HotkeyService.captureReply(.key(keyCode: 96, modifiers: 1), typed: typed) == [
            "ended": "key", "hotkey": "macos:96:1", "keyCode": 96, "modifiers": 1, "modifierKey": false, "held": true, "loses": [],
        ])
        #expect(HotkeyService.captureReply(.modifierKey(keyCode: UInt16(kVK_RightOption)), typed: typed)["hotkey"] == "rightOption")
        #expect(HotkeyService.captureReply(.modifierKey(keyCode: UInt16(kVK_Function)), typed: typed) == [
            "ended": "key", "hotkey": "function", "keyCode": 63, "modifiers": 0, "modifierKey": true, "held": true, "loses": [],
        ])
        #expect(HotkeyService.captureReply(.modifierKey(keyCode: UInt16(kVK_Shift)), typed: typed) == [
            "ended": "key", "hotkey": "macos:56:0", "keyCode": 56, "modifiers": 0, "modifierKey": true, "held": true, "loses": ["shiftAgent"],
        ])
        // A built-in key's code with modifiers is no built-in key.
        #expect(HotkeyService.captureReply(.key(keyCode: UInt16(kVK_RightOption), modifiers: 1), typed: typed)["hotkey"] == "macos:61:1")
        #expect(HotkeyService.captureReply(.refused(.modifiersOnly), typed: typed) == ["ended": "refused", "refusal": "modifiersOnly"])
        // A modifier key or fn types nothing, whatever the layout says of its code.
        let typesAnything: (UInt16, UInt32) -> String? = { _, _ in "x" }
        for keyCode in [UInt16(kVK_Function), UInt16(kVK_Shift), UInt16(kVK_RightOption)] {
            let reply = HotkeyService.captureReply(.modifierKey(keyCode: keyCode), typed: typesAnything)
            #expect(reply["label"] == nil && reply["types"] == nil, "\(keyCode)")
        }
        #expect(HotkeyService.captureReply(.key(keyCode: 2, modifiers: 0), typed: typesAnything)["label"] == "x")
        #expect(HotkeyService.captureReply(.cancel, typed: typed) == ["ended": "cancel"])
        #expect(HotkeyService.captureReply(.deadline, typed: typed) == ["ended": "deadline"])
        #expect(HotkeyService.captureReply(.focusLost, typed: typed) == ["ended": "focusLost"])
        #expect(HotkeyService.captureReply(.unavailable, typed: typed) == ["ended": "unavailable", "reason": "needsAccessibility"])
    }
}
