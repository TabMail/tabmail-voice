## ADR-DESK-069: The dictation key is recorded by the helper that holds it

**Context:** Users can choose their own dictation key (#75): any key, or a key with modifiers. The key is held by a
native helper (macOS's event tap, Windows' low-level keyboard hook, GNOME's extension), which sees key codes, scan
codes, modifier masks and synthesized events. A first build recorded the key in Chromium instead and translated
Chromium's view into what each helper would see, with lists of what each system does with which key. Every defect
review found was a case where that translation and the helper's own observation disagreed (a key, a layout, a
modifier, a synthesized event, a focus change), and the cases cannot be listed.

**Decision:** the helper that holds the key also records it, in the same event stream, and answers every question
about it. The app asks and shows; it predicts nothing.
- A recording is one request to the hotkey helper, which captures one key while Voice's own window is in front and
  replies once: the key, a refusal with its reason, what the key types and loses, and whether it can be held (a trial
  hold). The helper decides what a key is; the app stores the helper's binding without reading it.
- The contract, the same for every helper: `captureKey {deadline}` (seconds from now) replies once, as the capture ends:
  `{ended: "key", hotkey, keyCode, modifiers, modifierKey, held, loses, label?, types?}`, where `hotkey` is a built-in
  id when the key is one and otherwise the helper's binding (macOS: `macos:<key code>:<modifiers>`; Windows:
  `windows:<virtual key>:<scan code>:<extended>:<modifiers>`), which `configure`
  takes back unchanged; `{ended: "refused", refusal}`; `{ended: "unavailable", reason}` (as `configure`'s); or `{ended:
  "cancel" | "deadline" | "focusLost"}`. `captureCancel` ends one, as does a newer `captureKey`. `configure`'s answer
  says `canRecord`. Modifiers are the shared core's bits (Control 1, Alt 2, Shift 4, Meta 8); `label` and `types` are
  what the key types alone and with them, on the current layout, only when printable. Each helper builds this reply from
  the core's outcome, mask and loss.
- A recorded key is the physical key, matched as each helper sees it: macOS by key code, Windows by scan code and
  extended flag (by virtual key for a key Windows gives no scan code), so it stays the key after a layout switch; its
  `label` shows the key as it was recorded.
- The rules that do not depend on the OS are the shared core's (ADR-DESK-054, `native/shared/rust/src/capture.rs`):
  when a recording ends and what it ends as, the gestures a key loses, what the modifiers held at a recorded key's
  press make of it, and that its repeats and release stay the hotkey's. Each helper runs the shared cases.
- The app's own keystrokes are told apart by where they came from, never by which key they are: Windows'
  injected-input flag, a stamp on the events the macOS helper posts, and on GNOME a source device with no device
  node (the virtual keyboard behind the paste).
- Whether the helper holds the key is its answer too: `{hotkey, held, reason}` for every `configure` (and Ubuntu's
  `requestHotkey`), sent first as a `hotkeyState` event and then as the reply, and again as an event whenever the
  helper sees it change. The reason is what the OS said (`needsAccessibility`, `hookFailed`, `needsShortcutPermission`,
  `needsGnomeIntegration`, `altGr`, `taken`). The app keeps the last answer for the key it last asked for and reads
  the events only: a reply settles after any event that followed it.
- A refusal or a loss is said before the key is saved. A key that stops working is kept and shown as needing setup.
- The Win key on Windows (`systemKey`) and GNOME's overlay key are refused, as is a key typed with AltGr on Windows
  (`altGr`: it types a character there). A recording takes one key; "Record again" tries
  another.

**Status:** built in steps. The shared rule comes first; then the app's own keystrokes, the hold state as a reply,
each helper's recording (macOS first), and the app's recorder.

**Trade-offs:**
- More native work in three helpers and the GNOME extension, less TypeScript.
- A recording takes the keyboard at hook level while it lasts, bounded by Voice's own window being in front and a
  deadline.
- macOS records only with Accessibility granted; Windows never sees Ctrl+Alt+Del or Win+L; other Linux desktops do
  not record.
