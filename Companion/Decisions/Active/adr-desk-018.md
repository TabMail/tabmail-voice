## ADR-DESK-018: Debug mode, only for allowed accounts

**Context:** Owner, 2026-09-26: the menu's Start Dictation and debug items (Play Last Recording,
Show Last Screen Context, Show Log File) should show only in debug mode; debug mode is the
"Use development server" switch, and that switch should show only to the allowed debug accounts.

**Decision:**
- `DebugAccess` allows the same accounts as iOS `DebugModeManager`: the `tabmail.ai` domain and its
  short list of named addresses, compared case-insensitively.
- The Settings switch is now "Debug mode" (stored as `debugMode`), shown only while an allowed
  account is signed in. Debug mode is on only when the switch is on AND the account signed in is
  allowed (`AppSettings.isDebugMode(for:)`); a switch left on does nothing once another account, or
  none, is signed in.
- Debug mode sends dictation to the development server, and is part of the settings snapshot read
  at key-down (ADR-DESK-017, `dictation(for:)`).
- The menu shows Start Dictation and the debug items only in debug mode. A Stop for a recording in
  progress stays whatever the mode, so a recording can always be stopped (ADR-DESK-010). The debug
  items are also compiled only into debug builds, as before.

**Consequences:**
- Everyone else dictates with the hotkey only; the menu keeps setup, Welcome Guide, Settings and Quit.
- The old `useDevelopmentServer` switch isn't carried over: debug mode starts off once.

**Amendment, 2026-10-27 (owner: "show them in release builds when debug mode is on"):** the sentence
"The debug items are also compiled only into debug builds" no longer holds. The menu's Play Last
Recording, Show Last Screen Context, Show Smoke Test Tip and Show Log File exist in every build and
show while debug mode is on (the switch on AND an allowed account, `AppSettings.isDebugMode`, the
`MenuState.debugMode` the tray reads), and in none while it is off.

- **The invariant:** a debug item and the data behind it exist in a release build only while debug
  mode is on.
- **The last recording** (`TabMail-last-dictation.wav` in the temporary folder) is kept per dictation
  from the settings snapshot taken at key-down (`DictationSettings.keepsRecording`, ADR-DESK-017): a
  switch changed during a hold applies from the next dictation. With debug mode off nothing is
  written, in a debug (unpackaged) build as well as a release one.
- **Turning debug mode off deletes the file** (the privacy-safe choice), as does signing out or
  signing in to an account that is not allowed, and so does a launch with debug mode off (the switch
  or the account changed while the app was closed). Deleting and writing run in order
  (`LastRecording`), so a recording still being written when debug mode goes off is removed after it
  lands. A dictation that started with debug mode on but ends after it went off keeps nothing: the
  delete is the one place a change of debug mode applies mid-dictation, because "off" is a privacy
  action (`LastRecording.follow`). The last screen context, held in memory, and the sample tip are
  dropped the same way, and the windows showing them are redrawn.
- The file is created for this user alone (mode 0600), over nothing: an existing file or symlink at
  that name is removed first and never written through (the temporary folder is shared on Linux).
- The debug log file (ADR-DESK-015) is NOT deleted when debug mode goes off; it stays for the owner
  to read and rotates by size. Owner, 2026-10-27, decided: keep it ("having those logs is fine. This
  is really debug mode, and it's only something that you can turn on if you are our developers").
- **Show Log File** offers the file debug mode writes (ADR-DESK-015; on macOS
  `~/Library/Logs/TabMail Voice/TabMail Voice.log`, elsewhere Electron's `logs` folder).

**Amendment, 2026-10-29 (owner: "make dictation clean up all local recordings when exiting so that
they do not accidentally linger ... random filename inside the shared folder, which we delete all
when exiting ... if any two accidentally race and one cannot delete because it's already deleted, it
should be fine (silent ignore)"; "each recording should not overwrite"):** the one fixed file in the
temporary folder is replaced by a folder of recordings.

- **The invariant:** no recording overwrites another, and none outlives debug mode or the app's run.
- **Where:** `Recordings` (`config.debugRecordingsFolderName`) in the app's own per-user data folder
  (`app.getPath("userData")`), not the system temporary folder, created for this user alone (mode
  0700). Each dictation kept in debug mode is its own file under a random name (`randomUUID`,
  created `wx`, mode 0600). Play Last Recording plays the newest this run kept.
- **When they go:** every recording in the folder is deleted when debug mode goes off (as before, at
  once), at quit (`before-quit`, waiting at most `config.recordingsDeleteAtQuitTimeout`, 2 s, so
  quitting never hangs), and at launch, whatever debug mode is, for what a crash or a force-quit left
  (`LastRecording.open`, `close`, `follow`). The file earlier versions kept
  (`TabMail-last-dictation.wav` in the temporary folder) is deleted at launch too.
- **One way to delete** (`removeQuietly`): a recording already gone is fine and says nothing, so two
  cleanups racing over the same files both succeed; any other failure is logged with `log.error`
  (its error type only, no path), never thrown or shown.
- The census found no other audio written to disk: the controller's `keepRecording` (debug mode only)
  is the one writer; the microphone check, onboarding and the native helpers keep audio in memory.

**Amendment, 2026-12-14, dev environment (debug mode signs in at the dev project):** the development servers live on
the dev domain (`api.tabmail.dev`, `sync.tabmail.dev`) and accept only sessions from the dev sign-in project,
so debug mode also picks where an account signs in. `AuthClient` asks for each call's project by email:
`AppSettings.isDebugMode` of the email being signed in for `sendCode` and `verify`, then of the session's own
email for `refresh` (`config.developmentAuth` when on, `config.productionAuth` otherwise).

*Amended by ADR-DESK-070 (2026-12-17):* signing in goes through the website; its project is the stored switch's
snapshot at start, checked at the end against the project the session's own email uses. The refresh is unchanged.

- **Why the email and not only the switch:** with no account signed in `isDebugMode(null)` is false, so a
  switch left on by an allowed account must not send any other account to the dev project. The email typed
  into sign-in is known at the first request, so the same rule applies to it.
- **Switching debug mode signs the account out first** when the change moves it to the other environment
  (`setDebugMode`): a session's tokens belong to the project that issued them and never go to the other
  environment's servers. The user then signs in again, at the project the switch now names.
- **A switch left on while signed out can always be turned off:** it is shown then, and turning it off is
  accepted from anyone (turning it on still needs an allowed account signed in). Otherwise a staff install
  with the switch on, signed out, would send its own email to the dev project with no way back.
- A dev sign-in needs an account in the dev project (dev rows are not copied from production).
- The switch is stored under a new key (`debugModeDevProject`), as the `useDevelopmentServer` switch was retired: an
  install that had debug mode on holds a production sign-in, so every install starts with it off once, and turning
  it on signs out first.
- Only the dev project's publishable key ships, never a secret key.
