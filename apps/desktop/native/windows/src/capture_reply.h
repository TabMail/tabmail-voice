// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

#pragma once
#include <nlohmann/json.hpp>
#include <functional>
#include <optional>
#include <string>
#include "key_router.h"

namespace voice {
// What a key types with these modifiers (Control 1, Alt 2, Shift 4) in the layout of the window in front, when printable.
using TypedText = std::function<std::optional<std::string>(const RecordedKey& key, uint32_t modifiers)>;

// What `captureKey` answers, from how the recording ended (ADR-DESK-069):
// - `{ended: "key", hotkey, keyCode, modifiers, modifierKey, held, loses, label?, types?}`: `hotkey` is what `configure`
//   takes (`rightControl` or `rightAlt` for those keys alone, else the binding); `keyCode` is the virtual key and
//   `modifiers` its mask; `label` is what the key types alone and `types` what it types with its modifiers, each only
//   when printable and never for a modifier key; `held` is true, as the hook that saw the key holds it; `loses` lists
//   the gestures it can't have (`shiftAgent`).
// - `{ended: "refused", refusal}`: `gestureKey`, `modifiersOnly`, `systemKey` (a Win key) or `altGr` (a key typed
//   with AltGr).
// - `{ended: "cancel" | "deadline" | "focusLost"}`. With no hook, `captureUnavailable()`.
inline nlohmann::json captureReply(const CaptureEnd& end, const TypedText& typed) {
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
    const char* builtIn = key.modifiers != 0 ? nullptr
                          : key.key == vk::rightControl ? "rightControl"
                          : key.key == vk::rightAlt ? "rightAlt"
                                                    : nullptr;
    const bool modifierKey = key.isModifierKey();
    const bool loses = (voice_core_capture_loses(key.modifiers, isShiftKey(key.key) ? 1 : 0) & VoiceLosesShiftAgent) != 0;
    nlohmann::json reply = {
        {"ended", "key"}, {"hotkey", builtIn ? std::string(builtIn) : key.wire()}, {"keyCode", key.key},
        {"modifiers", key.modifiers}, {"modifierKey", modifierKey}, {"held", true},
        {"loses", loses ? nlohmann::json::array({"shiftAgent"}) : nlohmann::json::array()},
    };
    if (!modifierKey) {
        if (auto label = typed(key, 0)) reply["label"] = *label;
        if (auto types = typed(key, key.modifiers)) reply["types"] = *types;
    }
    return reply;
}
// A recording with no keyboard hook: `configure`'s own reason.
inline nlohmann::json captureUnavailable() { return {{"ended", "unavailable"}, {"reason", "hookFailed"}}; }
}
