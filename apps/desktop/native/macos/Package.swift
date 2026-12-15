// swift-tools-version: 6.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import PackageDescription
import Foundation

// The manifest runs on the build machine, so `arch` is the host's: a build for the other
// architecture (the Intel app's helpers, built on Apple silicon) names its Rust target in
// `VOICE_RUST_TARGET` (scripts/macos/build-native.mts).
#if arch(arm64)
let hostRustTarget = "aarch64-apple-darwin"
#else
let hostRustTarget = "x86_64-apple-darwin"
#endif
let rustTarget = ProcessInfo.processInfo.environment["VOICE_RUST_TARGET"] ?? hostRustTarget
let rustLibrary = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    .appendingPathComponent("../shared/rust/target/\(rustTarget)/release").standardizedFileURL.path

/// TabMail Voice's macOS helpers: small executables the Electron app starts and talks to over
/// stdin/stdout, one JSON object a line (ADR-DESK-032). `voice-hotkey` owns the keyboard event tap;
/// `voice-microphone` owns the microphone, in a process of its own that is started afresh when the
/// input device changes; `voice-screen-reader` reads the screen, and nothing else (ADR-DESK-053);
/// `voice-field-reader` reads the focused field for correction learning, and nothing else;
/// `voice-macos` does everything else that needs AppKit or Accessibility.
/// Each helper is an executable target (`VoiceHotkey`, `VoiceMacOS`, `VoiceMicrophone`,
/// `VoiceScreenReader`, `VoiceFieldReader`: its `main.swift`) over a library target (`…Kit`) its
/// tests import; the products keep the helpers' executable names. The two readers' code lives in
/// `VoiceMacOSKit` beside the Accessibility code they share.
let package = Package(
    name: "VoiceNative",
    platforms: [.macOS(.v15)],
    products: [
        .executable(name: "voice-hotkey", targets: ["VoiceHotkey"]),
        .executable(name: "voice-macos", targets: ["VoiceMacOS"]),
        .executable(name: "voice-microphone", targets: ["VoiceMicrophone"]),
        .executable(name: "voice-screen-reader", targets: ["VoiceScreenReader"]),
        .executable(name: "voice-field-reader", targets: ["VoiceFieldReader"]),
    ],
    targets: [
        .systemLibrary(name: "CVoiceCore"),
        .target(name: "VoiceHelperSupport", swiftSettings: strict),
        .target(name: "VoiceHotkeyKit", dependencies: ["VoiceHelperSupport", "CVoiceCore"], swiftSettings: strict, linkerSettings: [.unsafeFlags(["-L", rustLibrary]), .linkedLibrary("tabmail_voice_core")]),
        .executableTarget(name: "VoiceHotkey", dependencies: ["VoiceHotkeyKit", "VoiceHelperSupport"], swiftSettings: strict),
        .target(name: "VoiceMacOSKit", dependencies: ["VoiceHelperSupport", "CVoiceCore"], swiftSettings: strict, linkerSettings: [.unsafeFlags(["-L", rustLibrary]), .linkedLibrary("tabmail_voice_core")]),
        .executableTarget(name: "VoiceMacOS", dependencies: ["VoiceMacOSKit", "VoiceHelperSupport"], swiftSettings: strict),
        .executableTarget(name: "VoiceScreenReader", dependencies: ["VoiceMacOSKit", "VoiceHelperSupport"], swiftSettings: strict),
        .executableTarget(name: "VoiceFieldReader", dependencies: ["VoiceMacOSKit", "VoiceHelperSupport"], swiftSettings: strict),
        .target(name: "VoiceMicrophoneKit", dependencies: ["VoiceHelperSupport", "CVoiceCore"], swiftSettings: strict, linkerSettings: [.unsafeFlags(["-L", rustLibrary]), .linkedLibrary("tabmail_voice_core")]),
        .executableTarget(name: "VoiceMicrophone", dependencies: ["VoiceMicrophoneKit", "VoiceHelperSupport"], swiftSettings: strict),
        .testTarget(name: "VoiceHotkeyKitTests", dependencies: ["VoiceHotkeyKit", "VoiceHelperSupport"], swiftSettings: strict),
        .testTarget(name: "VoiceMacOSKitTests", dependencies: ["VoiceMacOSKit", "VoiceHelperSupport"], swiftSettings: strict),
        .testTarget(name: "VoiceMicrophoneKitTests", dependencies: ["VoiceMicrophoneKit", "VoiceHelperSupport"], swiftSettings: strict),
        .testTarget(name: "VoiceHelperSupportTests", dependencies: ["VoiceHelperSupport"], swiftSettings: strict),
    ]
)

/// Swift 6 language mode (complete concurrency checking) and warnings as errors, as in every TabMail target,
/// stated here rather than left to the tools version.
var strict: [SwiftSetting] { [.swiftLanguageMode(.v6), .unsafeFlags(["-warnings-as-errors"])] }
