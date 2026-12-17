// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import CoreAudio
import Foundation
import Testing
import VoiceHelperSupport
@testable import VoiceMicrophoneKit

/// The input a dictation uses: the device the app names when it is connected, else the system
/// default input; and the list Settings › Dictation offers.
struct InputDevicesTests {
    private let builtIn = InputDevice(id: 40, uid: "BuiltInMicrophoneDevice", name: "Built-in Microphone", transport: kAudioDeviceTransportTypeBuiltIn)
    private let headset = InputDevice(id: 77, uid: "00-11-22-33-44-55:input", name: "Headset", transport: kAudioDeviceTransportTypeBluetooth)
    private let usb = InputDevice(id: 91, uid: "AppleUSBAudioEngine:Example:1", name: "USB Microphone", transport: kAudioDeviceTransportTypeUSB)

    @Test func aConnectedPickIsUsedAndBound() {
        let resolved = InputDevices.resolve("00-11-22-33-44-55:input", among: [builtIn, headset, usb], systemDefault: 40)
        #expect(resolved.device == 77 && resolved.picked)
    }

    /// A picked device that is not connected falls back to the system setting for that dictation;
    /// the pick itself is the app's to keep.
    @Test func aPickNotConnectedUsesTheSystemSetting() {
        let resolved = InputDevices.resolve("AppleUSBAudioEngine:Other:2", among: [builtIn, headset], systemDefault: 40)
        #expect(resolved.device == 40 && !resolved.picked)
    }

    /// "System setting" names no device: the system default, left as the engine finds it.
    @Test func noPickUsesTheSystemSettingUnbound() {
        let resolved = InputDevices.resolve(nil, among: [builtIn, headset], systemDefault: 77)
        #expect(resolved.device == 77 && !resolved.picked)
    }

    @Test func bluetoothIsClassicOrLowEnergyOnly() {
        #expect(headset.isBluetooth)
        #expect(InputDevice(id: 1, uid: "le", name: "LE", transport: kAudioDeviceTransportTypeBluetoothLE).isBluetooth)
        #expect(!builtIn.isBluetooth && !usb.isBluetooth)
    }

    /// A prepare says whether the input the next start opens is a Bluetooth one: the pick while it is
    /// connected, else the system default, whatever the pick is.
    @Test func aPrepareSaysWhetherItsInputIsBluetooth() {
        let transports: [AudioDeviceID: UInt32] = [40: builtIn.transport, 77: headset.transport, 91: usb.transport]
        let transport = { (device: AudioDeviceID) in transports[device] ?? 0 }
        let devices = [builtIn, headset, usb]
        #expect(InputDevices.preparing("00-11-22-33-44-55:input", among: devices, systemDefault: 40, transport: transport) == .object(["bluetooth": .bool(true)]))
        #expect(InputDevices.preparing("AppleUSBAudioEngine:Example:1", among: devices, systemDefault: 77, transport: transport) == .object(["bluetooth": .bool(false)]))
        #expect(InputDevices.preparing(nil, among: devices, systemDefault: 77, transport: transport) == .object(["bluetooth": .bool(true)]))
        #expect(InputDevices.preparing(nil, among: devices, systemDefault: 40, transport: transport) == .object(["bluetooth": .bool(false)]))
        #expect(InputDevices.preparing("AppleUSBAudioEngine:Other:2", among: devices, systemDefault: 77, transport: transport) == .object(["bluetooth": .bool(true)]))
    }

    @Test func theListingNamesEachDeviceByItsUID() {
        let listing = InputDevices.listing([builtIn, headset])
        let devices = listing["devices"]?.array ?? []
        #expect(devices.count == 2)
        guard devices.count == 2 else { return }
        #expect(devices[0] == .object(["id": .string("BuiltInMicrophoneDevice"), "name": .string("Built-in Microphone"), "bluetooth": .bool(false)]))
        #expect(devices[1] == .object(["id": .string("00-11-22-33-44-55:input"), "name": .string("Headset"), "bluetooth": .bool(true)]))
    }

    /// An aggregate that lives only as long as some process is never offered: the one an audio
    /// engine makes in a running app (`CADefaultDeviceAggregate-<pid>-<n>`, seen in Settings next to
    /// real microphones) and any aggregate flagged private. The user's own aggregates and real
    /// microphones stay, including one whose name merely mentions an aggregate.
    @Test func aProcessesOwnAggregateIsNotOffered() {
        #expect(InputDevices.isTransientAggregate(uid: "CADefaultDeviceAggregate-27265-0", name: "CADefaultDeviceAggregate-27265-0", isPrivateAggregate: false))
        #expect(InputDevices.isTransientAggregate(uid: "~:AMS2_Aggregate:0", name: "CADefaultDeviceAggregate-27265-0", isPrivateAggregate: false))
        #expect(InputDevices.isTransientAggregate(uid: "CADefaultDeviceAggregate-81-1", name: "Aggregate Device", isPrivateAggregate: false))
        #expect(InputDevices.isTransientAggregate(uid: "com.example.private-aggregate", name: "Example Aggregate", isPrivateAggregate: true))
        #expect(!InputDevices.isTransientAggregate(uid: "~:AMS2_Aggregate:0", name: "Aggregate Device", isPrivateAggregate: false))
        #expect(!InputDevices.isTransientAggregate(uid: builtIn.uid, name: builtIn.name, isPrivateAggregate: false))
        #expect(!InputDevices.isTransientAggregate(uid: usb.uid, name: "Studio CADefaultDeviceAggregate- mic", isPrivateAggregate: false))
    }

    /// The listing Core Audio gives on this machine: every device has a UID and a name; listing
    /// needs no microphone permission and opens no device.
    @Test func thisMachinesDevicesEachHaveAUIDAndAName() {
        for device in InputDevices.all() {
            #expect(!device.uid.isEmpty && !device.name.isEmpty)
        }
    }
}
