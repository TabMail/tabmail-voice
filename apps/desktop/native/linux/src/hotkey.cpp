// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.
#include <cmath>
#include "channel.h"
#include "portal_hotkey.h"
#include "portal_owner.h"
#include "gnome_controls.h"
#include "gnome_caret.h"

int main() {
    voice::Output output;
    voice::Gesture gesture;
    voice::GnomeCaret gnomeCaret;
    voice::GnomeControls controls(output, gesture);
    voice::PortalHotkey portal(output, gesture, [&](voice::Action action) { controls.emit(action); });
    voice::Channel channel(output, [&](const std::string& method, const nlohmann::json& params, voice::Channel::Reply reply, int64_t) {
        using JSON = nlohmann::json;
        if (method == "configure") {
            if (!params.is_object() || !params.contains("hotkey") || !params["hotkey"].is_string() ||
                !params.contains("tapMaxDuration") || !params["tapMaxDuration"].is_number() ||
                !params.contains("doubleTapWindow") || !params["doubleTapWindow"].is_number()) throw std::runtime_error("invalid configuration");
            const auto key = params["hotkey"].get<std::string>();
            const double tap = params["tapMaxDuration"], window = params["doubleTapWindow"];
            // `shell`: whether the GNOME extension holds the key (a GNOME it supports), else the portal (ADR-DESK-069).
            if (params.contains("shell") && !params["shell"].is_boolean()) throw std::runtime_error("invalid shortcut configuration");
            const bool shell = params.value("shell", false);
            // A built-in key, or a binding a `captureKey` reply gave (ADR-DESK-069).
            const auto recorded = voice::gnome::RecordedKey::parse(key);
            if ((key != "F8" && key != "F9" && key != "rightAlt" && !recorded) || !std::isfinite(tap) || tap < 0 || !std::isfinite(window) || window < 0)
                throw std::runtime_error("invalid shortcut configuration");
            gesture.tapMaxDuration = tap; gesture.doubleTapWindow = window;
            // Right Alt is a lone modifier, which the portal cannot bind, and a recorded key is held by its key code,
            // which the portal cannot name; the Shell extension holds them. Where it holds keys it holds F8 and F9 too,
            // by key code: one holder, so a recorded chord on the same key never meets a binding of Voice's own, and
            // switching keys is one request (the portal lets its bindings go some time after its session closes).
            const auto held = recorded ? recorded : shell ? voice::gnome::builtInKey(key) : std::nullopt;
            if (key == "rightAlt" || held) { portal.disable(); controls.setHotkey(true, std::move(reply), held, key); }
            else { controls.setHotkey(false); reply(portal.configure(key), true); }
        } else if (method == "captureKey") {
            if (!params.is_object() || !params.contains("deadline") || !params["deadline"].is_number()) throw std::runtime_error("captureKey needs a deadline");
            const double deadline = params["deadline"];
            if (!std::isfinite(deadline) || deadline <= 0) throw std::runtime_error("captureKey needs a deadline");
            controls.capture(deadline, std::move(reply));
        } else if (method == "captureCancel") {
            controls.cancelCapture(); reply(JSON::object(), true);
        } else if (method == "requestHotkey") {
            const auto parent = params.value("parent", std::string{});
            if (!parent.empty() && (parent.size() > 32 || !parent.starts_with("x11:") || parent.size() == 4 ||
                !std::all_of(parent.begin() + 4, parent.end(), [](char c) { return g_ascii_isxdigit(c); }))) throw std::runtime_error("invalid portal parent");
            if (controls.wantsHotkey()) controls.requestHotkey(std::move(reply));
            else portal.authorize(parent, std::move(reply));
        } else if (method == "caretAnchor") {
            // Only a hold's captured window (`captureTarget`), never whatever is in front.
            if (!params.is_object() || !params.contains("window") || !params["window"].is_number_unsigned() || params["window"].get<uint64_t>() == 0)
                throw std::runtime_error("invalid target");
            gnomeCaret.read(params["window"].get<uint64_t>(), std::move(reply));
        } else if (method == "gnomeIntegration") {
            gnomeCaret.integration(std::move(reply));
        } else if (method == "setRecording") {
            if (!params.is_object() || !params.contains("active") || !params["active"].is_boolean()) throw std::runtime_error("invalid recording state");
            const bool active = params["active"].get<bool>();
            controls.setRecording(active); reply(JSON::object(), true);
        } else if (method == "dictationEnded") {
            gesture.dictationEnded(); controls.setRecording(false); reply(JSON::object(), true);
        } else if (method == "setChatOpen") {
            if (!params.is_object() || !params.contains("isOpen") || !params["isOpen"].is_boolean()) throw std::runtime_error("invalid chat state");
            gesture.chatOpen = params["isOpen"].get<bool>(); controls.setChatOpen(gesture.chatOpen); reply(JSON::object(), true);
        } else throw std::runtime_error("unknown method");
    });
    auto loop = g_main_loop_new(nullptr, false);
    bool portalLost = false;
    voice::PortalOwner owner([&] { portalLost = true; g_main_loop_quit(loop); });
    g_main_loop_run(loop);
    g_main_loop_unref(loop);
    return portalLost ? 1 : 0;
}
