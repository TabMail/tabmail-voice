// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.
#include "../src/gnome_controls.h"
#include <source_location>
using namespace voice;
static void require(bool value, std::source_location at = std::source_location::current()) {
    if (!value) { std::cerr << "controls check failed at " << at.line() << '\n'; std::_Exit(1); }
}
int main() {
    // GNOME: a recording is possible (the answers say `canRecord`).
    setenv("XDG_CURRENT_DESKTOP", "ubuntu:GNOME", 1);
    Error error;
    auto bus = own(g_bus_get_sync(G_BUS_TYPE_SESSION, nullptr, &error.value)); require(bus && !error.value);
    auto name = g_dbus_connection_call_sync(bus.get(), "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "RequestName", g_variant_new("(su)", "org.gnome.Shell", 0u), nullptr, G_DBUS_CALL_FLAGS_NONE, 1000, nullptr, &error.value);
    require(name && !error.value); g_variant_unref(name);
    auto info = g_dbus_node_info_new_for_xml(R"(<node><interface name="ai.tabmail.Voice.Caret"><method name="SetRecording"><arg type="b" direction="in"/><arg type="b" direction="out"/></method><method name="SetChatOpen"><arg type="b" direction="in"/><arg type="b" direction="out"/></method><method name="SetHotkey"><arg type="b" direction="in"/><arg type="b" direction="out"/></method><method name="SetKey"><arg type="u" direction="in"/><arg type="au" direction="in"/><arg type="au" direction="in"/><arg type="b" direction="out"/></method><method name="TryKey"><arg type="u" direction="in"/><arg type="au" direction="in"/><arg type="b" direction="out"/></method><method name="Capture"><arg type="b" direction="out"/></method><method name="EndCapture"><arg type="b" direction="out"/></method><signal name="Action"><arg type="s"/></signal><signal name="CaptureKey"><arg type="u"/><arg type="u"/><arg type="b"/><arg type="b"/><arg type="b"/><arg type="u"/></signal><signal name="CaptureEnded"><arg type="s"/></signal></interface></node>)", &error.value); require(info);
    // SetRecording's states; SetChatOpen's and SetHotkey's, separately.
    // `refuse`: how the Shell answers a request for Right Alt: 0 holds it; 1 says AltGr (its signal,
    // then false, as the extension does); 2 refuses with no word (another helper's keys, a lock).
    // `log`: the recording and recorded-key calls, as text. `keyRefused`: SetKey answers false; `tried`: TryKey's answer;
    // `starts`: Capture's; `held`: a TryKey kept unanswered, answered by the test; `heldStart`: a Capture kept unanswered
    // (`holdStart`), past the helper's wait.
    struct Calls {
        std::vector<bool> recording, chat, hotkey; int refuse = 0;
        std::vector<std::string> log; bool keyRefused = false, tried = true, starts = true, holdTrial = false;
        GDBusMethodInvocation* held = nullptr; bool holdStart = false; GDBusMethodInvocation* heldStart = nullptr;
    } calls;
    auto& states = calls.recording;
    const GDBusInterfaceVTable table{[](GDBusConnection* connection, const gchar*, const gchar*, const gchar*, const gchar* method, GVariant* args, GDBusMethodInvocation* call, gpointer data) {
        auto calls = static_cast<Calls*>(data);
        const std::string name = method;
        const auto list = [](GVariant* array) {
            gsize count = 0; auto values = static_cast<const guint32*>(g_variant_get_fixed_array(array, &count, sizeof(guint32)));
            std::string text = "[";
            for (gsize index = 0; index < count; ++index) text += (index ? "," : "") + std::to_string(values[index]);
            return text + "]";
        };
        if (name == "SetKey" || name == "TryKey") {
            guint32 code; GVariant* first; GVariant* second = nullptr;
            if (name == "SetKey") g_variant_get(args, "(u@au@au)", &code, &first, &second);
            else g_variant_get(args, "(u@au)", &code, &first);
            calls->log.push_back(name + " " + std::to_string(code) + " " + list(first) + (second ? " " + list(second) : ""));
            g_variant_unref(first); if (second) g_variant_unref(second);
            if (name == "TryKey" && calls->holdTrial) { calls->held = call; return; }
            g_dbus_method_invocation_return_value(call, g_variant_new("(b)", name == "SetKey" ? !calls->keyRefused : calls->tried));
            return;
        }
        if (name == "Capture") {
            // No argument: the Shell finds the app itself.
            require(g_variant_n_children(args) == 0);
            calls->log.push_back("Capture");
            if (calls->holdStart) { calls->heldStart = call; return; }
            g_dbus_method_invocation_return_value(call, g_variant_new("(b)", calls->starts));
            return;
        }
        if (name == "EndCapture") {
            calls->log.push_back("EndCapture");
            g_dbus_method_invocation_return_value(call, g_variant_new("(b)", true));
            return;
        }
        gboolean active; g_variant_get(args, "(b)", &active);
        (name == "SetChatOpen" ? calls->chat : name == "SetHotkey" ? calls->hotkey : calls->recording).push_back(active);
        const bool refused = name == "SetHotkey" && active && calls->refuse != 0;
        if (refused && calls->refuse == 1)
            g_dbus_connection_emit_signal(connection, nullptr, "/ai/tabmail/Voice/Caret", "ai.tabmail.Voice.Caret", "Action", g_variant_new("(s)", "hotkeyUnavailable"), nullptr);
        g_dbus_method_invocation_return_value(call, g_variant_new("(b)", !refused));
    }, nullptr, nullptr, {nullptr}};
    const auto registration = g_dbus_connection_register_object(bus.get(), "/ai/tabmail/Voice/Caret", info->interfaces[0], &table, &calls, nullptr, &error.value); require(registration);
    g_dbus_node_info_unref(info);
    const auto drain = [&] {
        // A timer is not evidence that an asynchronous bus message arrived.
        // The first ordered daemon reply follows the action; dispatching it can
        // enqueue SetRecording. The second follows that resulting method call.
        for (int pass = 0; pass < 2; ++pass) {
            Error barrierError;
            auto reply = g_dbus_connection_call_sync(bus.get(), "org.freedesktop.DBus", "/org/freedesktop/DBus",
                "org.freedesktop.DBus", "GetId", nullptr, G_VARIANT_TYPE("(s)"), G_DBUS_CALL_FLAGS_NONE,
                1000, nullptr, &barrierError.value);
            require(reply && !barrierError.value);
            g_variant_unref(reply);
            while (g_main_context_iteration(nullptr, false)) {}
        }
    };
    const auto action = [&](const char* value) {
        require(g_dbus_connection_emit_signal(bus.get(), nullptr, "/ai/tabmail/Voice/Caret", "ai.tabmail.Voice.Caret", "Action", g_variant_new("(s)", value), &error.value)); drain();
    };
    {
        Output output; Gesture gesture; GnomeControls controls(output, gesture);
        drain(); action("cancel"); action("toggleMode");
        controls.emit(*gesture.modifier(true, 1)); drain();
        controls.setRecording(true); drain(); require(states == std::vector<bool>{true});
        action("unknown"); action("toggleMode"); action("cancel");
        require(states == std::vector<bool>({true, false}));
        action("toggleMode"); gesture.modifier(false, 2);
        controls.emit(*gesture.modifier(true, 3)); drain();
        controls.emit(*gesture.modifier(false, 4)); drain();
        require(states == std::vector<bool>({true, false, true, false}));
        controls.emit(*gesture.modifier(true, 5)); drain();
    }
    drain(); require(states == std::vector<bool>({true, false, true, false, true, false}));
    {
        Output output; Gesture gesture; GnomeControls controls(output, gesture);
        gesture.tapMaxDuration = 0.3; gesture.doubleTapWindow = 0.4;
        controls.emit(*gesture.modifier(true, 10));
        controls.emit(*gesture.modifier(false, 10.1));
        // The main process's arming notification arrives after native key-up.
        controls.setRecording(true); drain();
        const auto second = gesture.modifier(true, 10.2);
        require(second == Action::startHandsFree);
        controls.emit(*second);
        controls.emit(*gesture.modifier(false, 10.3)); drain();
        action("cancel");
        gesture.dictationEnded();
        // Menu-started recording has no active native gesture, but still owns keys.
        controls.setRecording(true); drain();
        action("toggleMode"); action("cancel");
    }
    for (const auto initial : {Action::startAgent, Action::startAgentHandsFree}) {
        Output output; Gesture gesture; GnomeControls controls(output, gesture);
        const auto before = states.size();
        controls.emit(initial); drain();
        require(states.size() == before + 1 && states.back());
        action("toggleMode");
        action("cancel");
        require(states.size() == before + 2 && !states.back());
    }
    {
        // The chat window, open between dictations, takes Escape alone; nothing records. Another
        // window taking the focus, or a click elsewhere, is told only while it is open.
        Output output; Gesture gesture; GnomeControls controls(output, gesture);
        const auto before = states.size();
        action("cancel"); action("chatFocusChanged"); action("chatMouseDown");
        gesture.chatOpen = true; controls.setChatOpen(true); drain();
        require(calls.chat == std::vector<bool>{true});
        action("chatFocusChanged"); action("chatMouseDown");
        action("toggleMode"); action("cancel");
        require(states.size() == before);
        // The Shell started again (its extension was turned off and on) and lost what it watched:
        // the open chat window is told to it again, and no hotkey is asked for (F8).
        action("ready");
        require(calls.chat == std::vector<bool>({true, true}) && calls.hotkey.empty());
        gesture.chatOpen = false; controls.setChatOpen(false); drain();
        action("cancel"); action("chatFocusChanged"); action("chatMouseDown");
        action("ready");
        require(calls.chat == std::vector<bool>({true, true, false}) && calls.hotkey.empty());
    }
    {
        // Right Alt, held by the Shell: its press drives the gesture once, an unmatched release
        // is ignored, the Shell's "ready" asks for it again, and letting it go while it is down
        // ends the hold.
        Output output; Gesture gesture; GnomeControls controls(output, gesture);
        std::optional<nlohmann::json> replied;
        controls.setHotkey(true, [&](nlohmann::json value, bool success) { require(success); replied = value; }); drain();
        require(calls.hotkey == std::vector<bool>{true} && replied && *replied == nlohmann::json({{"hotkey", "rightAlt"}, {"held", true}, {"canRecord", true}}));
        action("hotkeyUp");
        // The Shell couldn't hold Right Alt (AltGr on this layout) and let it go: the app is
        // told, once, that it is not held, and why.
        action("hotkeyUnavailable");
        action("hotkeyDown"); action("hotkeyDown");
        action("ready"); drain();
        require(calls.hotkey == std::vector<bool>({true, true}));
        // Let go, Right Alt is no longer this helper's to report: the key asked for next answers.
        controls.setHotkey(false); drain();
        require(calls.hotkey == std::vector<bool>({true, true, false}));
        action("hotkeyDown"); action("ready"); action("hotkeyUnavailable");
        require(calls.hotkey == std::vector<bool>({true, true, false}));
    }
    {
        // Shift with Right Alt is agent mode; the controls let the Shell's key go when they end.
        Output output; Gesture gesture; GnomeControls controls(output, gesture);
        controls.setHotkey(true); drain();
        action("hotkeyAgentDown"); action("hotkeyUp");
    }
    drain();
    require(calls.hotkey == std::vector<bool>({true, true, false, true, false}));
    {
        // Right Alt with the chat window open: the Shell's "ready" asks for both again.
        Output output; Gesture gesture; GnomeControls controls(output, gesture);
        controls.setHotkey(true); controls.setChatOpen(true); drain();
        const auto chats = calls.chat.size(), hotkeys = calls.hotkey.size();
        action("ready");
        require(calls.chat.size() == chats + 1 && calls.chat.back());
        require(calls.hotkey.size() == hotkeys + 1 && calls.hotkey.back());
        controls.setChatOpen(false); drain();
        action("ready");
        require(calls.chat.size() == chats + 2 && !calls.chat.back());
        require(calls.hotkey.size() == hotkeys + 2 && calls.hotkey.back());
        // The Shell's reply reaches the controls before they end (it answers the app).
        drain();
    }
    {
        // The Shell refuses Right Alt as AltGr, saying so before its reply: the reply says why; then it
        // refuses with no word, which is "taken".
        calls.refuse = 1;
        Output output; Gesture gesture; GnomeControls controls(output, gesture);
        std::optional<nlohmann::json> replied;
        controls.setHotkey(true, [&](nlohmann::json value, bool success) { require(success); replied = value; }); drain();
        require(replied && *replied == nlohmann::json({{"hotkey", "rightAlt"}, {"held", false}, {"canRecord", true}, {"reason", "altGr"}}));
        calls.refuse = 2;
        action("ready"); drain();
        calls.refuse = 0;
    }
    drain();
    using JSON = nlohmann::json;
    {
        // A recorded key (ADR-DESK-069), held by its key code with the masks the core makes it the key and the key in
        // agent mode: its press and release drive the gesture as Right Alt's do, "ready" asks for it again, another
        // key or Right Alt lets it go first, and a key the Shell refuses is "taken".
        Output output; Gesture gesture; GnomeControls controls(output, gesture);
        std::optional<JSON> replied;
        const auto reply = [&](JSON value, bool success) { require(success); replied = value; };
        calls.log.clear();
        const auto hotkeys = calls.hotkey.size();
        controls.setHotkey(true, reply, gnome::RecordedKey{40, 1, 0}); drain();
        require(calls.log == std::vector<std::string>{"SetKey 40 [1] [5]"} && calls.hotkey.size() == hotkeys);
        require(replied && *replied == JSON({{"hotkey", "gnome:40:1:0"}, {"held", true}, {"canRecord", true}}));
        action("hotkeyDown"); action("hotkeyUp");
        action("hotkeyAgentDown"); action("hotkeyUp");
        action("ready"); drain();
        require(calls.log.size() == 2 && calls.log.back() == "SetKey 40 [1] [5]");
        // The same key again is asked for again, never let go.
        controls.setHotkey(true, {}, gnome::RecordedKey{40, 1, 0}); drain();
        require(calls.log.size() == 3 && calls.hotkey.size() == hotkeys);
        // A modifier key, also with its own modifier (Sticky Keys); the old key is let go first.
        controls.setHotkey(true, reply, gnome::RecordedKey{105, 0, 1}); drain();
        require(calls.hotkey.size() == hotkeys + 1 && !calls.hotkey.back() && calls.log.back() == "SetKey 105 [0,1] [4,5]");
        // Right Alt again.
        controls.setHotkey(true, reply, std::nullopt); drain();
        require(calls.hotkey.size() == hotkeys + 3 && !calls.hotkey[hotkeys + 1] && calls.hotkey.back());
        require(*replied == JSON({{"hotkey", "rightAlt"}, {"held", true}, {"canRecord", true}}));
        calls.keyRefused = true;
        controls.setHotkey(true, reply, gnome::RecordedKey{40, 4, 0}); drain();
        require(calls.log.back() == "SetKey 40 [4] []");
        require(*replied == JSON({{"hotkey", "gnome:40:4:0"}, {"held", false}, {"canRecord", true}, {"reason", "taken"}}));
        calls.keyRefused = false;
        // A capture's signals while none runs change nothing.
        controls.setHotkey(false); drain();
    }
    drain();
    {
        // F8 and F9 where the Shell holds them (the app's `shell`, ADR-DESK-069): by key code, as a recording of the key
        // alone would be, and answered by name. Another key lets the old one go first; a recorded chord on the same key
        // is held by this same holder, and a recorded key on F8's key code is another key, named by its binding.
        Output output; Gesture gesture; GnomeControls controls(output, gesture);
        std::optional<JSON> replied;
        const auto reply = [&](JSON value, bool success) { require(success); replied = value; };
        calls.log.clear();
        const auto hotkeys = calls.hotkey.size();
        controls.setHotkey(true, reply, gnome::builtInKey("F8"), "F8"); drain();
        require(calls.log == std::vector<std::string>{"SetKey 74 [0] [4]"} && calls.hotkey.size() == hotkeys);
        require(replied && *replied == JSON({{"hotkey", "F8"}, {"held", true}, {"canRecord", true}}));
        action("ready"); drain();
        require(calls.log.size() == 2 && calls.log.back() == "SetKey 74 [0] [4]");
        controls.setHotkey(true, reply, gnome::builtInKey("F9"), "F9"); drain();
        require(calls.hotkey.size() == hotkeys + 1 && !calls.hotkey.back() && calls.log.back() == "SetKey 75 [0] [4]");
        require(*replied == JSON({{"hotkey", "F9"}, {"held", true}, {"canRecord", true}}));
        controls.setHotkey(true, reply, gnome::RecordedKey{75, 4, 0}); drain();
        require(calls.hotkey.size() == hotkeys + 2 && calls.log.back().starts_with("SetKey 75 [4]"));
        require(*replied == JSON({{"hotkey", "gnome:75:4:0"}, {"held", true}, {"canRecord", true}}));
        controls.setHotkey(true, reply, gnome::builtInKey("F8"), "F8"); drain();
        controls.setHotkey(true, reply, gnome::RecordedKey{74, 0, 0}); drain();
        require(calls.hotkey.size() == hotkeys + 4 && calls.log.back() == "SetKey 74 [0] [4]");
        require(*replied == JSON({{"hotkey", "gnome:74:0:0"}, {"held", true}, {"canRecord", true}}));
        controls.setHotkey(false); drain();
    }
    drain();
    {
        // captureKey: the Shell captures while the app's window (the helper's parent) has the focus and streams each key;
        // the core decides; a key is tried in the Shell before the reply; the Shell gives the keyboard back.
        Output output; Gesture gesture; GnomeControls controls(output, gesture);
        std::vector<JSON> replies;
        const auto reply = [&](JSON value, bool success) { require(success); replies.push_back(value); };
        const auto key = [&](unsigned code, unsigned symbol, bool down, uint32_t unicode = 0, bool system = false) {
            require(g_dbus_connection_emit_signal(bus.get(), nullptr, "/ai/tabmail/Voice/Caret", "ai.tabmail.Voice.Caret", "CaptureKey",
                g_variant_new("(uubbbu)", code, symbol, down, false, system, unicode), &error.value));
            // The signal, then the helper's calls to the Shell (served here) and their replies.
            drain(); drain();
        };
        const auto ended = [&](const char* reason) {
            require(g_dbus_connection_emit_signal(bus.get(), nullptr, "/ai/tabmail/Voice/Caret", "ai.tabmail.Voice.Caret", "CaptureEnded",
                g_variant_new("(s)", reason), &error.value)); drain();
        };
        const std::string start = "Capture";
        const auto wait = [](gint64 microseconds) {
            const auto until = g_get_monotonic_time() + microseconds;
            while (g_get_monotonic_time() < until) { g_main_context_iteration(nullptr, false); g_usleep(1000); }
        };
        calls.log.clear();
        key(40, 'd', true, 'd'); ended("cancel");
        require(calls.log.empty() && replies.empty());
        controls.capture(10, reply); drain();
        require(calls.log == std::vector<std::string>{start} && replies.empty());
        key(37, 0xffe3, true); key(40, 'd', true, 0x04);
        require(calls.log == std::vector<std::string>({start, "EndCapture", "TryKey 40 [1,5]"}));
        require(replies.size() == 1 && replies[0] == JSON({{"ended", "key"}, {"hotkey", "gnome:40:1:0"}, {"keyCode", 40}, {"modifiers", 1},
            {"modifierKey", false}, {"held", true}, {"loses", JSON::array()}}));
        key(26, 'e', true, 'e'); ended("focusLost");
        require(replies.size() == 1 && calls.log.size() == 3);
        // The trial hold fails: not held, "taken".
        calls.tried = false;
        controls.capture(10, reply); drain(); key(40, 'd', true, 'd');
        require(replies.size() == 2 && replies[1] == JSON({{"ended", "key"}, {"hotkey", "gnome:40:0:0"}, {"keyCode", 40}, {"modifiers", 0},
            {"modifierKey", false}, {"held", false}, {"loses", JSON::array()}, {"reason", "taken"}, {"label", "d"}, {"types", "d"}}));
        calls.tried = true;
        // A built-in key is no trial: its own hold answers at configure.
        calls.log.clear();
        controls.capture(10, reply); drain(); key(74, 0xffc5, true);
        require(calls.log == std::vector<std::string>({start, "EndCapture"}) && replies.back().at("hotkey") == "F8" && replies.back().at("held") == true);
        // A modifier key is tried with its own side's masks (the key alone, and with Control and Shift for agent mode);
        // Right Alt alone is built in, with no trial.
        calls.log.clear();
        controls.capture(10, reply); drain(); key(105, 0xffe4, true); key(105, 0xffe4, false);
        require(calls.log == std::vector<std::string>({start, "EndCapture", "TryKey 105 [0,1,4,5]"}));
        require(replies.back() == JSON({{"ended", "key"}, {"hotkey", "gnome:105:0:1"}, {"keyCode", 105}, {"modifiers", 0},
            {"modifierKey", true}, {"held", true}, {"loses", JSON::array()}}));
        calls.log.clear();
        controls.capture(10, reply); drain(); key(108, 0xffea, true); key(108, 0xffea, false);
        require(calls.log == std::vector<std::string>({start, "EndCapture"}) && replies.back().at("hotkey") == "rightAlt" && replies.back().at("held") == true);
        // A refusal, and Escape, end it with no trial.
        calls.log.clear();
        controls.capture(10, reply); drain(); key(133, 0xffeb, true, 0, true);
        require(replies.back() == JSON({{"ended", "refused"}, {"refusal", "systemKey"}}));
        controls.capture(10, reply); drain(); key(9, 0xff1b, true);
        require(replies.back() == JSON({{"ended", "cancel"}}));
        require(calls.log == std::vector<std::string>({start, "EndCapture", start, "EndCapture"}));
        // The Shell ends it: a click is cancel, Voice's window losing the keyboard focusLost; the Shell gave it back already.
        calls.log.clear();
        controls.capture(10, reply); drain(); ended("cancel");
        require(replies.back() == JSON({{"ended", "cancel"}}));
        controls.capture(10, reply); drain(); ended("focusLost");
        require(replies.back() == JSON({{"ended", "focusLost"}}));
        require(calls.log == std::vector<std::string>({start, start}));
        // The Shell won't start one (Voice's window is not in front): focusLost.
        calls.starts = false;
        controls.capture(10, reply); drain();
        require(replies.back() == JSON({{"ended", "focusLost"}}));
        calls.starts = true;
        // captureCancel, and a newer captureKey, end it as cancel; the Shell gives the keyboard back.
        calls.log.clear();
        const auto before = replies.size();
        controls.capture(10, reply); drain();
        controls.cancelCapture(); drain();
        require(replies.size() == before + 1 && replies.back() == JSON({{"ended", "cancel"}}));
        controls.capture(10, reply); drain();
        controls.capture(10, reply); drain();
        require(replies.size() == before + 2 && replies.back() == JSON({{"ended", "cancel"}}));
        controls.cancelCapture(); drain();
        require(replies.size() == before + 3);
        require(calls.log == std::vector<std::string>({start, "EndCapture", start, "EndCapture", start, "EndCapture"}));
        controls.cancelCapture(); drain();
        require(replies.size() == before + 3 && calls.log.size() == 6);
        // Cancelled while the trial is out: the trial's late answer sends no second reply.
        calls.holdTrial = true;
        controls.capture(10, reply); drain(); key(40, 'd', true, 'd');
        require(calls.held && replies.size() == before + 3);
        controls.cancelCapture(); drain();
        require(replies.size() == before + 4 && replies.back() == JSON({{"ended", "cancel"}}));
        g_dbus_method_invocation_return_value(calls.held, g_variant_new("(b)", true)); calls.held = nullptr; calls.holdTrial = false; drain();
        require(replies.size() == before + 4);
        // The Shell too slow to answer: unavailable, and it is told to end the capture it may still start.
        calls.log.clear();
        calls.holdStart = true;
        controls.capture(10, reply); drain();
        while (replies.size() < before + 5) g_main_context_iteration(nullptr, true);
        drain();
        require(replies.back() == JSON({{"ended", "unavailable"}, {"reason", "needsGnomeIntegration"}}));
        require(calls.log == std::vector<std::string>({start, "EndCapture"}));
        g_dbus_method_invocation_return_value(calls.heldStart, g_variant_new("(b)", true)); calls.heldStart = nullptr; calls.holdStart = false; drain();
        require(replies.size() == before + 5);
        // An ended capture's deadline never ends a newer one.
        calls.log.clear();
        controls.capture(0.05, reply); drain();
        controls.cancelCapture(); drain();
        controls.capture(10, reply); drain();
        wait(150000); drain();
        require(replies.size() == before + 6 && calls.log == std::vector<std::string>({start, "EndCapture", start}));
        controls.cancelCapture(); drain();
        require(replies.size() == before + 7);
        // An ended capture's late answers never end a newer one: its start refused, or its trial's answer.
        calls.log.clear();
        calls.holdStart = true;
        controls.capture(10, reply); drain();
        require(calls.heldStart);
        calls.holdStart = false;
        controls.capture(10, reply); drain();
        require(replies.size() == before + 8 && replies.back() == JSON({{"ended", "cancel"}}));
        g_dbus_method_invocation_return_value(calls.heldStart, g_variant_new("(b)", false)); calls.heldStart = nullptr; drain();
        require(replies.size() == before + 8);
        calls.holdTrial = true;
        controls.capture(10, reply); drain(); key(40, 'd', true, 'd');
        require(calls.held && replies.size() == before + 9);
        calls.holdTrial = false;
        GDBusMethodInvocation* late = calls.held; calls.held = nullptr;
        controls.capture(10, reply); drain();
        require(replies.size() == before + 10 && replies.back() == JSON({{"ended", "cancel"}}));
        g_dbus_method_invocation_return_value(late, g_variant_new("(b)", true)); drain();
        require(replies.size() == before + 10);
        controls.cancelCapture(); drain();
        require(replies.size() == before + 11 && replies.back() == JSON({{"ended", "cancel"}}));
        require(calls.log == std::vector<std::string>({start, "EndCapture", start, "EndCapture", start, "EndCapture", "TryKey 40 [0,4]", "EndCapture", start, "EndCapture"}));
        // A trial the Shell doesn't answer in time: the key is not held (`taken`), said at once, not at the deadline.
        calls.log.clear();
        calls.holdTrial = true;
        controls.capture(10, reply); drain(); key(40, 'd', true, 'd');
        require(calls.held && replies.size() == before + 11);
        while (replies.size() < before + 12) g_main_context_iteration(nullptr, true);
        require(replies.back() == JSON({{"ended", "key"}, {"hotkey", "gnome:40:0:0"}, {"keyCode", 40}, {"modifiers", 0},
            {"modifierKey", false}, {"held", false}, {"loses", JSON::array()}, {"reason", "taken"}, {"label", "d"}, {"types", "d"}}));
        g_dbus_method_invocation_return_value(calls.held, g_variant_new("(b)", true)); calls.held = nullptr; calls.holdTrial = false; drain();
        wait(50000); drain();
        require(replies.size() == before + 12 && calls.log == std::vector<std::string>({start, "EndCapture", "TryKey 40 [0,4]"}));
        // The deadline ends it, and the Shell gives the keyboard back. A dictation under way is canceled first, and the
        // gesture starts afresh, with the chat still open and the same timing.
        calls.log.clear();
        gesture.tapMaxDuration = 0.3; gesture.doubleTapWindow = 0.45; gesture.chatOpen = true;
        controls.emit(*gesture.modifier(true, 20)); drain();
        require(gesture.active());
        controls.capture(0.05, reply); drain();
        require(!gesture.active() && gesture.tapMaxDuration == 0.3 && gesture.doubleTapWindow == 0.45 && gesture.chatOpen && !states.back());
        while (replies.size() < before + 13) g_main_context_iteration(nullptr, true);
        drain();
        require(replies.back() == JSON({{"ended", "deadline"}}) && calls.log == std::vector<std::string>({start, "EndCapture"}));
        // Its key's release, after, starts nothing.
        require(!gesture.modifier(false, 20.1));
    }
    drain();
    g_dbus_connection_unregister_object(bus.get(), registration);
    {
        // No extension answers: GNOME integration is needed.
        Output output; Gesture gesture; GnomeControls controls(output, gesture);
        std::optional<nlohmann::json> replied;
        controls.setHotkey(true, [&](nlohmann::json value, bool success) { require(success); replied = value; }); drain();
        require(replied && *replied == nlohmann::json({{"hotkey", "rightAlt"}, {"held", false}, {"canRecord", true}, {"reason", "needsGnomeIntegration"}}));
    }
    {
        // No extension (or one older than recording) answers Capture: GNOME integration is needed.
        Output output; Gesture gesture; GnomeControls controls(output, gesture);
        std::optional<nlohmann::json> replied;
        controls.capture(10, [&](nlohmann::json value, bool success) { require(success); replied = value; }); drain();
        require(replied && *replied == nlohmann::json({{"ended", "unavailable"}, {"reason", "needsGnomeIntegration"}}));
    }
    drain();
}
