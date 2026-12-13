// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

// What a recorded key types, as a recording's reply says it (ADR-DESK-069), on layouts every Windows has.
#include "typed_text.h"
#include <iostream>
#include <stdexcept>
#include <string>

using voice::RecordedKey;
using voice::typedText;
namespace {
void check(bool value, const std::string& message) { if (!value) throw std::runtime_error(message); }
}

int main() {
    try {
        // Loaded for this process only: no layout is activated or offered to the shell.
        const HKL us = LoadKeyboardLayoutW(L"00000409", KLF_NOTELLSHELL);
        const HKL international = LoadKeyboardLayoutW(L"00020409", KLF_NOTELLSHELL);
        check(us && international, "the US and US-International layouts load");
        const RecordedKey d{0x44, 0x20, false, 0}, quote{0xde, 0x28, false, 0}, q{0x51, 0x10, false, 0};
        check(typedText(us, d, 0) == "d", "D alone types d");
        check(typedText(us, d, 4) == "D", "with Shift, D");
        check(!typedText(us, d, 1), "with Control, a control character: nothing printable");
        check(!typedText(us, {0x08, 0x0e, false, 0}, 1), "Control+Backspace gives DEL: nothing printable");
        check(typedText(international, q, 3) == "\xc3\xa4", "AltGr (Control+Alt) Q types a-umlaut on US-International");
        check(!typedText(international, quote, 0), "a dead key types nothing yet");
        check(typedText(international, d, 0) == "d", "and is left pending: D still types d alone");
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
    std::cout << "typed text: all passed\n";
    return 0;
}
