// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

// The hook's key router (ADR-DESK-069) with Windows key codes: the shared capture and press cases, then what only
// Windows has (the Win key, AltGr, the focus gate, scan codes, a leaked Alt), the binding wire and captureKey's reply.
// Injected keys pass the hook, so no test in the VM can press a key for a recording; this is where it is tested.
#include "capture_reply.h"
#include "key_router.h"
#include <algorithm>
#include <cmath>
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
    escape{0x1b, 0x01, false}, fakeControl{0xa2, 0x21d, false}, f13{0x7c, 0x64, false}, letterF{0x46, 0x21, false};
const Physical& leftControl = slotKeys[0];
const Physical& rightControl = slotKeys[1];
const Physical& leftAlt = slotKeys[2];
const Physical& rightAlt = slotKeys[3];
const Physical& leftShift = slotKeys[4];
const Physical& rightShift = slotKeys[5];
const Physical& leftWin = slotKeys[6];

// The hook's side: the router, and the system's key state as the hook reads it (a key the router keeps never
// reaches the system).
struct Harness {
    KeyRouter router;
    double time = 0;
    double step = 1; // seconds between events
    uint32_t system = 0; // the sided modifiers the system holds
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
        event.heldSlots = system;
        time += step;
        event.now = time;
        const Routed routed = router.route(event);
        if (routed.action) actions.push_back(*routed.action);
        const int slot = voice::modifierSlot(key.key);
        if (slot >= 0 && !routed.owns) system = down ? system | 1u << slot : system & ~(1u << slot);
        return routed;
    }
    // A release the hook never sees (Win+L or Ctrl+Alt+Del: it happens on the secure desktop).
    void unseenRelease(const Physical& key) { system &= ~(1u << voice::modifierSlot(key.key)); }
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
        // AltGr alone can't be held (the hook passes it on for typing); Right Alt alone where it is no AltGr can.
        Harness harness;
        harness.router.startCapture();
        harness.feed(fakeControl, true);
        harness.feed(rightAlt, true);
        harness.feed(fakeControl, false);
        check(name(harness.feed(rightAlt, false).end) == std::string("altGr"), "AltGr alone is refused");
        harness.router.startCapture();
        harness.feed(rightAlt, true);
        const Routed routed = harness.feed(rightAlt, false);
        check(routed.end && routed.end->kind == Kind::modifierKey && sameKey(routed.end->key, rightAlt, 0), "Right Alt alone");
    }
    {
        // A modifier held when the recording began is not part of the key, though Windows repeats its key-down inside
        // it: Shift (which the hook passes on unmarked) and Left Control alike. Its release goes on to the system.
        for (const Physical* held : {&leftShift, &leftControl}) {
            Harness harness;
            harness.feed(*held, true);
            harness.router.startCapture();
            check(!harness.feed(*held, true, true).end.has_value(), "its repeat ends nothing");
            const Routed release = harness.feed(*held, false, true);
            check(!release.end && !release.owns && harness.system == 0, "its release ends nothing and reaches the system");
            const Routed routed = harness.feed(letterD, true);
            check(routed.end && routed.end->kind == Kind::key && sameKey(routed.end->key, letterD, 0), "the next key is plain D");
        }
    }
    {
        // A letter held when the recording began: its repeats end nothing, its release reaches the app, and the key
        // after it is the recording's.
        Harness harness;
        harness.feed(letterD, true);
        harness.router.startCapture();
        check(!harness.feed(letterD, true, true).end.has_value(), "D's repeat ends nothing");
        check(!harness.feed(letterD, false, true).owns, "D's release reaches the app");
        const Routed routed = harness.feed(letterE, true);
        check(routed.end && routed.end->kind == Kind::key && sameKey(routed.end->key, letterE, 0), "E is the key");
        harness.feed(letterE, false);
        check(!harness.feed(letterE, true).owns && harness.system == 0, "E after it goes to the app, with no Control held");
    }
    {
        // The key that ended a recording, still held: its repeats are kept and cancel no dictation started meanwhile.
        Harness harness;
        harness.router.bind(voice::vk::rightControl);
        harness.router.startCapture();
        check(harness.feed(letterD, true).end.has_value(), "D ends it");
        harness.feed(rightControl, true);
        check(harness.feed(letterD, true).owns, "D's repeat is kept");
        harness.feed(rightControl, false);
        check(harness.actions == std::vector<Action>{Action::start, Action::finish}, "the dictation goes on and finishes");
    }
    {
        // AltGr let go before the key, with Shift still held: Shift+E, no character typed with AltGr.
        Harness harness;
        harness.router.startCapture();
        harness.feed(fakeControl, true);
        harness.feed(rightAlt, true);
        harness.feed(leftShift, true);
        harness.feed(fakeControl, false);
        harness.feed(rightAlt, false);
        const Routed routed = harness.feed(letterE, true);
        check(routed.end && routed.end->kind == Kind::key && sameKey(routed.end->key, letterE, 4), "Shift+E after AltGr is let go");
    }
    {
        // Keys a recording kept and the hook passes on after it (a Shift, a key under AltGr) leave no mark: the next
        // recording reads them afresh, and the next press goes to the app.
        Harness harness;
        harness.router.startCapture();
        harness.feed(leftShift, true);
        check(harness.feed(letterD, true).end.has_value(), "Shift+D ends the first");
        harness.feed(letterD, false);
        harness.feed(leftShift, false);
        harness.router.startCapture();
        harness.feed(leftShift, true);
        const Routed again = harness.feed(letterF, true);
        check(again.end && again.end->kind == Kind::key && sameKey(again.end->key, letterF, 4), "Record again: Shift+F");
    }
    {
        Harness harness;
        harness.router.bind(voice::vk::rightAlt);
        harness.router.startCapture();
        harness.feed(leftControl, true);
        harness.feed(rightAlt, true);
        check(harness.feed(letterE, true).end.has_value(), "Control+Right Alt+E ends it");
        harness.feed(letterE, false);
        harness.feed(rightAlt, false);
        harness.feed(leftControl, false);
        check(!harness.feed(letterE, true).owns && harness.actions.empty(), "the next E goes to the app");
    }
    {
        // AltGr's Control injected (as some layouts send it) still marks AltGr.
        Harness harness;
        harness.router.startCapture();
        harness.feed(fakeControl, true, false, true);
        harness.feed(rightAlt, true);
        check(name(harness.feed(letterE, true).end) == std::string("altGr"), "AltGr+E with an injected Control is refused");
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
        // How a key ended a recording is kept for the loop, once: a cancel or a newer recording handled before the
        // loop's turn answers with the key, not as cancelled.
        Harness harness;
        harness.router.startCapture();
        check(harness.feed(letterD, true).end.has_value(), "D ends it");
        check(name(harness.router.endCapture(Kind::cancel)) == std::string("key"), "a cancel after the key keeps the key");
        check(!harness.router.takeEnd() && !harness.router.endCapture(Kind::cancel), "it is answered once");
        harness.router.startCapture();
        harness.feed(letterE, true);
        check(name(harness.router.takeEnd()) == std::string("key") && !harness.router.takeEnd(), "the loop takes it once");
        harness.router.isVoiceInFront = [] { return false; };
        harness.router.startCapture();
        harness.feed(space, true);
        check(name(harness.router.takeEnd()) == std::string("focusLost"), "focus lost is kept too");
        harness.router.isVoiceInFront = [] { return true; };
        harness.router.startCapture();
        check(name(harness.router.endCapture(Kind::deadline)) == std::string("deadline") && !harness.router.takeEnd(), "an outside end leaves nothing");
    }
    {
        // A modifier held as a recording starts and released during it is not stale after: here Left Control, which
        // would make the built-in Right Alt pass as AltGr.
        Harness harness;
        harness.router.bind(voice::vk::rightAlt);
        harness.feed(leftControl, true);
        harness.router.startCapture();
        harness.feed(leftControl, false);
        harness.router.endCapture(Kind::cancel);
        harness.feed(rightAlt, true);
        check(harness.actions == std::vector<Action>{Action::start}, "Right Alt holds after the recording");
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
        // A recorded key is the physical key: its scan code and extended flag.
        Harness harness;
        harness.router.bind(RecordedKey{0x0d, 0x1c, true, 0}); // keypad Enter
        check(!harness.feed({0x0d, 0x1c, false}, true).owns, "Enter is not keypad Enter");
        harness.feed({0x0d, 0x1c, false}, false);
        check(harness.feed({0x0d, 0x1c, true}, true).owns && harness.actions == std::vector<Action>{Action::start}, "keypad Enter is");
    }
    {
        // After a layout switch (US to German) the key recorded as Y sends Z: it is still the key; Y elsewhere is not.
        Harness harness;
        harness.router.bind(RecordedKey{0x59, 0x15, false, 0});
        check(!harness.feed({0x59, 0x2c, false}, true).owns, "Y in another place is not the key");
        harness.feed({0x59, 0x2c, false}, false);
        check(harness.feed({0x5a, 0x15, false}, true).owns && harness.actions == std::vector<Action>{Action::start}, "the same key as Z is");
    }
    {
        // A key Windows gives no scan code is matched by its virtual key.
        Harness harness;
        harness.router.bind(RecordedKey{0xb3, 0, false, 0});
        check(!harness.feed({0xb2, 0, false}, true).owns, "another key with no scan code is not the key");
        check(!harness.feed({0xb3, 0x22, true}, true).owns, "its virtual key with a scan code is not the key");
        harness.feed({0xb3, 0x22, true}, false);
        check(harness.feed({0xb3, 0, false}, true).owns && harness.actions == std::vector<Action>{Action::start}, "its own virtual key is");
    }
    {
        // A recorded Alt+key's press masks the Alt (whose release alone would open the app's menu bar), once a hold;
        // Control+Alt opens no menu bar.
        Harness harness;
        harness.router.bind(RecordedKey{letterD.key, letterD.scan, false, 2});
        harness.feed(leftAlt, true);
        check(harness.feed(letterD, true).maskAlt, "Alt+D asks for the mask");
        harness.router.altMaskSent();
        harness.feed(letterD, false);
        check(!harness.feed(letterD, true).maskAlt, "not again in the same Alt hold");
        harness.feed(letterD, false);
        harness.feed(leftAlt, false);
        harness.feed(leftAlt, true);
        check(harness.feed(letterD, true).maskAlt, "the next Alt hold asks again");
        Harness control;
        control.router.bind(RecordedKey{letterD.key, letterD.scan, false, 3});
        control.feed(leftControl, true);
        control.feed(leftAlt, true);
        const Routed routed = control.feed(letterD, true);
        check(routed.owns && !routed.maskAlt, "Control+Alt+D needs none");
        // Right-side modifiers count as the left ones: Right Alt (on a layout with no AltGr) asks for the mask, and
        // Right Control with Left Alt asks for none.
        Harness right;
        right.router.bind(RecordedKey{letterD.key, letterD.scan, false, 2});
        right.feed(rightAlt, true);
        const Routed withRightAlt = right.feed(letterD, true);
        check(withRightAlt.owns && withRightAlt.maskAlt, "Right Alt+D asks for the mask");
        Harness rightControl3;
        rightControl3.router.bind(RecordedKey{letterD.key, letterD.scan, false, 3});
        rightControl3.feed(rightControl, true);
        rightControl3.feed(leftAlt, true);
        const Routed withRightControl = rightControl3.feed(letterD, true);
        check(withRightControl.owns && !withRightControl.maskAlt, "Right Control+Left Alt+D needs none");
        Harness plain;
        plain.router.bind(RecordedKey{letterD.key, letterD.scan, false, 0});
        const Routed alone = plain.feed(letterD, true);
        check(alone.owns && !alone.maskAlt, "D alone needs none");
        Harness shifted;
        shifted.router.bind(RecordedKey{letterD.key, letterD.scan, false, 4});
        shifted.feed(leftShift, true);
        const Routed withShift = shifted.feed(letterD, true);
        check(withShift.owns && !withShift.maskAlt, "Shift+D needs none");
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
        // A recorded Control+Alt+E is not AltGr+E, which types a character (plain or with AltGr's Control injected),
        // though the system then holds a Control and an Alt too; Left Control+Left Alt+E is the key.
        Harness harness;
        harness.router.bind(RecordedKey{letterE.key, letterE.scan, false, 3});
        for (const bool injected : {false, true}) {
            harness.feed(fakeControl, true, false, injected);
            harness.feed(rightAlt, true);
            check(!harness.feed(letterE, true).owns && harness.actions.empty(), "AltGr+E is typed");
            harness.feed(letterE, false);
            harness.feed(rightAlt, false);
            harness.feed(fakeControl, false, false, injected);
        }
        harness.feed(leftControl, true);
        harness.feed(leftAlt, true);
        check(harness.feed(letterE, true).owns && harness.actions == std::vector<Action>{Action::start}, "Left Control+Left Alt+E is");
    }
    {
        // A recorded key held with right-side modifiers: Right Control is Control, Right Shift is agent mode.
        Harness control;
        control.router.bind(RecordedKey{letterD.key, letterD.scan, false, 1});
        control.feed(rightControl, true);
        check(control.feed(letterD, true).owns && control.actions == std::vector<Action>{Action::start}, "Right Control+D");
        Harness shift;
        shift.router.bind(RecordedKey{letterD.key, letterD.scan, false, 0});
        shift.feed(rightShift, true);
        check(shift.feed(letterD, true).owns && shift.actions == std::vector<Action>{Action::startAgent}, "Right Shift+D is agent mode");
    }
    {
        // A recorded key whose key-down reached the system (a hook answering late): its release goes on, or the key
        // would stay down, and the dictation still finishes.
        Harness harness;
        harness.router.bind(RecordedKey{letterD.key, letterD.scan, false, 0});
        harness.feed(letterD, true);
        const Routed release = harness.feed(letterD, false, true);
        check(!release.owns && harness.actions == std::vector<Action>{Action::start, Action::finish}, "the leaked release goes on");
    }
    {
        // After a modifier release the hook never saw, the recorded key works: the held modifiers are the system's.
        Harness harness;
        harness.router.bind(RecordedKey{f13.key, f13.scan, f13.extended, 0});
        harness.feed(leftWin, true);
        harness.unseenRelease(leftWin);
        check(harness.feed(f13, true).owns && harness.actions == std::vector<Action>{Action::start}, "F13 after Win+L");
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

// `configure`: what it takes, and that only a change starts the key over.
void configure() {
    Harness harness;
    check(harness.router.configure("windows:68:32:0:4", 0.2, 0.3).accepted, "a recorded binding");
    harness.feed(leftShift, true);
    check(harness.feed(letterD, true).owns && harness.actions == std::vector<Action>{Action::start}, "it holds Shift+D (its Shift is the key's)");
    const auto same = harness.router.configure("windows:68:32:0:4", 0.2, 0.3);
    check(same.accepted && !same.cancel, "the same binding again cancels nothing");
    check(harness.feed(letterD, true).owns && harness.actions.size() == 1, "and the hold goes on");
    const auto changed = harness.router.configure("windows:68:32:0:4", 0.25, 0.3);
    check(changed.accepted && changed.cancel == Action::cancel, "a change cancels the dictation");
    for (const char* refused : {"function", "windows:32:57:0:0", "", "rightOption"}) {
        check(!harness.router.configure(refused, 0.2, 0.3).accepted, std::string("refused: ") + refused);
    }
    check(!harness.router.configure("rightControl", -1, 0.3).accepted && !harness.router.configure("rightControl", 0.2, NAN).accepted, "bad durations");
    check(harness.router.configure("rightAlt", 0.2, 0.3).accepted, "a built-in key");
    harness.feed(letterD, false);
    harness.feed(leftShift, false);
    check(!harness.feed(letterD, true).owns, "D is typing again");
    harness.feed(rightAlt, true);
    check(harness.actions.back() == Action::start, "Right Alt is the key");
}

// The built-in keys through the router, as the hook held them before recording existed.
void builtInKeys() {
    {
        Harness harness;
        harness.router.bind(voice::vk::rightControl);
        harness.feed(leftShift, true);
        check(harness.feed(rightControl, true).owns && harness.actions == std::vector<Action>{Action::startAgent}, "Shift with Right Control is agent mode");
    }
    {
        Harness harness;
        harness.router.bind(voice::vk::rightControl);
        harness.feed(rightControl, true);
        check(harness.feed(space, true).owns && harness.feed(space, false).owns, "Space in a hold is kept");
        check(harness.feed(space, true).owns && !harness.feed(space, false, true).owns, "a leaked key-up goes to the system");
        check(harness.actions == std::vector<Action>{Action::start, Action::toggleMode, Action::toggleMode}, "Space toggles the mode");
        check(!harness.feed(letterD, true).owns && harness.actions.back() == Action::cancel, "another key cancels and goes on");
    }
    {
        Harness harness;
        harness.router.bind(voice::vk::rightAlt);
        check(!harness.feed(fakeControl, true).owns && !harness.feed(rightAlt, true).owns && harness.actions.empty(), "AltGr passes the built-in Right Alt");
    }
    {
        Harness harness;
        harness.step = 0.05;
        harness.router.bind(voice::vk::rightControl);
        for (const bool down : {true, false, true, false}) check(harness.feed(rightControl, down).owns, "the key is kept");
        check(harness.actions == std::vector<Action>{Action::start, Action::finish, Action::startHandsFree, Action::listenHandsFree}, "a double tap listens hands-free");
        check(harness.feed(escape, true).owns && harness.actions.back() == Action::cancel, "Escape ends hands-free, kept");
        check(harness.feed(escape, false).owns, "and its release");
        harness.router.gesture.chatOpen = true;
        check(harness.feed(escape, true).owns && harness.actions.back() == Action::closeChat, "Escape closes the chat, kept");
    }
}

void wire() {
    const RecordedKey keypadEnter{0x0d, 0x1c, true, 5};
    check(keypadEnter.wire() == "windows:13:28:1:5", "the wire");
    const auto parsed = RecordedKey::parse(keypadEnter.wire());
    check(parsed && sameKey(*parsed, {0x0d, 0x1c, true}, 5), "the wire parses back");
    check(RecordedKey::parse("windows:162:29:0:0").has_value(), "Left Control alone");
    for (const char* refused : {"windows:13:28:1", "windows:13:28:1:5:0", "macos:2:0", "windows:013:28:1:5", "windows:13:28:2:0",
                                "windows:13:28:1:16", "windows:13:28:1:8", "windows:0:28:0:0", "windows:255:28:0:0", "windows:13:65536:0:0",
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
        configure();
        builtInKeys();
        wire();
        replies();
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
    std::cout << "key capture: all passed\n";
    return 0;
}
