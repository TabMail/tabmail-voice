## ADR-DESK-006: Boot the microphone at key-down, reveal the overlay at the caret after the hold

**Context:** Owner, 2026-09-24: the app must feel instant. Measured on a Studio Display mic:
opening the input node ≈ 0.5 s and starting the device ≈ 0.5 s, and both ran on the main thread,
so the overlay appeared only after about a second or more.

**Decision:** Key-down starts the microphone on a serial queue (`.arming`, nothing shown). The
overlay appears at the text cursor once the hold reaches `minimumHoldDuration`; a shorter tap is
discarded unseen. The microphone-off half (engine, input node, tap, `prepare()`) is done ahead of
time and again after every dictation, and rebuilt when the system default input changes. The
overlay shows a gathering swirl until the first audio arrives, then a waveform pill that follows
incoming sound relative to the range coming in (`LevelEnvelope`: EMA floor and peak envelopes,
fast on their outward side, slow inward), so it follows the voice on quiet and loud mics alike
(telling speech from background is still the model's job), then a circle with a spinning rim while
transcribing. On exit it plays in reverse (the pill shrinks into the swirl, which disperses).
The overlay uses only the icon's blue → purple (but for agent mode's red-pink pill glow, ADR-DESK-036's
2026-09-29 amendment). The pill is
the surface for status now and agent responses later (as on iOS).

**Consequences:**
- The ≈ 0.5 s device start can't be hidden without keeping the mic running; speech in that
  window is lost. The swirl → pill change tells the user when audio is live. A hot-mic window is
  an owner decision (privacy indicator stays on).
- The overlay anchors to the caret, else to the focused element when it's field-sized
  (`focusedElementMaxAnchorHeight`), else to the mouse pointer. The lookup asks the frontmost app
  directly and must finish before the overlay shows, so it never appears at the pointer and then
  jumps; placeholder rects (zero origin, off every screen) are ignored. The text-marker API is
  tried before the index range (Chromium/Electron keep markers current), and a line-sized
  "caret" box (Chromium at the start of a field, terminals at a wrapped line) anchors at its
  leading edge.
- For a collapsed caret the character AT the caret is asked first and its leading edge used:
  iTerm2 answers the empty range inconsistently (the cursor cell, nothing, or a box spanning the
  cursor cell and the next row's start), which made the overlay jump between the right place,
  the pane's left edge and mid-pane. Terminals report the terminal's real cursor, which
  full-screen TUIs such as Claude Code keep on their input line. iTerm2 also drops each line's
  trailing spaces from its text but counts them in the caret index, so a caret after typed
  spaces indexes into the next line; its insertion line number stays right. A caret index off
  the insertion line is brought back to it, and one past the line's end is placed that many
  (monospace) cells right of the line-break cell.
- Gecko (Thunderbird, Firefox) and Electron apps build their accessibility tree only once an
  assistive app asks, and building takes about a second; until then Thunderbird reports the bare
  window as the focused element and the overlay falls back to the pointer. `AccessibilityActivator`
  asks each such app as it comes to the front (Gecko: `AXEnhancedUserInterface`, which it answers
  "unsupported" yet acts on; Electron: `AXManualAccessibility`), once per process, so the tree is
  ready before the user dictates. Other apps are not touched: `AXEnhancedUserInterface` has
  window-management side effects in some of them.

**Amendment 2026-09-28 — VS Code with accessibility support off.** Owner: in VS Code the overlay
opened at the start of the line, not at the cursor. Measured on VS Code 1.139 through
`voice-macos`'s `caretAnchor`: with `"editor.accessibilitySupport": "off"`, VS Code's default
EditContext input answers Accessibility with no text and the whole line's box, so no caret column
exists to read (anchor at the line's start, x 3359 where the caret was at x 3533). With the setting
at its default (`auto`, which `AXManualAccessibility` turns on) or with `"editor.editContext": false`
(the classic input sits at the caret, 1 pt wide) the anchor is exact. Anchoring at the mouse
pointer's x on the caret's line was tried and rejected by the owner. Users can't be expected to find
the setting, so the welcome wizard's Accessibility step detects it (`vscodeHidesCaret` over VS Code's
user `settings.json`, macOS only for now, where the caret is found) and offers **Fix VS Code's
Settings**, which sets `editor.editContext` false and nothing else, parsed and edited with
Microsoft's `jsonc-parser` (VS Code's own) so comments and layout are kept. `editor.editContext`
false was chosen over turning accessibility support back on because the user switched that off on
purpose. VS Code applies the change without a restart; the caret is exact from the next cursor move.
A file that doesn't parse is never offered or written. The wizard opens on first launch and from
Welcome Guide…; nothing is changed without the button. Settings › Permissions offers the same fix
(owner, 2026-09-28): a VS Code row with Fix Settings, shown only while it's needed, the section
marked for attention meanwhile. The file is rewritten in place, not through a
temporary file and a rename, so a settings file that is a symlink (dotfile managers) stays one; a
crash inside that single write could shorten it. Only the default profile's `Code/User/settings.json`
is read: VS Code profiles (`User/profiles/<id>/`), language-specific and workspace settings, VS Code
Insiders and other VS Code-based editors are not checked yet.

**Amendment 2026-09-30 — asked every time the app comes to the front, retried while it doesn't
answer.** Owner: in an Electron chat app the pill opened at the mouse pointer. The debug log showed
`AccessibilityActivator` asking the freshly launched app, which didn't answer within
`accessibilityActivationTimeout` (`kAXErrorCannotComplete`, -25204), then lookups in it with no
focused element: its tree was never built. The activator remembered the process as asked before
sending, so it never asked again and the caret stayed lost until the app restarted. An app can also
turn a built tree off again: Electron resets the mode `AXManualAccessibility` turned on once
VoiceOver goes off (`voiceOverStateChanged:`), and Chromium turns accessibility off for a page hidden
for a while. macOS has no system-wide switch a third-party app can
set to say an assistive app is running (Windows has `SPI_SETSCREENREADER`); VoiceOver's own state is
the only global signal, and it is read-only.

Now nothing is remembered between activations: each such app is asked every time it comes to the
front (asking an app whose tree is on changes nothing but Electron's `accessibility-support-changed`
event, sent again unchanged; Electron builds the tree about 2 s after the last request). An app that doesn't answer in time is asked
again every `accessibilityActivationRetryDelay`, up to `accessibilityActivationAttempts` requests,
while it stays in front; another app coming to the front stops that. Any other answer counts,
Gecko's "unsupported" included. Asking at key-down was tried and rejected: the lookup runs at once
and the pill shows at `minimumHoldDuration` (250 ms), while the tree comes a second or two after the
request, so it could only help the next dictation. A timer asking the app in front every few seconds was
rejected by the owner as needless background work.

Consequences: a tree an app turns off while it stays in front comes back the next time the app comes
to the front (switching away and back is the user's way to restart the asking); dictations until then
open at the pointer. An app that never answers within the attempts is left until it next comes to the
front.

**Amendment 2026-10-02 — the waveform turns purple once a voice is heard (owner).** "When it actually
starts to listen, the waveform color could turn from blue to a little bit more purple, our theme
color", as a sign it is listening properly, on TabMail Voice and iOS alike. TabMail Voice has no
wait for speech (a held key says someone is speaking), so the owner chose a loudness cue: the bars
are the brand blue when the pill replaces the swirl and ease (`waveformColorTransitionSeconds`,
0.4 s) to `waveformVoicedColor` (the brand purple) once a reading stands
`waveformVoiceAboveNoiseDecibels` (6 dB) above the room's noise as it stood before that reading
(`LevelEnvelope.hasVoice`: a floor of its own, left without the first `waveformVoiceWarmupReadings`
(4, ≈ 0.34 s) readings, so a start-up blip or a first reading part digital silence, which would hold
it below the room, never turns room noise purple). It stays purple for the rest of the dictation;
each dictation and each spoken answer starts a new envelope, so starts blue. Before, each bar was
the blue → purple gradient throughout.
- Loudness only (ADR-DESK-005 found no level that tells quiet speech from a room's noise): a loud
  noise turns it purple too, and a very quiet microphone's speech (2–5 dB above its noise) may leave
  it blue. Tunable in `config.ts`.
- Tests: `recorder.test.ts` › `LevelEnvelope` (just under and just over the 6 dB; no voice in room
  noise after a −70 dB blip or a part-silent first reading; speech from the first reading heard at
  its first pause); `controller.test.ts` › a voice above the room's noise turns the waveform purple
  (reset each dictation); `overlay/index.test.ts` › the waveform turns purple once a voice is heard;
  `main/index.test.ts` › the overlay is told of a voice heard and of a retry.
*(Later, owner 2026-10-02: "something that's more red and more professional", red reading as
recording, "but we don't want just pure red because that looks cheap." The
voiced colour is now a muted crimson, `waveformVoicedColor` #E5484D, in place of the brand purple;
nothing else changes. The retry circle keeps its shift toward purple, so red only ever means
recording.)*
*(Later still, owner 2026-10-02: the crimson was "a little bit too red"; from a page of candidates
the owner chose "the gray to iOS system blue". The bars are now a washed-out grey-blue,
`waveformWaitingColor` #9DB3C9, until a voice is heard, and ease to a vivid iOS system blue,
`waveformVoicedColor` #0A84FF: a washed-out colour while not recording that becomes vibrant once it
is. Nothing else changes; the retry circle keeps its shift toward purple.)*

**Amendment 2026-10-09 — a voice is told in its band, against the room the last dictation left
(owner).** "Even when the audio seems to be recording in the voice app, the waveform turns blue often
quite late." Measured on `Scripts/stt-compare`'s ten recordings and the last dictation kept: the old
detector never turned four of them blue and took about 5 s on two. Two causes: the microphone's first
audio comes about 0.58 s after the key (the app log, every dictation), so speech often comes with it,
and the room's noise (a running average over its first seconds) was learned from the voice and
heard only after the first pause; and over the full band a room's low hum leaves speech only 2–5 dB
above the room, under the 6 dB. The owner chose, of three options, both fixes:
- A voice is told in the voice band (`VoiceBand`: second-order Butterworth high-pass at
  `voiceBandLowHertz` 300 Hz and low-pass at `voiceBandHighHertz` 3,400 Hz, telephone speech's
  band); `LevelSampler` reports each interval's loudness and its voice band's. The bars still move
  with the full band. In the band, speech stands 8–14 dB above the room (10th to 90th percentile of
  the readings) against 5–10 dB over the full band.
- The room's noise in that band is a floor (down fast, up slowly, `envelopeFastAlpha` and
  `envelopeSlowAlpha`), no longer a running average at first, skipping digital silence, and each
  dictation or spoken answer's envelope starts from the room the last one left (`LevelEnvelope.room`,
  in memory only, a single number; the app forgets it when it quits). The warm-up readings are still
  skipped.
- Measured, the same recordings in a row: all turn blue 0.43–0.68 s after audio starts; the first
  dictation after launch, with no room yet, 0.68–3.3 s.
- Trade-off the owner accepted: right after a switch to a much louder microphone or room, the next
  dictation can turn blue on the room's noise, until the floor moves down to it.

**Amendment 2026-10-20 (owner): the listening pill is the circle's height.** The owner saw agent
mode's bubbles and the chat window move up and down as the pill turned from the waveform into the
circle and back. The listening pill was 30 points tall (the 18-point waveform, 5 points of padding
over and under it and the border; `listeningPillHeight` left the border out and said 28), the circle
26, and the pill's top stays put, so all under it moved 4 points; its padding over and under the
waveform also sprang past its mark on each change, which made it wobble too. Chosen from an animated
page of three sizes: the waveform stays as it was, and the pill behind it is the circle's 26 points
(`pillHeight`; `listeningPillHeight` is gone), the waveform centered in it with no padding over or
under it, so only the width changes; its ends 2 points closer to the waveform as its top and bottom
came (`listeningPillHorizontalPadding`, 12; a message keeps `pillHorizontalPadding`), and the
language badge still concentric with its rounded end (`languageBadgeInset`, inside the border). The
preview checks every listening, thinking and working pill is `pillHeight` tall as laid out.


**Amendment 2026-10-25 — the bars follow speech, not the room, and glide (owner, issue #251).** The
owner: the waveform is "a little bit too responsive … when we're sort of almost silent, it should be
stable, but it's sort of almost wiggling all the time … it should really detect the speech range and
then only respond to that and not the white noise"; "the movement of the waveform should be much,
much more smoother, and this is just a visual difference." Measured on `Scripts/stt-compare`'s ten
recordings through `LevelSampler` and `LevelEnvelope`: on readings within 3 dB of the room (10th
percentile of the voice band), the bars sat at 0.36–0.44 of full height on average and moved about 0.1
from one reading to the next, against 0.45–0.85 for speech, so a quiet room looked almost like talking.
Two causes: each reading was placed between a floor and a peak of the full band only
`envelopeMinimumRange` (4 dB) apart once the room was quiet, so the room's own wobble filled much of
the range; and the bars stepped to each level as it arrived, about 12 times a second.
- The bars follow the voice band, against the room's noise there (`LevelEnvelope.noise`, the floor
  that already tells a voice, carried from the last dictation): a reading less than
  `waveformGateDecibels` (4 dB) over it reads nothing, and full height is the peak envelope of the
  voice band, at least `waveformMinimumRange` (12 dB) over that gate. The full-band floor and peak,
  `envelopeMinimumRange`, and the controller's per-reading `levelAttack` and `levelRelease` are gone.
  Until the room is known (the first dictation after launch, its first third of a second) the bars
  rest, with the idle ripple.
- The overlay eases the bars toward each level every frame (`easedLevel`): up over
  `waveformRiseSeconds` (0.06 s), down over `waveformFallSeconds` (0.18 s), time constants whatever the
  frame rate.
- Measured after, the same recordings: room readings 0 in every one; speech 0.52–0.80 on average
  with the room carried from the dictation before, as before. The first dictation after launch,
  whose room is learned from its first readings, shows its speech lower (0.06–0.49) until its first
  pause brings the room down.
- Nothing else changes: when a voice is heard (the bars' colour), the recording and the upload are as
  they were.
- Trade-offs: a voice under 4 dB over the room in the voice band (a very quiet microphone) no longer
  moves the bars, and right after a move to a much louder room the bars can show its noise until the
  room's floor rises to it (`envelopeSlowAlpha`, about 4 s), as the colour already could.
- Tests: `recorder.test.ts` › `LevelEnvelope` (room noise wobbling ±2 dB stays at 0 for 120 readings;
  under the gate 0, half the range 0.5, past it 1; speech over a carried room moves at once; louder
  reads higher; a start-up blip doesn't anchor the room; rest until the room is known and on digital
  silence); `overlay/index.test.ts` › the waveform glides to each new level (up within a rise's time
  constants, down more slowly). Each was checked against a mutation of the rule it pins (no gate, no
  minimum range, no rest before the room, no easing, one time constant for both directions).

**Amendment 2026-10-28 (#304, owner): the overlay shows only once its page has drawn what it shows.**
After an agent request's answer showed and closed, the next hold showed that answer for a moment
before its pill. A window shown again keeps its last frame until its page draws the next one, and
the overlay was made opaque as it was shown, before its page had drawn the new hold. The October fix
(the closed chat drawn away, transparent, before the overlay hides; ADR-DESK-036) narrowed this but
still depended on the frame the window kept. Now every showing afresh (`OverlayWindowController.show`
from hidden, from a closing chat, or placed again before it was drawn) numbers itself
(`OverlayState.reveal`) and keeps the window transparent until the page says it has drawn that
showing (`overlayDrawn`, two animation frames after it took the state, so the frame showing it has
been drawn); a word for an earlier showing does nothing, and a chat window opened meanwhile still
waits for its measurement (`fitChat`). The same rule as the chat window's (shown once measured),
applied to every showing. Where window opacity isn't applied (Electron documents `setOpacity` as doing nothing on Linux), the
page's own redraw does it, as before.
Trade-off: the pill appears two frames later (about 33 ms at 60 Hz). Tests: `main/overlayWindow.test.ts`
("a hold's pill shows only once its page has drawn it", after a chat window and after a pill; red on
the previous controller; "a pill shown after a chat window stays shown until its hold ends, and waits for
each placing"; "a chat window opened as the pill shows still waits to be measured"; "a pill's late drawing shows
nothing once a chat window opened over it has closed"; "the not-pasted note after a chat window shows
once its page has drawn it"),
`renderer/overlay/index.test.ts` ("the page says when it has drawn the state it is shown for"),
`shared/ipc.test.ts` and `main/index.test.ts` (the command checked and routed, the state carrying it).

*Amended 2026-12-13 (#459, #464): the pill's place is found with the hold's target.* Under load the
pill often showed at the pointer: the overlay looked the caret up for itself when the hold became
arming, asking a second time which app was in front (on macOS `frontmostApp`, then `caretAnchor`, in
`voice-macos`, while the target was captured in `voice-screen-reader`), and the reveal at
`minimumHoldDuration` did not wait for it. A waiting reveal inside the overlay was tried and dropped:
the overlay then had to work out which hold an answer belonged to in each of its chat states. Now the
key-down capture (`TargetWindows.capture`) also asks the caret of the target it captured (`caretOf`:
`caretAnchor {pid}` on macOS, `caretAnchor {window}` on Windows and Linux), and the hold is placing until that caret answers or
`caretPlacingTimeout` from the capture passes. The overlay reads that caret, only while a hold is
under way (from its arming to the next idle: a message with no hold, such as a hotkey refused before
any capture, shows at the pointer, never at the last hold's caret), and looks nothing up. One
gate in `main/index.ts` (`shownPhase`) gives the overlay and its page `arming` while a hold that has
not ended is placing, and the phase it held back once placed (`TargetWindows.onPlaced`); a follow-up
under the open chat window is not held back (it shows where the chat is). The dictation itself
(microphone, tips, paste) follows the real phase. `frontmostApp` left `voice-macos`.
Trade-offs: under load the pill shows when its place is known, at most `caretPlacingTimeout` after
key-down (then at the pointer), not always at `minimumHoldDuration`; a short hold placed after its
release goes from `arming` to `transcribing`; Windows and Linux ask the caret one round trip later
(after the capture answers). A closed overlay window ignores later updates (`OverlayWindowController.update`).
Tests: `main/native/targetWindow.test.ts` (placing until the captured target's caret answers; none,
an error or the timeout place it without one; a newer capture supersedes, and an older hold's late
answers never place the newer one; no target places at once), `main/overlayWindow.test.ts`
(`shownPhase`; a caret known later cannot move a shown pill or its chat; a failure with no hold shows
at the pointer; a closed window ignores updates), `main/index.test.ts` (a hold shows as arming until
placed, then its phase, pushed; one that ended first, or a follow-up under the chat, is not held back;
each platform asks the captured target's caret, macOS without `frontmostApp`; no window in front asks
nothing).
On Linux both caret sources answer for the captured window alone (the `window` of `captureTarget`):
`voice-linux` reads its focused element's caret only while that window is still the target, and
`voice-hotkey` reads the Shell's input-method rectangle only while the Shell's focus window
(`Focus`, asked first, both asks async) is that window; another window, Voice's own included, gives
no caret, and the pill shows at the pointer. Both refuse a request with no `window` as they refuse a
malformed one: no caller asks for whatever is in front. `frontmostApp` left `voice-linux` and the app
(its last callers were tests; the browser-page driver and replay ask `captureTarget` there, as a
key-down does). Known limitation (accepted 2026-12-13): where a field's focus came before the Shell
named its window (the extension starting mid-session), a key-down while the Shell holds the keyboard
captures no window, so that dictation is copied with the not-pasted note; the next focus change ends
it. Tests: `main/native/linux/system.test.ts` and `main/index.test.ts` (both helpers asked with the
captured window), `native/browserPagesDriver.test.ts` and `native/browserPagesReplay.test.ts` (a
capture naming no window asks no caret), Linux `gnome-caret.cpp` (the rectangle only while `Focus`
names the window; none, another window, a failed or slow `Focus` or `Read`, or the helper ending first
give none) and `gnome-protocol.py` (the same over `voice-hotkey`; a missing or malformed `window`
refused), `accessibility.mjs` and `foreground-lifecycle.py` (another window's caret is not read, by
token, by the Shell's id and during the Shell's hold; a missing `window` and `frontmostApp` refused).
On Windows the same holds (amended 2026-12-13): `voice-windows` answers `caretAnchor` only
for the window named in the request and refuses one with none (it used to take the window in front
when the request was queued; `insert` already needed one), and its `frontmostApp` is gone; its native tests and the
browser-page driver ask `captureTarget`, as a key-down does. The Electron fixture test, whose helper
is its own child (so a capture never names the fixture's window, as it never names Voice's), uses its
window's handle and Electron's focus state instead. Tests: Windows `accessibility.mjs` and
`system-protocol.mjs` (a missing `window` and `frontmostApp` refused), `accessibility-worker.cpp.in`
(a caret for no window refused before any provider; queued, stale and canceled lookups by window),
`main/native/windows/system.test.ts` (`WindowsSystem.caretAnchor` takes the window, required),
`native/browserPagesDriver.test.ts` (the Windows run asks `captureTarget` once per case, and no caret
for a capture naming no window).
