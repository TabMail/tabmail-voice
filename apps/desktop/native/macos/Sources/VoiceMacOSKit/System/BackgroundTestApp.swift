// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

#if DEBUG
import AppKit
import ApplicationServices
import os
import VoiceHelperSupport

/// Debug builds only, never in a release helper: the Mac browser-page tests
/// (`native/shared/browser-pages`) read a Chrome window kept behind the windows in front, so they
/// never take the test Mac's screen. A browser not in front gives no focused window and no focused
/// element of its own, though its page's editor still says it has the focus. With
/// `VOICE_TEST_BACKGROUND_APP=1` in a helper's environment, an app asked for those two answers and
/// giving none gives its first window and the element in that window that says it is focused; and
/// the screen reader takes the app a `testBackgroundApp {pid}` request names as the app in front.
/// Every read after those lookups is the helpers' own. `test/native/macosBackgroundTestApp.test.ts`
/// keeps every use of this inside `#if DEBUG`, so a release helper is built as if it were not here.
/// Keep those uses from moving release code down a file: a release build embeds source line numbers
/// for its runtime errors, so lines added above release code change the binary (measured: 16 lines
/// added above `ScreenReaderService.register(on:screen:targets:)` changed one instruction).
enum BackgroundTestApp {
    static let enabled = ProcessInfo.processInfo.environment["VOICE_TEST_BACKGROUND_APP"] == "1"

    private static let named = OSAllocatedUnfairLock<pid_t?>(initialState: nil)

    /// The app the screen reader reads as the app in front, from the `testBackgroundApp` request.
    static func name(_ pid: pid_t) { named.withLock { $0 = pid } }

    /// The named app as `frontmost` gives an app (its process, name and bundle identifier).
    private static func front() -> (pid_t, String, String?)? {
        guard let pid = named.withLock({ $0 }), let app = NSRunningApplication(processIdentifier: pid) else { return nil }
        return (pid, app.localizedName ?? "", app.bundleIdentifier)
    }

    /// The named app, else what `real` gives: for the screen read (`ScreenAccess`).
    static func frontmost(or real: @escaping @MainActor @Sendable () -> (pid_t, String, String?)?) -> @MainActor @Sendable () -> (pid_t, String, String?)? {
        { front() ?? real() }
    }

    /// The same, for the capture (`TargetWindows.System`).
    @MainActor
    static func frontmost(or real: @escaping () -> (pid_t, String, String?)?) -> () -> (pid_t, String, String?)? {
        { front() ?? real() }
    }

    /// The focused window or element an app (`element`) gave none of: its first window, and the
    /// element in that window that says it is focused (breadth first, at most
    /// `HelperConfig.backgroundTestFocusWalkLimit` elements). Nil for any other element or attribute.
    static func focus(of element: AXUIElement, _ name: String) -> CFTypeRef? {
        guard enabled, name == kAXFocusedUIElementAttribute || name == kAXFocusedWindowAttribute else { return nil }
        func copy(_ element: AXUIElement, _ attribute: String) -> CFTypeRef? {
            var value: CFTypeRef?
            return AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success ? value : nil
        }
        guard copy(element, kAXRoleAttribute) as? String == kAXApplicationRole,
              let window = (copy(element, kAXWindowsAttribute) as? [AXUIElement])?.first else { return nil }
        if name == kAXFocusedWindowAttribute { return window }
        var queue = [window]
        var walked = 0
        while !queue.isEmpty && walked < HelperConfig.backgroundTestFocusWalkLimit {
            let next = queue.removeFirst()
            walked += 1
            AXUIElementSetMessagingTimeout(next, HelperConfig.contextLookupTimeout)
            if copy(next, kAXFocusedAttribute) as? Bool == true { return next }
            queue.append(contentsOf: (copy(next, kAXChildrenAttribute) as? [AXUIElement]) ?? [])
        }
        return nil
    }
}

extension ScreenReaderService {
    /// The debug screen reader's `register(on:)` (`voice-screen-reader`'s `main.swift`): with
    /// `VOICE_TEST_BACKGROUND_APP=1`, the app a `testBackgroundApp {pid}` request names is the app in
    /// front, for the screen read and for the capture; without it, `register(on:)` itself.
    @MainActor
    public static func registerWithBackgroundTestApp(on channel: HelperChannel) {
        guard BackgroundTestApp.enabled else { return register(on: channel) }
        var screen = ScreenAccess.accessibility
        screen.frontmost = BackgroundTestApp.frontmost(or: screen.frontmost)
        var system = TargetWindows.System.live()
        system.frontmost = BackgroundTestApp.frontmost(or: system.frontmost)
        register(on: channel, screen: screen, targets: TargetWindows(system: system))
        channel.on("testBackgroundApp") { params in
            guard let pid = params["pid"]?.integer.flatMap({ pid_t(exactly: $0) }) else { throw HelperError("testBackgroundApp needs pid") }
            BackgroundTestApp.name(pid)
            return .null
        }
    }
}
#endif
