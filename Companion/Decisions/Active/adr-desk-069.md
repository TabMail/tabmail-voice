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
  `windows:<virtual key>:<scan code>:<extended>:<modifiers>`; GNOME: `gnome:<X key code>:<modifiers>:<the key's own
  modifier bit, 0 for a key that is none>`), which `configure` takes back unchanged; `{ended: "refused", refusal}`; `{ended: "unavailable", reason}` (as `configure`'s); or `{ended:
  "cancel" | "deadline" | "focusLost"}`. `captureCancel` ends one, as does a newer `captureKey`. `configure`'s answer
  says `canRecord`. Modifiers are the shared core's bits (Control 1, Alt 2, Shift 4, Meta 8); `label` and `types` are
  what the key types alone and with them, on the current layout, only when printable. Each helper builds this reply from
  the core's outcome, mask and loss.
- A recorded key is the physical key, matched as each helper sees it: macOS by key code, Windows by scan code and
  extended flag (by virtual key for a key Windows gives no scan code), GNOME by X key code (the extension holds it with
  one Mutter accelerator per modifier mask the core makes it the key, or the key in agent mode), so it stays the key
  after a layout switch; its `label` shows the key as it was recorded (on GNOME only for a key recorded alone: the
  Shell reports what a press types, not what the key types without its modifiers).
- The rules that do not depend on the OS are the shared core's (ADR-DESK-054, `native/shared/rust/src/capture.rs`):
  when a recording ends and what it ends as, the gestures a key loses, what the modifiers held at a recorded key's
  press make of it, and that its repeats and release stay the hotkey's. Each helper runs the shared cases.
- The app's own keystrokes are told apart by where they came from, never by which key they are: Windows'
  injected-input flag and a stamp on the events the macOS helper posts, which then pass the hook or tap untouched.
  **GNOME differs (master ruling, 2026-12-13):** a key the Shell holds is a Mutter accelerator, which takes the press
  from every device, so no check of the device could let Voice's own paste through. Instead a recording refuses the
  paste chords themselves (Control+V and Control+Shift+V, by keysym, as the paste sends them) and the chord's first
  press, Left Control alone, as `notHoldable`, so no recorded key is ever the paste, and the Shell checks no device:
  the on-screen keyboard and a remote-desktop session press the dictation key too. A virtual keyboard has no device
  node, which is how it would have been told apart. The limit: the refusal reads the layout of the recording, so on a
  second layout a recorded Control chord whose key types `v` there is the paste (Control+period recorded on US,
  pasting on Dvorak), and so is one recorded on a non-Latin layout whose key types a letter of its own there but `v`
  on the Latin layout the paste uses (the Russian layout's V key); Record again on that layout. Refusing every key that types `v` in any layout would need the
  whole keymap, which the Shell does not give.
- Whether the helper holds the key is its answer too: `{hotkey, held, reason}` for every `configure` (and Ubuntu's
  `requestHotkey`), sent first as a `hotkeyState` event and then as the reply, and again as an event whenever the
  helper sees it change. The reason is what the OS said (`needsAccessibility`, `hookFailed`, `needsShortcutPermission`,
  `needsGnomeIntegration`, `altGr`, `taken`). The app keeps the last answer for the key it last asked for and reads
  the events only: a reply settles after any event that followed it.
- A refusal or a loss is said before the key is saved. A key that stops working is kept and shown as needing setup.
- The Win key on Windows (`systemKey`) and GNOME's overlay key (Mutter's `overlay-key`, refused at its press: its
  release never reaches a recording) are refused, as is a key typed with AltGr (`altGr`: it types a character there;
  on GNOME AltGr itself, `ISO_Level3_Shift`, refused at its press). On GNOME the lock keys are `notHoldable` (Mutter
  toggles a lock even for a key it holds), as is a key beyond the X range (8 to 255: the binding names an X key code, and whether Mutter can hold a
  longer one is unmeasured; a modifier there is only a chord's mask, and records, and a key there that types F8, F9 or
  Right Alt records as that built-in), and any key no binding names (the Escape or Space key remapped to type something else,
  Right Alt's key typing Left Alt), so `configure` takes back every key a recording gives. A
  recording takes one key; "Record again" tries another.
- **One holder on GNOME (amended 2026-12-13, #494).** Where GNOME integration is supported (every state but
  `unsupported`, so also before it is turned on and while the app checks), the extension holds F8 and F9 too: by X key
  code (74, 75) with the masks of the key alone (dictation, and Shift for agent mode), through the same `SetKey` as a
  recorded key, and the helper answers by the built-in's name. The app says which holder in `configure`
  (`shell: true|false`, the same test that offers Right Alt) and configures again when it changes; the portal binds F8
  or F9 only where `shell` is false. Before integration is on, F8 answers `needsGnomeIntegration` as Right Alt does,
  which the keyboard permission already required. So a recorded chord on the same key (Shift+F8, Control+F8) meets
  only bindings of this one holder (the trial hold counts the extension's own as holdable), and switching keys is one
  request. Two holders would race: Mutter resolves the portal's keysym and the extension's key code to one combo, and
  the portal lets its bindings go some time after its session closes, with no signal to wait on. The portal's
  Control+Shift cancel binding is not kept: Escape and Space are the extension's recording keys during every
  dictation (ADR-DESK-052). The limit: F8 is the key at code 74, as a recorded key is its key code, so a layout that
  moves the F8 keysym to another key no longer moves the dictation key (the portal bound the keysym).
- The app stores a recorded key as `{holder, binding, name, loses}`: the binding the reply gave, which `configure`
  takes back and nothing else reads; the name the app gives it at the recording, from the reply's key code, modifiers
  and `label` (a key-code table for keys that type nothing, else what the key types alone; on GNOME a chord's key by
  the letter it typed or its place on a US keyboard); the gestures it loses. A naming error gives a poorer name, never a
  key that doesn't work. A recorded key counts only where its holder records (the GNOME holder only while the
  integration supports that GNOME); elsewhere the default key is used and the stored one kept. Settings' recorder is a
  sheet over the whole window, so nothing else in Settings acts while it is up; it shows the helper's answer, one line
  per reason, refusal and loss (each a `Record` in `config.ts`, so a new one without a line does not compile), what
  the key types (only when every modifier held types text: Shift, and Option on macOS; a Command or Alt chord is a
  shortcut, though the OS's translation of it gives the plain letter), a common app shortcut (allowed with a line)
  and a system shortcut (refused), both by the key's name in config lists written as recordings name keys; the
  request waits the capture deadline in `config.ts` (10 s) plus a helper's answer time. Escape, Cancel and a click beside
  the sheet close it; nothing is held but the old key until Save. Under the key, Settings says the helper's own reason
  when it doesn't hold it.
- GNOME records in the Shell extension (version 6): a modal grab with no action allowed, so every key reaches the
  recording and nothing else acts on it, while a window of the app has the focus (the extension derives the
  requesting app itself, from the process that started the helper asking); each key event goes to
  `voice-hotkey`, which runs the core and ends it. A click ends it as `cancel` (no window gets a click under the grab);
  the focus changing, a Shell dialog or a lock as `focusLost`. The trial hold takes the key's accelerators and lets
  them go. `canRecord` is true on GNOME; other Linux desktops do not record, and an extension older than version 6
  answers a recording `unavailable` with `needsGnomeIntegration`. A recorded modifier key is held as Right Alt is
  (ADR-DESK-052): while it is down the Shell holds the whole keyboard, so it no longer acts as a modifier for typing.

**Status:** built (2026-12-13): the shared rule, the app's own keystrokes, the hold state as a reply, each helper's
recording, then the app's recorder.

**Trade-offs:**
- More native work in three helpers and the GNOME extension, less TypeScript.
- A recording takes the keyboard at hook level while it lasts, bounded by Voice's own window being in front and a
  deadline.
- macOS records only with Accessibility granted; Windows never sees Ctrl+Alt+Del or Win+L; other Linux desktops do
  not record.
