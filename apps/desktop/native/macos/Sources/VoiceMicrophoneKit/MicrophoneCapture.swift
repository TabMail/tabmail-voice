// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import AVFoundation
import CVoiceCore
import CoreAudio
import os
import VoiceHelperSupport

/// The microphone, as the Swift app's `MicrophoneCapture` runs it: an `AVAudioEngine`
/// whose slow, microphone-off setup (the engine, the input node, the tap, `prepare()`) is done ahead
/// of time, so `start` only starts the device (≈ 0.6 s from key-down to the first audio, against
/// ≈ 1.5 s for Chromium's `getUserMedia`, which opens the device afresh each time). Each buffer is
/// converted to mono float samples at the app's rate and handed to `onSamples`. The input is the
/// device the app names (the user's pick in Settings › Dictation) when it is connected, else the
/// system default input (`InputDevices.resolve`).
///
/// Sessions are numbered by the app; which one runs is `MicrophoneSessions`' decision. The
/// microphone runs only from a start until the process ends at its stop, and a prepared engine
/// never opens the device.
///
/// One engine per process: when a session stops (or a start comes after the engine started),
/// `onStopped` is told and the process is expected to end at once; when its engine failed to start,
/// the default input changes (System Settings › Sound, AirPods connecting or switched off), a picked
/// device in use goes away, or the
/// running engine stops by itself (AVAudioEngine stops when its input's format changes), `onEnd`
/// is told and the process is expected to end after the chunks already queued; the app starts the helper afresh, which
/// prepares the next engine, and a dictation that was running ends as the helper's exit ends it.
/// A second engine in the same process did not work: with a Bluetooth headset, which changes mode
/// as a dictation ends, the engine prepared after a stop lost its configuration as it started,
/// every other dictation; an engine bound to a device that went away rebinds itself inside
/// AVFAudio, and building, starting or releasing any engine meanwhile waited on the audio system
/// for up to minutes (one build took 64 s after AirPods were switched off), raised an Objective-C
/// exception in `installTap`, or crashed in AVFAudio's own listener. So nothing here reacts to a
/// change but by saying so, from a queue no engine work runs on, and no engine that was prepared
/// or ran is released here: the process ending releases it. (One built for an input with no
/// format, which never had a tap, is dropped at once.)
///
/// Nor is an engine that started ever stopped here: the process ending stops it. `AVAudioEngine.stop`
/// called just after `start` returned (a dictation stopped or cancelled at once) tears down the input
/// while Core Audio's IO thread is still starting on it, and that thread then calls a null function
/// and crashes the process. A stop only stops the chunks (nothing more reaches the app) and ends the
/// process, whose exit turns the microphone off.
final class MicrophoneCapture: @unchecked Sendable {
    enum CaptureError: Error {
        case noInputDevice
        case cannotConvert
        /// This process's engine has started, or was prepared for another device: the start is
        /// for a fresh process.
        case engineUsed
    }

    private struct Prepared {
        let engine: AVAudioEngine
        let device: AudioDeviceID
    }

    /// The running session's state, read on the render thread.
    struct TapState {
        let session: Int
        let sampleRate: Double
        var converter: AVAudioConverter?
    }

    /// Receives each converted chunk, with its session, on the audio render thread.
    private let onSamples: @Sendable (Int, [Float]) -> Void
    /// Told that the process should end after the chunks already queued (its engine failed to
    /// start, or the input changed, so a dictation running keeps all that was heard). Not on
    /// the capture queue when the input changed, as an engine may be holding it.
    private let onEnd: @Sendable () -> Void
    /// Told that the process should end at once, the microphone still running: the app stopped its
    /// session (or moved to a newer one) and takes none of its chunks, so nothing waits on them; the
    /// exit is what turns the microphone off, and must not wait on the app reading its output.
    private let onStopped: @Sendable () -> Void
    /// Where the default input's changes arrive.
    private let changeQueue = DispatchQueue(label: "ai.tabmail.voice.helper.microphoneChanges", qos: .userInitiated)
    private let queue = DispatchQueue(label: "ai.tabmail.voice.helper.microphone", qos: .userInitiated)
    /// The running session and its converter, read on the render thread.
    private let tap = OSAllocatedUnfairLock<TapState?>(uncheckedState: nil)
    // Queue-confined.
    private var prepared: Prepared?
    /// The engine that started (or failed to), kept running until the process ends: stopping it
    /// races Core Audio's IO thread, and releasing it while a headset changes waits on the audio
    /// system, which would hold up the process's end.
    private var started: AVAudioEngine?
    private var sessions = MicrophoneSessions()
    private var defaultDeviceListener: AudioObjectPropertyListenerBlock?
    /// Watches the picked device the engine is bound to for going away. Queue-confined.
    private var aliveListener: (device: AudioDeviceID, block: AudioObjectPropertyListenerBlock)?
    /// Watches the running engine for a configuration change (it stopped by itself).
    private var configurationObserver: NSObjectProtocol?

    init(onSamples: @escaping @Sendable (Int, [Float]) -> Void, onEnd: @escaping @Sendable () -> Void, onStopped: @escaping @Sendable () -> Void) {
        self.onSamples = onSamples
        self.onEnd = onEnd
        self.onStopped = onStopped
        let listener: AudioObjectPropertyListenerBlock = { _, _ in
            HelperLog.debug("MicrophoneCapture: the default input changed")
            onEnd()
        }
        var address = InputDevices.defaultInputAddress
        AudioObjectAddPropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &address, changeQueue, listener)
        defaultDeviceListener = listener
    }

    deinit {
        if let defaultDeviceListener {
            var address = InputDevices.defaultInputAddress
            AudioObjectRemovePropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &address, changeQueue, defaultDeviceListener)
        }
        if let aliveListener {
            var address = InputDevices.aliveAddress
            AudioObjectRemovePropertyListenerBlock(aliveListener.device, &address, changeQueue, aliveListener.block)
        }
    }

    /// Does the slow, microphone-off setup ahead of the next `start`, for the input `device` names
    /// (a Core Audio UID; nil for the system default).
    func prepare(device: String?) async {
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            queue.async {
                self.prepareOnQueue(device: device)
                continuation.resume()
            }
        }
    }

    /// Starts the microphone for `session`, its chunks at `sampleRate`, on the input `device` names
    /// (nil for the system default); returns once it runs. Stops an older session still running. A
    /// session already stopped, or older than the one running, is not started.
    func start(session: Int, sampleRate: Double, device: String?) async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
            queue.async {
                do {
                    try self.startOnQueue(session: session, sampleRate: sampleRate, device: device)
                    continuation.resume()
                } catch {
                    continuation.resume(throwing: error)
                }
            }
        }
    }

    /// Stops `session` (and any older one) if it runs: its chunks stop, and the process then ends,
    /// which turns the microphone off; the next engine is prepared in the one started in its place.
    func stop(session: Int) async {
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            queue.async {
                if self.sessions.stop(session) {
                    self.endSession()
                    self.onStopped()
                }
                continuation.resume()
            }
        }
    }

    private func startOnQueue(session: Int, sampleRate: Double, device: String?) throws {
        switch sessions.start(session) {
        case .skipped:
            HelperLog.debug("MicrophoneCapture: session \(session) was stopped or superseded before it started")
            return
        case .endsProcess:
            HelperLog.debug("MicrophoneCapture: session \(session) asked after this process's engine started; ending")
            endSession()
            onStopped()
            throw CaptureError.engineUsed
        case .runs:
            break
        }
        let current = InputDevices.resolve(device, among: device == nil ? [] : InputDevices.all(), systemDefault: InputDevices.systemDefault())
        do {
            let engine: AVAudioEngine
            if let prepared {
                // Prepared for another device: the input changed (or the pick did), and the process is ending.
                guard prepared.device == current.device else { throw CaptureError.engineUsed }
                engine = prepared.engine
            } else {
                HelperLog.debug("MicrophoneCapture: no engine prepared for device \(current.device); building one")
                engine = try makeEngine(for: current)
            }
            prepared = nil
            tap.withLockUnchecked { $0 = TapState(session: session, sampleRate: sampleRate) }
            // Watched before it starts, so a change as it starts is not missed. Only the running
            // engine is watched (the observer is removed as its session ends), and the notification names it
            // without being handed it: nothing here may hold the engine.
            let onEnd = self.onEnd
            configurationObserver = NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil) { _ in
                HelperLog.error("MicrophoneCapture: session \(session) lost: the input's configuration changed")
                onEnd()
            }
            let starting = ContinuousClock.now
            do {
                try engine.start()
            } catch {
                tap.withLockUnchecked { $0 = nil }
                if let configurationObserver { NotificationCenter.default.removeObserver(configurationObserver) }
                configurationObserver = nil
                // Kept, as a started engine is: the process ends with it.
                started = engine
                throw error
            }
            started = engine
            HelperLog.debug("MicrophoneCapture: engine started in \(Self.milliseconds(since: starting))")
        } catch {
            sessions.failed(session)
            // A start the app tries again goes to a fresh process.
            onEnd()
            throw error
        }
        HelperLog.debug("MicrophoneCapture: session \(session) started")
    }

    /// Ends the running session: no chunk reaches the app after it, and a change of the input no
    /// longer counts as its loss. The engine is neither stopped nor released (see the type): the
    /// process ending, which follows, does both.
    private func endSession() {
        tap.withLockUnchecked { $0 = nil }
        if let configurationObserver { NotificationCenter.default.removeObserver(configurationObserver) }
        configurationObserver = nil
        guard started != nil else { return }
        HelperLog.debug("MicrophoneCapture: session ended; the process's exit stops the engine")
    }

    /// Prepares the process's engine, unless one is prepared or has started.
    private func prepareOnQueue(device: String?) {
        guard prepared == nil, sessions.mayPrepare else { return }
        HelperLog.debug("MicrophoneCapture: preparing")
        do {
            let current = InputDevices.resolve(device, among: device == nil ? [] : InputDevices.all(), systemDefault: InputDevices.systemDefault())
            let began = ContinuousClock.now
            prepared = Prepared(engine: try makeEngine(for: current), device: current.device)
            HelperLog.debug("MicrophoneCapture: prepared for device \(current.device) (\(Self.transportName(InputDevices.transport(of: current.device))), \(current.picked ? "picked" : device == nil ? "system setting" : "picked one not connected; system setting")) in \(Self.milliseconds(since: began))")
        } catch {
            HelperLog.error("MicrophoneCapture: prepare failed: \(type(of: error))")
        }
    }

    /// An engine for `target`, bound to its device when it is the picked one, which is then watched
    /// for going away.
    private func makeEngine(for target: (device: AudioDeviceID, picked: Bool)) throws -> AVAudioEngine {
        // Each step's time goes to the debug log: on a Bluetooth headset building the engine took
        // over 3 s, and the total alone does not say which call waits.
        var step = ContinuousClock.now
        var steps: [String] = []
        func mark(_ name: String) {
            steps.append("\(name) \(Self.milliseconds(since: step))")
            step = ContinuousClock.now
        }
        let engine = AVAudioEngine()
        mark("engine")
        let input = engine.inputNode
        mark("input node")
        if target.picked {
            try InputDevices.bind(input, to: target.device)
            watchAlive(target.device)
            mark("device")
        }
        // The device's own format: `installTap` raises an exception Swift cannot catch when it has
        // no sample rate or channels (no input).
        let hardware = input.inputFormat(forBus: 0)
        mark("format")
        guard hardware.sampleRate > 0, hardware.channelCount > 0 else {
            HelperLog.debug("MicrophoneCapture: no input after \(steps.joined(separator: ", "))")
            throw CaptureError.noInputDevice
        }
        HelperLog.debug("MicrophoneCapture: input at \(Int(hardware.sampleRate)) Hz, \(hardware.channelCount) channel(s)")
        // No format given: the tap takes the node's own. One read here and passed in can already
        // differ from the device's by the time it is installed, which raises the same exception.
        input.installTap(onBus: 0, bufferSize: HelperConfig.tapBufferSize, format: nil) { [weak self] buffer, _ in
            self?.deliver(buffer)
        }
        mark("tap")
        engine.prepare()
        mark("prepare")
        HelperLog.debug("MicrophoneCapture: engine built: \(steps.joined(separator: ", "))")
        return engine
    }

    /// Ends the process (`onEnd`) when the picked `device` goes away: the default input's listener
    /// does not tell it when the device is not the default. Once per process, as one engine is.
    private func watchAlive(_ device: AudioDeviceID) {
        guard aliveListener == nil else { return }
        let onEnd = self.onEnd
        let listener: AudioObjectPropertyListenerBlock = { _, _ in
            HelperLog.debug("MicrophoneCapture: the picked input went away")
            onEnd()
        }
        var address = InputDevices.aliveAddress
        guard AudioObjectAddPropertyListenerBlock(device, &address, changeQueue, listener) == noErr else { return }
        aliveListener = (device, listener)
    }

    /// The time since `start` in whole milliseconds, as the debug log writes it.
    private static func milliseconds(since start: ContinuousClock.Instant) -> String {
        (ContinuousClock.now - start).formatted(.units(allowed: [.milliseconds]))
    }

    /// Converts a captured buffer for the running session and hands it on. On the render thread.
    private func deliver(_ buffer: AVAudioPCMBuffer) {
        let converted = tap.withLockUnchecked { Self.convert(buffer, for: &$0) }
        if let (session, samples) = converted { onSamples(session, samples) }
    }

    /// `buffer` converted for the session `state` names, with nothing while none runs. Keeps the
    /// converter in `state` for the session's next buffer, which it carries on.
    static func convert(_ buffer: AVAudioPCMBuffer, for state: inout TapState?) -> (Int, [Float])? {
        guard let current = state else { return nil }
        do {
            let (converter, samples) = try convert(buffer, sampleRate: current.sampleRate, converter: current.converter)
            state?.converter = converter
            return (current.session, samples)
        } catch {
            HelperLog.error("MicrophoneCapture: conversion failed: \(type(of: error))")
            return nil
        }
    }

    /// `buffer` as mono float samples at `sampleRate`, all channels mixed down, with the converter to
    /// use for the next buffer.
    static func convert(_ buffer: AVAudioPCMBuffer, sampleRate: Double, converter: AVAudioConverter?) throws -> (AVAudioConverter, [Float]) {
        guard let outputFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: sampleRate, channels: 1, interleaved: false) else {
            throw CaptureError.cannotConvert
        }
        let converter = try {
            if let converter, converter.inputFormat == buffer.format, converter.outputFormat == outputFormat { return converter }
            guard let made = AVAudioConverter(from: buffer.format, to: outputFormat) else { throw CaptureError.cannotConvert }
            made.downmix = true
            return made
        }()
        let capacity = AVAudioFrameCount((Double(buffer.frameLength) * sampleRate / buffer.format.sampleRate).rounded(.up))
        guard let output = AVAudioPCMBuffer(pcmFormat: outputFormat, frameCapacity: max(capacity, 1)) else {
            throw CaptureError.cannotConvert
        }
        let supplied = OSAllocatedUnfairLock(initialState: false)
        // The converter calls its input block synchronously inside `convert`, on this thread, so the buffer never
        // crosses threads. The block is @Sendable in Xcode 26.5's SDK (the release build's) and not in Xcode 27's;
        // the box compiles the same under both.
        let input = ConverterInput(buffer: buffer)
        var conversionError: NSError?
        let status = converter.convert(to: output, error: &conversionError) { _, outStatus in
            let wasSupplied = supplied.withLock { value in
                defer { value = true }
                return value
            }
            if wasSupplied {
                outStatus.pointee = .noDataNow
                return nil
            }
            outStatus.pointee = .haveData
            return input.buffer
        }
        if status == .error { throw conversionError ?? CaptureError.cannotConvert }
        guard let channel = output.floatChannelData?[0] else { throw CaptureError.cannotConvert }
        return (converter, Array(UnsafeBufferPointer(start: channel, count: Int(output.frameLength))))
    }

    /// A transport type for the log: its four characters ("blue", "usb", "bltn"), which name no
    /// device; "unknown" when they are not printable.
    static func transportName(_ transport: UInt32) -> String {
        let bytes = [24, 16, 8, 0].map { UInt8(truncatingIfNeeded: transport >> $0) }
        guard bytes.allSatisfy({ $0 >= 0x20 && $0 < 0x7F }) else { return "unknown" }
        return String(decoding: bytes, as: UTF8.self).trimmingCharacters(in: .whitespaces)
    }
}

/// Which of the app's numbered sessions the microphone runs for, and when the process ends: the
/// shared core's decision (`native/shared/rust/src/microphone.rs`, its cases in
/// `native/shared/microphone/session-cases.json`), the same in every `voice-microphone`.
struct MicrophoneSessions {
    enum Start: Equatable {
        /// The engine starts for the session.
        case runs
        /// Already stopped or superseded: nothing happens.
        case skipped
        /// The process's engine has started: any running session stops, and the process ends.
        case endsProcess
    }

    private var state = VoiceMicrophoneSessions()

    /// The session the microphone runs for.
    var running: Int? {
        var state = state
        let session = voice_core_microphone_running(&state)
        return session == 0 ? nil : Int(session)
    }

    /// Whether the engine may be prepared: it has not started.
    var mayPrepare: Bool {
        var state = state
        return voice_core_microphone_may_prepare(&state) != 0
    }

    mutating func start(_ session: Int) -> Start {
        switch voice_core_microphone_start(&state, Int64(session)) {
        case UInt32(VoiceMicrophoneRuns.rawValue): .runs
        case UInt32(VoiceMicrophoneEndsProcess.rawValue): .endsProcess
        default: .skipped
        }
    }

    /// Whether the running session stops, `session` itself or an older one, which ends the process.
    mutating func stop(_ session: Int) -> Bool {
        voice_core_microphone_stop(&state, Int64(session)) != 0
    }

    /// `session`'s start failed: nothing runs, no older session starts, and the process ends.
    mutating func failed(_ session: Int) {
        voice_core_microphone_failed(&state, Int64(session))
    }
}

/// The one buffer `MicrophoneCapture.convert` hands its converter's input block (why a box: see there).
private final class ConverterInput: @unchecked Sendable {
    let buffer: AVAudioPCMBuffer

    init(buffer: AVAudioPCMBuffer) {
        self.buffer = buffer
    }
}
