// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import AVFoundation
import CoreAudio
import VoiceHelperSupport

/// An input device as Core Audio lists it: its ID in this process, its UID (stable across
/// launches and reconnections, which the app stores for the user's choice), its name and how it is
/// connected.
struct InputDevice: Equatable {
    let id: AudioDeviceID
    let uid: String
    let name: String
    let transport: UInt32

    /// Connected over Bluetooth, classic or Low Energy: such a microphone takes seconds to start, as
    /// the headset changes mode.
    var isBluetooth: Bool { InputDevices.isBluetooth(transport: transport) }
}

/// The input devices the user can pick in Settings › Dictation, and the one a dictation uses: the
/// device the app names when it is connected, else the system default input (System Settings ›
/// Sound › Input). The app names none for "System setting".
enum InputDevices {
    /// Every device with an input stream that Core Audio does not hide, in its order, less the
    /// aggregates that live only as long as some process (`isTransientAggregate`).
    static func all() -> [InputDevice] {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDevices,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var size = UInt32(0)
        guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size) == noErr else { return [] }
        var ids = [AudioDeviceID](repeating: 0, count: Int(size) / MemoryLayout<AudioDeviceID>.size)
        guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &ids) == noErr else { return [] }
        return ids.prefix(Int(size) / MemoryLayout<AudioDeviceID>.size).compactMap { id in
            guard hasInput(id), !isHidden(id), let uid = string(kAudioDevicePropertyDeviceUID, of: id) else { return nil }
            let name = string(kAudioObjectPropertyName, of: id) ?? uid
            let transport = transport(of: id)
            guard !isTransientAggregate(uid: uid, name: name, isPrivateAggregate: transport == kAudioDeviceTransportTypeAggregate && isPrivate(id)) else { return nil }
            return InputDevice(id: id, uid: uid, name: name, transport: transport)
        }
    }

    /// The name and UID Core Audio gives the aggregate an audio engine makes for its process,
    /// `CADefaultDeviceAggregate-<process id>-<n>`.
    static let processAggregatePrefix = "CADefaultDeviceAggregate-"

    /// An aggregate device that belongs to one running process, not to the user: the one an audio
    /// engine (voice processing among them) makes in any app, named by `processAggregatePrefix`, or
    /// any aggregate its maker flagged private. It goes away with that process, so Settings never
    /// offers it. Aggregates the user made in Audio MIDI Setup are neither, and stay.
    static func isTransientAggregate(uid: String, name: String, isPrivateAggregate: Bool) -> Bool {
        isPrivateAggregate || uid.hasPrefix(processAggregatePrefix) || name.hasPrefix(processAggregatePrefix)
    }

    /// The device a prepare or start uses: the one `uid` names among `devices` when it is there,
    /// else `systemDefault`. `picked` says whether it is the named one, which the engine is then
    /// bound to; the system default is left as the engine finds it.
    static func resolve(_ uid: String?, among devices: [InputDevice], systemDefault: AudioDeviceID) -> (device: AudioDeviceID, picked: Bool) {
        if let uid, let device = devices.first(where: { $0.uid == uid }) { return (device.id, true) }
        return (systemDefault, false)
    }

    /// `microphonePrepare`'s reply: whether the input the next start opens (`uid`'s device when it is
    /// there, else the system default) is a Bluetooth one, the app's cue for the Bluetooth tip.
    static func preparing(_ uid: String?, among devices: [InputDevice], systemDefault: AudioDeviceID, transport: (AudioDeviceID) -> UInt32 = transport(of:)) -> JSON {
        .object(["bluetooth": .bool(isBluetooth(transport: transport(resolve(uid, among: devices, systemDefault: systemDefault).device)))])
    }

    /// Bluetooth, classic or Low Energy.
    static func isBluetooth(transport: UInt32) -> Bool {
        transport == kAudioDeviceTransportTypeBluetooth || transport == kAudioDeviceTransportTypeBluetoothLE
    }

    /// `microphoneList`'s reply: each device's UID, name and whether it is a Bluetooth one, which
    /// Settings marks as slower to start.
    static func listing(_ devices: [InputDevice]) -> JSON {
        .object(["devices": .array(devices.map { device in
            .object(["id": .string(device.uid), "name": .string(device.name), "bluetooth": .bool(device.isBluetooth)])
        })])
    }

    /// The system default input device.
    static func systemDefault() -> AudioDeviceID {
        var device = AudioDeviceID(0)
        var size = UInt32(MemoryLayout<AudioDeviceID>.size)
        var address = defaultInputAddress
        AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &device)
        return device
    }

    static var defaultInputAddress: AudioObjectPropertyAddress {
        AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultInputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
    }

    /// Whether a device is still there: told when a picked device goes away (switched off,
    /// unplugged), which leaves an engine bound to it waiting on the audio system.
    static var aliveAddress: AudioObjectPropertyAddress {
        AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyDeviceIsAlive,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
    }

    /// Binds `input`, the engine's input node, to `device`, before its format is read. Throws
    /// when Core Audio refuses.
    static func bind(_ input: AVAudioInputNode, to device: AudioDeviceID) throws {
        guard let unit = input.audioUnit else { throw MicrophoneCapture.CaptureError.noInputDevice }
        var device = device
        let status = AudioUnitSetProperty(unit, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0, &device, UInt32(MemoryLayout<AudioDeviceID>.size))
        guard status == noErr else { throw MicrophoneCapture.CaptureError.noInputDevice }
    }

    /// How `device` is connected (`kAudioDevicePropertyTransportType`), 0 when it does not say.
    static func transport(of device: AudioDeviceID) -> UInt32 {
        var transport = UInt32(0)
        var size = UInt32(MemoryLayout<UInt32>.size)
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyTransportType,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        AudioObjectGetPropertyData(device, &address, 0, nil, &size, &transport)
        return transport
    }

    private static func hasInput(_ device: AudioDeviceID) -> Bool {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyStreams,
            mScope: kAudioObjectPropertyScopeInput,
            mElement: kAudioObjectPropertyElementMain
        )
        var size = UInt32(0)
        return AudioObjectGetPropertyDataSize(device, &address, 0, nil, &size) == noErr && size > 0
    }

    private static func isHidden(_ device: AudioDeviceID) -> Bool {
        var hidden = UInt32(0)
        var size = UInt32(MemoryLayout<UInt32>.size)
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyIsHidden,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        return AudioObjectGetPropertyData(device, &address, 0, nil, &size, &hidden) == noErr && hidden != 0
    }

    /// Whether an aggregate's composition says it is private to the process that made it
    /// (`kAudioAggregateDeviceIsPrivateKey`).
    private static func isPrivate(_ aggregate: AudioDeviceID) -> Bool {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioAggregateDevicePropertyComposition,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var value: Unmanaged<CFDictionary>?
        var size = UInt32(MemoryLayout<Unmanaged<CFDictionary>?>.size)
        guard AudioObjectGetPropertyData(aggregate, &address, 0, nil, &size, &value) == noErr, let value else { return false }
        let composition = value.takeRetainedValue() as NSDictionary
        return (composition[kAudioAggregateDeviceIsPrivateKey] as? NSNumber)?.boolValue ?? false
    }

    private static func string(_ selector: AudioObjectPropertySelector, of device: AudioDeviceID) -> String? {
        var address = AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        var value: Unmanaged<CFString>?
        var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        guard AudioObjectGetPropertyData(device, &address, 0, nil, &size, &value) == noErr, let value else { return nil }
        let string = value.takeRetainedValue() as String
        return string.isEmpty ? nil : string
    }
}
