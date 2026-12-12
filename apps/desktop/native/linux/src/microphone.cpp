// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

// voice-microphone: the microphone, and nothing else, in a process of its own (ADR-DESK-032), as on
// macOS and Windows. It captures once: the process ends itself (VoiceMicrophoneRestartExitCode, after
// the replies and chunks already sent) once its session stops, its start fails, a newer start comes,
// or the running capture fails; the app starts it afresh at once and prepares it again. A dictation
// running when it ends ends as any exit of its helper ends it: what was said is sent.
//
// - `microphoneList` → `{devices: [{id, name, bluetooth}]}`: the inputs, for Settings' picker.
// - `microphonePrepare {device?}` → `{bluetooth}`: connects to the sound server and back, ahead of the
//   dictation, and says whether the input the next start opens is on the Bluetooth bus (`{}` once
//   a capture has run in this process: the next process's prepare says it).
// - `microphoneStart {session, sampleRate, device?}` → `{}` once the microphone runs, from `device`
//   (a listed input's ID) while it is there, else the system's default input; then events
//   `{"event": "microphoneChunk", session, samples}`, `samples` being base64 of little-endian
//   32-bit float mono samples at `sampleRate`. `microphoneStop {session}` → `{}`: the microphone off.
#include <iostream>
#include "channel.h"
#include "microphone.h"
#include "../../shared/microphone/sessions.h"

using JSON = nlohmann::json;
int main(int argc, char**) {
    if (argc != 1) return 1;
    voice::Output output;
    const auto end = [&output] {
        std::cerr << "debug microphone: ending, to be started afresh\n";
        output.end(VoiceMicrophoneRestartExitCode);
    };
    voice::Microphone microphone(output, [&output] {
        std::cerr << "debug microphone: capture lost; ending\n";
        output.end(VoiceMicrophoneRestartExitCode);
    });
    voice::MicrophoneSessions sessions;
    // Requests, PulseAudio and its callbacks all run on this thread's main loop.
    voice::Channel channel(output, [&](const std::string& method, const JSON& params, voice::Channel::Reply reply, int64_t) {
        if (method == "microphoneList") {
            voice::InputDevices::list(microphone.mainLoop(), reply);
        } else if (method == "microphonePrepare") {
            // Checked as a start's would be; the input itself is opened only by the start.
            const auto device = voice::microphonePrepareDevice(params);
            if (!sessions.mayPrepare()) reply(JSON::object(), true);
            else microphone.prepare(device, [reply, &microphone](bool success) {
                const auto bluetooth = microphone.bluetooth();
                reply(bluetooth ? JSON{{"bluetooth", *bluetooth}} : JSON::object(), success);
            });
        } else if (method == "microphoneStart") {
            const auto request = voice::microphoneRequest(method, params);
            const auto started = request.session;
            switch (sessions.start(started)) {
            case voice::MicrophoneSessions::Start::skipped:
                reply(JSON::object(), true);
                break;
            case voice::MicrophoneSessions::Start::endsProcess:
                // A start for a fresh process: the app's retry reaches the one started in its place.
                microphone.stop();
                reply(nullptr, false);
                end();
                break;
            case voice::MicrophoneSessions::Start::runs:
                microphone.start(started, request.sampleRate, request.device, [&, reply, started](bool success) {
                    reply(JSON::object(), success);
                    if (success) return;
                    sessions.failed(started);
                    end();
                });
            }
        } else if (method == "microphoneStop") {
            const bool stopped = sessions.stop(voice::microphoneRequest(method, params).session);
            if (stopped) microphone.stop();
            reply(JSON::object(), true);
            if (stopped) end();
        } else {
            throw std::runtime_error("unknown method");
        }
    });
    auto loop = g_main_loop_new(nullptr, false);
    g_main_loop_run(loop);
    return 0;
}
