// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.
#pragma once
#include <array>
#include <optional>
#include <utility>
#include <cmath>
#include <cstring>
#include "accessibility.h"
#include "channel.h"
#include "helper_config.h"
#include "identity.h"

namespace voice {
/** Optional compositor geometry. No accessibility traversal, activation, or retry
 * at key-down. An absent/busy extension uses the normal placement fallback. */
class GnomeCaret {
    /** Connected before the helper reads its first request, so a request asked as the helper starts
     * reaches the Shell (#262), the way the accessibility and portal code connect. It shares the
     * process's session bus connection while another part holds it, and opens one otherwise. */
    Object<GDBusConnection> bus = [] { Error error; return own(g_bus_get_sync(G_BUS_TYPE_SESSION, nullptr, &error.value)); }();
    Object<GCancellable> cancel = own(g_cancellable_new());
public:
    static constexpr int timeoutMilliseconds = 25;
    /** Which window is in front decides whether a paste goes ahead: the Shell gets longer to say it
     * than to place a caret, a busy Shell (a slow machine) missing 25 ms. */
    static constexpr int focusTimeoutMilliseconds = 250;
    GnomeCaret() = default;
    ~GnomeCaret() { g_cancellable_cancel(cancel.get()); }
    GnomeCaret(const GnomeCaret&) = delete;
    GnomeCaret& operator=(const GnomeCaret&) = delete;

    void integration(Channel::Reply reply) {
        if (!bus) { reply(false, true); return; }
        g_dbus_connection_call(bus.get(), "org.gnome.Shell", "/ai/tabmail/Voice/Caret",
            "ai.tabmail.Voice.Caret", "Version", nullptr, G_VARIANT_TYPE("(u)"),
            G_DBUS_CALL_FLAGS_NO_AUTO_START, 250, cancel.get(),
            [](GObject* source, GAsyncResult* result, gpointer data) {
                std::unique_ptr<Channel::Reply> reply(static_cast<Channel::Reply*>(data));
                Error error;
                auto value = g_dbus_connection_call_finish(G_DBUS_CONNECTION(source), result, &error.value);
                guint version = 0;
                if (value) { g_variant_get(value, "(u)", &version); g_variant_unref(value); }
                // 5: the extension names a window's app (App); 3 added which window has the focus (Focus);
                // 2 holding Right Alt (SetHotkey, Holding). A Shell still running an older extension until
                // the next login is not ready, so Settings asks for one.
                (*reply)(version == 5, true);
            }, new Channel::Reply(std::move(reply)));
    }

    static nlohmann::json geometry(const char* text) {
        using JSON = nlohmann::json;
        if (!text || strnlen(text, 513) > 512) return nullptr;
        const auto result = JSON::parse(text, nullptr, false);
        if (!result.is_object()) return nullptr;
        JSON rect = JSON::object();
        for (const auto* key : {"x", "y", "width", "height"}) {
            if (!result.contains(key) || !result[key].is_number()) return nullptr;
            const double value = result[key].get<double>();
            if (!std::isfinite(value) || std::abs(value) > 10000000) return nullptr;
            rect[key] = value;
        }
        if (rect["width"].get<double>() <= 0 || rect["height"].get<double>() <= 0) return nullptr;
        return rect;
    }
    /** The input method's caret rectangle of the focused window. With `window` (a hold's `captureTarget`,
     * the Shell's id for it), only while the Shell's focus window is that one (`Focus`, asked first): never
     * the rectangle of a window clicked since, nor of Voice's own. Both asks are async, so a key the Shell
     * sends meanwhile is not held up. */
    void read(std::optional<uint64_t> window, Channel::Reply reply) {
        if (!window) { rectangle("Read", nullptr, std::move(reply)); return; }
        if (!bus) { reply(nullptr, true); return; }
        struct Ask { GnomeCaret* caret; uint64_t window; Channel::Reply reply; };
        g_dbus_connection_call(bus.get(), "org.gnome.Shell", "/ai/tabmail/Voice/Caret",
            "ai.tabmail.Voice.Caret", "Focus", nullptr, G_VARIANT_TYPE("(tu)"),
            G_DBUS_CALL_FLAGS_NO_AUTO_START, timeoutMilliseconds, cancel.get(),
            [](GObject* source, GAsyncResult* result, gpointer data) {
                std::unique_ptr<Ask> ask(static_cast<Ask*>(data));
                Error error;
                auto value = g_dbus_connection_call_finish(G_DBUS_CONNECTION(source), result, &error.value);
                guint64 focused = 0; guint32 pid = 0;
                if (value) { g_variant_get(value, "(tu)", &focused, &pid); g_variant_unref(value); }
                // Cancelled at destruction, `caret` is gone: answered with no caret, as a pending `Read` is.
                if (!focused || focused != ask->window || g_error_matches(error.value, G_IO_ERROR, G_IO_ERROR_CANCELLED)) {
                    ask->reply(nullptr, true);
                    return;
                }
                ask->caret->rectangle("Read", nullptr, std::move(ask->reply));
            }, new Ask{this, *window, std::move(reply)});
    }
    /** `caret`, in the focused window's AT-SPI coordinates, on the screen. Asked and answered before
     * returning (at most `timeoutMilliseconds`): the helper's next request, a screen read that holds
     * the main loop for as long as it takes, must not hold this answer back. */
    nlohmann::json fromWindow(const std::array<int, 4>& caret) {
        if (!bus) return nullptr;
        Error error;
        auto value = g_dbus_connection_call_sync(bus.get(), "org.gnome.Shell", "/ai/tabmail/Voice/Caret",
            "ai.tabmail.Voice.Caret", "FromWindow", g_variant_new("(dddd)", double(caret[0]), double(caret[1]), double(caret[2]), double(caret[3])),
            G_VARIANT_TYPE("(s)"), G_DBUS_CALL_FLAGS_NO_AUTO_START, timeoutMilliseconds, cancel.get(), &error.value);
        if (!value) return nullptr;
        const char* text = nullptr;
        g_variant_get(value, "(&s)", &text);
        auto rect = geometry(text);
        g_variant_unref(value);
        return rect;
    }
    /** Whether the Shell holds the keyboard for the dictation key, held down now (asked and answered
     * before returning, at most `timeoutMilliseconds`). The window in front has no keyboard focus
     * meanwhile, yet it stays the dictation's target. No Shell, or no answer: false. */
    bool holding() {
        if (!bus) return false;
        Error error;
        auto value = g_dbus_connection_call_sync(bus.get(), "org.gnome.Shell", "/ai/tabmail/Voice/Caret",
            "ai.tabmail.Voice.Caret", "Holding", nullptr, G_VARIANT_TYPE("(b)"), G_DBUS_CALL_FLAGS_NO_AUTO_START,
            timeoutMilliseconds, cancel.get(), &error.value);
        if (!value) return false;
        gboolean held = FALSE;
        g_variant_get(value, "(b)", &held);
        g_variant_unref(value);
        return held;
    }
    /** The window with the keyboard focus, by the Shell (`Focus`): its id and process. Asked and answered
     * before returning, at most `focusTimeoutMilliseconds`. No Shell or no answer: none. No window, or the
     * screen locked: 0, 0, an answer, by which nothing is in front (not a reason to ask accessibility). */
    std::optional<std::pair<uint64_t, unsigned>> focus() {
        if (!bus) return std::nullopt;
        Error error;
        auto value = g_dbus_connection_call_sync(bus.get(), "org.gnome.Shell", "/ai/tabmail/Voice/Caret",
            "ai.tabmail.Voice.Caret", "Focus", nullptr, G_VARIANT_TYPE("(tu)"), G_DBUS_CALL_FLAGS_NO_AUTO_START,
            focusTimeoutMilliseconds, cancel.get(), &error.value);
        if (!value) return std::nullopt;
        guint64 window = 0;
        guint32 pid = 0;
        g_variant_get(value, "(tu)", &window, &pid);
        g_variant_unref(value);
        return std::make_pair(static_cast<uint64_t>(window), window ? static_cast<unsigned>(pid) : 0u);
    }
    std::optional<std::pair<uint64_t, unsigned>> target() {
        if (!bus) return std::nullopt;
        Error error;
        auto value = g_dbus_connection_call_sync(bus.get(), "org.gnome.Shell", "/ai/tabmail/Voice/Caret",
            "ai.tabmail.Voice.Caret", "Target", g_variant_new("(u)", static_cast<guint32>(getppid())), G_VARIANT_TYPE("(tu)"),
            G_DBUS_CALL_FLAGS_NO_AUTO_START, focusTimeoutMilliseconds, cancel.get(), &error.value);
        if (!value) return std::nullopt;
        guint64 window = 0; guint32 pid = 0;
        g_variant_get(value, "(tu)", &window, &pid); g_variant_unref(value);
        return std::make_pair(static_cast<uint64_t>(window), static_cast<unsigned>(pid));
    }
    /** The app of the Shell's window `window` (`App`): its desktop file's id and name, as the Shell names
     * it. Asked and answered before returning, at most `HelperConfig::shellAppTimeoutMs`, also for window 0 (no
     * Shell id at hand). No app where the Shell knows no desktop file for the window, and where there is no
     * extension to ask or one older than `App` (until the next log-in): the launcher then names the app
     * (ADR-DESK-056). Unknown where the Shell has no live window with the id, or gives no answer: no reply
     * in time, or any other failure. */
    WindowApp app(uint64_t window) {
        if (!bus) return {};
        Error error;
        auto value = g_dbus_connection_call_sync(bus.get(), "org.gnome.Shell", "/ai/tabmail/Voice/Caret",
            "ai.tabmail.Voice.Caret", "App", g_variant_new("(t)", static_cast<guint64>(window)), G_VARIANT_TYPE("(ss)"),
            G_DBUS_CALL_FLAGS_NO_AUTO_START, HelperConfig::shellAppTimeoutMs, cancel.get(), &error.value);
        if (!value) {
            const auto unasked = [&](GDBusError code) { return g_error_matches(error.value, G_DBUS_ERROR, code); };
            return {std::nullopt, !(unasked(G_DBUS_ERROR_SERVICE_UNKNOWN) || unasked(G_DBUS_ERROR_NAME_HAS_NO_OWNER) ||
                unasked(G_DBUS_ERROR_UNKNOWN_OBJECT) || unasked(G_DBUS_ERROR_UNKNOWN_INTERFACE) || unasked(G_DBUS_ERROR_UNKNOWN_METHOD))};
        }
        const char *id = nullptr, *name = nullptr;
        g_variant_get(value, "(&s&s)", &id, &name);
        WindowApp result{*id ? std::optional<AppIdentity>{{id, name}} : std::nullopt};
        g_variant_unref(value);
        return result;
    }
    /** Ask the compositor to restore this exact living window. The caller confirms the focus
     * through Foreground after AT-SPI has delivered its activation events. */
    void activate(uint64_t window, std::function<void(bool)> done) {
        if (!bus) { done(false); return; }
        g_dbus_connection_call(bus.get(), "org.gnome.Shell", "/ai/tabmail/Voice/Caret",
            "ai.tabmail.Voice.Caret", "Activate", g_variant_new("(t)", window), G_VARIANT_TYPE("(b)"),
            G_DBUS_CALL_FLAGS_NO_AUTO_START, focusTimeoutMilliseconds, cancel.get(),
            [](GObject* source, GAsyncResult* result, gpointer data) {
                std::unique_ptr<std::function<void(bool)>> done(static_cast<std::function<void(bool)>*>(data));
                Error error;
                auto value = g_dbus_connection_call_finish(G_DBUS_CONNECTION(source), result, &error.value);
                gboolean activated = FALSE;
                if (value) { g_variant_get(value, "(b)", &activated); g_variant_unref(value); }
                (*done)(activated);
            }, new std::function<void(bool)>(std::move(done)));
    }
private:
    void rectangle(const char* method, GVariant* args, Channel::Reply reply) {
        if (!bus) { if (args) g_variant_unref(g_variant_ref_sink(args)); reply(nullptr, true); return; }
        g_dbus_connection_call(bus.get(), "org.gnome.Shell", "/ai/tabmail/Voice/Caret",
            "ai.tabmail.Voice.Caret", method, args, G_VARIANT_TYPE("(s)"),
            G_DBUS_CALL_FLAGS_NO_AUTO_START, timeoutMilliseconds, cancel.get(),
            [](GObject* source, GAsyncResult* result, gpointer data) {
                std::unique_ptr<Channel::Reply> reply(static_cast<Channel::Reply*>(data));
                Error error;
                auto value = g_dbus_connection_call_finish(G_DBUS_CONNECTION(source), result, &error.value);
                nlohmann::json rect = nullptr;
                if (value) {
                    const char* text = nullptr;
                    g_variant_get(value, "(&s)", &text);
                    rect = geometry(text);
                    g_variant_unref(value);
                }
                (*reply)(std::move(rect), true);
            }, new Channel::Reply(std::move(reply)));
    }
};
}
