// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

#pragma once
#include <windows.h>
#include <optional>
#include <string>
#include "key_router.h"

namespace voice {
// What a recorded key types in `layout` with these modifiers (Control 1, Alt 2, Shift 4) held, when it is printable:
// the `label` and `types` of a recording's reply (ADR-DESK-069). The 0x4 flag leaves the keyboard state alone, so a
// dead key typed before stays pending.
inline std::optional<std::string> typedText(HKL layout, const RecordedKey& key, uint32_t modifiers) {
    BYTE state[256]{};
    if (modifiers & 1) state[VK_CONTROL] = state[VK_LCONTROL] = 0x80;
    if (modifiers & 2) state[VK_MENU] = state[VK_LMENU] = 0x80;
    if (modifiers & 4) state[VK_SHIFT] = state[VK_LSHIFT] = 0x80;
    wchar_t text[8]{};
    const int count = ToUnicodeEx(key.key, key.scan, state, text, 8, 0x4, layout);
    if (count <= 0) return std::nullopt; // nothing, or a dead key
    for (int index = 0; index < count; ++index) {
        if (text[index] < 0x20 || (text[index] >= 0x7f && text[index] < 0xa0)) return std::nullopt;
    }
    char bytes[32]{};
    const int length = WideCharToMultiByte(CP_UTF8, 0, text, count, bytes, static_cast<int>(sizeof(bytes)), nullptr, nullptr);
    if (length <= 0) return std::nullopt;
    return std::string(bytes, static_cast<size_t>(length));
}
}
