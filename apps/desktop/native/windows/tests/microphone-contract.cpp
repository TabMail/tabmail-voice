// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

#include "microphone.h"
#include <stdexcept>
#include <iostream>
#include <string>
struct RecordingClient {
    bool called = false;
    unsigned expectedRate;
    HRESULT Initialize(AUDCLNT_SHAREMODE mode, DWORD flags, REFERENCE_TIME buffer,
                       REFERENCE_TIME periodicity, const WAVEFORMATEX* format, LPCGUID session) {
        called = true;
        if (mode != AUDCLNT_SHAREMODE_SHARED || !(flags & AUDCLNT_STREAMFLAGS_EVENTCALLBACK)
            || buffer != 0 || periodicity != 0 || session != nullptr
            || !(flags & AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM)
            || format->wFormatTag != WAVE_FORMAT_IEEE_FLOAT || format->nChannels != 1
            || format->nSamplesPerSec != expectedRate || format->wBitsPerSample != 32
            || format->nBlockAlign != 4 || format->nAvgBytesPerSec != expectedRate * 4)
            throw std::runtime_error("shared event-driven capture contract violated");
        return E_FAIL;
    }
};
// An endpoint as Core Audio reports it, for `inputEndpoint`: only its state is read.
struct FakeEndpoint : IMMDevice {
    DWORD state = DEVICE_STATE_ACTIVE;
    HRESULT stateResult = S_OK;
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID, void**) override { return E_NOINTERFACE; }
    ULONG STDMETHODCALLTYPE AddRef() override { return 1; }
    ULONG STDMETHODCALLTYPE Release() override { return 1; }
    HRESULT STDMETHODCALLTYPE Activate(REFIID, DWORD, PROPVARIANT*, void**) override { return E_NOTIMPL; }
    HRESULT STDMETHODCALLTYPE OpenPropertyStore(DWORD, IPropertyStore**) override { return E_NOTIMPL; }
    HRESULT STDMETHODCALLTYPE GetId(LPWSTR*) override { return E_NOTIMPL; }
    HRESULT STDMETHODCALLTYPE GetState(DWORD* value) override { *value = state; return stateResult; }
};
// The endpoints Core Audio knows: `known` is what `GetDevice` finds (Windows keeps an unplugged or
// disabled endpoint, so it is found in another state), `fallback` the default input.
struct FakeEnumerator : IMMDeviceEnumerator {
    FakeEndpoint* known = nullptr;
    FakeEndpoint* fallback = nullptr;
    std::wstring asked;
    int lookups = 0;
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID, void**) override { return E_NOINTERFACE; }
    ULONG STDMETHODCALLTYPE AddRef() override { return 1; }
    ULONG STDMETHODCALLTYPE Release() override { return 1; }
    HRESULT STDMETHODCALLTYPE EnumAudioEndpoints(EDataFlow, DWORD, IMMDeviceCollection**) override { return E_NOTIMPL; }
    HRESULT STDMETHODCALLTYPE GetDefaultAudioEndpoint(EDataFlow flow, ERole role, IMMDevice** device) override {
        if (flow != eCapture || role != eCommunications) throw std::runtime_error("the default input is the communications capture endpoint");
        if (!fallback) return HRESULT_FROM_WIN32(ERROR_NOT_FOUND);
        *device = fallback;
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE GetDevice(LPCWSTR id, IMMDevice** device) override {
        ++lookups;
        asked = id;
        if (!known) return HRESULT_FROM_WIN32(ERROR_NOT_FOUND);
        *device = known;
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE RegisterEndpointNotificationCallback(IMMNotificationClient*) override { return E_NOTIMPL; }
    HRESULT STDMETHODCALLTYPE UnregisterEndpointNotificationCallback(IMMNotificationClient*) override { return E_NOTIMPL; }
};
void expect(bool condition, const char* what) {
    if (!condition) throw std::runtime_error(what);
}
// Which input a prepare or start opens: a named endpoint only while it is active, else the default
// input; a pick that is not connected (unplugged, disabled, not present, or unknown) uses the
// system setting for that dictation.
void inputEndpointOpensThePickOnlyWhileActive() {
    const std::string named = "{0.0.1.00000000}.{00000000-0000-0000-0000-000000000001}";
    FakeEndpoint fallback;
    {
        FakeEndpoint picked;
        FakeEnumerator enumerator;
        enumerator.known = &picked;
        enumerator.fallback = &fallback;
        bool used = true;
        expect(voice::inputEndpoint(enumerator, "", used).Get() == &fallback && !used && enumerator.lookups == 0, "no pick opens the default input without a lookup");
        expect(voice::inputEndpoint(enumerator, named, used).Get() == &picked && used, "an active pick is opened");
        expect(enumerator.asked == voice::utf16(named), "the pick is looked up by its ID");
    }
    for (const DWORD state : {static_cast<DWORD>(DEVICE_STATE_UNPLUGGED), static_cast<DWORD>(DEVICE_STATE_DISABLED), static_cast<DWORD>(DEVICE_STATE_NOTPRESENT)}) {
        FakeEndpoint picked;
        picked.state = state;
        FakeEnumerator enumerator;
        enumerator.known = &picked;
        enumerator.fallback = &fallback;
        bool used = true;
        expect(voice::inputEndpoint(enumerator, named, used).Get() == &fallback && !used, "a pick that is not active opens the default input");
    }
    {
        FakeEndpoint picked;
        picked.stateResult = E_FAIL;
        FakeEnumerator enumerator;
        enumerator.known = &picked;
        enumerator.fallback = &fallback;
        bool used = true;
        expect(voice::inputEndpoint(enumerator, named, used).Get() == &fallback && !used, "a pick whose state can't be read opens the default input");
    }
    {
        FakeEnumerator enumerator;
        enumerator.fallback = &fallback;
        bool used = true;
        expect(voice::inputEndpoint(enumerator, named, used).Get() == &fallback && !used, "an unknown pick opens the default input");
    }
    {
        FakeEndpoint picked;
        picked.state = DEVICE_STATE_UNPLUGGED;
        FakeEnumerator enumerator;
        enumerator.known = &picked;
        bool used = true;
        bool threw = false;
        try { voice::inputEndpoint(enumerator, named, used); } catch (const std::runtime_error&) { threw = true; }
        expect(threw, "with the pick not connected and no default input, nothing opens");
    }
}
int main() {
    try {
        inputEndpointOpensThePickOnlyWhileActive();
        std::cout << "input endpoint choice passed\n";
        for (unsigned rate : {16000u, 48000u}) {
            RecordingClient client{false, rate};
            if (voice::initializeCapture(client, rate) != E_FAIL || !client.called)
                throw std::runtime_error("initialization must propagate the device result");
        }
        std::cout << "event-driven capture timing, format and failure propagation passed\n";
    } catch (const std::exception& error) { std::cerr << error.what() << '\n'; return 1; }
}
