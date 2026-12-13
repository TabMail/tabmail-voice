// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.
#pragma once
namespace voice::HelperConfig {
inline constexpr unsigned targetActivationWaitMs = 1000;
inline constexpr unsigned targetActivationPollMs = 20;
// An occurrence named by its original start is found within this of it, searched for this far
// either side (the macOS helper's eventOccurrenceTolerance and eventOccurrenceSearchSpan).
inline constexpr long long eventOccurrenceToleranceMs = 2LL * 60 * 60 * 1000;
inline constexpr long long eventOccurrenceSearchSpanMs = 31LL * 24 * 60 * 60 * 1000;
// A read of calendars, memos or tasks that a change interrupts is made this many times in all.
inline constexpr unsigned calendarReadAttempts = 3;
// How many elements deep a caret is followed from a rich editor into the line holding it (`caretInWindow`):
// a browser's editor, its line, and the elements a line can hold, with room to spare.
inline constexpr unsigned caretObjectDepth = 16;
// How long the GNOME Shell gets to name a window's app (`GnomeCaret::app`): longer than it gets to say which
// window is in front, since a read it misses gives nothing (the app may be one the user excluded).
inline constexpr int shellAppTimeoutMs = 1000;
// How long the GNOME Shell gets to answer a keyboard request (`GnomeControls`: the hold, a recording's start, its
// trial hold); a trial it misses answers the key as not held.
inline constexpr int shellControlTimeoutMs = 250;
}
