// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

// The hook's key router (ADR-DESK-069) with Windows key codes: the shared capture and press cases, then what only
// Windows has (the Win key, AltGr, the focus gate, scan codes, a leaked Alt), the binding wire and captureKey's reply.
// Injected keys pass the hook, so no test in the VM can press a key for a recording; this is where it is tested.
#include "capture_reply.h"
#include "key_router.h"
#include <algorithm>
#include <fstream>
#include <iostream>
#include <nlohmann/json.hpp>
#include <stdexcept>
#include <string>
#include <vector>

using voice::Action;
using voice::CaptureEnd;
using voice::CaptureRefusal;
using voice::KeyRouter;
using voice::RecordedKey;
using voice::Routed;
using Kind = CaptureEnd::Kind;
using JSON = nlohmann::json;

namespace {
void check(bool value, const std::string& message) { if (!value) throw std::runtime_error(message); }

struct Physical { unsigned key, scan; bool extended; };
// Each modifier slot's key, as a US keyboard sends it (the Win keys have slots 6 and 7).
const Physical slotKeys[8] = {{0xa2, 0x1d, false}, {0xa3, 0x1d, true}, {0xa4, 0x38, false}, {0xa5, 0x38, true},
                              {0xa0, 0x2a, false}, {0xa1, 0x36, false}, {0x5b, 0x5b, true}, {0x5c, 0x5c, true}};
constexpr Physical letterD{0x44, 0x20, false}, letterE{0x45, 0x12, false}, space{0x20, 0x39, false},
    escape{0x1b, 0x01, false}, fakeControl{0xa2, 0x21d, false};
const Physical& leftControl = slotKeys[0];
const Physical& rightControl = slotKeys[1];
const Physical& leftAlt = slotKeys[2];
const Physical& rightAlt = slotKeys[3];
const Physical& leftShift = slotKeys[4];
const Physical& rightShift = slotKeys[5];
const Physical& leftWin = slotKeys[6];

struct Harness {
    KeyRouter router;
    double time = 0;
    std::vector<Action> actions;
    Harness() { router.restart(0.2, 0.3); }
    Routed feed(const Physical& key, bool down, bool systemHolds = false, bool injected = false) {
        voice::KeyEvent event;
        event.key = key.key;
        event.scan = key.scan;
        event.extended = key.extended;
        event.injected = injected;
        event.down = down;
        event.systemHolds = systemHolds;
        time += 1;
        event.now = time;
        const Routed routed = router.route(event);
        if (routed.action) actions.push_back(*routed.action);
        return routed;
    }
};

const char* name(const std::optional<CaptureEnd>& end) {
    if (!end) return nullptr;
    switch (end->kind) {
    case Kind::key: return "key";
    case Kind::modifierKey: return "loneModifier";
    case Kind::refused: return voice::refusalName(end->refusal);
    case Kind::cancel: return "cancel";
    case Kind::deadline: return "deadline";
    case Kind::focusLost: return "focusLost";
    }
    return "?";
}
bool sameKey(const RecordedKey& key, const Physical& physical, uint32_t modifiers) {
    return key.key == physical.key && key.scan == physical.scan && key.extended == physical.extended &&
           key.modifiers == modifiers;
}
const Physical& keyNamed(const std::string& value) { return value == "space" ? space : value == "escape" ? escape : letterD; }

// The shared capture cases: each slot as its sided key, every other key as D, Space or Escape. A Win key is refused
// at its press here (Windows keeps it), so a case pressing one ends there.
void sharedCaptureCases(const JSON& cases) {
    check(cases.size() >= 20, "capture case census");
    for (const auto& test : cases) {
        const std::string label = test.at("name").get<std::string>();
        Harness harness;
        harness.router.bind(voice::vk::rightControl);
        // A repeat first is of a key that went down before the recording. Keys in a case are only pressed.
        std::vector<unsigned> down;
        for (const auto& step : test.at("steps")) {
            if (step.at("event") != "key") continue;
            const Physical& key = keyNamed(step.at("key"));
            if (step.value("repeat", false)) {
                check(!harness.feed(key, true).owns, label + ": a key down before the recording goes to the app");
                down.push_back(key.key);
            }
            break;
        }
        check(!harness.router.startCapture(), label + ": nothing to cancel");
        size_t index = 0;
        bool ended = false; // later events go on as any key does
        for (const auto& step : test.at("steps")) {
            const std::string at = label + " step " + std::to_string(index++);
            Routed routed;
            const Physical* key;
            if (step.at("event") == "modifier") {
                const auto slot = step.at("slot").get<uint32_t>();
                key = &slotKeys[slot];
                routed = harness.feed(*key, step.at("down").get<bool>());
                if (slot >= 6) {
                    check(step.at("down") == true && routed.owns, at + ": a Win key's press is kept");
                    check(name(routed.end) == std::string("systemKey"), at + ": a Win key is refused");
                    break;
                }
                if (routed.end && routed.end->kind == Kind::modifierKey) check(sameKey(routed.end->key, *key, 0), at + ": its key");
            } else {
                // A key still down only repeats: a fresh press of another key is E.
                key = &keyNamed(step.at("key"));
                const bool repeat = step.value("repeat", false);
                if (!repeat && std::find(down.begin(), down.end(), key->key) != down.end()) key = &letterE;
                check(repeat == (std::find(down.begin(), down.end(), key->key) != down.end()), at + ": the case's repeat");
                down.push_back(key->key);
                routed = harness.feed(*key, true);
                check(ended || routed.owns, at + ": a key-down in a recording is kept");
                if (routed.end && routed.end->kind == Kind::key) check(sameKey(routed.end->key, *key, step.at("mask")), at + ": its key and mask");
            }
            const JSON actual = routed.end ? JSON(name(routed.end)) : JSON(nullptr);
            check(actual == step.at("outcome"), at + ": outcome " + actual.dump());
            ended = ended || routed.end;
            check(harness.router.capturing() == !ended, at + ": a recording ends once");
            check(harness.actions.empty(), at + ": a recording starts no dictation");
        }
    }
}

// The shared press cases, through the router holding D with the case's modifiers; each held mask as left-side keys.
void sharedPressCases(const JSON& cases) {
    check(cases.size() >= 9, "press case census");
    for (const auto& test : cases) {
        const std::string label = test.at("name").get<std::string>();
        Harness harness;
        const auto steps = test.at("steps");
        // A repeat first: D went down before the key was bound.
        if (steps.at(0).at("down") == true && steps.at(0).value("repeat", false)) harness.feed(letterD, true);
        harness.router.bind(RecordedKey{letterD.key, letterD.scan, letterD.extended, test.at("modifiers").get<uint32_t>()});
        uint32_t held = 0;
        std::vector<Action> expected;
        size_t index = 0;
        for (const auto& step : steps) {
            const std::string at = label + " step " + std::to_string(index++);
            const auto want = step.at("held").get<uint32_t>();
            // Releases first: a key pressed during a hold cancels it.
            for (const bool down : {false, true}) {
                for (uint32_t bit = 0; bit < 4; ++bit) {
                    const bool now = ((want >> bit) & 1) != 0, before = ((held >> bit) & 1) != 0;
                    if (now != before && now == down) check(!harness.feed(slotKeys[2 * bit], down).owns, at + ": a modifier goes to the app");
                }
            }
            held = want;
            const auto event = step.at("event").get<std::string>();
            const Routed routed = harness.feed(letterD, step.at("down").get<bool>());
            check(routed.owns == (event != "typing"), at + ": kept only when it is the dictation key's");
            if (event == "press") expected.push_back(Action::start);
            if (event == "pressAgent") expected.push_back(Action::startAgent);
            if (event == "release") expected.push_back(Action::finish);
        }
        check(harness.actions == expected, label + ": its dictation");
    }
}

void windowsOnlyCaptures() {
    {
        Harness harness;
        harness.router.isVoiceInFront = [] { return false; };
        harness.router.startCapture();
        const Routed routed = harness.feed(letterD, true);
        check(name(routed.end) == std::string("focusLost") && !routed.owns, "a key aimed at another app ends it and goes there");
        check(!harness.router.capturing(), "focus lost ends the recording");
    }
    {
        Harness harness;
        harness.router.startCapture();
        check(harness.feed(leftWin, true).owns && !harness.router.capturing(), "the Win key is refused at its press");
        check(harness.feed(leftWin, false).owns, "and its release is kept too");
    }
    {
        // AltGr+E types a character: refused. AltGr's Control is never a held Control.
        Harness harness;
        harness.router.startCapture();
        check(harness.feed(fakeControl, true).owns && !harness.feed(rightAlt, true).end, "AltGr goes on");
        const Routed routed = harness.feed(letterE, true);
        check(name(routed.end) == std::string("altGr") && routed.owns, "a key typed with AltGr is refused");
    }
    {
        // AltGr alone is the Right Alt key alone.
        Harness harness;
        harness.router.startCapture();
        harness.feed(fakeControl, true);
        harness.feed(rightAlt, true);
        harness.feed(fakeControl, false);
        const Routed routed = harness.feed(rightAlt, false);
        check(routed.end && routed.end->kind == Kind::modifierKey && sameKey(routed.end->key, rightAlt, 0), "AltGr alone is Right Alt");
    }
    {
        // Left Control and Right Alt pressed by hand are Control+Alt, not AltGr.
        Harness harness;
        harness.router.startCapture();
        harness.feed(leftControl, true);
        harness.feed(rightAlt, true);
        const Routed routed = harness.feed(letterE, true);
        check(routed.end && routed.end->kind == Kind::key && sameKey(routed.end->key, letterE, 3), "Control+Alt+E is a key");
    }
    {
        // A key-up whose key-down went to the app goes there; an injected key passes a recording.
        Harness harness;
        check(!harness.feed(letterD, true).owns, "typing goes to the app");
        harness.router.startCapture();
        check(!harness.feed(letterD, false).owns && harness.router.capturing(), "its key-up goes there too");
        check(!harness.feed(letterE, true, false, true).owns && harness.router.capturing(), "an injected key passes");
    }
    {
        // The repeat rule: the key a recording ended on keeps its repeats and release, which start nothing.
        Harness harness;
        harness.router.bind(voice::vk::rightControl);
        harness.router.startCapture();
        check(harness.feed(letterD, true).end.has_value(), "the recording ends on D");
        check(harness.feed(letterD, true).owns && harness.feed(letterD, false).owns, "its repeats and release are kept");
        check(harness.actions.empty(), "and start nothing");
        harness.feed(rightControl, true);
        harness.feed(rightControl, false);
        check(harness.actions == std::vector<Action>{Action::start, Action::finish}, "the dictation key holds again");
    }
    {
        // A recording during a dictation cancels it; one ended from outside answers once.
        Harness harness;
        harness.router.bind(voice::vk::rightControl);
        harness.feed(rightControl, true);
        check(harness.router.startCapture() == Action::cancel, "a recording cancels a dictation");
        const auto end = harness.router.endCapture(Kind::deadline);
        check(name(end) == std::string("deadline") && !harness.router.endCapture(Kind::cancel), "it ends once");
    }
}

void recordedKeys() {
    {
        // A recorded key matches on its scan code and extended flag too.
        Harness harness;
        harness.router.bind(RecordedKey{0x0d, 0x1c, true, 0}); // keypad Enter
        check(!harness.feed({0x0d, 0x1c, false}, true).owns, "Enter is not keypad Enter");
        harness.feed({0x0d, 0x1c, false}, false);
        check(harness.feed({0x0d, 0x1c, true}, true).owns && harness.actions == std::vector<Action>{Action::start}, "keypad Enter is");
    }
    {
        // A recorded modifier key is held by its own side; a recorded Shift is the key, not agent mode.
        Harness harness;
        harness.router.bind(RecordedKey{leftShift.key, leftShift.scan, false, 0});
        check(!harness.feed(rightShift, true).owns && !harness.feed(rightShift, false).owns, "the other Shift goes to the app");
        check(harness.feed(leftShift, true).owns && harness.feed(leftShift, false).owns, "Left Shift is the key");
        check(harness.actions == std::vector<Action>{Action::start, Action::finish}, "a plain dictation, not agent mode");
    }
    {
        // A recorded Left Alt released after a leaked key-down: the menu mask is asked for, once it is sent.
        Harness harness;
        harness.router.bind(RecordedKey{leftAlt.key, leftAlt.scan, false, 0});
        check(harness.feed(leftAlt, true, true).maskAlt, "a leaked Left Alt asks for the mask");
        check(harness.feed(leftAlt, true, true).maskAlt, "until it is sent");
        harness.router.altMaskSent();
        check(!harness.feed(leftAlt, true, true).maskAlt, "once sent, not again");
        check(!harness.feed(leftAlt, false, true).owns, "the leaked key's release goes to the system");
        check(harness.feed(leftAlt, true, true).maskAlt, "the next hold asks again");
    }
    {
        // AltGr's Control is not a recorded Left Control.
        Harness harness;
        harness.router.bind(RecordedKey{leftControl.key, leftControl.scan, false, 0});
        harness.feed(fakeControl, true);
        harness.feed(fakeControl, false);
        check(harness.actions.empty(), "AltGr starts nothing");
        harness.feed(leftControl, true);
        check(harness.actions == std::vector<Action>{Action::start}, "Left Control does");
    }
    {
        // Right Alt, the built-in key, still masks a leaked press; Right Control holds as before.
        Harness harness;
        harness.router.bind(voice::vk::rightAlt);
        check(harness.feed(rightAlt, true, true).maskAlt, "a leaked Right Alt asks for the mask");
        harness.router.bind(voice::vk::rightControl);
        check(!harness.feed(rightControl, true, true).maskAlt, "Control needs none");
    }
}

void wire() {
    const RecordedKey keypadEnter{0x0d, 0x1c, true, 5};
    check(keypadEnter.wire() == "windows:13:28:1:5", "the wire");
    const auto parsed = RecordedKey::parse(keypadEnter.wire());
    check(parsed && sameKey(*parsed, {0x0d, 0x1c, true}, 5), "the wire parses back");
    check(RecordedKey::parse("windows:162:29:0:0").has_value(), "Left Control alone");
    for (const char* refused : {"windows:13:28:1", "windows:13:28:1:5:0", "macos:2:0", "windows:013:28:1:5", "windows:13:28:2:0",
                                "windows:13:28:1:16", "windows:0:28:0:0", "windows:255:28:0:0", "windows:13:65536:0:0",
                                "windows:13:280000:0:0", "windows:13::0:0", "windows:-1:28:0:0", "windows:13:28:1:5 ",
                                "windows:32:57:0:0", "windows:27:1:0:0", "windows:91:91:1:0", "windows:16:42:0:0",
                                "windows:17:29:0:0", "windows:18:56:0:0", "windows:162:541:0:0", "windows:160:42:0:1",
                                "windows:163:29:1:0", "windows:165:56:1:0", "rightControl"}) {
        check(!RecordedKey::parse(refused), std::string("refused: ") + refused);
    }
}

void replies() {
    const voice::TypedText typed = [](const RecordedKey& key, uint32_t modifiers) -> std::optional<std::string> {
        if (key.key != letterD.key) return std::nullopt;
        return modifiers == 0 ? "d" : modifiers == 4 ? "D" : std::optional<std::string>();
    };
    CaptureEnd end;
    end.kind = Kind::key;
    end.key = RecordedKey{letterD.key, letterD.scan, false, 4};
    check(voice::captureReply(end, typed) == JSON{{"ended", "key"}, {"hotkey", "windows:68:32:0:4"}, {"keyCode", 68}, {"modifiers", 4},
                                                  {"modifierKey", false}, {"held", true}, {"loses", {"shiftAgent"}},
                                                  {"label", "d"}, {"types", "D"}},
          "Shift+D");
    end.key.modifiers = 1;
    check(voice::captureReply(end, typed) == JSON{{"ended", "key"}, {"hotkey", "windows:68:32:0:1"}, {"keyCode", 68}, {"modifiers", 1},
                                                  {"modifierKey", false}, {"held", true}, {"loses", JSON::array()}, {"label", "d"}},
          "Control+D types nothing");
    end.kind = Kind::modifierKey;
    end.key = RecordedKey{rightControl.key, rightControl.scan, true, 0};
    check(voice::captureReply(end, typed).at("hotkey") == "rightControl", "Right Control alone is the built-in key");
    end.key = RecordedKey{rightAlt.key, rightAlt.scan, true, 0};
    check(voice::captureReply(end, typed).at("hotkey") == "rightAlt", "Right Alt alone is the built-in key");
    end.key = RecordedKey{rightShift.key, rightShift.scan, false, 0};
    check(voice::captureReply(end, [](const RecordedKey&, uint32_t) -> std::optional<std::string> { return "x"; }) ==
              JSON{{"ended", "key"}, {"hotkey", "windows:161:54:0:0"}, {"keyCode", 161}, {"modifiers", 0}, {"modifierKey", true},
                   {"held", true}, {"loses", {"shiftAgent"}}},
          "a Shift key loses agent mode and has no label");
    for (const auto refusal : {CaptureRefusal::gestureKey, CaptureRefusal::modifiersOnly, CaptureRefusal::systemKey, CaptureRefusal::altGr}) {
        end.kind = Kind::refused;
        end.refusal = refusal;
        check(voice::captureReply(end, typed) == JSON{{"ended", "refused"}, {"refusal", voice::refusalName(refusal)}}, "a refusal");
    }
    for (const auto kind : {Kind::cancel, Kind::deadline, Kind::focusLost}) {
        end.kind = kind;
        check(voice::captureReply(end, typed) == JSON{{"ended", name(end)}}, "an end with no key");
    }
    check(voice::captureUnavailable() == JSON{{"ended", "unavailable"}, {"reason", "hookFailed"}}, "no hook");
}
}

int main(int argc, char** argv) {
    try {
        check(argc == 2, "shared capture cases path required");
        std::ifstream input(argv[1]);
        const auto cases = JSON::parse(input);
        sharedCaptureCases(cases.at("capture"));
        sharedPressCases(cases.at("press"));
        windowsOnlyCaptures();
        recordedKeys();
        wire();
        replies();
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
    std::cout << "key capture: all passed\n";
    return 0;
}
