// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import Foundation
import os
import Testing
import VoiceHelperSupport
@testable import VoiceMicrophoneKit

/// A request whose number is no whole number in range (a fraction, 1e100) is refused with an
/// error, not converted: a trapping conversion would crash the helper, and with it the dictation.
/// What the shared core refuses (`request-cases.json`) is refused here as on Windows and Linux.
struct MicrophoneServiceRequestTests {
    @Test func aMalformedNumberIsRefusedNotTrappedOn() async throws {
        let lines = OSAllocatedUnfairLock<[Data]>(initialState: [])
        let channel = HelperChannel(output: { line in lines.withLock { $0.append(line) } })
        let service = MicrophoneService.register(on: channel, end: {})
        // Session 10 stopped first: a start this test lets through would be skipped, never run.
        await channel.handle(line: Data(#"{"id":0,"method":"microphoneStop","params":{"session":10}}"#.utf8))
        lines.withLock { $0.removeAll() }
        let requests = [
            #"{"id":1,"method":"microphoneStop","params":{"session":1e100}}"#,
            #"{"id":5,"method":"microphoneStop","params":{"session":0}}"#,
            #"{"id":6,"method":"microphoneStart","params":{"session":0,"sampleRate":16000}}"#,
            #"{"id":7,"method":"microphoneStart","params":{"session":-1,"sampleRate":16000}}"#,
            #"{"id":8,"method":"microphoneStart","params":{"session":5,"sampleRate":7999}}"#,
            #"{"id":9,"method":"microphoneStart","params":{"session":5,"sampleRate":96001}}"#,
            #"{"id":10,"method":"microphoneStart","params":{"session":5,"sampleRate":16000.5}}"#,
            #"{"id":2,"method":"microphoneStart","params":{"session":1.5,"sampleRate":16000}}"#,
            #"{"id":3,"method":"microphoneStart","params":{"session":1,"sampleRate":0}}"#,
            #"{"id":4,"method":"microphoneStart","params":{"session":1}}"#,
        ]
        for request in requests { await channel.handle(line: Data(request.utf8)) }

        let replies = try lines.withLock { $0 }.map { try #require(JSONSerialization.jsonObject(with: $0) as? [String: Any]) }
        #expect(replies.count == requests.count)
        #expect(replies.allSatisfy { $0["error"] != nil && $0["result"] == nil })
        withExtendedLifetime(service) {}
    }

    /// What the shared core accepts reaches the microphone as the app sent it: a start's session and
    /// its rate, a stop's session. No engine is started here.
    @Test func anAcceptedRequestKeepsItsSessionAndRate() throws {
        let start = try #require(MicrophoneService.checked("microphoneStart", ["session": .number(1), "sampleRate": .number(16000)]))
        #expect(start.session == 1 && start.sampleRate == 16000)
        let stop = try #require(MicrophoneService.checked("microphoneStop", ["session": .number(7)]))
        #expect(stop.session == 7)
    }

    /// The device a start or prepare names reaches the microphone as the app sent it, and none for
    /// the system setting; one the shared core refuses (empty, not a string) is refused.
    @Test func theNamedDeviceIsCheckedByTheCore() throws {
        let named = try #require(MicrophoneService.checked("microphoneStart", ["session": .number(1), "sampleRate": .number(16000), "device": .string("BuiltInMicrophoneDevice")]))
        #expect(named.device == "BuiltInMicrophoneDevice")
        let system = try #require(MicrophoneService.checked("microphoneStart", ["session": .number(1), "sampleRate": .number(16000), "device": nil]))
        #expect(system.device == nil)
        #expect(MicrophoneService.checked("microphoneStart", ["session": .number(1), "sampleRate": .number(16000), "device": .string("")]) == nil)
        #expect(MicrophoneService.checkedPrepare(["device": .string("BuiltInMicrophoneDevice")]) == .some("BuiltInMicrophoneDevice"))
        #expect(MicrophoneService.checkedPrepare(["device": nil]) == .some(nil))
        #expect(MicrophoneService.checkedPrepare(["device": .number(4)]) == nil)
    }

    /// `microphoneList` answers with the devices, which needs no microphone and starts nothing.
    @Test func theListIsAnswered() async throws {
        let lines = OSAllocatedUnfairLock<[Data]>(initialState: [])
        let channel = HelperChannel(output: { line in lines.withLock { $0.append(line) } })
        let service = MicrophoneService.register(on: channel, end: {})
        await channel.handle(line: Data(#"{"id":1,"method":"microphoneList","params":{}}"#.utf8))
        let replies = try lines.withLock { $0 }.map { try #require(JSONSerialization.jsonObject(with: $0) as? [String: Any]) }
        #expect(replies.count == 1)
        let result = try #require(replies.first?["result"] as? [String: Any])
        #expect(result["devices"] is [Any])
        withExtendedLifetime(service) {}
    }

    /// A stop for a session that is not running (the app's stop reaching the helper started afresh
    /// after an input change) is answered, and the process goes on with its prepared engine.
    @Test func aStopWithNothingRunningKeepsTheProcess() async throws {
        let lines = OSAllocatedUnfairLock<[Data]>(initialState: [])
        let ended = OSAllocatedUnfairLock(initialState: false)
        let channel = HelperChannel(output: { line in lines.withLock { $0.append(line) } })
        let service = MicrophoneService.register(on: channel, end: { ended.withLock { $0 = true } })

        await channel.handle(line: Data(#"{"id":1,"method":"microphoneStop","params":{"session":1}}"#.utf8))
        // Anything ending the process would be on the chunk queue by now; let it run.
        try await Task.sleep(for: .milliseconds(100))

        let replies = try lines.withLock { $0 }.map { try #require(JSONSerialization.jsonObject(with: $0) as? [String: Any]) }
        #expect(replies.count == 1 && replies.first?["result"] != nil)
        #expect(!ended.withLock { $0 })
        withExtendedLifetime(service) {}
    }

    /// The code the process ends itself with to be started afresh is the one the app restarts it at
    /// once for without calling it a failure (`microphoneHelperRestartExitCode` in the app's config,
    /// which `helperContract.test.ts` holds to this).
    @Test func theRestartExitCodeIsTheAppsRestartCode() {
        #expect(MicrophoneService.restartExitCode == 75)
    }
}

/// The process ends only after the chunks already queued are sent, so the app has all that was
/// heard, and it does end.
struct MicrophoneServiceEndingTests {
    @Test func theProcessEndsAfterTheQueuedChunks() async {
        let order = OSAllocatedUnfairLock<[String]>(initialState: [])
        let chunkQueue = DispatchQueue(label: "ai.tabmail.voice.helper.test.microphoneChunks")
        let gate = DispatchSemaphore(value: 0)
        chunkQueue.async {
            gate.wait()
            order.withLock { $0.append("chunk") }
        }
        let ended = DispatchSemaphore(value: 0)
        MicrophoneService.ending(after: chunkQueue, end: {
            order.withLock { $0.append("end") }
            ended.signal()
        })()
        gate.signal()
        let result = await withCheckedContinuation { continuation in
            DispatchQueue.global().async {
                continuation.resume(returning: ended.wait(timeout: .now() + .seconds(5)))
            }
        }
        #expect(result == .success)
        #expect(order.withLock { $0 } == ["chunk", "end"])
    }
}

/// A stop ends the process at once, not behind the chunks still queued: the app takes none after
/// its stop, and writing one waits on the app reading the pipe while the microphone runs until the
/// process ends.
struct MicrophoneServiceStopTests {
    @Test func aStopEndsTheProcessBeforeItReturnsWhileAChunkWriteIsBlocked() {
        let chunkQueue = DispatchQueue(label: "ai.tabmail.voice.helper.test.microphoneChunks")
        let gate = DispatchSemaphore(value: 0)
        chunkQueue.async { gate.wait() }
        let ended = OSAllocatedUnfairLock(initialState: false)
        MicrophoneService.endingNow(end: { ended.withLock { $0 = true } })()
        // Ended on the caller's thread, before returning, with the write still blocked.
        #expect(ended.withLock { $0 })
        gate.signal()
    }
}

/// A chunk as the app reads it off the wire: its session a number, its samples base64 of
/// little-endian 32-bit floats that decode back to the samples sent.
struct MicrophoneChunkEventTests {
    @Test func aChunkEventCarriesANumericSessionAndItsSamples() throws {
        let lines = OSAllocatedUnfairLock<[Data]>(initialState: [])
        let channel = HelperChannel(output: { line in lines.withLock { $0.append(line) } })
        let samples: [Float] = [0.25, -0.5, 1]

        channel.emit(MicrophoneService.microphoneChunkEvent, MicrophoneService.microphoneChunk(session: 7, samples: samples))

        let line = try #require(lines.withLock { $0.first })
        let object = try #require(try JSONSerialization.jsonObject(with: line) as? [String: Any])
        #expect(object["event"] as? String == "microphoneChunk")
        #expect((object["session"] as? NSNumber)?.intValue == 7 && !(object["session"] is String))
        let encoded = try #require(object["samples"] as? String)
        let bytes = try #require(Data(base64Encoded: encoded))
        #expect(bytes.count == samples.count * 4)
        // One statement per byte: Xcode 26.5's type checker gives up on the four-term `|` and `<<` chain.
        let decoded = (0..<samples.count).map { (index: Int) -> Float in
            var word: UInt32 = 0
            for byte in 0..<4 {
                let value = UInt32(bytes[index * 4 + byte])
                word |= value << UInt32(8 * byte)
            }
            return Float(bitPattern: word)
        }
        #expect(decoded == samples)
    }
}
