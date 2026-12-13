// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.
#pragma once
#include <array>
#include <cstdint>
#include <optional>
#include <string>
#include <vector>
#include <nlohmann/json.hpp>
#include "../../shared/rust/include/voice_core.h"

// A recording of the dictation key on GNOME (ADR-DESK-069): the Shell extension's capture streams each key event it
// saw (key code, keysym, press or release, repeat, whether it is the overlay key, what it types); this decides, with
// the shared core, what the recording ends as, and builds the binding the extension holds and `captureKey`'s reply. No
// GLib, so a test feeds it events.
namespace voice::gnome {
namespace keysym {
constexpr unsigned space = 0x20, escape = 0xff1b, f8 = 0xffc5, f9 = 0xffc6;
constexpr unsigned shiftL = 0xffe1, shiftR = 0xffe2, controlL = 0xffe3, controlR = 0xffe4, capsLock = 0xffe5,
                   shiftLock = 0xffe6, metaL = 0xffe7, metaR = 0xffe8, altL = 0xffe9, altR = 0xffea, superL = 0xffeb,
                   superR = 0xffec, numLock = 0xff7f, modeSwitch = 0xff7e, level3Shift = 0xfe03, level5Shift = 0xfe11;
constexpr unsigned v = 0x76, upperV = 0x56;
}
// The X key codes (evdev + 8) of Escape and Space: never a binding, whatever the layout calls them.
constexpr unsigned escapeCode = 9, spaceCode = 65, rightAltCode = 108;
// The X key codes of F8 and F9 (evdev KEY_F8, KEY_F9 + 8): the built-in keys the extension holds on GNOME, by key code
// as a recorded key is, so a recorded chord on the same key meets only bindings of this one holder (ADR-DESK-069).
constexpr unsigned f8Code = 74, f9Code = 75;
// The core's modifier bits.
constexpr uint32_t control = 1, alt = 2, shift = 4, meta = 8;

// The core's modifier slot (2 * bit index + side) of a modifier keysym, else -1. Alt with Shift is Meta_L/Meta_R on
// GNOME's layouts, still Alt; Super is the core's Meta.
inline int modifierSlot(unsigned symbol) {
    switch (symbol) {
    case keysym::controlL: return 0;
    case keysym::controlR: return 1;
    case keysym::altL: case keysym::metaL: return 2;
    case keysym::altR: case keysym::metaR: return 3;
    case keysym::shiftL: return 4;
    case keysym::shiftR: return 5;
    case keysym::superL: return 6;
    case keysym::superR: return 7;
    default: return -1;
    }
}
inline bool isShiftKey(unsigned symbol) { return symbol == keysym::shiftL || symbol == keysym::shiftR; }

// A recorded key: the key code the Shell saw and the modifiers held with it; a modifier key is recorded alone, with
// its own modifier bit, as the Shell may also report that modifier held at its press (Sticky Keys).
struct RecordedKey {
    // The X key codes there are (evdev codes + 8; the X protocol's run 8 to 255). Mutter parses a longer `0x` code too,
    // but whether it can hold one is unmeasured, so a binding stays in the X range.
    static constexpr unsigned minCode = 8, maxCode = 255;
    unsigned code = 0;
    uint32_t modifiers = 0;
    uint32_t own = 0;

    bool isModifierKey() const { return own != 0; }
    std::string wire() const {
        return "gnome:" + std::to_string(code) + ":" + std::to_string(modifiers) + ":" + std::to_string(own);
    }
    // A binding this helper could have recorded, else nothing: canonical numbers, an X key code, no Escape or Space,
    // a modifier key alone and never Right Alt (a built-in key).
    static std::optional<RecordedKey> parse(const std::string& wire) {
        const std::string prefix = "gnome:";
        if (wire.rfind(prefix, 0) != 0) return std::nullopt;
        std::array<unsigned long, 3> parts{};
        size_t at = prefix.size();
        for (size_t index = 0; index < parts.size(); ++index) {
            const size_t end = index + 1 < parts.size() ? wire.find(':', at) : wire.size();
            if (end == std::string::npos || end == at || end - at > 3) return std::nullopt;
            const std::string digits = wire.substr(at, end - at);
            if (digits.find_first_not_of("0123456789") != std::string::npos || (digits.size() > 1 && digits[0] == '0')) {
                return std::nullopt;
            }
            parts[index] = std::stoul(digits);
            at = end + 1;
        }
        const RecordedKey key{static_cast<unsigned>(parts[0]), static_cast<uint32_t>(parts[1]), static_cast<uint32_t>(parts[2])};
        if (key.code < minCode || key.code > maxCode || key.code == escapeCode || key.code == spaceCode || key.modifiers > 0xf) return std::nullopt;
        if (key.own != 0 && key.own != control && key.own != alt && key.own != shift && key.own != meta) return std::nullopt;
        if (key.own != 0 && (key.modifiers != 0 || (key.code == rightAltCode && key.own == alt))) return std::nullopt;
        return key;
    }
    // The modifier masks the extension holds the key with: those the core makes the key (`dictation`) or the key in
    // agent mode (`agent`). A modifier key's own bit may be reported held at its press, and is the key either way.
    struct Masks { std::vector<uint32_t> dictation, agent; };
    Masks masks() const {
        Masks result;
        for (uint32_t held = 0; held <= 0xf; ++held) {
            const uint32_t match = voice_core_hotkey_match(modifiers, held & ~own);
            if (match == 1) result.dictation.push_back(held);
            else if (match == 2) result.agent.push_back(held);
        }
        return result;
    }
};

// F8 or F9 as the extension holds it: the key alone, as a recording of it would be.
inline std::optional<RecordedKey> builtInKey(const std::string& name) {
    if (name == "F8") return RecordedKey{f8Code, 0, 0};
    if (name == "F9") return RecordedKey{f9Code, 0, 0};
    return std::nullopt;
}

enum class CaptureRefusal { gestureKey, modifiersOnly, systemKey, altGr, notHoldable };
inline const char* refusalName(CaptureRefusal refusal) {
    switch (refusal) {
    case CaptureRefusal::gestureKey: return "gestureKey";
    case CaptureRefusal::modifiersOnly: return "modifiersOnly";
    case CaptureRefusal::systemKey: return "systemKey";
    case CaptureRefusal::altGr: return "altGr";
    case CaptureRefusal::notHoldable: return "notHoldable";
    }
    return "gestureKey";
}

// One key event of the capture, as the extension saw it: `system` is the overlay key (Mutter's `overlay-key`), whose
// release never reaches the capture; `unicode` is what the event types (0 for nothing).
struct KeyEvent {
    unsigned code = 0, symbol = 0;
    bool down = false, repeat = false, system = false;
    uint32_t unicode = 0;
};

struct CaptureEnd {
    enum class Kind { key, modifierKey, refused, cancel, deadline, focusLost } kind = Kind::cancel;
    RecordedKey key{};
    unsigned symbol = 0;  // the key's keysym at its press
    uint32_t unicode = 0; // what it typed with its modifiers
    CaptureRefusal refusal{};
};

// The built-in key a recorded key is, else nothing: F8 or F9 alone, or Right Alt (`Alt_R`) alone. One physical key has
// one name, and a built-in is held as built-ins are.
inline const char* builtInName(const CaptureEnd& end) {
    // Right Alt alone, also as the Meta_R it types with Shift held before the recording (the US layout).
    if (end.kind == CaptureEnd::Kind::modifierKey)
        return end.symbol == keysym::altR || (end.symbol == keysym::metaR && end.key.code == rightAltCode) ? "rightAlt" : nullptr;
    if (end.kind != CaptureEnd::Kind::key || end.key.modifiers != 0) return nullptr;
    return end.symbol == keysym::f8 ? "F8" : end.symbol == keysym::f9 ? "F9" : nullptr;
}

// One recording: feed it every event; it ends once.
class KeyCapture {
    VoiceCaptureState state{};
    bool done = false;
    // Each modifier slot's key code and keysym at its press in this recording.
    std::array<unsigned, 8> slotCode{}, slotSymbol{};

    static CaptureEnd refused(CaptureRefusal refusal) {
        CaptureEnd end; end.kind = CaptureEnd::Kind::refused; end.refusal = refusal; return end;
    }
    // A key ends as a built-in or as a binding `configure` takes back unchanged; any other (a remapped Escape or Space
    // key typing something else, Right Alt's key typing Left Alt) can't be held.
    std::optional<CaptureEnd> end(CaptureEnd value) {
        done = true;
        const bool recorded = value.kind == CaptureEnd::Kind::key || value.kind == CaptureEnd::Kind::modifierKey;
        if (recorded && !builtInName(value) && !RecordedKey::parse(value.key.wire())) return refused(CaptureRefusal::notHoldable);
        return value;
    }
    int slotOf(const KeyEvent& event) const {
        // A release names the slot its key went down as (Alt_L released with Shift down is Meta_L, the same slot; a
        // layout switch while it is down changes nothing).
        if (!event.down) {
            for (size_t slot = 0; slot < slotCode.size(); ++slot) if (slotCode[slot] == event.code) return static_cast<int>(slot);
        }
        return modifierSlot(event.symbol);
    }
public:
    bool ended() const { return done; }
    std::optional<CaptureEnd> feed(const KeyEvent& event) {
        if (done) return std::nullopt;
        if (event.down && !event.repeat) {
            // Decided at the press: the overlay key's release never comes, and AltGr and the lock keys can't be held
            // (AltGr types characters; Mutter toggles a lock even for a key it grabs). A key beyond the X key codes a
            // binding names is refused as it ends (`end`); as a modifier of a chord it is only a mask, and holds.
            if (event.system) return end(refused(CaptureRefusal::systemKey));
            switch (event.symbol) {
            case keysym::level3Shift: case keysym::level5Shift: case keysym::modeSwitch:
                return end(refused(CaptureRefusal::altGr));
            case keysym::capsLock: case keysym::shiftLock: case keysym::numLock:
                return end(refused(CaptureRefusal::notHoldable));
            default: break;
            }
        }
        const int slot = slotOf(event);
        uint32_t outcome = 0;
        if (slot >= 0) {
            if (event.repeat) return std::nullopt; // a modifier's own repeats change nothing
            if (event.down) { slotCode[slot] = event.code; slotSymbol[slot] = event.symbol; }
            outcome = voice_core_capture_modifier(&state, static_cast<uint32_t>(slot), event.down ? 1 : 0);
            if (outcome == VoiceCaptureLoneModifier) {
                // Left Control alone is the first press of Voice's own paste (below), so holding it would take the paste.
                if (slotSymbol[slot] == keysym::controlL) return end(refused(CaptureRefusal::notHoldable));
                CaptureEnd lone; lone.kind = CaptureEnd::Kind::modifierKey; lone.symbol = slotSymbol[slot];
                lone.key = {slotCode[slot], 0, 1u << (slot / 2)};
                return end(lone);
            }
        } else {
            if (!event.down) return std::nullopt;
            const uint32_t kind = event.symbol == keysym::space ? 1 : event.symbol == keysym::escape ? 2 : 0;
            outcome = voice_core_capture_key(&state, kind, event.repeat ? 1 : 0);
            if (outcome == VoiceCaptureKey) {
                const uint32_t mask = voice_core_capture_mask(&state);
                // Voice's own paste is Control+V (Control+Shift+V in a terminal), pressed through the compositor; a key
                // the Shell holds is taken from every device, so holding it would take the paste too.
                if ((mask == control || mask == (control | shift)) && (event.symbol == keysym::v || event.symbol == keysym::upperV)) {
                    return end(refused(CaptureRefusal::notHoldable));
                }
                CaptureEnd key; key.kind = CaptureEnd::Kind::key; key.symbol = event.symbol; key.unicode = event.unicode;
                key.key = {event.code, mask, 0};
                return end(key);
            }
        }
        switch (outcome) {
        case VoiceCaptureCancel: { CaptureEnd cancel; cancel.kind = CaptureEnd::Kind::cancel; return end(cancel); }
        case VoiceCaptureRefusedGestureKey: return end(refused(CaptureRefusal::gestureKey));
        case VoiceCaptureRefusedModifiersOnly: return end(refused(CaptureRefusal::modifiersOnly));
        default: return std::nullopt;
        }
    }
};

// UTF-8 of a printable code point, else nothing (control characters, DEL, C1, surrogates, beyond Unicode).
inline std::optional<std::string> printable(uint32_t point) {
    if (point < 0x20 || (point >= 0x7f && point <= 0x9f) || (point >= 0xd800 && point <= 0xdfff) || point > 0x10ffff) return std::nullopt;
    std::string text;
    if (point < 0x80) text += static_cast<char>(point);
    else if (point < 0x800) { text += static_cast<char>(0xc0 | point >> 6); text += static_cast<char>(0x80 | (point & 0x3f)); }
    else if (point < 0x10000) {
        text += static_cast<char>(0xe0 | point >> 12); text += static_cast<char>(0x80 | ((point >> 6) & 0x3f));
        text += static_cast<char>(0x80 | (point & 0x3f));
    } else {
        text += static_cast<char>(0xf0 | point >> 18); text += static_cast<char>(0x80 | ((point >> 12) & 0x3f));
        text += static_cast<char>(0x80 | ((point >> 6) & 0x3f)); text += static_cast<char>(0x80 | (point & 0x3f));
    }
    return text;
}

// Whether this desktop records the dictation key: GNOME, where the Shell extension holds it.
inline bool canRecord(const char* desktop) {
    if (!desktop) return false;
    const std::string names = std::string(":") + desktop + ":";
    return names.find(":GNOME:") != std::string::npos;
}

// What `captureKey` answers, from how the recording ended (ADR-DESK-069), the same shape as macOS's and Windows':
// - `{ended: "key", hotkey, keyCode, modifiers, modifierKey, held, loses, label?, types?}`: `hotkey` is what `configure`
//   takes (`F8` or `F9` alone, Right Alt alone as `rightAlt`, else the binding); `keyCode` is the X key code; `held` is
//   the trial hold's answer (`reason: "taken"` when the Shell could not hold it); `types` is what the key typed with
//   its modifiers and `label` what it types alone, given only for a key recorded alone (the Shell reports what a press
//   types, not what the key types without its modifiers), each only when printable and never for a modifier key.
// - `{ended: "refused", refusal}`: `gestureKey`, `modifiersOnly`, `systemKey` (the overlay key), `altGr` or
//   `notHoldable` (a lock key, Voice's own paste, Left Control alone, or a key no binding names).
// - `{ended: "cancel" | "deadline" | "focusLost"}`.
inline nlohmann::json captureReply(const CaptureEnd& end, bool held) {
    using Kind = CaptureEnd::Kind;
    switch (end.kind) {
    case Kind::refused: return {{"ended", "refused"}, {"refusal", refusalName(end.refusal)}};
    case Kind::cancel: return {{"ended", "cancel"}};
    case Kind::deadline: return {{"ended", "deadline"}};
    case Kind::focusLost: return {{"ended", "focusLost"}};
    case Kind::key:
    case Kind::modifierKey: break;
    }
    const RecordedKey& key = end.key;
    const char* builtIn = builtInName(end);
    const bool loses = (voice_core_capture_loses(key.modifiers, isShiftKey(end.symbol) ? 1 : 0) & VoiceLosesShiftAgent) != 0;
    nlohmann::json reply = {
        {"ended", "key"}, {"hotkey", builtIn ? std::string(builtIn) : key.wire()}, {"keyCode", key.code},
        {"modifiers", key.modifiers}, {"modifierKey", key.isModifierKey()}, {"held", held},
        {"loses", loses ? nlohmann::json::array({"shiftAgent"}) : nlohmann::json::array()},
    };
    if (!held) reply["reason"] = "taken";
    if (!key.isModifierKey()) {
        if (const auto types = printable(end.unicode)) {
            reply["types"] = *types;
            if (key.modifiers == 0) reply["label"] = *types;
        }
    }
    return reply;
}
}
