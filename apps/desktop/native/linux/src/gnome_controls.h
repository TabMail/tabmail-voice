// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.
#pragma once
#include <algorithm>
#include <cmath>
#include "accessibility.h"
#include "channel.h"
#include "gnome_key_capture.h"
#include "helper_config.h"
#include "output.h"

namespace voice {
// The Shell extension owns the dictation key where the app says it holds it (Right Alt, F8 or F9 by key code, or a
// recorded key; the portal holds F8 or F9 elsewhere), the temporary recording keys and a recording of the dictation
// key, and releases them all when this bus client disappears.
class GnomeControls {
    Object<GDBusConnection> bus;
    Object<GCancellable> cancel = own(g_cancellable_new());
    Output& output;
    Gesture& gesture;
    guint signal = 0, captureSignal = 0;
    bool recording = false, chat = false;
    // The dictation key the Shell holds (Right Alt, or `recorded`: F8, F9 or a recorded key by key code): wanted, held
    // by the Shell for this helper, and down; `name` is the app's name for it, which every answer gives back.
    bool hotkey = false, hotkeyInstalled = false, hotkeyDown = false;
    std::optional<gnome::RecordedKey> recorded;
    std::string name = "rightAlt";
    // Why the Shell last let Right Alt go, when it said: "altGr". Cleared by each new request.
    const char* refused = nullptr;
    uint64_t hotkeyGeneration = 0;
    // The recording under way (`captureKey`): its reply, the core's capture, its deadline timer; one at a time.
    struct Recording {
        uint64_t visit = 0;
        Channel::Reply reply;
        gnome::KeyCapture capture;
        guint deadline = 0;
    };
    std::optional<Recording> capturing;
    uint64_t captureGeneration = 0;
    static constexpr const char* path = "/ai/tabmail/Voice/Caret";
    static constexpr const char* interface = "ai.tabmail.Voice.Caret";
public:
    GnomeControls(Output& output, Gesture& gesture) : output(output), gesture(gesture) {
        Error error;
        bus = own(g_bus_get_sync(G_BUS_TYPE_SESSION, nullptr, &error.value));
        if (!bus) return;
        signal = g_dbus_connection_signal_subscribe(bus.get(), "org.gnome.Shell", interface,
            "Action", path, nullptr, G_DBUS_SIGNAL_FLAGS_NONE,
            [](GDBusConnection*, const gchar*, const gchar*, const gchar*, const gchar*, GVariant* value, gpointer data) {
                auto self = static_cast<GnomeControls*>(data);
                if (!g_variant_is_of_type(value, G_VARIANT_TYPE("(s)"))) return;
                const char* action; g_variant_get(value, "(&s)", &action);
                const std::string name = action;
                // Announced to every helper when the Shell enables the extension or
                // unlocks: a held key was let go then, so ask for it again.
                // An open chat window is told again too: the Shell dropped what it watched for it.
                if (name == "ready") {
                    if (self->hotkey) self->requestHotkey();
                    if (self->chat) self->call("SetChatOpen", true);
                    return;
                }
                // Right Alt can't be had: it is AltGr on this keyboard layout, and the Shell
                // holds it no longer (or never did).
                if (name == "hotkeyUnavailable") {
                    if (self->hotkey) { self->refused = "altGr"; self->hold(false, "altGr"); }
                    return;
                }
                // Another window took the focus while the chat window is open: the app may close it.
                if (name == "chatFocusChanged") {
                    if (self->chat) self->output.send({{"event", "chatFocusChanged"}});
                    return;
                }
                // A click elsewhere while the chat window is open: in the window in front, or on
                // the Shell's own UI. The app checks it isn't on the chat.
                if (name == "chatMouseDown") {
                    if (self->chat) self->output.send({{"event", "chatMouseDown"}});
                    return;
                }
                if (name == "hotkeyDown" || name == "hotkeyAgentDown" || name == "hotkeyUp") {
                    self->hotkeyChanged(name != "hotkeyUp", name == "hotkeyAgentDown");
                    return;
                }
                // Gesture's shared internal mode key remains platform-neutral;
                // the extension maps the physical Space key to that action.
                const unsigned key = std::string(action) == "toggleMode" ? 32 : std::string(action) == "cancel" ? 27 : 0;
                // An open chat window owns Escape alone.
                if (!self->recording && !(self->chat && key == 27)) return;
                // A menu-started recording has no native key gesture. Do not synthesize
                // handsFree from an asynchronous phase notification: that can arrive
                // after the first tap's release and turn the second tap into finish.
                const auto result = !key ? std::optional<Action>{} : self->gesture.active() || (key == 27 && self->gesture.chatOpen)
                    ? self->gesture.keyPressed(key, false)
                    : std::optional<Action>{key == 32 ? Action::toggleMode : Action::cancel};
                if (result) {
                    std::cerr << "debug gnome: recording action " << actionName(*result) << '\n';
                    self->emit(*result);
                }
            }, this, nullptr);
        // The recording's events, sent to this helper alone.
        captureSignal = g_dbus_connection_signal_subscribe(bus.get(), "org.gnome.Shell", interface,
            nullptr, path, nullptr, G_DBUS_SIGNAL_FLAGS_NONE,
            [](GDBusConnection*, const gchar*, const gchar*, const gchar*, const gchar* name, GVariant* value, gpointer data) {
                auto self = static_cast<GnomeControls*>(data);
                const std::string signal = name;
                if (signal == "CaptureKey" && g_variant_is_of_type(value, G_VARIANT_TYPE("(uubbbu)"))) {
                    guint32 code, symbol, unicode; gboolean down, repeat, system;
                    g_variant_get(value, "(uubbbu)", &code, &symbol, &down, &repeat, &system, &unicode);
                    self->captured({code, symbol, bool(down), bool(repeat), bool(system), unicode});
                } else if (signal == "CaptureEnded" && g_variant_is_of_type(value, G_VARIANT_TYPE("(s)"))) {
                    const char* reason; g_variant_get(value, "(&s)", &reason);
                    // The Shell ended it: a click (`cancel`), or Voice's window losing the keyboard.
                    gnome::CaptureEnd end;
                    end.kind = std::string(reason) == "cancel" ? gnome::CaptureEnd::Kind::cancel : gnome::CaptureEnd::Kind::focusLost;
                    self->finishCapture(gnome::captureReply(end, false));
                }
            }, this, nullptr);
    }
    ~GnomeControls() {
        g_cancellable_cancel(cancel.get());
        setRecording(false); setChatOpen(false);
        if (hotkey) call("SetHotkey", false);
        if (signal) g_dbus_connection_signal_unsubscribe(bus.get(), signal);
        if (captureSignal) g_dbus_connection_signal_unsubscribe(bus.get(), captureSignal);
        if (capturing && capturing->deadline) g_source_remove(capturing->deadline);
    }
    void setRecording(bool active) {
        if (recording == active) return;
        recording = active;
        call("SetRecording", active);
    }
    // The chat window never takes the keyboard, so Escape reaches it only through the Shell.
    void setChatOpen(bool open) {
        if (chat == open) return;
        chat = open;
        call("SetChatOpen", open);
    }
    /** Right Alt, or a key held by its key code (`key`: F8, F9 or a recorded key), as the dictation key, held by the
     * Shell instead of the portal; `keyName` is the app's name for it (a recorded key's is its binding). Answers
     * whether the Shell holds it, and reports each change (`hold`). Let go, it is no longer this helper's to report:
     * the key the app asks for next answers for itself. */
    void setHotkey(bool wanted, Channel::Reply reply = {}, std::optional<gnome::RecordedKey> key = std::nullopt, std::optional<std::string> keyName = std::nullopt) {
        std::string nextName = keyName ? *keyName : key ? key->wire() : "rightAlt";
        const bool other = nextName != name || key.has_value() != recorded.has_value() || (key && recorded && key->wire() != recorded->wire());
        if (hotkey && (!wanted || other)) {
            hotkey = false; ++hotkeyGeneration;
            call("SetHotkey", false);
            if (hotkeyDown) hotkeyChanged(false, false, true);
            hotkeyInstalled = false;
        }
        hotkey = wanted;
        if (wanted) { recorded = key; name = std::move(nextName); }
        if (wanted) requestHotkey(std::move(reply));
    }
    bool wantsHotkey() const { return hotkey; }
    void requestHotkey(Channel::Reply reply = {}) {
        struct Pending { GnomeControls* self; uint64_t visit; Channel::Reply reply; };
        auto pending = new Pending{this, ++hotkeyGeneration, std::move(reply)};
        refused = nullptr;
        if (!bus) { answer(false, "needsGnomeIntegration", std::move(pending->reply)); delete pending; return; }
        // A key held by its key code (F8, F9, a recorded key) has the masks the core makes it, for dictation and agent mode.
        GVariant* arguments = nullptr;
        if (recorded) {
            const auto masks = recorded->masks();
            arguments = g_variant_new("(u@au@au)", recorded->code, maskArray(masks.dictation), maskArray(masks.agent));
        } else {
            arguments = g_variant_new("(b)", true);
        }
        g_dbus_connection_call(bus.get(), "org.gnome.Shell", path, interface, recorded ? "SetKey" : "SetHotkey",
            arguments, G_VARIANT_TYPE("(b)"), G_DBUS_CALL_FLAGS_NO_AUTO_START,
            HelperConfig::shellControlTimeoutMs, cancel.get(), [](GObject* source, GAsyncResult* result, gpointer data) {
                std::unique_ptr<Pending> pending(static_cast<Pending*>(data));
                Error error;
                auto reply = g_dbus_connection_call_finish(G_DBUS_CONNECTION(source), result, &error.value);
                gboolean held = false;
                const bool answered = reply != nullptr;
                if (reply) { g_variant_get(reply, "(b)", &held); g_variant_unref(reply); }
                // These controls are gone; nothing is left to report to.
                if (g_error_matches(error.value, G_IO_ERROR, G_IO_ERROR_CANCELLED)) return;
                auto self = pending->self;
                // A missing or disabled extension (no reply) needs the integration. A refusal is AltGr
                // when the Shell said so first (its signal comes before its reply); otherwise the Shell
                // keeps the key for another helper, or the screen is locked.
                if (pending->visit == self->hotkeyGeneration && self->hotkey)
                    self->answer(held, !answered ? "needsGnomeIntegration" : self->refused ? self->refused : "taken", std::move(pending->reply));
                else if (pending->reply) pending->reply(self->hotkeyAnswer(self->hotkeyInstalled, "taken"), true);
            }, pending);
    }
    void call(const char* method, std::optional<bool> active = std::nullopt) {
        if (!bus) return;
        g_dbus_connection_call(bus.get(), "org.gnome.Shell", path, interface, method,
            active ? g_variant_new("(b)", *active) : nullptr, G_VARIANT_TYPE("(b)"), G_DBUS_CALL_FLAGS_NO_AUTO_START,
            HelperConfig::shellControlTimeoutMs, nullptr, [](GObject* source, GAsyncResult* result, gpointer) {
                Error error;
                auto reply = g_dbus_connection_call_finish(G_DBUS_CONNECTION(source), result, &error.value);
                if (reply) g_variant_unref(reply);
                // Missing/disabled extension keeps the existing portal shortcuts.
            }, nullptr);
    }
    static GVariant* maskArray(const std::vector<uint32_t>& masks) {
        return g_variant_new_fixed_array(G_VARIANT_TYPE_UINT32, masks.data(), masks.size(), sizeof(uint32_t));
    }
    /** The Shell's key's hold as the app reads it (ADR-DESK-069): `reason` when not held. */
    nlohmann::json hotkeyAnswer(bool held, const char* reason) const {
        nlohmann::json value = {{"hotkey", name}, {"held", held},
                                {"canRecord", gnome::canRecord(g_getenv("XDG_CURRENT_DESKTOP"))}};
        if (!held) value["reason"] = reason;
        return value;
    }

    /** `captureKey {deadline}`: records one key in the Shell while Voice's window has the focus (ADR-DESK-069), and
     * replies once, as it ends; a newer one ends this one (`cancel`), and a dictation under way is canceled first, its
     * gesture starting afresh (as on macOS and Windows). The Shell holds the dictation key meanwhile. */
    void capture(double deadline, Channel::Reply reply) {
        cancelCapture();
        if (gesture.active()) {
            const bool chat = gesture.chatOpen; const auto tap = gesture.tapMaxDuration, window = gesture.doubleTapWindow;
            gesture = Gesture{}; gesture.chatOpen = chat; gesture.tapMaxDuration = tap; gesture.doubleTapWindow = window;
            emit(Action::cancel);
        }
        const uint64_t visit = ++captureGeneration;
        capturing = Recording{visit, std::move(reply), {}, 0};
        if (!bus) { finishUnavailable(); return; }
        const double milliseconds = std::min(std::ceil(deadline * 1000), static_cast<double>(G_MAXUINT));
        capturing->deadline = g_timeout_add(static_cast<guint>(milliseconds), [](gpointer data) -> gboolean {
            auto self = static_cast<GnomeControls*>(data);
            if (self->capturing) self->capturing->deadline = 0;
            gnome::CaptureEnd end; end.kind = gnome::CaptureEnd::Kind::deadline;
            self->endCapture(end, false);
            return G_SOURCE_REMOVE;
        }, this);
        struct Ask { GnomeControls* self; uint64_t visit; };
        // The Shell finds the app itself: the process that started this helper, which must own the focused window.
        g_dbus_connection_call(bus.get(), "org.gnome.Shell", path, interface, "Capture",
            nullptr, G_VARIANT_TYPE("(b)"), G_DBUS_CALL_FLAGS_NO_AUTO_START,
            HelperConfig::shellControlTimeoutMs, cancel.get(), [](GObject* source, GAsyncResult* result, gpointer data) {
                std::unique_ptr<Ask> ask(static_cast<Ask*>(data));
                Error error;
                auto reply = g_dbus_connection_call_finish(G_DBUS_CONNECTION(source), result, &error.value);
                gboolean started = false;
                if (reply) { g_variant_get(reply, "(b)", &started); g_variant_unref(reply); }
                if (g_error_matches(error.value, G_IO_ERROR, G_IO_ERROR_CANCELLED)) return;
                auto self = ask->self;
                if (!self->capturing || self->capturing->visit != ask->visit) return;
                // No answer: no extension, or one older than recording, or a Shell too slow to answer in time, which may
                // still start it, so it is ended (sent after Capture, it arrives after it). Refused: Voice's window is not
                // in front (or the screen is locked, or a dictation holds the keyboard).
                if (!reply) { self->call("EndCapture"); self->finishUnavailable(); }
                else if (!started) { gnome::CaptureEnd end; end.kind = gnome::CaptureEnd::Kind::focusLost; self->finishCapture(gnome::captureReply(end, false)); }
            }, new Ask{this, visit});
    }
    /** `captureCancel`: the recording under way ends as `cancel`. */
    void cancelCapture() {
        if (!capturing) return;
        gnome::CaptureEnd end; end.kind = gnome::CaptureEnd::Kind::cancel;
        endCapture(end, false);
    }
    /** A key event of the recording: the core decides; a key is tried in the Shell (the trial hold) before the reply. */
    void captured(const gnome::KeyEvent& event) {
        if (!capturing || capturing->capture.ended()) return;
        const auto end = capturing->capture.feed(event);
        if (!end) return;
        using Kind = gnome::CaptureEnd::Kind;
        if ((end->kind != Kind::key && end->kind != Kind::modifierKey) || gnome::builtInName(*end)) { endCapture(*end, true); return; }
        call("EndCapture");
        auto masks = end->key.masks();
        masks.dictation.insert(masks.dictation.end(), masks.agent.begin(), masks.agent.end());
        struct Trial { GnomeControls* self; uint64_t visit; gnome::CaptureEnd end; };
        g_dbus_connection_call(bus.get(), "org.gnome.Shell", path, interface, "TryKey",
            g_variant_new("(u@au)", end->key.code, maskArray(masks.dictation)), G_VARIANT_TYPE("(b)"), G_DBUS_CALL_FLAGS_NO_AUTO_START,
            HelperConfig::shellControlTimeoutMs, cancel.get(), [](GObject* source, GAsyncResult* result, gpointer data) {
                std::unique_ptr<Trial> trial(static_cast<Trial*>(data));
                Error error;
                auto reply = g_dbus_connection_call_finish(G_DBUS_CONNECTION(source), result, &error.value);
                gboolean held = false;
                if (reply) { g_variant_get(reply, "(b)", &held); g_variant_unref(reply); }
                if (g_error_matches(error.value, G_IO_ERROR, G_IO_ERROR_CANCELLED)) return;
                auto self = trial->self;
                if (self->capturing && self->capturing->visit == trial->visit) self->finishCapture(gnome::captureReply(trial->end, held));
            }, new Trial{this, capturing->visit, *end});
    }
    /** The helper ends the recording: the Shell gives the keyboard back, and the reply goes. */
    void endCapture(const gnome::CaptureEnd& end, bool held) {
        call("EndCapture");
        finishCapture(gnome::captureReply(end, held));
    }
    void finishUnavailable() { finishCapture({{"ended", "unavailable"}, {"reason", "needsGnomeIntegration"}}); }
    void finishCapture(const nlohmann::json& value) {
        if (!capturing) return;
        auto reply = std::move(capturing->reply);
        if (capturing->deadline) g_source_remove(capturing->deadline);
        capturing.reset();
        if (reply) reply(value, true);
    }
    void tell(const nlohmann::json& value) {
        auto event = value; event["event"] = "hotkeyState";
        output.send(event);
    }
    /** A change the Shell made on its own (Right Alt let go as AltGr). */
    void hold(bool held, const char* reason) {
        if (hotkeyInstalled == held) return;
        hotkeyInstalled = held;
        tell(hotkeyAnswer(held, reason));
    }
    /** A request's answer: told first as an event, which the app reads, then replied. */
    void answer(bool held, const char* reason, Channel::Reply reply) {
        hotkeyInstalled = held;
        const auto value = hotkeyAnswer(held, reason);
        tell(value);
        if (reply) reply(value, true);
    }
    // The Shell reports Right Alt's press and its release; Shift at the press is agent mode.
    void hotkeyChanged(bool down, bool agent, bool force = false) {
        if ((!hotkey && !force) || down == hotkeyDown) return; // Ignore unmatched releases.
        hotkeyDown = down;
        const double time = static_cast<double>(g_get_monotonic_time()) / G_USEC_PER_SEC;
        if (const auto result = gesture.modifier(down, time, agent)) emit(*result);
    }
    void emit(Action action) {
        if (action == Action::start || action == Action::startHandsFree || action == Action::startAgent || action == Action::startAgentHandsFree || action == Action::listenHandsFree)
            setRecording(true);
        else if (action == Action::finish || action == Action::cancel || action == Action::closeChat || action == Action::showHistory)
            setRecording(false);
        output.action(action);
    }
};
}
