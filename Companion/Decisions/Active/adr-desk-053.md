## ADR-DESK-053: The screen is read by a program of its own

**Context:** On Windows and Linux one helper process did the screen read and the paste. A read
that took long (a terminal's whole viewport through UI Automation or AT-SPI) held up the paste
behind it, so the terminal read was cut at 2.5 s, short of the helper's request timeout, and a
long read gave a partial or no terminal context. Owner, 2026-10-05: if a dictation takes 30
seconds and the screen read 15, that's fine; make the read a separate helper, a process of its
own, so it can take the time it needs. Then: do it on macOS too, and make it a small program of
its own, not a mode of the big helpers — the Unix philosophy, one program doing one thing.

**Decision:**
- **`voice-screen-reader`, one small program on each platform.** It serves `readScreen` and
  nothing else: macOS `VoiceScreenReader` (`ScreenReaderService` in `VoiceMacOSKit`),
  `voice-screen-reader.exe` (`native/windows/src/screen_reader.cpp`) and `voice-screen-reader`
  (`native/linux/src/screen_reader.cpp`). It takes no arguments and needs no microphone, hotkey,
  input session or portal. `voice-macos`, `voice-windows.exe` and `voice-linux` no longer serve
  `readScreen`. Only the walk is per platform (Accessibility, UI Automation, AT-SPI); the
  exclusions, the redaction and the viewport rules are the shared code (ADR-DESK-045, 046, 047).
  On Linux the reader keeps its own record of what has focus, and the AppArmor profile lets it
  leave the app's profile as `voice-linux` does, since AT-SPI accepts only unconfined peers.
- **The app owns the reader's lifetime** (`ScreenReader`, `src/main/native/screenReader.ts`, over
  a `HelperClient` named `voice-screen-reader`). It starts with the app and ends at quit
  (`stopTimeout`, amended 2026-12-23 below). A new read while
  the last is still going, or a read past `screenReaderTimeout` (the longest a recording runs), kills
  the reader and starts it afresh (`HelperClient.restart`), so a stuck provider never holds a read
  back or keeps a process alive. A read that answered, refused or ended with the process leaves it
  running. A reader started afresh takes requests only after its start-up focus lookup has run
  (on Linux), so the read that replaced another finds the window in front; if that lookup found
  nothing, the read answers null at once rather than waiting.
- **What waits for a read is bounded by the caller, not the reader.** A dictation takes the read
  only if it is done `contextWait` after the release; agent mode, which needs the whole read (its
  selection decides between Edit and Compose), waits `agentScreenWait` (5 s) and then goes on
  without the screen.
- **No terminal cap on Windows and Linux.** The terminal read's time limit is gone (Windows
  `terminalReadBudgetMs` unbounded, and the reader has no watchdog; Linux `withoutDeadline()`); an
  ordinary window's walk keeps its 1.5 s budget, which bounds how much it collects, not a wait.
  macOS keeps its walk budget as before.
- **Consequences:** one more helper process on each platform. Window tokens are each process's
  own, and `readScreen` takes none, so nothing passes between the reader and the main helper. On
  macOS the reader is the app's child, so it reads under the app's Accessibility permission, as
  `voice-macos` does.

*Amendment (2026-10-05, with ADR-DESK-052):* while GNOME holds the keyboard for Right Alt, the window
in front has no focus. The Linux reader asks the extension (`Holding`), as the helper does, so a read
made during the hold still reads that window; the Shell itself is never read.
Known limitation, accepted by the owner (2026-10-05): a reader *started* during the hold, because
the app restarted it for a read that superseded a still-running one, finds no focused window to
start from, so that one dictation gets no screen context (and agent mode offers Compose rather than
Edit). The next dictation reads normally.

*Amendment (2026-10-06, owner direction): no screen read has a time limit.* The shared walk's 1.5 s cap
(`timeBudgetMilliseconds`, and the `elapsed` the helpers sent with each `stop`) is gone from the
core and every helper; only the node budget (5,000) and the text budget stop a walk. A read runs
in the reader while the user speaks, the caller decides how long to wait for it (above), and the
cap cut Chrome reads short (it fell back to slow paths and left most of a long page unread); on the Mac, whole
reads finish in 300–1,500 ms. On Windows a read takes longer where the provider is slow: in the
test VM each look through 5,000 elements took about 3 s, and a focused element that size about 12 s,
past the dictation's wait (`contextWait`, 500 ms) and agent mode's (`agentScreenWait`, 5 s), so that
dictation gets no screen context where the cap used to give it part of one. Nothing bounds a read's
time but its counts and the provider's speed: a page built to be slow to read can keep the reader
busy until the next read restarts it or `screenReaderTimeout` (600 s) ends it, and a node's
children come in one call whatever their number. The reader is its own program, so a dictation
never waits on it longer than its own wait. This replaces the terminal-only exception above: Windows drops
`terminalReadBudgetMs` and every time check in the walk and its caret sources, and Linux drops
`withoutDeadline()`. What is not a screen read keeps its own bound: on macOS the look for an
excluded page before a field read for corrections (`focusedFieldPageScanBudget`, 0.2 s), on Windows
that read's looks (`focusedFieldPageScanMs`, 200 ms) and the look through what holds a page's selection
(`contextSelectionScanMs`), and on Linux the whole field read (`fieldReadMilliseconds`, 1.5 s, the
time it had before).

**Amendment 2026-10-07 — a terminal's field read runs in the helper, within a field read's time.**
Correction learning in a terminal reads its viewport in voice-windows and voice-linux (and the Mac
helper), as the box around the cursor (ADR-DESK-038, amended 2026-10-07); the screen read stays in
voice-screen-reader. That read is bounded as every field read is (1 s on Windows, 1.5 s on Linux),
and one out of time gives no field, so it holds up a caret placement or a paste at most that long.

**Amendment 2026-10-07 (later) — the focused field is read by a program of its own,
`voice-field-reader`, on every platform.** On Windows and Linux the overlay could appear 1–1.5 s
after the dictation key: `voice-windows.exe` ran `caretAnchor`, `insert` and `focusedFieldValue` one
at a time on one worker thread, and `voice-linux` served every request from one loop, so the caret
lookup at the key's press waited behind a correction watch's field read (a watch reads the field
every `correctionPollInterval` for `correctionWatchDuration` after each paste, and a terminal's read
takes up to the limits above). `voice-macos` answered each request in a task of its own, so the Mac
never waited: the platforms differed. Owner, 2026-10-07: the same architecture on every platform, not
a per-platform one — a separate program, a screen reader and a focused-field reader, sharing code.
- **`voice-field-reader`, one small program on each platform**, beside `voice-screen-reader`: macOS
  `VoiceFieldReader` (`FieldReaderService` in `VoiceMacOSKit`), `voice-field-reader.exe`
  (`native/windows/src/field_reader.cpp`) and `voice-field-reader` (`native/linux/src/field_reader.cpp`).
  It serves `focusedFieldValue` and nothing else (it served `frontmostApp` too until the 2026-10-08
  change below), with the same code the helpers
  ran (`SharedRequest.fieldValue`, `Automation::fieldValue`, `focusedRead`, the shared core's bound
  and redaction). `voice-macos`, `voice-windows.exe` and `voice-linux` no longer serve
  `focusedFieldValue`, so a caret placement or a paste never waits behind a field read.
- **The watch's target is the field reader's own.** A watch asks the field reader what is in front
  as it starts (`FieldReader.target`, just after the paste) and reads that window or process: on
  Linux window tokens are each process's own, and the same rule holds on every platform. The
  dictation no longer hands the watch its target. A window that took the front between the paste and
  that question is watched instead; its field does not hold the pasted text, so nothing is learned.
  *Superseded 2026-10-08 (below): that window can hold the same words.*
- **Changed 2026-10-08 — the watch is bound to the paste's own target, by an identity both helpers
  share.** A review of the change above found its last sentence wrong: a window switched to in the
  moment after the paste can show the same words (the same message open in another window, a
  draft beside a preview), and its edits were then learned as corrections of the dictation. As before
  the field reader, the dictation hands the watch its target: the main helper's `frontmostApp` at
  key-down (`targetApp`), which the paste was just checked against (`DictationController.deliver`;
  `CorrectionWatch.watch(target, …)`), and the field reader reads that one only. The two programs name
  it by an identity both have: the app's process on macOS (`pid`, as before), the window's handle on
  Windows (`window`, the HWND `voice-windows.exe` names, passed through), and on Linux, where a window
  token is each process's own, the window's process: `voice-linux`'s `frontmostApp` replies
  `{window, pid}` (the pid its focus record already took from AT-SPI), the app keeps the pid of the
  last reply's window (`LinuxSystem.appOf`) and maps the paste's window token to it (`FieldReader`'s
  `identity`), and the reader reads only while the window in front is that process's
  (`focusedRead` checks `pid` against its own focus record before reading, and the window in front
  again when the read ends). A token
  with no known process reads nothing. The field reader no longer serves `frontmostApp` on any
  platform. A read asked while another is still going (a superseded watch's) restarts the reader, as
  the watch's start did. Accepted by the owner (2026-10-08): on macOS and Linux the identity is the
  app, not the window, so two windows of one app switched between within a moment of the paste can
  still mix, as on the Mac before; Windows names the window.
  *Amended 2026-12-13 (#464):* the paste's target is now the key-down capture (`captureTarget`, which
  names the window and its process on every platform), and the field reader is asked by that capture's
  process (`TargetWindows.appOf`). `LinuxSystem.appOf`, `LinuxSystem.frontmostApp` and `voice-linux`'s
  `frontmostApp` are gone, and `voice-windows`'s `frontmostApp` too; the reader's own check (`focusedRead`, `pid` against its focus record) is
  unchanged.
- **The app owns its lifetime as it does the screen reader's** (`FieldReader`,
  `src/main/native/fieldReader.ts`, over a `HelperClient` named `voice-field-reader` with
  `stopTimeout`): started with the app, ended at quit; a watch that starts while a read is still
  going, or a request past `fieldReaderTimeout` (`correctionWatchDuration`), restarts it. On Linux it
  takes requests only after its start-up focus lookup, as the screen reader does. The AppArmor
  profile lets it leave the app's profile (`Ux`) as the other helpers do.
- **The field read's own limits stay** (Windows' `focusedFieldPageScanMs` and `terminalFieldReadMs`, Linux
  `fieldReadMilliseconds`, macOS `focusedFieldPageScanBudget`): they bound how hard a read every half
  second works a slow app. On Windows the read no longer runs under `voice-windows.exe`'s 2.5 s
  watchdog; the app's timeout ends a stuck one.
- **Consequences:** one more helper process on each platform. Where the amendment above says a
  terminal's field read runs in the helper, it now runs in `voice-field-reader`; its time limits stand.


**Amendment 2026-10-25: a read the app stops waiting for answers with what it has read so far.**
Owner: "because it's a separate process ... we should be able to just provide the app with whatever
is read so far." With the whole window read (ADR-DESK-016, 2026-10-25) a large page takes longer,
and a read that missed the caller's wait used to give nothing.
- **Wire.** The app numbers its reads (`readScreen {..., read}`, from 1). When the caller's wait
  (`contextWait`, agent mode `agentScreenWait`) runs out, `ScreenReader.stop` sends
  `readScreenStop {read}`, a request of its own whose reply is null, and the caller waits as long
  again for the answer. The read ends at its next element and answers with what it has, laid out,
  checked and redacted by the same path as a whole read. Its summary says `stopped: asked`.
- **The rule, once, in Rust.** `read` is validated by the core (`voice_core_request_json`,
  `request-cases.json`), and which read a stop reaches is the core's too (`read_stops.rs`,
  `voice_core_screen_read_stop` / `voice_core_screen_read_asked`): a stop asks that read and every
  read numbered before it; a read numbered after the highest stop, or with no number, is never asked,
  so a stop that arrives late never cuts the next read short. The state is atomic: stops arrive on
  the reader's input thread while the walk asks on its own.
- **What a stop cuts short.** The walk, at its next element, and the walk's own looks inside a part
  it would read whole (not seen whole, so the part is withheld behind the marker), and the census
  for passwords before a range is read (fails closed). Never the checks before the walk for an
  excluded page: a stop there would let a page go unlooked-for.
- **Each reader keeps reading requests while it reads.** macOS already served each request on its
  own task. Windows reads on a worker thread with its own COM, one read at a time, while the main
  thread reads stdin and answers stops. Linux must read on the GLib main loop (AT-SPI), so a thread
  of its own reads stdin, answers `readScreenStop` there and forwards every other line through a pipe
  that takes stdin's place for the loop's `Channel`.
- **The whole window's read (ADR-DESK-016's two reads).** `readScreen {..., wholeWindow: true}` is
  a read like any, numbered after the read of what the window shows, which it starts after: a stop
  the dictation sends for the first never reaches it. Agent mode's `screen_read` waits
  `agentScreenWait` for it, then stops it and waits as long again, as for the screen. Stopped before
  it has started (the first read still going), it is not started: the first read is stopped, and its
  answer is the whole window's. `readScreenStop` carries no scope (the helpers pass `read` alone to
  the core). The whole window's request names the first read (`sameWindowAs`): the helper reads it
  only of that read's window while it is still in front, and answers null otherwise (ADR-DESK-016,
  "The same window, or none").
- `screenReaderTimeout` stays as the process's end for a provider that never answers at all (a stop
  cannot interrupt a call the provider holds); it is no budget on the read.
- **Measured cost (Windows 11 ARM64 VM, 2026-10-25).** Over 25 reads of the Electron test page
  (119 elements read, 89 before the change) the median read was 370-580 ms against main's 290 ms;
  the VM's own load moved both by 3x between runs. A UIA look over the whole 100,000-element budget
  took one to six minutes (about 0.65-3.7 ms an element, cross-process), so on a very large window
  the stop, not the budget, is what ends a dictation's read. The CTest cases that walk the whole
  budget run as `voice-privacy-budgets`, apart from `voice-privacy-provider`.


**Amendment 2026-10-26: the macOS reader owns captured AX window identities and guarded keys.**
Public AX APIs do not serialize an `AXUIElement` between processes. A token retained by
`voice-macos` alone therefore cannot identify the same window in the separate screen reader.
`voice-screen-reader` now retains the captured AX window, with a per-capture UUID that never
resolves in a restarted reader. It observes app activation/deactivation and same-app focused-window
changes, keeps the last external window before Voice, reads the retained window, and raises and
checks it before Cmd-V. It validates that the retained AX element still belongs to the app's live
window list; neither titles nor geometry identify windows.

Clipboard ownership remains with `voice-macos`: `preparePaste {text, operation, deadline}` validates its lifetime immediately before offering the text and returns
its pasteboard change count (`transaction`); `pasteTarget {target, transaction, deadline}` in the
reader restores and checks the exact window and clipboard generation immediately before key-down;
`finishPaste {operation}` in the system helper schedules the existing ownership-checked restore.
The operation id is known before preparation, so the main process finishes even an unknown acknowledgement
outcome, and cancellation can end an operation before its queued preparation runs. The native writer
independently expires an outstanding offer and schedules the same ownership-checked restore if the
acknowledgement or finish message is lost; an expired preparation cannot overwrite a newer copy.
`cancelPaste {target}` records cancellation off the main actor, so a blocked AX lookup cannot hide
it from the final key-down guard. The key-up still completes once key-down was sent.

This adds two local pipe round trips to a macOS paste and lets a restarted reader invalidate a
pending paste. That identity loss produces the existing not-pasted note. The read remains isolated
from the microphone and system clipboard work; a superseded busy reader is restarted **before** a
new target is captured. No private AX window-id API, new service, or persistent user data is added.

**Amendment 2026-11-06: on Windows, the look for a password inside a field is bounded by its elements alone.**
The field read's look through the focused field for a password element (`safeTextSubtree`, the
core's protected `census`) had 200 ms. A browser's rich editor never fits that: in the Windows 11
ARM64 test VM the look through Chrome's and Edge's CodeMirror and contenteditable editors took
about 300 ms to 1.4 s for 457 to 604 elements, and 0.9 to 3.4 s for 1,250, at about 1 to 2 ms an
element, longer as the machine got busier. Every such read was refused (`{value: null}`), and a
refused read ends the correction watch, so corrections in a browser editor were never learned.
- **Decision:** that look has no time limit, as a screen read has none (above): it is bounded by
  the core's element budget (`nodeBudget`) and, past that, by the app's `fieldReaderTimeout`,
  which restarts a reader still busy. A time limit refuses the same field on a slow machine that
  a fast one reads, and how many elements a field holds does not change with the machine.
- **Unchanged:** the field read's looks for an excluded page (200 ms, from the focus up and
  across the window) keep their limit. Running out there lets the read go on (ADR-DESK-047), so
  that limit only bounds the work and never refuses a field; without it each read would look
  through the whole browser window. `terminalFieldReadMs`, `contextSelectionScanMs`, Linux's
  `fieldReadMilliseconds` and macOS's `focusedFieldPageScanBudget` are unchanged.
- **Consequences:** after a dictation into a large editor, the correction watch's reads, one at a
  time half a second apart, each take as long as the look needs. A slow provider is asked for its
  elements for longer, never for more of them.

**Amendment 2026-12-12: on Windows, a look's elements come from one copy call, bounded in time.**
On Windows, each element a look asks UI Automation for is a call into the browser's process. In the Windows 11
ARM64 test VM, on the browser pages (Edge and Firefox, 933 looks for a password inside a field), walking element
by element took 118.6 s in all: 2.4 s for a 1,250-element editor. Asking each parent for its children in one call
saved nothing (one call per element still, since each element must be asked for its children). One raw-view subtree
copy per look, carrying each element's password flag and control type, took 13.5 s in all: 0.3 s for the same
editor. The checks before a read's walk took a median 4.7 s (at most 12.7 s), far past the app's `contextWait`, so
on a long page a dictation had no screen context.
- **Decision:** a look (`LookTree`, `native/windows/src/look_tree.h`) gets its elements from ONE call:
  - the first time it asks for an element's children, it copies that element's whole raw-view subtree with the
    metadata the checks read;
  - the shared walk then reads the copy;
  - only a document is asked what page it is;
  - the rules stay the Rust core's (ADR-DESK-054); no provider-side search replaces them.
- **The bound:** that one call cannot be stopped partway, so it gets a time limit, IUIAutomation2's per-call
  `TransactionTimeout`, set for that call only:
  - a look with a time limit passes on what is left of it;
  - a look with none passes `lookCopyMs`, the app's `fieldReaderTimeout`, so the copy never refuses a field the
    app would still have waited for (the 2026-11-06 amendment stands);
  - a copy that runs out of time ends the look not seen whole, as running out of time always has;
  - the element budget (`nodeBudget`) cuts the walk through the copy as it cut the walk through the provider;
    the copy itself is the whole raw-view subtree, bounded only by its time limit.
- **Not for a look that never goes inside a page:** a field read's look over its window (on every correction
  poll, ADR-DESK-047) walks live, element by element, in the same time as before. A copy of the window would have
  the browser serialize every page in it, which that look skips.
- **Trade-offs:**
  - a stop (`readScreenStop`) now waits for a copy call in flight, at most its time limit. At the measured rate,
    about 24 s for a field at the full element budget, where a stop used to land between elements; a new read
    restarts the busy reader, as before;
  - the copy holds the whole raw-view subtree in the reader while the look lives;
  - every helper's UI Automation client (`voice::Automation`: the reader, the field reader, and voice-windows' caret
    lookup and paste focus checks) is now a `CUIAutomation8`, for IUIAutomation2. That also ends any call a provider
    never answers at UI Automation's default time limits (2 s to connect, 20 s a call), instead of waiting forever.
- **Privacy (owner ruling 2026-12-12: structure yes, content never):**
  - the copy holds structure only, for every element in it: its place in the tree, its password flag and its
    control type. That includes the elements below a password element or an excluded page, which the walk
    element by element never visited.
  - it never holds a name, a value or text. The reader may come across content as it walks, but no content
    passes up beyond what the privacy rules already allow;
  - the shared walk still never asks for a password element's children, and refuses an excluded page as before;
  - the privacy fixture (`tests/privacy-fixture.cpp`) counts every content request on a protected element (name,
    value, text) as a forbidden read. It no longer counts moving into one, which is structure.

*Amendment (2026-12-23, #572): quitting waits for every helper to end, then 50 ms.*
- **Problem:** on Windows the app often stayed running after quitting, with no window: the released 0.7.6 in 11 of 30
  quits. What stayed was the main process, answering nothing, with its GPU and utility processes (115 to 150 MB)
  and a dead tray icon. No helper was left.
- **What the stacks of six stuck main processes show** (Windows 11 24H2 for ARM, build 26100.10248, Electron 45.8.2):
  Electron waits, with no time limit, for Windows to confirm a cancelled watch (`UnregisterWaitEx`): in four on a
  process (`uv__process_close`, as Node is taken down), in two on a registry key (`ObjectWatcher::StopWatching`, as
  a window closes). Windows' own pool threads were idle, and no other thread was seen to block them.
- **Not proven:** what sets it off. Our reading is that a helper ends at the moment another watch is cancelled.
  Waiting for the two readers only, with the others ending as the app quit, still left it running in 7 of 124;
  waiting for every helper did in 0 of 20, and only pausing 50 ms in 0 of 22.
- **Measured with both, as decided below:** 0 of 201 quits left it running on Windows 11 for ARM, and 0 of 201 on x64
  (GitHub's `windows-2025` runner, build 26100). So for each, at most about 1.5% of quits still can (95%). The released code left
  it running in 2 of 6 and 3 of 67 of the same runs, so x64 has the fault too, more rarely.
- **Decision:** at quit the app closes every helper's input, on every platform, and waits for all of them together to
  end, at most `helperStopTimeout` (1 s; the two readers ended within 9 to 43 ms when measured). Only a reader still running then is
  killed: a read stuck in a provider may never see its input close. Any other is left as before, since it may be
  writing. Then the last quit comes `quitPause` (50 ms) later. The wait runs beside the recordings'
  (`recordingsDeleteAtQuitTimeout`, 2 s), so the longest quit grows by the pause only (on macOS a slow restore of the
  Globe key comes before both, and with a stuck helper can add up to the 1 s). The update's restart quits the same
  way, and the Windows installer gives the app about 1.3 s, more than the limit and the pause, before it ends it.
- **Known limits:**
  - programs run once for one task (an update's signature check, a file search, a calendar or contacts request) are not
    waited for;
  - a helper still running at the limit can end as the app quits, so that rare quit can still leave the app running;
  - a process an earlier version left behind stays until the computer restarts, unless starting the app again
    replaces it, as it does for most of them.
