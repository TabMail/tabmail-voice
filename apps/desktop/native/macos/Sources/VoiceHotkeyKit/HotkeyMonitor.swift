// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import AppKit
import CVoiceCore
import VoiceHelperSupport

/// Watches the keyboard system-wide and feeds `PushToTalkGesture`, through an event tap so the Space
/// that switches modes during a hold, and hands-free listening's Escape, can be kept from the app in
/// front (a key monitor only observes). The gesture runs here, beside the tap, because whether a key
/// is kept from the app must be decided before the tap returns (ADR-DESK-032).
///
/// The tap can only be created once the app is trusted for Accessibility, so `install()` must be
/// called again after the grant.
///
/// While the chat window is open it also tells of a click anywhere and of another app coming to the
/// front (`ChatEvent`): the app closes the chat window on a click elsewhere or an app switch, when
/// the user wants that (ADR-DESK-022). The clicks come from a second tap, listen-only, so a click is
/// never held back, and only while the chat window is open.
///
/// It also records the dictation key (`capture`, ADR-DESK-069): while a capture runs, the tap feeds every key to the
/// shared core's capture rule instead of the gesture and keeps it from the app, while Voice is in front. The capture
/// ends once (`CaptureEnd`), and the tap holds the configured key again.
@MainActor
public final class HotkeyMonitor {
    /// What the app hears of while the chat window is open.
    public enum ChatEvent: String, Sendable {
        /// A mouse button went down, anywhere: on the chat window or elsewhere, which the app tells.
        case mouseDown = "chatMouseDown"
        /// Another app came to the front.
        case focusChanged = "chatFocusChanged"
    }

    private var gesture: PushToTalkGesture
    private var tap: CFMachPort?
    private var source: CFRunLoopSource?
    /// The clicks' tap, and the observer of the app in front, while the chat window is open.
    private var chatTap: CFMachPort?
    private var chatSource: CFRunLoopSource?
    private var frontObserver: NSObjectProtocol?
    /// Keys whose key-down the gesture or a capture kept from the app: their key-up is kept from it too.
    private var swallowedKeyUps: Set<UInt16> = []
    /// A recorded key that is no modifier: its press, so its repeats and release stay the hotkey's
    /// (`voice_core_press_feed`).
    private var press = VoicePressState()
    /// The capture under way, the reply it ends with, and which capture it is (a deadline ends only its own).
    private var capture: KeyCapture?
    private var captureEnded: ((CaptureEnd) -> Void)?
    private var captureNumber = 0
    /// Whether Voice's own window is in front: a capture takes keys only then.
    private let isVoiceInFront: () -> Bool
    private let onAction: (PushToTalkGesture.Action) -> Void
    private let onChatEvent: (ChatEvent) -> Void

    public init(
        gesture: PushToTalkGesture, onAction: @escaping (PushToTalkGesture.Action) -> Void,
        onChatEvent: @escaping (ChatEvent) -> Void = { _ in },
        isVoiceInFront: @escaping () -> Bool = { NSWorkspace.shared.frontmostApplication?.processIdentifier == getppid() }
    ) {
        self.gesture = gesture
        self.onAction = onAction
        self.onChatEvent = onChatEvent
        self.isVoiceInFront = isVoiceInFront
        press.modifiers = Self.pressModifiers(gesture.binding)
    }

    public var binding: HotkeyBinding { gesture.binding }
    public var isInstalled: Bool { tap != nil }
    public var isCapturing: Bool { capture != nil }

    /// A new hotkey or new timings. A hold or hands-free listening under way is canceled; whether the
    /// chat window is open carries over.
    public func configure(_ newGesture: PushToTalkGesture) {
        guard newGesture.binding != gesture.binding || newGesture.tapMaxDuration != gesture.tapMaxDuration
            || newGesture.doubleTapWindow != gesture.doubleTapWindow else { return }
        if gesture.isActive { onAction(.cancel) }
        start(newGesture)
    }

    /// `newGesture` (a fresh one) takes over, and the recorded key's press starts over; whether the chat window is
    /// open carries over. A key down before is no press: its key-up still goes where its key-down went.
    private func start(_ newGesture: PushToTalkGesture) {
        let isChatOpen = gesture.isChatOpen
        gesture = newGesture
        gesture.isChatOpen = isChatOpen
        press = VoicePressState()
        press.modifiers = Self.pressModifiers(gesture.binding)
    }

    /// The modifiers a recorded key that is no modifier needs held as it goes down.
    private static func pressModifiers(_ binding: HotkeyBinding) -> UInt32 {
        if case .recorded(let key) = binding, !key.isModifierKey { return key.modifiers }
        return 0
    }

    /// Records one key: every key goes to the capture until it ends, at the latest `deadline` seconds from now, and
    /// `ended` is told how, once. A dictation under way is canceled first; a capture under way ends as canceled.
    /// It needs the tap (`isInstalled`), which feeds it.
    public func capture(deadline: TimeInterval, ended: @escaping (CaptureEnd) -> Void) {
        endCapture(.cancel)
        if gesture.isActive { onAction(.cancel) }
        start(PushToTalkGesture(binding: gesture.binding, tapMaxDuration: gesture.tapMaxDuration, doubleTapWindow: gesture.doubleTapWindow))
        captureNumber += 1
        let number = captureNumber
        capture = KeyCapture()
        captureEnded = ended
        DispatchQueue.main.asyncAfter(deadline: .now() + deadline) { [weak self] in
            MainActor.assumeIsolated {
                guard let self, self.captureNumber == number else { return }
                self.endCapture(.deadline)
            }
        }
    }

    /// The app called the capture under way off (`captureCancel`).
    public func captureCancel() { endCapture(.cancel) }

    private func endCapture(_ end: CaptureEnd) {
        guard let ended = captureEnded else { return }
        capture = nil
        captureEnded = nil
        ended(end)
    }

    /// The chat window opened or closed: Escape closes it while it is open, and clicks and app
    /// switches are told meanwhile.
    public func setChatOpen(_ isOpen: Bool) {
        gesture.isChatOpen = isOpen
        if isOpen { watchChat() } else { unwatchChat() }
    }

    /// A mouse button went down (the clicks' tap). Public for tests.
    public func mouseWentDown() {
        guard gesture.isChatOpen else { return }
        onChatEvent(.mouseDown)
    }

    private func watchChat() {
        if frontObserver == nil {
            frontObserver = NSWorkspace.shared.notificationCenter.addObserver(
                forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main
            ) { [weak self] _ in
                MainActor.assumeIsolated {
                    guard let self, self.gesture.isChatOpen else { return }
                    self.onChatEvent(.focusChanged)
                }
            }
        }
        guard chatTap == nil else { return }
        guard let tap = CGEvent.tapCreate(
            tap: .cgSessionEventTap, place: .tailAppendEventTap, options: .listenOnly, eventsOfInterest: chatTapMask,
            callback: chatTapCallback, userInfo: Unmanaged.passUnretained(self).toOpaque()
        ) else {
            HelperLog.debug("HotkeyMonitor: click tap not created (Accessibility not granted)")
            return
        }
        let source = CFMachPortCreateRunLoopSource(nil, tap, 0)
        CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
        CGEvent.tapEnable(tap: tap, enable: true)
        chatTap = tap
        chatSource = source
    }

    private func unwatchChat() {
        if let frontObserver { NSWorkspace.shared.notificationCenter.removeObserver(frontObserver) }
        frontObserver = nil
        if let chatTap {
            CGEvent.tapEnable(tap: chatTap, enable: false)
            CFMachPortInvalidate(chatTap)
        }
        if let chatSource { CFRunLoopRemoveSource(CFRunLoopGetMain(), chatSource, .commonModes) }
        chatTap = nil
        chatSource = nil
    }

    /// The clicks' tap was switched off by macOS: switched back on.
    fileprivate func chatTapDisabled() {
        if let chatTap { CGEvent.tapEnable(tap: chatTap, enable: true) }
    }

    /// Nothing listens hands-free (the dictation ended without the hotkey, or a double tap's release
    /// found no dictation listening): stop listening hands-free.
    public func dictationEnded() {
        gesture.dictationEnded()
    }

    public func install() {
        uninstall()
        let types: [CGEventType] = [.flagsChanged, .keyDown, .keyUp]
        let mask = types.reduce(CGEventMask(0)) { $0 | CGEventMask(1) << $1.rawValue }
        guard let tap = CGEvent.tapCreate(
            tap: .cgSessionEventTap, place: .headInsertEventTap, options: .defaultTap, eventsOfInterest: mask,
            callback: hotkeyTapCallback, userInfo: Unmanaged.passUnretained(self).toOpaque()
        ) else {
            HelperLog.debug("HotkeyMonitor: event tap not created (Accessibility not granted yet)")
            return
        }
        let source = CFMachPortCreateRunLoopSource(nil, tap, 0)
        CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
        CGEvent.tapEnable(tap: tap, enable: true)
        self.tap = tap
        self.source = source
        HelperLog.debug("HotkeyMonitor installed for \(gesture.hotkey?.rawValue ?? "a recorded key")")
    }

    public func uninstall() {
        if let tap {
            CGEvent.tapEnable(tap: tap, enable: false)
            CFMachPortInvalidate(tap)
        }
        if let source { CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .commonModes) }
        tap = nil
        source = nil
        swallowedKeyUps.removeAll()
        press = VoicePressState()
        press.modifiers = Self.pressModifiers(gesture.binding)
    }

    /// Feeds one event, at `time` (seconds of system uptime), to the gesture; whether it may go on to
    /// the app in front. A key the helpers posted themselves (`ours`, `PostedKeys`) goes on untouched and the
    /// gesture never sees it: the paste of one dictation landing during the next hold does not cancel that hold,
    /// and a key posted between two taps does not undo the double tap. Public for tests.
    public func handle(_ type: CGEventType, keyCode: UInt16, flags: CGEventFlags, isRepeat: Bool, at time: TimeInterval, ours: Bool = false) -> Bool {
        if ours { return true }
        if capture != nil, [.flagsChanged, .keyDown, .keyUp].contains(type) {
            // A key aimed at another app ends the capture, and goes on to that app and the gesture as ever.
            guard isVoiceInFront() else {
                endCapture(.focusLost)
                return handle(type, keyCode: keyCode, flags: flags, isRepeat: isRepeat, at: time)
            }
            return captured(type, keyCode: keyCode, flags: flags, isRepeat: isRepeat)
        }
        var passes = true
        let action: PushToTalkGesture.Action?
        switch type {
        case .tapDisabledByTimeout, .tapDisabledByUserInput:
            // macOS switches a tap off when it answers too slowly; switch it back on.
            HelperLog.debug("HotkeyMonitor: event tap was disabled; re-enabling")
            if let tap { CGEvent.tapEnable(tap: tap, enable: true) }
            action = nil
        case .flagsChanged:
            switch gesture.binding {
            case .builtIn:
                action = gesture.modifierChanged(keyCode: keyCode, isDown: isHotkeyFlagSet(flags), at: time, agent: flags.contains(.maskShift))
            case .recorded(let key) where key.isModifierKey && keyCode == key.keyCode:
                action = gesture.hotkeyChanged(isDown: key.isDown(flags), at: time, agent: !key.isShift && flags.contains(.maskShift))
            case .recorded:
                action = nil
            }
        case .keyDown:
            if case .recorded(let key) = gesture.binding, !key.isModifierKey, keyCode == key.keyCode {
                let event = voice_core_press_feed(&press, 1, isRepeat ? 1 : 0, RecordedKey.held(flags))
                switch event {
                case UInt32(VoicePress.rawValue), UInt32(VoicePressAgent.rawValue):
                    // The dictation key: kept from the app, as its key-up will be.
                    swallowedKeyUps.insert(keyCode)
                    action = gesture.hotkeyChanged(isDown: true, at: time, agent: event == UInt32(VoicePressAgent.rawValue))
                    passes = false
                case UInt32(VoicePressRepeat.rawValue):
                    action = nil
                    passes = false
                default:
                    if isRepeat && swallowedKeyUps.contains(keyCode) {
                        // A repeat goes where its key-down went: kept, as when a capture ended on it.
                        action = nil
                        passes = false
                    } else {
                        // The key with other modifiers: typing, like any other key.
                        action = gesture.keyPressed(keyCode: keyCode, isRepeat: isRepeat)
                    }
                }
                break
            }
            if gesture.owns(keyCode: keyCode) {
                swallowedKeyUps.insert(keyCode)
                passes = false
            }
            action = gesture.keyPressed(keyCode: keyCode, isRepeat: isRepeat)
        case .keyUp:
            passes = swallowedKeyUps.remove(keyCode) == nil
            if case .recorded(let key) = gesture.binding, !key.isModifierKey, keyCode == key.keyCode,
               voice_core_press_feed(&press, 0, 0, RecordedKey.held(flags)) == UInt32(VoicePressRelease.rawValue) {
                action = gesture.hotkeyChanged(isDown: false, at: time)
            } else {
                action = nil
            }
        default:
            action = nil
        }
        // After the tap returns, so the event is on its way before the dictation's work starts.
        if let action {
            DispatchQueue.main.async { [onAction] in onAction(action) }
        }
        return passes
    }

    private func isHotkeyFlagSet(_ flags: CGEventFlags) -> Bool {
        switch gesture.hotkey {
        case .rightOption: flags.contains(.maskAlternate)
        case .function: flags.contains(.maskSecondaryFn)
        case nil: false
        }
    }

    /// One key event during a capture: fed to it and kept from the app (a key-up whose key-down went before the
    /// capture began goes where that went). The event that ends the capture is kept too.
    private func captured(_ type: CGEventType, keyCode: UInt16, flags: CGEventFlags, isRepeat: Bool) -> Bool {
        let end: CaptureEnd?
        var passes = false
        switch type {
        case .flagsChanged:
            end = capture?.flagsChanged(keyCode: keyCode, flags: flags)
        case .keyDown:
            swallowedKeyUps.insert(keyCode)
            end = capture?.keyDown(keyCode: keyCode, isRepeat: isRepeat)
        default:
            passes = swallowedKeyUps.remove(keyCode) == nil
            end = nil
        }
        if let end { endCapture(end) }
        return passes
    }
}

/// The event tap's callback: runs on the main run loop, where the tap's source was added. Internal for tests.
func hotkeyTapCallback(
    proxy: CGEventTapProxy, type: CGEventType, event: CGEvent, userInfo: UnsafeMutableRawPointer?
) -> Unmanaged<CGEvent>? {
    guard let userInfo else { return Unmanaged.passUnretained(event) }
    let monitor = Unmanaged<HotkeyMonitor>.fromOpaque(userInfo).takeUnretainedValue()
    let keyCode = UInt16(event.getIntegerValueField(.keyboardEventKeycode))
    let flags = event.flags
    let isRepeat = event.getIntegerValueField(.keyboardEventAutorepeat) != 0
    let time = ProcessInfo.processInfo.systemUptime
    let ours = PostedKeys.isOurs(event)
    let passes = MainActor.assumeIsolated { monitor.handle(type, keyCode: keyCode, flags: flags, isRepeat: isRepeat, at: time, ours: ours) }
    return passes ? Unmanaged.passUnretained(event) : nil
}

/// What the clicks' tap hears: every mouse button going down, and nothing else.
let chatTapMask: CGEventMask = [CGEventType.leftMouseDown, .rightMouseDown, .otherMouseDown]
    .reduce(CGEventMask(0)) { $0 | CGEventMask(1) << $1.rawValue }

/// The clicks' tap's callback, on the main run loop: listen-only, so what it returns is ignored.
func chatTapCallback(
    proxy: CGEventTapProxy, type: CGEventType, event: CGEvent, userInfo: UnsafeMutableRawPointer?
) -> Unmanaged<CGEvent>? {
    guard let userInfo else { return Unmanaged.passUnretained(event) }
    let monitor = Unmanaged<HotkeyMonitor>.fromOpaque(userInfo).takeUnretainedValue()
    MainActor.assumeIsolated {
        switch type {
        case .tapDisabledByTimeout, .tapDisabledByUserInput: monitor.chatTapDisabled()
        default: monitor.mouseWentDown()
        }
    }
    return Unmanaged.passUnretained(event)
}
