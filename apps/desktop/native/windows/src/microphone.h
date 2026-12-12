// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

#pragma once
#include <windows.h>
#include <audioclient.h>
#include <mmdeviceapi.h>
#include <devicetopology.h>
#include <initguid.h>
#include <functiondiscoverykeys_devpkey.h>
#include <wincrypt.h>
#include <cstring>
#include <stdexcept>
#include <cstdint>
#include <functional>
#include <future>
#include <thread>
#include <vector>
#include "com.h"
#include "output.h"
#include "text.h"

namespace voice {
class Handle {
public:
    HANDLE value;
    explicit Handle(bool manual = false) : value(CreateEventW(nullptr, manual, FALSE, nullptr)) {
        if (!value) throw std::runtime_error("event unavailable");
    }
    ~Handle() { CloseHandle(value); }
    Handle(const Handle&) = delete;
    Handle& operator=(const Handle&) = delete;
};
inline std::string base64(const std::vector<float>& samples) {
    const auto bytes = static_cast<DWORD>(samples.size() * sizeof(float));
    DWORD length = 0;
    const DWORD flags = CRYPT_STRING_BASE64 | CRYPT_STRING_NOCRLF;
    if (!CryptBinaryToStringA(reinterpret_cast<const BYTE*>(samples.data()), bytes, flags, nullptr, &length)) {
        throw std::runtime_error("audio encoding failed");
    }
    std::string result(length, '\0');
    if (!CryptBinaryToStringA(reinterpret_cast<const BYTE*>(samples.data()), bytes, flags, result.data(), &length)) {
        throw std::runtime_error("audio encoding failed");
    }
    result.resize(length);
    return result;
}

// Event-driven shared streams let the audio engine choose both timing values.
// Keep the actual call shared with the native contract test's recording client.
template <typename AudioClient>
HRESULT initializeCapture(AudioClient& client, unsigned rate) {
    WAVEFORMATEX format{};
    format.wFormatTag = WAVE_FORMAT_IEEE_FLOAT;
    format.nChannels = 1;
    format.nSamplesPerSec = rate;
    format.wBitsPerSample = 32;
    format.nBlockAlign = 4;
    format.nAvgBytesPerSec = rate * 4;
    return client.Initialize(AUDCLNT_SHAREMODE_SHARED,
        AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY | AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
        0, 0, &format, nullptr);
}

// A string Core Audio allocated for the caller, freed with it.
struct TaskString {
    LPWSTR value = nullptr;
    TaskString() = default;
    ~TaskString() { CoTaskMemFree(value); }
    TaskString(const TaskString&) = delete;
    TaskString& operator=(const TaskString&) = delete;
};
// A property value read from a device's store, cleared with it.
struct Property {
    PROPVARIANT value;
    Property() { PropVariantInit(&value); }
    ~Property() { PropVariantClear(&value); }
    Property(const Property&) = delete;
    Property& operator=(const Property&) = delete;
};
inline ComPtr<IMMDeviceEnumerator> deviceEnumerator() {
    ComPtr<IMMDeviceEnumerator> enumerator;
    require(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, IID_PPV_ARGS(&enumerator)));
    return enumerator;
}
// A device's string property, empty when it has none.
inline std::wstring stringProperty(IMMDevice& device, const PROPERTYKEY& key) {
    ComPtr<IPropertyStore> properties;
    if (FAILED(device.OpenPropertyStore(STGM_READ, &properties))) return {};
    Property property;
    if (FAILED(properties->GetValue(key, &property.value)) || property.value.vt != VT_LPWSTR) return {};
    return property.value.pwszVal;
}
// Whether an input endpoint is a Bluetooth headset: the device its connector meets was enumerated
// by the Bluetooth stack (an instance ID under BTHENUM, or BTHHFENUM for the hands-free profile).
// The flag only labels the device in Settings, so one whose topology can't be read is shown unlabelled.
inline bool isBluetooth(IMMDevice& endpoint, IMMDeviceEnumerator& enumerator) {
    ComPtr<IDeviceTopology> topology;
    if (FAILED(endpoint.Activate(__uuidof(IDeviceTopology), CLSCTX_ALL, nullptr, reinterpret_cast<void**>(topology.GetAddressOf())))) return false;
    ComPtr<IConnector> connector;
    if (FAILED(topology->GetConnector(0, &connector))) return false;
    TaskString connected;
    if (FAILED(connector->GetDeviceIdConnectedTo(&connected.value))) return false;
    ComPtr<IMMDevice> node;
    if (FAILED(enumerator.GetDevice(connected.value, &node))) return false;
    const auto instance = stringProperty(*node.Get(), PKEY_Device_InstanceId);
    return instance.rfind(L"BTHENUM\\", 0) == 0 || instance.rfind(L"BTHHFENUM\\", 0) == 0;
}
// `microphoneList`'s reply: each active input endpoint's ID (what a prepare or start names), its
// friendly name (empty when it has none: the app shows the ID) and whether it is Bluetooth.
inline nlohmann::json inputDevices() {
    COM com;
    const auto enumerator = deviceEnumerator();
    ComPtr<IMMDeviceCollection> collection;
    require(enumerator->EnumAudioEndpoints(eCapture, DEVICE_STATE_ACTIVE, &collection));
    UINT count = 0;
    require(collection->GetCount(&count));
    auto devices = nlohmann::json::array();
    for (UINT index = 0; index < count; ++index) {
        // An endpoint gone since the count is left out: the list is read again when Settings opens.
        ComPtr<IMMDevice> device;
        if (FAILED(collection->Item(index, &device))) continue;
        TaskString id;
        if (FAILED(device->GetId(&id.value))) continue;
        // A name that isn't valid UTF-16 is left empty, so the device can still be picked by its ID.
        std::string name;
        try { name = utf8(stringProperty(*device.Get(), PKEY_Device_FriendlyName)); } catch (const std::exception&) {}
        devices.push_back({{"id", utf8(id.value)}, {"name", name}, {"bluetooth", isBluetooth(*device.Get(), *enumerator.Get())}});
    }
    return {{"devices", devices}};
}
// The input a prepare or start opens: the named endpoint while it is active, else the default
// input. A pick that is not connected uses the system setting for that dictation; the app keeps it.
inline ComPtr<IMMDevice> inputEndpoint(IMMDeviceEnumerator& enumerator, const std::string& named, bool& picked) {
    picked = false;
    ComPtr<IMMDevice> device;
    if (!named.empty() && SUCCEEDED(enumerator.GetDevice(utf16(named).c_str(), &device))) {
        DWORD state = 0;
        if (SUCCEEDED(device->GetState(&state)) && state == DEVICE_STATE_ACTIVE) {
            picked = true;
            return device;
        }
        device.Reset();
    }
    require(enumerator.GetDefaultAudioEndpoint(eCapture, eCommunications, &device));
    return device;
}

// WASAPI's shared engine converts to the app's float mono recording rate. It runs in
// voice-microphone.exe, a process of its own that captures once (ADR-DESK-032), so no UI Automation
// call can hold it up or end it. Each start opens its input afresh (`inputEndpoint`); prepare only
// checks that there is one and opens nothing.
class Microphone {
public:
    // `lost` is told when the running capture fails; the process then ends.
    Microphone(const Output& output, std::function<void()> lost) : output(output), lost(std::move(lost)) {}
    // Resolves the input the next start opens, and says whether it is a Bluetooth one.
    bool prepare(const std::string& named) {
        COM com;
        bool picked = false;
        const auto enumerator = deviceEnumerator();
        const auto device = inputEndpoint(*enumerator.Get(), named, picked);
        return isBluetooth(*device.Get(), *enumerator.Get());
    }
    // Returns once the microphone runs for `session`; throws when it can't start.
    void start(int64_t session, unsigned rate, const std::string& named) {
        auto started = std::make_shared<std::promise<void>>();
        auto ready = started->get_future();
        worker = std::thread([this, session, rate, named, started] {
            bool running = false;
            try {
                COM com;
                bool picked = false;
                const auto device = inputEndpoint(*deviceEnumerator().Get(), named, picked);
                // Which input, never its name or ID.
                std::cerr << (picked ? "debug microphone: the picked input\n"
                              : named.empty() ? "debug microphone: the system setting\n"
                              : "debug microphone: the picked input is not connected; the system setting\n");
                ComPtr<IAudioClient> client;
                require(device->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, reinterpret_cast<void**>(client.GetAddressOf())));
                require(initializeCapture(*client.Get(), rate));
                Handle audioEvent;
                require(client->SetEventHandle(audioEvent.value));
                ComPtr<IAudioCaptureClient> capture;
                require(client->GetService(IID_PPV_ARGS(&capture)));
                require(client->Start());
                running = true;
                started->set_value();
                HANDLE events[] = {stopEvent.value, audioEvent.value};
                while (true) {
                    const DWORD status = WaitForMultipleObjects(2, events, FALSE, 250);
                    if (status == WAIT_OBJECT_0) break;
                    if (status == WAIT_FAILED) throw std::runtime_error("capture wait failed");
                    UINT32 available = 0;
                    require(capture->GetNextPacketSize(&available));
                    while (available != 0) {
                        BYTE* data = nullptr;
                        UINT32 frames = 0;
                        DWORD flags = 0;
                        require(capture->GetBuffer(&data, &frames, &flags, nullptr, nullptr));
                        std::vector<float> samples(frames, 0.0f);
                        if (!(flags & AUDCLNT_BUFFERFLAGS_SILENT)) {
                            memcpy(samples.data(), data, frames * sizeof(float));
                        }
                        // Release the driver buffer before encoding or sending anything.
                        require(capture->ReleaseBuffer(frames));
                        if (WaitForSingleObject(stopEvent.value, 0) == WAIT_OBJECT_0) break;
                        output.send({{"event", "microphoneChunk"}, {"session", session}, {"samples", base64(samples)}});
                        require(capture->GetNextPacketSize(&available));
                    }
                }
                require(client->Stop());
            } catch (...) {
                // An endpoint that goes away mid-capture fails the capture call.
                if (running) lost();
                else started->set_exception(std::current_exception());
            }
            // All COM references leave scope here, closing the microphone on success or failure.
        });
        try { ready.get(); }
        catch (...) { stop(); throw; }
    }
    // Stops the capture, if it runs, and closes the microphone.
    void stop() {
        SetEvent(stopEvent.value);
        if (worker.joinable()) worker.join();
    }
private:
    const Output& output;
    std::function<void()> lost;
    Handle stopEvent{true};
    std::thread worker;
};
}
