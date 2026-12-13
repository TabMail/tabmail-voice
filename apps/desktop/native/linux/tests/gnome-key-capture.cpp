// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.
// A recording of the dictation key on GNOME (ADR-DESK-069), as the Shell extension streams it: the shared capture,
// match and loss cases with X key codes and keysyms, then what only GNOME has (the overlay key, AltGr, the lock keys,
// Voice's own paste, keysyms that change with Shift), the binding wire, the masks the Shell holds and captureKey's reply.
#include "../src/gnome_key_capture.h"
#include <algorithm>
#include <fstream>
#include <iostream>
#include <iterator>
#include <stdexcept>

using namespace voice::gnome;
using Kind = CaptureEnd::Kind;
using JSON = nlohmann::json;

namespace {
void check(bool value, const std::string& message) { if (!value) throw std::runtime_error(message); }

struct Physical { unsigned code, symbol; };
// Each modifier slot's key on a US keyboard (X key codes, evdev + 8).
const Physical slotKeys[8] = {{37, keysym::controlL}, {105, keysym::controlR}, {64, keysym::altL}, {108, keysym::altR},
                              {50, keysym::shiftL}, {62, keysym::shiftR}, {133, keysym::superL}, {134, keysym::superR}};
constexpr Physical letterD{40, 'd'}, letterE{26, 'e'}, letterV{55, 'v'}, upperV{55, 'V'}, upperD{40, 'D'}, space{65, keysym::space},
    escape{9, keysym::escape}, f8{74, keysym::f8}, f9{75, keysym::f9}, capsLock{66, keysym::capsLock}, numLock{77, keysym::numLock},
    shiftLock{66, keysym::shiftLock}, level3{108, keysym::level3Shift}, level5{92, keysym::level5Shift}, modeSwitch{108, keysym::modeSwitch},
    metaL{64, keysym::metaL};
const Physical& leftControl = slotKeys[0];
const Physical& rightControl = slotKeys[1];
const Physical& leftAlt = slotKeys[2];
const Physical& rightAlt = slotKeys[3];
const Physical& leftShift = slotKeys[4];
const Physical& rightShift = slotKeys[5];
const Physical& leftSuper = slotKeys[6];
const Physical& rightSuper = slotKeys[7];

std::optional<CaptureEnd> feed(KeyCapture& capture, const Physical& key, bool down, bool repeat = false, uint32_t unicode = 0, bool system = false) {
    return capture.feed({key.code, key.symbol, down, repeat, system, unicode});
}
const char* name(const std::optional<CaptureEnd>& end) {
    if (!end) return nullptr;
    switch (end->kind) {
    case Kind::key: return "key";
    case Kind::modifierKey: return "loneModifier";
    case Kind::refused: return refusalName(end->refusal);
    case Kind::cancel: return "cancel";
    case Kind::deadline: return "deadline";
    case Kind::focusLost: return "focusLost";
    }
    return "?";
}
std::string named(const std::optional<CaptureEnd>& end) { return end ? name(end) : "nothing"; }
const Physical& keyNamed(const std::string& value) { return value == "space" ? space : value == "escape" ? escape : letterD; }

// The shared capture cases: each slot as its sided key, every other key as D, Space or Escape. No key here is the
// overlay key (the Shell flags that one; its case is below).
void sharedCaptureCases(const JSON& cases) {
    check(cases.size() >= 20, "capture case census");
    for (const auto& test : cases) {
        const std::string label = test.at("name").get<std::string>();
        KeyCapture capture;
        std::vector<unsigned> down;
        size_t index = 0;
        bool ended = false;
        for (const auto& step : test.at("steps")) {
            const std::string at = label + " step " + std::to_string(index++);
            std::optional<CaptureEnd> end;
            if (step.at("event") == "modifier") {
                const auto slot = step.at("slot").get<uint32_t>();
                const Physical& key = slotKeys[slot];
                end = feed(capture, key, step.at("down").get<bool>(), step.value("repeat", false));
                if (end && end->kind == Kind::modifierKey) {
                    check(end->key.code == key.code && end->key.modifiers == 0 && end->key.own == 1u << (slot / 2) && end->symbol == key.symbol, at + ": its key");
                }
            } else {
                // A key still down only repeats: a fresh press of another key is E.
                const Physical* key = &keyNamed(step.at("key"));
                const bool repeat = step.value("repeat", false);
                if (!repeat && std::find(down.begin(), down.end(), key->code) != down.end()) key = &letterE;
                down.push_back(key->code);
                end = feed(capture, *key, true, repeat);
                if (end && end->kind == Kind::key) {
                    check(end->key.code == key->code && end->key.modifiers == step.at("mask").get<uint32_t>() && end->key.own == 0, at + ": its key and mask");
                }
            }
            const JSON actual = end ? JSON(name(end)) : JSON(nullptr);
            // (No shared case ends on Left Control alone, which GNOME refuses: gnomeRefusals.)
            check(actual == step.at("outcome"), at + ": outcome " + actual.dump());
            ended = ended || end;
            check(capture.ended() == ended, at + ": a recording ends once");
        }
    }
}

// The shared match cases, as the masks the Shell holds a recorded key with: exactly the held masks the core makes the
// key are dictation's, and those it makes the key in agent mode are agent's.
void sharedMatchCases(const JSON& cases) {
    check(cases.size() >= 10, "match case census");
    size_t checked = 0;
    for (const auto& test : cases) {
        const auto required = test.at("required").get<uint32_t>(), held = test.at("held").get<uint32_t>(), match = test.at("match").get<uint32_t>();
        if (required > 0xf || held > 0xf) continue; // the Shell's masks have the core's four bits only
        const auto masks = RecordedKey{letterD.code, required, 0}.masks();
        const bool dictation = std::find(masks.dictation.begin(), masks.dictation.end(), held) != masks.dictation.end();
        const bool agent = std::find(masks.agent.begin(), masks.agent.end(), held) != masks.agent.end();
        check(dictation == (match == 1) && agent == (match == 2), test.at("name").get<std::string>());
        ++checked;
    }
    check(checked >= 10, "match cases checked");
}

// The shared loss cases, through the reply: a key that has Shift, or is Shift, loses agent mode.
void sharedLossCases(const JSON& cases) {
    check(cases.size() >= 5, "loss case census");
    for (const auto& test : cases) {
        CaptureEnd end;
        const bool shiftKey = test.at("shiftKey").get<bool>();
        end.kind = shiftKey ? Kind::modifierKey : Kind::key;
        end.symbol = shiftKey ? keysym::shiftL : letterD.symbol;
        end.key = {shiftKey ? leftShift.code : letterD.code, test.at("mask").get<uint32_t>(), shiftKey ? shift : 0};
        const auto loses = captureReply(end, true).at("loses");
        check(loses == (test.at("loses").get<uint32_t>() ? JSON::array({"shiftAgent"}) : JSON::array()), test.at("name").get<std::string>());
    }
}

void gnomeRefusals() {
    {
        // The overlay key is refused at its press: its release never reaches the capture.
        KeyCapture capture;
        check(named(feed(capture, leftSuper, true, false, 0, true)) == "systemKey", "the overlay key");
        check(capture.ended(), "it ends there");
        KeyCapture other;
        check(!feed(other, rightSuper, true), "another Super is a modifier");
        check(named(feed(other, letterD, true)) == "key", "Super+D");
        KeyCapture key;
        check(named(feed(key, f9, true, false, 0, true)) == "systemKey", "an overlay key that is no modifier");
        KeyCapture after;
        check(!feed(after, leftShift, true), "Shift");
        check(named(feed(after, leftSuper, true, false, 0, true)) == "systemKey", "the overlay key after Shift");
    }
    for (const Physical* key : {&level3, &level5, &modeSwitch}) {
        KeyCapture alone;
        check(named(feed(alone, *key, true)) == "altGr", "AltGr alone, at its press");
        KeyCapture shifted;
        check(!feed(shifted, leftShift, true), "Shift");
        check(named(feed(shifted, *key, true)) == "altGr", "AltGr after Shift");
    }
    for (const Physical* key : {&capsLock, &numLock, &shiftLock}) {
        KeyCapture capture;
        check(named(feed(capture, *key, true)) == "notHoldable", "a lock key");
    }
    {
        // A key down before the recording repeats; it is no press, refused or not.
        KeyCapture capture;
        check(!feed(capture, capsLock, true, true), "a lock key's repeat");
        check(!feed(capture, level3, true, true), "AltGr's repeat");
        check(!feed(capture, leftSuper, true, true, 0, true), "the overlay key's repeat");
        check(!feed(capture, capsLock, false), "a lock key's release");
        const auto key = feed(capture, letterD, true);
        check(named(key) == "key" && key->key.modifiers == 0, "then a key, with no modifier from a repeat");
        // A modifier held from before the recording repeats too: it adds nothing to the key.
        KeyCapture held;
        check(!feed(held, leftShift, true, true), "Shift's repeat");
        check(!feed(held, leftControl, true, true), "Control's repeat");
        const auto plain = feed(held, letterD, true);
        check(named(plain) == "key" && plain->key.modifiers == 0, "D alone after modifier repeats");
    }
    {
        // Voice's own paste (Control+V, Control+Shift+V in a terminal) can't be the key: the Shell's hold would take it.
        KeyCapture control;
        feed(control, leftControl, true);
        check(named(feed(control, letterV, true, false, 0x16)) == "notHoldable", "Control+V");
        KeyCapture right;
        feed(right, rightControl, true);
        check(named(feed(right, letterV, true)) == "notHoldable", "Right Control+V");
        KeyCapture terminal;
        feed(terminal, leftControl, true);
        feed(terminal, leftShift, true);
        check(named(feed(terminal, upperV, true)) == "notHoldable", "Control+Shift+V");
        KeyCapture alt;
        feed(alt, leftControl, true);
        feed(alt, leftAlt, true);
        check(named(feed(alt, letterV, true)) == "key", "Control+Alt+V is no paste");
        KeyCapture alone;
        check(named(feed(alone, letterV, true)) == "key", "V alone");
        KeyCapture shifted;
        feed(shifted, leftShift, true);
        check(named(feed(shifted, upperV, true)) == "key", "Shift+V");
        KeyCapture super;
        feed(super, leftControl, true);
        feed(super, rightSuper, true);
        check(named(feed(super, letterV, true)) == "key", "Control+Super+V");
        KeyCapture other;
        feed(other, leftControl, true);
        check(named(feed(other, letterD, true)) == "key", "Control+D");
        // Nor its first press: Left Control alone. Right Control alone, Left Shift alone (the terminal paste presses it
        // with Control held) and Left Control as a modifier still record.
        KeyCapture leftAlone;
        check(!feed(leftAlone, leftControl, true), "Left Control down");
        check(named(feed(leftAlone, leftControl, false)) == "notHoldable", "Left Control alone");
        check(leftAlone.ended(), "it ends there");
        KeyCapture rightAlone;
        feed(rightAlone, rightControl, true);
        check(named(feed(rightAlone, rightControl, false)) == "loneModifier", "Right Control alone");
        KeyCapture shiftAlone;
        feed(shiftAlone, leftShift, true);
        check(named(feed(shiftAlone, leftShift, false)) == "loneModifier", "Left Shift alone");
        // Left Control as Right Control's own key code (a remapped layout): the paste presses the keysym, so it is refused.
        KeyCapture remapped;
        feed(remapped, Physical{105, keysym::controlL}, true);
        check(named(feed(remapped, Physical{105, keysym::controlL}, false)) == "notHoldable", "Control_L on another key");
    }
    {
        // A key code a binding can't name (beyond one byte) is refused as the key; the last one records. As a chord's
        // modifier it is only the modifier's mask: the chord records and holds; alone, as a modifier key, it is refused.
        KeyCapture beyond;
        check(named(feed(beyond, Physical{RecordedKey::maxCode + 1, 0x1008ffb2}, true)) == "notHoldable", "a key code above 255");
        KeyCapture last;
        check(named(feed(last, Physical{RecordedKey::maxCode, 0x1008ff12}, true)) == "key", "key code 255");
        KeyCapture farControl;
        check(!feed(farControl, Physical{RecordedKey::maxCode + 45, keysym::controlR}, true), "Control on a key code above 255");
        const auto chord = feed(farControl, letterD, true);
        check(named(chord) == "key" && chord->key.wire() == "gnome:40:1:0" && RecordedKey::parse(chord->key.wire()), "its chord records");
        KeyCapture farAlone;
        feed(farAlone, Physical{RecordedKey::maxCode + 45, keysym::controlR}, true);
        check(named(feed(farAlone, Physical{RecordedKey::maxCode + 45, keysym::controlR}, false)) == "notHoldable", "alone, refused");
        check(!RecordedKey::parse("gnome:256:0:0") && RecordedKey::parse("gnome:255:0:0"), "the wire's range is the capture's");
    }
    {
        // A key no binding names is refused, so every key the capture records is one configure takes back: the Escape
        // and Space keys remapped to type something else, and Right Alt's key typing Left Alt.
        KeyCapture escapeKey;
        check(named(feed(escapeKey, Physical{escapeCode, 'd'}, true)) == "notHoldable", "the Escape key typing d");
        KeyCapture spaceKey;
        check(named(feed(spaceKey, Physical{spaceCode, 'd'}, true)) == "notHoldable", "the space bar typing d");
        KeyCapture leftAltThere;
        feed(leftAltThere, Physical{rightAltCode, keysym::altL}, true);
        check(named(feed(leftAltThere, Physical{rightAltCode, keysym::altL}, false)) == "notHoldable", "Alt_L on Right Alt's key");
        KeyCapture rightAltThere;
        feed(rightAltThere, Physical{rightAltCode, keysym::altR}, true);
        check(named(feed(rightAltThere, Physical{rightAltCode, keysym::altR}, false)) == "loneModifier", "Right Alt itself");
        KeyCapture controlEscape;
        feed(controlEscape, Physical{37, keysym::controlL}, true);
        check(named(feed(controlEscape, Physical{escapeCode, 'd'}, true)) == "notHoldable", "Control and the Escape key typing d");
    }
}

void gnomeKeysyms() {
    {
        // Alt with Shift is Meta_L: still Alt.
        KeyCapture capture;
        feed(capture, leftShift, true);
        feed(capture, metaL, true);
        const auto end = feed(capture, upperD, true, false, 'D');
        check(named(end) == "key" && end->key.modifiers == (alt | shift) && end->key.code == letterD.code, "Shift+Alt+D");
    }
    {
        // A modifier's release names the slot it went down as, whatever its keysym is by then.
        KeyCapture capture;
        feed(capture, leftAlt, true);
        const auto end = capture.feed({leftAlt.code, keysym::metaL, false, false, false, 0});
        check(named(end) == "loneModifier" && end->key.code == leftAlt.code && end->key.own == alt && end->symbol == keysym::altL, "Alt released as Meta_L");
        KeyCapture renamed;
        feed(renamed, rightControl, true);
        const auto lone = renamed.feed({rightControl.code, 0, false, false, false, 0});
        check(named(lone) == "loneModifier" && lone->key.code == rightControl.code && lone->key.own == control, "a release with no keysym");
    }
    {
        // A key's release, and keys after the end, change nothing.
        KeyCapture capture;
        check(!feed(capture, letterD, false), "a key's release");
        check(named(feed(capture, letterD, true)) == "key", "then its press");
        check(!feed(capture, letterE, true), "after the end");
        check(!feed(capture, capsLock, true), "no refusal after the end");
        check(!feed(capture, leftSuper, true, false, 0, true), "nor the overlay key");
    }
    {
        KeyCapture capture;
        feed(capture, rightSuper, true);
        check(named(feed(capture, space, true)) == "gestureKey", "Super+Space");
        KeyCapture cancel;
        feed(cancel, leftAlt, true);
        check(named(feed(cancel, escape, true)) == "cancel", "Alt+Escape");
    }
}

void wire() {
    const RecordedKey key{letterD.code, control | shift, 0};
    check(key.wire() == "gnome:40:5:0", "the wire");
    const auto parsed = RecordedKey::parse(key.wire());
    check(parsed && parsed->code == 40 && parsed->modifiers == 5 && parsed->own == 0, "parsed back");
    const auto modifier = RecordedKey::parse("gnome:105:0:1");
    check(modifier && modifier->isModifierKey() && modifier->own == control, "a modifier key");
    check(RecordedKey::parse("gnome:8:15:0") && RecordedKey::parse("gnome:255:0:0") && RecordedKey::parse("gnome:134:0:8"), "the edges");
    for (const char* refused : {"gnome:9:0:0", "gnome:65:0:0", "gnome:65:1:0", "gnome:7:0:0", "gnome:256:0:0", "gnome:1000:0:0", "gnome:40:16:0",
                                "gnome:40:1:1", "gnome:105:0:3", "gnome:105:0:16", "gnome:108:0:2", "gnome:040:0:0", "gnome:40:00:0", "gnome:40:0",
                                "gnome:40:0:0:0", "gnome::0:0", "gnome:40::0", "gnome:40:0:", "gnome:-40:0:0", "gnome:4a:0:0", "gnome: 40:0:0",
                                "windows:68:32:0:0", "macos:2:0", "rightAlt", "", "gnome:"}) {
        check(!RecordedKey::parse(refused), std::string("refused ") + refused);
    }
}

void masks() {
    using List = std::vector<uint32_t>;
    const auto controlD = RecordedKey{letterD.code, control, 0}.masks();
    check(controlD.dictation == List{control} && controlD.agent == List{control | shift}, "Control+D: with Shift is agent mode");
    const auto shiftD = RecordedKey{letterD.code, shift, 0}.masks();
    check(shiftD.dictation == List{shift} && shiftD.agent.empty(), "Shift+D: no agent mode");
    const auto alone = RecordedKey{letterD.code, 0, 0}.masks();
    check(alone.dictation == List{0} && alone.agent == List{shift}, "D alone");
    const auto all = RecordedKey{letterD.code, 0xf, 0}.masks();
    check(all.dictation == List{0xf} && all.agent.empty(), "every modifier");
    // A modifier key also with its own bit (Sticky Keys reports it held at the press), as Right Alt is held.
    const auto rightControlKey = RecordedKey{rightControl.code, 0, control}.masks();
    check(rightControlKey.dictation == (List{0, control}) && rightControlKey.agent == (List{shift, control | shift}), "Right Control");
    const auto rightShiftKey = RecordedKey{rightShift.code, 0, shift}.masks();
    check(rightShiftKey.dictation == (List{0, shift}) && rightShiftKey.agent.empty(), "Right Shift: no agent mode");
}

void reply() {
    auto keyEnd = [](uint32_t modifiers, unsigned symbol, uint32_t unicode, unsigned code = letterD.code) {
        CaptureEnd end; end.kind = Kind::key; end.key = {code, modifiers, 0}; end.symbol = symbol; end.unicode = unicode; return end;
    };
    const JSON alone = captureReply(keyEnd(0, 'd', 'd'), true);
    check(alone == JSON({{"ended", "key"}, {"hotkey", "gnome:40:0:0"}, {"keyCode", 40}, {"modifiers", 0}, {"modifierKey", false},
                         {"held", true}, {"loses", JSON::array()}, {"label", "d"}, {"types", "d"}}), "D alone: " + alone.dump());
    const JSON shifted = captureReply(keyEnd(shift, 'D', 'D'), true);
    check(shifted.at("types") == "D" && !shifted.contains("label") && shifted.at("loses") == JSON::array({"shiftAgent"}), "Shift+D: " + shifted.dump());
    const JSON controlD = captureReply(keyEnd(control, 'd', 0x04), true);
    check(!controlD.contains("types") && !controlD.contains("label") && controlD.at("hotkey") == "gnome:40:1:0", "Control+D types nothing printable");
    check(captureReply(keyEnd(0, 0xe9, 0xe9), true).at("types") == "\xc3\xa9", "two bytes");
    check(captureReply(keyEnd(0, 0x20ac, 0x20ac), true).at("types") == "\xe2\x82\xac", "three bytes");
    check(captureReply(keyEnd(0, 0x1f600, 0x1f600), true).at("types") == "\xf0\x9f\x98\x80", "four bytes");
    for (const uint32_t unprintable : {0u, 0x1fu, 0x7fu, 0x85u, 0x9fu, 0xd800u, 0xdfffu, 0x110000u}) {
        check(!captureReply(keyEnd(0, 'd', unprintable), true).contains("types"), "not printable " + std::to_string(unprintable));
    }
    check(printable(0x20) == " " && printable(0xa0) == "\xc2\xa0" && printable(0x10ffff), "the printable edges");
    const JSON taken = captureReply(keyEnd(control | alt, 'd', 'd'), false);
    check(taken.at("held") == false && taken.at("reason") == "taken", "the trial hold failed: " + taken.dump());
    check(!alone.contains("reason"), "held: no reason");
    CaptureEnd modifier; modifier.kind = Kind::modifierKey; modifier.key = {rightControl.code, 0, control}; modifier.symbol = keysym::controlR; modifier.unicode = 'x';
    const JSON modifierReply = captureReply(modifier, true);
    check(modifierReply.at("hotkey") == "gnome:105:0:1" && modifierReply.at("modifierKey") == true && !modifierReply.contains("label") &&
              !modifierReply.contains("types") && modifierReply.at("loses") == JSON::array(), "a modifier key: " + modifierReply.dump());
    CaptureEnd shiftKey = modifier; shiftKey.key = {rightShift.code, 0, shift}; shiftKey.symbol = keysym::shiftR;
    check(captureReply(shiftKey, true).at("loses") == JSON::array({"shiftAgent"}), "a Shift key loses agent mode");
    // Built-in keys answer by their id.
    check(captureReply(keyEnd(0, keysym::f8, 0, f8.code), true).at("hotkey") == "F8", "F8 alone");
    check(captureReply(keyEnd(0, keysym::f9, 0, f9.code), true).at("hotkey") == "F9", "F9 alone");
    check(captureReply(keyEnd(shift, keysym::f8, 0, f8.code), true).at("hotkey") == "gnome:74:4:0", "Shift+F8 is recorded");
    CaptureEnd rightAltKey = modifier; rightAltKey.key = {rightAlt.code, 0, alt}; rightAltKey.symbol = keysym::altR;
    check(captureReply(rightAltKey, true).at("hotkey") == "rightAlt", "Right Alt alone");
    check(builtInName(rightAltKey) && builtInName(keyEnd(0, keysym::f8, 0, f8.code)), "built-ins");
    // Where the Shell holds F8 and F9, it holds them by key code as a recording of the key alone would be: the key
    // codes the recording sees for them, the masks of a key alone, no other name.
    check(builtInKey("F8") && builtInKey("F8")->wire() == "gnome:74:0:0" && builtInKey("F9") && builtInKey("F9")->wire() == "gnome:75:0:0",
          "the built-in F keys' key codes");
    check(builtInKey("F8")->code == f8.code && builtInKey("F9")->code == f9.code, "the recording's F8 and F9 codes");
    check(builtInKey("F8")->masks().dictation == std::vector<uint32_t>{0} && builtInKey("F8")->masks().agent == std::vector<uint32_t>{shift},
          "F8's masks: alone, and Shift for agent mode");
    check(!builtInKey("rightAlt") && !builtInKey("F10") && !builtInKey("gnome:74:0:0"), "no other built-in key code");
    {
        // Right Alt with Shift held before the recording types Meta_R: still Right Alt alone, whose binding the wire
        // would refuse as a recorded key. Meta_R on another key is a recorded Alt key the wire reads back.
        KeyCapture shifted;
        check(!feed(shifted, Physical{rightAlt.code, keysym::metaR}, true), "Meta_R down");
        const auto end = feed(shifted, Physical{rightAlt.code, keysym::metaR}, false);
        check(end && captureReply(*end, true).at("hotkey") == "rightAlt", "Meta_R on Right Alt's key is Right Alt");
        check(!RecordedKey::parse(end->key.wire()), "a binding the wire refuses");
        KeyCapture elsewhere;
        feed(elsewhere, Physical{135, keysym::metaR}, true);
        const auto other = feed(elsewhere, Physical{135, keysym::metaR}, false);
        const auto otherReply = captureReply(*other, true);
        check(otherReply.at("hotkey") == "gnome:135:0:2" && RecordedKey::parse(otherReply.at("hotkey").get<std::string>()), "Meta_R elsewhere: " + otherReply.dump());
    }
    CaptureEnd leftAltKey = modifier; leftAltKey.key = {leftAlt.code, 0, alt}; leftAltKey.symbol = keysym::altL;
    check(!builtInName(leftAltKey) && !builtInName(modifier) && !builtInName(keyEnd(0, 'd', 'd')), "no other built-in");
    CaptureEnd refusedEnd; refusedEnd.kind = Kind::refused; refusedEnd.refusal = CaptureRefusal::systemKey;
    check(captureReply(refusedEnd, true) == JSON({{"ended", "refused"}, {"refusal", "systemKey"}}), "a refusal");
    check(!builtInName(refusedEnd), "a refusal is no key");
    for (const auto refusal : {CaptureRefusal::gestureKey, CaptureRefusal::modifiersOnly, CaptureRefusal::systemKey, CaptureRefusal::altGr, CaptureRefusal::notHoldable}) {
        refusedEnd.refusal = refusal;
        check(captureReply(refusedEnd, true).at("refusal") == refusalName(refusal), "refusal names");
    }
    for (const auto [kind, word] : {std::pair{Kind::cancel, "cancel"}, std::pair{Kind::deadline, "deadline"}, std::pair{Kind::focusLost, "focusLost"}}) {
        CaptureEnd end; end.kind = kind;
        check(captureReply(end, true) == JSON({{"ended", word}}), word);
    }
}

void desktops() {
    check(canRecord("ubuntu:GNOME") && canRecord("GNOME") && canRecord("GNOME-Classic:GNOME"), "GNOME records");
    check(!canRecord("KDE") && !canRecord("XGNOME") && !canRecord("GNOMEX") && !canRecord("") && !canRecord(nullptr), "other desktops do not");
}
}

int main(int argc, char** argv) {
    try {
        check(argc == 2, "shared capture cases path required");
        std::ifstream file(argv[1]);
        const auto cases = JSON::parse(std::string(std::istreambuf_iterator<char>(file), {}));
        sharedCaptureCases(cases.at("capture"));
        sharedMatchCases(cases.at("match"));
        sharedLossCases(cases.at("loses"));
        gnomeRefusals();
        gnomeKeysyms();
        wire();
        masks();
        reply();
        desktops();
    } catch (const std::exception& error) {
        std::cerr << "gnome key capture: " << error.what() << '\n';
        return 1;
    }
    std::cout << "gnome key capture: ok\n";
    return 0;
}
