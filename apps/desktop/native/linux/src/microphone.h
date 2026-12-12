// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.
#pragma once
#include <pulse/pulseaudio.h>
#include <pulse/glib-mainloop.h>
#include <glib.h>
#include <algorithm>
#include <cstdint>
#include <functional>
#include <iostream>
#include <limits>
#include <stdexcept>
#include <optional>
#include <string>
#include <vector>
#include <nlohmann/json.hpp>
#include "output.h"

namespace voice {
// The sound server's inputs for Settings' picker, `{devices: [{id, name, bluetooth}]}`: every source
// but the monitors of outputs, its ID the source's name (what a start opens it by), its name the
// description, Bluetooth from its bus. Its own connection, ended once listed or failed, on the main
// loop; a capture running meanwhile is not touched.
class InputDevices {
public:
    using Reply = std::function<void(nlohmann::json, bool)>;
    static void list(pa_glib_mainloop* loop, Reply reply) { new InputDevices(loop, std::move(reply)); }
private:
    Reply reply;
    pa_context* context = nullptr;
    guint timeout = 0;
    bool finished = false;
    nlohmann::json devices = nlohmann::json::array();
    InputDevices(pa_glib_mainloop* loop, Reply done) : reply(std::move(done)) {
        auto deadline = g_timeout_source_new(3000);
        g_source_set_callback(deadline, [](gpointer data) -> gboolean {
            auto self = static_cast<InputDevices*>(data);
            self->timeout = 0;
            self->finish(false);
            return G_SOURCE_REMOVE;
        }, this, nullptr);
        timeout = g_source_attach(deadline, nullptr);
        g_source_unref(deadline);
        context = pa_context_new(pa_glib_mainloop_get_api(loop), "TabMail Voice");
        if (!context) { finish(false); return; }
        pa_context_set_state_callback(context, [](pa_context* value, void* data) {
            auto self = static_cast<InputDevices*>(data);
            const auto state = pa_context_get_state(value);
            if (state == PA_CONTEXT_READY) self->connected();
            else if (!PA_CONTEXT_IS_GOOD(state)) self->finish(false);
        }, this);
        if (pa_context_connect(context, nullptr, PA_CONTEXT_NOAUTOSPAWN, nullptr) < 0) finish(false);
    }
    void connected() {
        auto operation = pa_context_get_source_info_list(context, [](pa_context*, const pa_source_info* info, int eol, void* data) {
            auto self = static_cast<InputDevices*>(data);
            if (eol < 0) { self->finish(false); return; }
            if (eol > 0) { self->finish(true); return; }
            self->add(*info);
        }, this);
        if (!operation) { finish(false); return; }
        pa_operation_unref(operation);
    }
    void add(const pa_source_info& info) {
        if (info.monitor_of_sink != PA_INVALID_INDEX || !info.name || !*info.name) return;
        const char* bus = pa_proplist_gets(info.proplist, PA_PROP_DEVICE_BUS);
        // A description that isn't UTF-8 is left empty: the app names the device itself then.
        const char* name = info.description && g_utf8_validate(info.description, -1, nullptr) ? info.description : "";
        devices.push_back({{"id", info.name}, {"name", name}, {"bluetooth", bus && std::string(bus) == "bluetooth"}});
    }
    // Replies once, then ends the connection and itself. A connect that fails at once both reports
    // its failed state and returns an error: the second finish does nothing.
    void finish(bool listed) {
        if (finished) return;
        finished = true;
        if (timeout) { if (auto source = g_main_context_find_source_by_id(nullptr, timeout)) g_source_destroy(source); timeout = 0; }
        if (context) {
            pa_context_set_state_callback(context, nullptr, nullptr);
            pa_context_disconnect(context);
            pa_context_unref(context);
            context = nullptr;
        }
        auto done = std::move(reply);
        reply = {};
        if (done) {
            if (listed) done({{"devices", devices}}, true);
            else done(nullptr, false);
        }
        // Freed from the main loop, once the callback that ended it has returned.
        g_idle_add([](gpointer data) -> gboolean { delete static_cast<InputDevices*>(data); return G_SOURCE_REMOVE; }, this);
    }
};

// PipeWire's PulseAudio protocol supplies float mono at the shared recording rate. It runs in
// voice-microphone, a process of its own that captures once (ADR-DESK-032), on the process's GLib
// main loop with its requests: no AT-SPI call can hold it up. Capture exists only during a session.
class Microphone {
public:
    using Completion = std::function<void(bool)>;
    // `lost` is told when the running capture fails; the process then ends.
    Microphone(Output& output, std::function<void()> lost) : output(output), lost(std::move(lost)), loop(pa_glib_mainloop_new(nullptr)) {
        if (!loop) throw std::runtime_error("audio main loop unavailable");
    }
    ~Microphone() { stop(); pa_glib_mainloop_free(loop); }
    Microphone(const Microphone&) = delete;
    Microphone& operator=(const Microphone&) = delete;

    // Connects to the sound server and back, opening no recording stream, and finds the input the
    // next start opens for `named` (`bluetooth()` says then whether it is on the Bluetooth bus).
    void prepare(const std::string& named, Completion done) {
        onBluetooth.reset();
        // A running session already proves endpoint availability. Do not interrupt it.
        if (running) { done(true); return; }
        if (completion) { done(false); return; }
        device = named;
        begin(0, 0, std::move(done));
    }
    // After a prepare that found its input: whether it is on the Bluetooth bus (none when it did not).
    std::optional<bool> bluetooth() const { return onBluetooth; }
    // `done` is told whether the microphone runs for `session`, from the input `named` (a listed
    // source's name) while it is there, else the system's default input (an empty name).
    void start(int64_t next, unsigned rate, const std::string& named, Completion done) {
        stop();
        device = named;
        begin(next, rate, std::move(done));
    }
    pa_glib_mainloop* mainLoop() const { return loop; }
    // Stops the capture, if it runs, and closes the microphone.
    void stop() {
        if (timeout) { if (auto source = g_main_context_find_source_by_id(nullptr, timeout)) g_source_destroy(source); timeout = 0; }
        running = false;
        session = 0;
        if (lookup) {
            pa_operation_cancel(lookup);
            pa_operation_unref(lookup);
            lookup = nullptr;
        }
        if (stream) {
            pa_stream_set_state_callback(stream, nullptr, nullptr);
            pa_stream_set_read_callback(stream, nullptr, nullptr);
            pa_stream_disconnect(stream);
            pa_stream_unref(stream);
            stream = nullptr;
        }
        if (context) {
            pa_context_set_state_callback(context, nullptr, nullptr);
            pa_context_disconnect(context);
            pa_context_unref(context);
            context = nullptr;
        }
        auto canceled = std::move(completion);
        completion = {};
        if (canceled) canceled(false);
    }
private:
    Output& output;
    std::function<void()> lost;
    pa_glib_mainloop* loop = nullptr;
    pa_context* context = nullptr;
    pa_stream* stream = nullptr;
    pa_operation* lookup = nullptr;
    std::string device;
    std::optional<bool> onBluetooth;
    // A prepare's lookup of the picked input (else of the default one).
    bool describingPick = false;
    Completion completion;
    guint timeout = 0;
    int64_t session = 0;
    unsigned sampleRate = 0;
    bool running = false;
    void fail() {
        const bool wasRunning = running;
        stop();
        if (wasRunning) lost();
    }
    void ready() {
        if (timeout) { if (auto source = g_main_context_find_source_by_id(nullptr, timeout)) g_source_destroy(source); timeout = 0; }
        auto done = std::move(completion);
        completion = {};
        if (session) running = true;
        else stop(); // prepare never opens a recording stream.
        if (done) done(true);
    }
    void begin(int64_t next, unsigned rate, Completion done) {
        completion = std::move(done);
        session = next;
        sampleRate = rate;
        auto deadline = g_timeout_source_new(3000);
        g_source_set_callback(deadline, [](gpointer data) -> gboolean {
            auto self = static_cast<Microphone*>(data);
            self->timeout = 0;
            self->fail();
            return G_SOURCE_REMOVE;
        }, this, nullptr);
        timeout = g_source_attach(deadline, nullptr);
        g_source_unref(deadline);
        context = pa_context_new(pa_glib_mainloop_get_api(loop), "TabMail Voice");
        if (!context) { fail(); return; }
        pa_context_set_state_callback(context, [](pa_context* value, void* data) {
            auto self = static_cast<Microphone*>(data);
            const auto state = pa_context_get_state(value);
            if (state == PA_CONTEXT_READY) self->connected();
            else if (!PA_CONTEXT_IS_GOOD(state)) self->fail();
        }, this);
        if (pa_context_connect(context, nullptr, PA_CONTEXT_NOAUTOSPAWN, nullptr) < 0) fail();
    }
    void connected() {
        if (!session) { describe(!device.empty()); return; }
        if (device.empty()) {
            std::cerr << "debug microphone: the system setting\n";
            record(nullptr);
            return;
        }
        // The picked input while the sound server has it (an output's monitor is no input), else the
        // system's default input.
        lookup = pa_context_get_source_info_by_name(context, device.c_str(), [](pa_context*, const pa_source_info* info, int eol, void* data) {
            auto self = static_cast<Microphone*>(data);
            if (!self->lookup) return; // Answered already: this is the list's end.
            pa_operation_unref(self->lookup);
            self->lookup = nullptr;
            const bool there = eol == 0 && info && info->monitor_of_sink == PA_INVALID_INDEX;
            std::cerr << (there ? "debug microphone: the picked input\n" : "debug microphone: the picked input is not connected; the system setting\n");
            self->record(there ? self->device.c_str() : nullptr);
        }, this);
        if (!lookup) fail();
    }
    // A prepare: the input the next start opens, the picked one while the sound server has it (as a
    // start finds it) else the server's default, and whether it is on the Bluetooth bus.
    void describe(bool pick) {
        describingPick = pick;
        lookup = pa_context_get_source_info_by_name(context, pick ? device.c_str() : "@DEFAULT_SOURCE@", [](pa_context*, const pa_source_info* info, int eol, void* data) {
            auto self = static_cast<Microphone*>(data);
            if (!self->lookup) return; // Answered already: this is the list's end.
            pa_operation_unref(self->lookup);
            self->lookup = nullptr;
            const bool there = eol == 0 && info && info->monitor_of_sink == PA_INVALID_INDEX;
            if (self->describingPick && !there) { self->describe(false); return; }
            const char* bus = there ? pa_proplist_gets(info->proplist, PA_PROP_DEVICE_BUS) : nullptr;
            self->onBluetooth = bus && std::string(bus) == "bluetooth";
            self->ready();
        }, this);
        if (!lookup) fail();
    }
    void record(const char* source) {
        const pa_sample_spec format{PA_SAMPLE_FLOAT32LE, sampleRate, 1};
        stream = pa_stream_new(context, "Dictation microphone", &format, nullptr);
        if (!stream) { fail(); return; }
        pa_stream_set_state_callback(stream, [](pa_stream* value, void* data) {
            auto self = static_cast<Microphone*>(data);
            const auto state = pa_stream_get_state(value);
            if (state == PA_STREAM_READY) self->ready();
            else if (!PA_STREAM_IS_GOOD(state)) self->fail();
        }, this);
        pa_stream_set_read_callback(stream, [](pa_stream*, size_t, void* data) {
            static_cast<Microphone*>(data)->read();
        }, this);
        pa_buffer_attr timing{};
        timing.maxlength = std::numeric_limits<uint32_t>::max();
        timing.tlength = timing.prebuf = timing.minreq = std::numeric_limits<uint32_t>::max();
        timing.fragsize = sampleRate * sizeof(float) / 50;
        if (pa_stream_connect_record(stream, source, &timing, PA_STREAM_ADJUST_LATENCY) < 0) fail();
    }
    void read() {
        const void* data = nullptr;
        size_t length = 0;
        if (pa_stream_peek(stream, &data, &length) < 0) { fail(); return; }
        if (!length) return;
        if (length > 64 * 1024 || length % sizeof(float)) { fail(); return; }
        std::vector<guchar> bytes(length, 0);
        if (data) std::copy_n(static_cast<const guchar*>(data), length, bytes.begin());
        // Release the driver buffer before encoding or queueing audio.
        if (pa_stream_drop(stream) < 0) { fail(); return; }
        gchar* encoded = g_base64_encode(bytes.data(), bytes.size());
        output.send({{"event", "microphoneChunk"}, {"session", session}, {"samples", encoded}});
        g_free(encoded);
    }
};
}
