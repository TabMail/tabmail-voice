// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

#pragma once
#include <array>
#include <cmath>
#include <cstdint>
#include <functional>
#include <optional>
#include <string>
#include "gesture.h"
#include "modifier.h"

// What the low-level keyboard hook does with each key event: the dictation key's gesture, a recorded key's press, and
// a recording of the dictation key (ADR-DESK-069). No Windows calls, so a test feeds it events; `hotkey.cpp` reads the
// hook's event and the system's state into a `KeyEvent` and acts on the result. Called inside the hook callback: no
// allocation, JSON or I/O.
namespace voice {
namespace vk {
constexpr unsigned shift = 0x10, control = 0x11, menu = 0x12, escape = 0x1b, space = 0x20;
constexpr unsigned leftWin = 0x5b, rightWin = 0x5c;
constexpr unsigned leftShift = 0xa0, rightShift = 0xa1, leftControl = 0xa2, rightControl = 0xa3, leftAlt = 0xa4,
                   rightAlt = 0xa5;
}
// AltGr arrives as a Left Control Windows makes from the layout, with this scan code (a real Left Control has 0x1d),
// then Right Alt (measured on Windows 11 26H2, US-International).
constexpr unsigned altGrControlScan = 0x21d;

// The core's modifier slot (2 * bit index + side) of a sided modifier key, else -1. The Win keys have slots 6 and 7
// but are never recorded: Windows keeps them for itself.
inline int modifierSlot(unsigned key) {
    switch (key) {
    case vk::leftControl: return 0;
    case vk::rightControl: return 1;
    case vk::leftAlt: return 2;
    case vk::rightAlt: return 3;
    case vk::leftShift: return 4;
    case vk::rightShift: return 5;
    case vk::leftWin: return 6;
    case vk::rightWin: return 7;
    default: return -1;
    }
}
inline bool isShiftKey(unsigned key) { return key == vk::leftShift || key == vk::rightShift; }

// A recorded key: what the hook observed at its press, matched by equality. A modifier key is recorded alone
// (modifiers 0) and held by its own side.
struct RecordedKey {
    unsigned key = 0;      // virtual key
    unsigned scan = 0;     // scan code
    bool extended = false; // LLKHF_EXTENDED
    uint32_t modifiers = 0;

    bool isModifierKey() const { return modifierSlot(key) >= 0; }
    std::string wire() const {
        return "windows:" + std::to_string(key) + ":" + std::to_string(scan) + ":" + (extended ? "1" : "0") + ":" +
               std::to_string(modifiers);
    }
    // A binding this helper could have recorded, else nothing: canonical numbers; no gesture key, Win key, generic
    // modifier or AltGr's Control; a modifier key with no modifiers, and never one that is a built-in key.
    static std::optional<RecordedKey> parse(const std::string& wire) {
        const std::string prefix = "windows:";
        if (wire.rfind(prefix, 0) != 0) return std::nullopt;
        std::array<unsigned long, 4> parts{};
        size_t at = prefix.size();
        for (size_t index = 0; index < parts.size(); ++index) {
            const size_t end = index + 1 < parts.size() ? wire.find(':', at) : wire.size();
            if (end == std::string::npos || end == at || end - at > 5) return std::nullopt;
            const std::string digits = wire.substr(at, end - at);
            if (digits.find_first_not_of("0123456789") != std::string::npos || (digits.size() > 1 && digits[0] == '0')) {
                return std::nullopt;
            }
            parts[index] = std::stoul(digits);
            at = end + 1;
        }
        RecordedKey key{static_cast<unsigned>(parts[0]), static_cast<unsigned>(parts[1]), parts[2] == 1,
                        static_cast<uint32_t>(parts[3])};
        if (parts[0] == 0 || parts[0] > 0xfe || parts[1] > 0xffff || parts[2] > 1 || parts[3] > 0x7) return std::nullopt; // no Meta: the Win key is refused
        if (key.key == vk::space || key.key == vk::escape || key.key == vk::leftWin || key.key == vk::rightWin ||
            key.key == vk::shift || key.key == vk::control || key.key == vk::menu) {
            return std::nullopt;
        }
        if (key.key == vk::leftControl && key.scan == altGrControlScan) return std::nullopt;
        if (key.isModifierKey() && (key.modifiers != 0 || key.key == vk::rightControl || key.key == vk::rightAlt)) {
            return std::nullopt;
        }
        return key;
    }
};

enum class CaptureRefusal { gestureKey, modifiersOnly, systemKey, altGr };
inline const char* refusalName(CaptureRefusal refusal) {
    switch (refusal) {
    case CaptureRefusal::gestureKey: return "gestureKey";
    case CaptureRefusal::modifiersOnly: return "modifiersOnly";
    case CaptureRefusal::systemKey: return "systemKey";
    case CaptureRefusal::altGr: return "altGr";
    }
    return "gestureKey";
}

struct CaptureEnd {
    enum class Kind { key, modifierKey, refused, cancel, deadline, focusLost } kind = Kind::cancel;
    RecordedKey key{};      // key: the key and its modifiers; modifierKey: the modifier key alone
    CaptureRefusal refusal{};
};

struct KeyEvent {
    unsigned key = 0;
    unsigned scan = 0;
    bool extended = false;
    bool injected = false;
    bool down = false;
    // GetAsyncKeyState inside the callback, which gives the state from before this event: whether the system holds
    // the key, and the sided modifiers it holds (bit = modifier slot; AltGr's Control shows as Left Control). Read
    // afresh at each event, never kept: a release the hook never sees (Win+L, Ctrl+Alt+Del) leaves nothing stale.
    bool systemHolds = false;
    uint32_t heldSlots = 0;
    double now = 0;
};

struct Routed {
    bool owns = false; // keep the event from the system
    std::optional<Action> action;
    std::optional<CaptureEnd> end; // a capture ended on this event
    bool maskAlt = false;          // press the menu mask key now: the system holds the selected Alt from a leaked key-down
};

class KeyRouter {
public:
    Gesture gesture;
    ModifierChoice modifier;
    // Whether the window in front is the app's: asked only while capturing.
    std::function<bool()> isVoiceInFront = [] { return true; };

    bool capturing() const { return isCapturing; }

    // `configure`'s answer: whether it took the binding, and the cancel of a dictation the change ended.
    struct Configured {
        bool accepted = false;
        std::optional<Action> cancel;
    };
    // `configure`: a built-in id (`rightControl`, `rightAlt`) or a recorded binding, and the gesture's durations
    // (seconds, finite, not negative). Only a change binds again and starts the gesture over.
    Configured configure(const std::string& hotkey, double tap, double window) {
        Configured result;
        const auto key = RecordedKey::parse(hotkey);
        if ((hotkey != "rightControl" && hotkey != "rightAlt" && !key) || !std::isfinite(tap) || tap < 0 ||
            !std::isfinite(window) || window < 0) {
            return result;
        }
        result.accepted = true;
        if (hotkey == boundHotkey && gesture.tapMaxDuration == tap && gesture.doubleTapWindow == window) return result;
        if (key) bind(*key);
        else bind(hotkey == "rightAlt" ? vk::rightAlt : vk::rightControl);
        result.cancel = restart(tap, window);
        boundHotkey = hotkey;
        return result;
    }

    // The dictation key: a built-in one (Right Control or Right Alt) or a recorded one, a recorded modifier key held as
    // the built-in ones are. The press latch starts over: a recorded key that is no modifier, held now, finishes
    // nothing, and its repeats start nothing. `configure` restarts the gesture.
    void bind(unsigned builtIn) {
        recorded.reset();
        modifier.selected = builtIn;
        resetPress();
    }
    void bind(const RecordedKey& key) {
        if (key.isModifierKey()) recorded.reset();
        else recorded = key;
        modifier.selected = key.isModifierKey() ? key.key : 0; // 0: no modifier key is the dictation key
        resetPress();
    }
    // Restarts the gesture, keeping the chat window's state; a dictation under way is cancelled.
    std::optional<Action> restart(double tap, double window) {
        const bool wasActive = gesture.active();
        const bool chat = gesture.chatOpen;
        gesture = Gesture{};
        gesture.chatOpen = chat;
        gesture.tapMaxDuration = tap;
        gesture.doubleTapWindow = window;
        resetPress();
        return wasActive ? std::optional<Action>(Action::cancel) : std::nullopt;
    }

    // Starts a recording, ending any earlier one (the caller answers it as cancelled). A dictation under way is
    // cancelled; the dictation key holds again once the recording ends.
    std::optional<Action> startCapture() {
        isCapturing = true;
        capture = VoiceCaptureState{};
        altGrSeen = false;
        pending.reset();
        return restart(gesture.tapMaxDuration, gesture.doubleTapWindow);
    }
    // Ends the recording from outside the keyboard (the deadline, a cancel request, a newer recording): one going on
    // ends as `kind`; one a key already ended, not yet answered, keeps the key's end.
    std::optional<CaptureEnd> endCapture(CaptureEnd::Kind kind) {
        if (isCapturing) {
            isCapturing = false;
            return CaptureEnd{kind, {}, {}};
        }
        return takeEnd();
    }
    // How a key ended the recording, once: the hook only posts, and the loop answers with this.
    std::optional<CaptureEnd> takeEnd() {
        auto end = pending;
        pending.reset();
        return end;
    }

    // The menu mask key went out for a `maskAlt`; until it does, the next key-down of a leaked Alt asks again.
    void altMaskSent() { altMasked = true; }

    Routed route(const KeyEvent& event) {
        Routed routed;
        const unsigned key = event.key;
        if (key >= pressed.size()) return routed;
        // AltGr's Control, injected on some layouts: what follows is typed with AltGr.
        if (isAltGrControl(event)) {
            altGrHeld = event.down;
            if (event.down && isCapturing) altGrSeen = true;
        }
        if (isCapturing && !event.injected) {
            if (isVoiceInFront()) return captured(event);
            // A key aimed at another app ends the recording and goes on as any key does.
            isCapturing = false;
            routed.end = pending = CaptureEnd{CaptureEnd::Kind::focusLost, {}, {}};
        }
        hold(event, routed);
        return routed;
    }

private:
    std::array<bool, 256> pressed{};
    std::array<bool, 256> swallowed{};
    std::optional<RecordedKey> recorded;
    VoicePressState press{};
    bool isCapturing = false;
    VoiceCaptureState capture{};
    bool altGrSeen = false; // AltGr went down during the recording
    bool altGrHeld = false; // AltGr's Control is down
    std::optional<CaptureEnd> pending; // how a key ended the recording, not yet answered
    std::string boundHotkey;           // what `configure` last bound
    bool altMasked = false; // the menu mask key was sent since the last physical release of the selected Alt

    void resetPress() {
        press = VoicePressState{};
        press.modifiers = recorded ? recorded->modifiers : 0;
    }
    // AltGr's Control: no key of the user's, so never the dictation key.
    static bool isAltGrControl(const KeyEvent& event) { return event.key == vk::leftControl && event.scan == altGrControlScan; }
    // The modifiers held at a recorded key's press. With AltGr held the key types a character: a bit the core never
    // matches makes it typing.
    uint32_t heldMask(const KeyEvent& event) const {
        constexpr uint32_t typedWithAltGr = 16;
        uint32_t mask = altGrHeld ? typedWithAltGr : 0;
        for (uint32_t bit = 0; bit < 4; ++bit) {
            if (event.heldSlots & (0b11u << (2 * bit))) mask |= 1u << bit;
        }
        return mask;
    }
    bool kept(const KeyEvent& event) { return swallowed[event.key] && !(event.systemHolds && !event.down); }

    // Every key goes to the recording and is kept from the app; a key-up whose key-down went to the app before the
    // recording began goes there too.
    Routed captured(const KeyEvent& event) {
        Routed routed;
        const unsigned key = event.key;
        // A key the system holds went to it before the recording (a key the recording keeps never reaches it): its
        // key-down here is a repeat, even of a Shift the hook passed on unmarked.
        const bool repeat = event.down && (pressed[key] || event.systemHolds);
        uint32_t outcome = 0;
        if (event.down) {
            routed.owns = true;
            swallowed[key] = true;
        } else {
            routed.owns = kept(event);
            swallowed[key] = false;
        }
        pressed[key] = event.down;
        // The modifier choice keeps following its keys (only its tracking is wanted), so none is stale after.
        modifier.bypass(key, event.down, false);
        const int slot = modifierSlot(key);
        if (isAltGrControl(event)) {
            // Never fed: route marked AltGr.
        } else if (key == vk::leftWin || key == vk::rightWin) {
            if (event.down) return ended(routed, refused(CaptureRefusal::systemKey));
        } else if (slot >= 0) {
            // A held modifier repeats its key-down; only its first press counts.
            if (!repeat) outcome = voice_core_capture_modifier(&capture, static_cast<uint32_t>(slot), event.down);
        } else if (event.down) {
            const uint32_t keyKind = key == vk::space ? 1u : key == vk::escape ? 2u : 0u;
            outcome = voice_core_capture_key(&capture, keyKind, repeat);
        }
        switch (outcome) {
        case VoiceCaptureKey: {
            // With AltGr's Right Alt held, the key types a character.
            if (altGrSeen && pressed[vk::rightAlt]) return ended(routed, refused(CaptureRefusal::altGr));
            CaptureEnd end;
            end.kind = CaptureEnd::Kind::key;
            end.key = RecordedKey{key, event.scan, event.extended, voice_core_capture_mask(&capture)};
            return ended(routed, end);
        }
        case VoiceCaptureLoneModifier: {
            // Where Right Alt is AltGr the hook passes it on for typing: it can't be held.
            if (key == vk::rightAlt && altGrSeen) return ended(routed, refused(CaptureRefusal::altGr));
            CaptureEnd end;
            end.kind = CaptureEnd::Kind::modifierKey;
            end.key = RecordedKey{key, event.scan, event.extended, 0};
            return ended(routed, end);
        }
        case VoiceCaptureCancel: return ended(routed, kind(CaptureEnd::Kind::cancel));
        case VoiceCaptureRefusedGestureKey: return ended(routed, refused(CaptureRefusal::gestureKey));
        case VoiceCaptureRefusedModifiersOnly: return ended(routed, refused(CaptureRefusal::modifiersOnly));
        default: return routed;
        }
    }
    static CaptureEnd kind(CaptureEnd::Kind value) {
        CaptureEnd end;
        end.kind = value;
        return end;
    }
    static CaptureEnd refused(CaptureRefusal refusal) {
        CaptureEnd end = kind(CaptureEnd::Kind::refused);
        end.refusal = refusal;
        return end;
    }
    Routed ended(Routed routed, const CaptureEnd& end) {
        isCapturing = false;
        routed.end = pending = end;
        return routed;
    }

    // The physical key, as macOS matches key codes: after a layout switch it is still the key, and its label shows it
    // as recorded. A key Windows gives no scan code is matched by its virtual key.
    bool matchesRecorded(const KeyEvent& event) const {
        if (!recorded) return false;
        if (recorded->scan == 0) return event.scan == 0 && event.key == recorded->key;
        return event.scan == recorded->scan && event.extended == recorded->extended;
    }

    void hold(const KeyEvent& event, Routed& routed) {
        const unsigned key = event.key;
        const bool down = event.down;
        const bool up = !down;
        const bool injected = event.injected;
        const bool isAlt = key == vk::leftAlt || key == vk::rightAlt;
        // Whichever key is selected now, a physical Alt release ends the hold altMasked is for.
        if (up && isAlt && !injected) altMasked = false;
        if (modifier.bypass(key, down, injected)) {
            // The key goes on to the system: the marks a recording or a hold left on it go with its release.
            if (up && !injected) pressed[key] = swallowed[key] = false;
            return;
        }
        // Windows passes on the key event of a hook that answers too late (under heavy load), so the key-down reaches
        // the system anyway. Swallowing the key-up then leaves the system holding the key, and every paste after it
        // sees a modifier held. So a key-up goes through when the system holds the key.
        const bool leaked = up && event.systemHolds;
        if (down && pressed[key] && swallowed[key] && !gesture.owns(key) && key != modifier.selected) {
            // A repeat goes where its key-down went: kept, as when a recording ended on it or the recorded key's
            // press kept it, and nothing to the gesture.
            routed.owns = true;
        } else if (key == modifier.selected && !isAltGrControl(event)) {
            // The system holds the selected Alt from a leaked key-down: its release alone would open the menu bar of
            // the app in front. Pressing the menu mask key now makes it Alt used with another key.
            if (down && event.systemHolds && isAlt && !altMasked) routed.maskAlt = true;
            routed.owns = down || (swallowed[key] && !leaked);
            swallowed[key] = down;
            // A selected Shift is the key itself, not agent mode.
            const bool agent = !isShiftKey(key) && modifier.agentIntent();
            routed.action = gesture.modifier(down, event.now, agent);
        } else if (matchesRecorded(event)) {
            const bool repeat = down && pressed[key];
            const uint32_t outcome = voice_core_press_feed(&press, down, repeat, heldMask(event));
            switch (outcome) {
            case VoicePress:
            case VoicePressAgent:
                // Its Alt went on to the app: with the key kept, the Alt's release alone would open the menu bar of
                // the app in front (Control with Alt opens none).
                if ((event.heldSlots & 0b1100u) && !(event.heldSlots & 0b11u) && !altMasked) routed.maskAlt = true;
                routed.owns = true;
                swallowed[key] = true;
                routed.action = gesture.modifier(true, event.now, outcome == VoicePressAgent);
                break;
            case VoicePressRepeat: routed.owns = true; break;
            case VoicePressRelease:
                routed.owns = swallowed[key] && !leaked;
                swallowed[key] = false;
                routed.action = gesture.modifier(false, event.now);
                break;
            default: typing(event, routed); break;
            }
        } else {
            typing(event, routed);
        }
        pressed[key] = down;
    }
    void typing(const KeyEvent& event, Routed& routed) {
        const unsigned key = event.key;
        if (event.down) {
            routed.owns = swallowed[key] || gesture.owns(key);
            if (routed.owns) swallowed[key] = true;
            routed.action = gesture.keyPressed(key, pressed[key]);
        } else {
            routed.owns = swallowed[key] && !(event.systemHolds);
            swallowed[key] = false;
        }
    }
};
}
