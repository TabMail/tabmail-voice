// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

/**
 * Every tunable number for the dictation flow lives here (no hardcoded values at call sites).
 * Durations are milliseconds unless a name says otherwise.
 */

import type { HotkeyHolder, HotkeyLoss } from "./hotkey/bindings.js";
import type { HotkeyHoldReason } from "./hotkey/hold.js";
import type { CaptureRefusal, CaptureStop } from "./hotkey/recording.js";

// MARK: Push-to-talk

/** The microphone starts booting at key-down, but the overlay appears only once the key has been
 * held this long. A shorter hold is an accidental tap: discarded, never shown. */
export const minimumHoldDuration = 250;
/** A tap (released within `minimumHoldDuration`) followed by another press this soon after its
 * release starts a hands-free dictation. */
export const doubleTapWindow = 400;
/** Longest the pill waits, from key-down, for the caret of the app the hold captured (`TargetWindows`):
 * past it, the pill shows at the pointer. Unloaded, the caret is known well before `minimumHoldDuration`;
 * under load the accessibility calls slow down, and the pill then waits for its place instead of
 * showing in the wrong one. */
export const caretPlacingTimeout = 750;

// MARK: Recording the dictation key (ADR-DESK-069)

/** How long a recording waits for a key before it ends by itself. */
export const hotkeyCaptureDeadline = 10_000;
/** Bounds on a recorded key as stored: the holder's binding, its name. */
export const recordedHotkeyBindingMaxLength = 100;
export const recordedHotkeyNameMaxLength = 100;

/** Why the helper refused a recorded key, one line each. */
export const captureRefusalLines: Record<CaptureRefusal, string> = {
  gestureKey: "Space switches modes while you dictate, so it can’t be the dictation key.",
  modifiersOnly: "Modifier keys pressed together can’t be the dictation key. Press one key, alone or with modifiers.",
  systemKey: "The system keeps this key for itself, so it can’t be the dictation key.",
  altGr: "This key types characters with AltGr on your keyboard layout, so it can’t be the dictation key.",
  notHoldable: "TabMail Voice can’t hold this key, so it can’t be the dictation key.",
};

/** How a recording ended without a key. */
export const captureStopLines: Record<CaptureStop, string> = {
  deadline: "No key was pressed in time.",
  focusLost: "Recording stopped because another window came to the front.",
};

/** Why the helper doesn't hold the dictation key, or can't record one: in Settings under the key ("Setup
 * needed"), and in the recorder. */
export const hotkeyHoldLines: Record<HotkeyHoldReason, string> = {
  needsAccessibility: "Your dictation key needs Accessibility access: allow it in Permissions.",
  hookFailed: "Windows didn’t let TabMail Voice watch the keyboard. Quit TabMail Voice and open it again.",
  needsShortcutPermission: "Your dictation key needs the shortcut approved: allow it in Permissions.",
  needsGnomeIntegration: "Your dictation key needs GNOME integration: enable it in Permissions.",
  altGr: "Right Alt types characters with this keyboard layout (AltGr), so it can’t be the dictation key. Choose F8 or F9.",
  taken: "This key is already in use by another app, so it can’t be held.",
};

/** A gesture a recorded key can't have, said before it is saved. */
export const hotkeyLossLines: Record<HotkeyLoss, string> = {
  shiftAgent: "Holding Shift with this key won’t start agent mode. Press Space while dictating to switch modes.",
};

/** A recorded key that types a character, said before it is saved: it is allowed, and the user knows what it costs. */
export function recordedKeyTypesLine(name: string, types: string): string {
  return `You won’t be able to type “${types}” while ${name} is your dictation key.`;
}

/** System shortcuts a recorded key can't be, by the name the recorder gives (`recordedKeyName`, so in its
 * modifier order): the key would stop them working. Only shortcuts a recording can end on are listed: Space and
 * Escape with any modifiers never record (the shared core refuses or cancels them), and Windows never shows its
 * hook Ctrl+Alt+Delete. */
export const reservedShortcuts: Record<HotkeyHolder, readonly string[]> = {
  macos: ["Command+Tab", "Shift+Command+Tab"],
  windows: ["Alt+Tab", "Alt+Shift+Tab", "Alt+F4"],
  gnome: ["Alt+Tab", "Alt+Shift+Tab", "Alt+F4", "Alt+F2", "Ctrl+Alt+Delete"],
};

/** The modifiers (the shared core's bits: Control 1, Alt or Option 2, Shift 4, Meta 8) that type text with a key:
 * the recorder says what a key types only when every modifier held is one of these. The others make a shortcut
 * the app in front gets, never text, though the OS's translation of the key with them gives a character (the
 * Command layer of a Mac layout, Alt on Windows and GNOME); Control+Alt as AltGr is already refused (`altGr`). */
export const textModifiers: Record<HotkeyHolder, number> = { macos: 4 | 2, windows: 4, gnome: 4 };

export function reservedShortcutLine(name: string): string {
  return `${name} is a system shortcut, so it can’t be the dictation key.`;
}

/** Shortcuts most apps use: a recorded key may be one, with a line saying so. */
export const knownAppShortcuts: Record<HotkeyHolder, readonly string[]> = {
  macos: [..."ACFNOPQSTVWXZ"].map((letter) => `Command+${letter}`),
  windows: [..."ACFNOPSTVWXYZ"].map((letter) => `Ctrl+${letter}`),
  gnome: [..."ACFNOPQSTVWXYZ"].map((letter) => `Ctrl+${letter}`),
};

export function knownAppShortcutLine(name: string): string {
  return `Many apps use ${name} as a shortcut. While it is your dictation key, they won’t get it.`;
}

// MARK: Audio

/** Recording format: 16 kHz mono 16-bit PCM (~32 KB per second of speech), uploaded as FLAC at about
 * half that. The microphone is captured at this rate directly. */
export const recordingSampleRate = 16_000;
/** The upload's FLAC encoding (`FLACEncoder`): samples per frame, and the most Rice partitions a
 * frame's residual is split into (2^order), as libFLAC's defaults. */
export const flacBlockSize = 4_096;
export const flacMaxPartitionOrder = 6;
/** Frames per live-meter interval (~85 ms at 16 kHz). LevelSampler groups native packets at this
 * shared cadence; the audio window also sends chunks this size. The envelope below is tuned for
 * ~12 readings a second. */
export const audioChunkFrames = 1_365;
/** Before upload the recording is scaled so its loudest sample sits this far below full scale (peak
 * normalization, `normalizePeak`), leaving headroom so nothing clips. Quiet microphones deliver
 * speech peaking 20–30 dB below full scale. Measured 2026-09-29 (`Scripts/stt-compare`, 10
 * recordings peaking at −22 to −29 dBFS, 3 runs each): at −3 dBFS the backend's model
 * (MAI-Transcribe-2) made 9.5 % word errors against 11.0 % unscaled, and a Whisper Large V3 host
 * that dropped most of the quiet speech (79 %) came down to 19 %. */
export const normalizedPeakDecibels = -3;
/** The most `normalizePeak` boosts (dB), so a recording of near-silence isn't raised into loud
 * noise. The quietest measured recording needed +26 dB. It never cuts a louder recording. */
export const maxNormalizationGainDecibels = 30;
/** Fixed loudness → 0…1 scale for the recording's peak-level diagnostics. */
export const levelQuietDecibels = -50;
export const levelLoudDecibels = -30;
/** Waveform (`LevelEnvelope`): per-chunk EMA weights. The room's noise and the peak envelope move
 * this fraction toward a reading on their fast side (the room down, the peak up)… */
export const envelopeFastAlpha = 0.5;
/** …and this fraction on their slow side (≈ 4 s time constant at ~12 chunks/s). */
export const envelopeSlowAlpha = 0.02;
/** Quieter than this is digital silence (the device starting): not yet hearing anything. */
export const silenceDecibels = -80;
/** Recording continues this long after the key is released, so the last word isn't clipped:
 * people tend to let go while still finishing it. It adds to every dictation's wait: owner,
 * 2026-09-29, 150 ms (was 300). */
export const releaseTailDuration = 150;
/** The debug log file (`isDebugLogging`) moves aside past this size, keeping one earlier file. Sized for
 * full content logging (ADR-DESK-015): a dictation logs its screen read several times. */
export const logFileMaxBytes = 50_000_000;
/** The folder, in the app's own per-user data folder, that keeps each dictation made in debug mode as
 * its own file under a random name ("Play Last Recording" plays the newest); emptied when debug mode
 * goes off, at quit and at launch. */
export const debugRecordingsFolderName = "Recordings";
/** The file in the temporary directory earlier versions kept the last recording in, deleted at
 * launch so it does not linger. */
export const earlierDebugRecordingFileName = "TabMail-last-dictation.wav";
/** Quitting waits at most this long for the recordings to be deleted (milliseconds); what is left
 * goes at the next launch. */
export const recordingsDeleteAtQuitTimeout = 2_000;
/** Recording stops and is sent automatically at this length (10 minutes). A recording longer than
 * the backend transcribes at once is sent in chunks (ADR-DESK-049). */
export const maxRecordingDuration = 600_000;
/** The longest recording sent as one request, never chunked: a spoken answer to the chat window's
 * question. The backend's model transcribes at most 120 s at once (backend ADR-022). */
export const maxUnchunkedDuration = 120_000;

// MARK: Long dictations (ADR-DESK-049)

/** The chunker reads the recording's loudness in frames this long (ms). */
export const chunkFrameDuration = 20;
/** A frame quieter than this fraction of the way from the recording's room level to its voice level
 * is quiet. The levels are the recording's own: these percentiles of its frames' loudness. */
export const chunkPauseLevel = 0.3;
export const chunkFloorPercentile = 0.1;
export const chunkSpeechPercentile = 0.9;
/** The voice level is taken over frames at least this far (dB) above the room level; with none,
 * nothing is speech yet. Quiet microphones measured 7–10 dB apart. */
export const chunkMinimumRange = 3;
/** A quiet shorter than this (ms) between louder frames, a gap between syllables or words, counts as
 * speech. */
export const chunkSpeechGap = 300;
/** A louder stretch no longer than this (ms) inside a pause is the room's noise (a click, the room's
 * own swing) and leaves the pause going: on a quiet microphone the room's frames reach a few dB over
 * the quiet line, so the owner's real pauses of a second or two had no second of frames all under
 * it (2026-10-03: 80–90% quiet, the rest a frame or two at a time) and were never cut at. Kept to a
 * plosive's burst, shorter than any vowel, as a cut must be in a pause for sure (owner, 2026-10-03:
 * "really high precision, even if some recall could be lower"). */
export const chunkPauseBlip = 40;
/** Whether a chunk is cut at a pause at all. Off (owner, 2026-10-07): cutting at pauses barely
 * sped up a long dictation's text and cost words, as people pause between words and sentences, so
 * a chunk is cut only at `chunkMaxDuration`. The pause rules below are kept for a later look. */
export const chunkCutsAtPauses = false;
/** A chunk is cut at a pause this long (ms; owner, 2026-10-03: "a second pause")… */
export const chunkPauseDuration = 1_000;
/** …once it holds this much speech (ms; owner, 2026-10-03: "only after 10s+"). */
export const chunkMinimumSpeech = 10_000;
/** With no such pause (every chunk while `chunkCutsAtPauses` is off), a chunk is cut at this length
 * (ms), so it and the overlap the next one starts with stay within the backend model's 120 s. */
export const chunkMaxDuration = 105_000;
/** That cut lands on the quietest window this long (ms) in the chunk's last `chunkForcedCutSearch`
 * (ms)… */
export const chunkForcedCutWindow = 300;
export const chunkForcedCutSearch = 5_000;
/** …and the next chunk starts this much speech earlier (ms; owner, 2026-10-03: "15s of non
 * silence"), but never more than `chunkMaxOverlap` (ms) earlier, so the join finds the same words in
 * both. */
export const chunkOverlapSpeech = 15_000;
export const chunkMaxOverlap = 30_000;
/** A chunk that fails on the server's side while the user is still dictating is tried again after
 * each of these waits (ms), the last repeating, for as long as the dictation goes on (owner,
 * 2026-10-03); after the release it gets `transcriptionRetryDelays` more, within `transcriptionDeadline`. */
export const chunkRetryDelays: readonly number[] = [1_000, 2_000, 5_000, 10_000];
/** Overlapping chunks are joined where their texts share a run of at least `chunkOverlapMinimumRun`
 * words, looked for among the last and first `chunkOverlapSearchWords` words of each. */
export const chunkOverlapSearchWords = 80;
export const chunkOverlapMinimumRun = 3;
/** A long dictation's joined text is polished once more as a whole if that takes no longer than this
 * (ms) after the chunks are in; else the chunks' own cleanups are pasted as they are (owner,
 * 2026-10-03: "a final polished pass if time permits… not longer than 5 seconds"), and never past
 * `transcriptionDeadline` after the release. */
export const chunkPolishTimeout = 5_000;
/** Longest the audio window may take to open the microphone before the dictation fails. */
export const microphoneStartTimeout = 5_000;
/** Longest a microphone prepare may take before it is logged as failed (ms). The helper is started
 * afresh after every dictation and prepares at once: its process start, first Core Audio calls and
 * engine on the default input took up to 4.9 s after the request in the debug log (on USB, built-in
 * and Bluetooth inputs alike), past `helperRequestTimeout`. No dictation waits on a prepare's answer (a
 * start builds its engine when none is ready), so this only decides when one that never answers is
 * an error. */
export const microphonePrepareTimeout = 8_000;
/** The longest input device ID Settings › Dictation may pick, in UTF-8 bytes: the microphone helper's
 * ID for it (a Core Audio UID on macOS), which the shared core takes up to this many bytes of. */
export const microphoneDeviceIDMaxBytes = 1_024;
/** The longest input device name the picker shows, in characters; a longer one is cut. */
export const microphoneDeviceNameMaxLength = 255;
/** Nothing but digital silence (`silenceDecibels`) this long after the microphone's first audio: it
 * is muted or its volume is at zero, and the dictation ends saying so rather than waiting for a voice
 * that can't come (owner, 2026-10-04). Longer than a device's own silence as it starts. */
export const silentMicrophoneDuration = 3_000;
/** A microphone start that fails is tried again for this long after the dictation's key-down, then
 * the dictation fails: the input can be briefly unavailable while it changes (headphones
 * connecting or switched off, the microphone helper starting afresh). */
export const microphoneStartRetryWindow = 2_000;
/** The wait before each such try. */
export const microphoneStartRetryDelay = 250;

// MARK: Insertion

/** How long past a Windows or Ubuntu paste's deadline its reply is still waited for: the helper
 * checks the deadline before each step, and sends the paste keys after its last check. */
export const insertionReplyGrace = 500;
/** The paste history a triple tap shows (ADR-DESK-043): the texts dictation and agent mode pasted, or
 * could not paste, the newest first, at most this many. In memory only, for the
 * app's life: no user content is saved. */
export const pasteHistoryLimit = 20;
/** The paste history window, opened where the chat window does (by the pill): this wide, as tall as its entries up to
 * `pasteHistoryMaxHeight`, then it scrolls; each entry shows at most `pasteHistoryEntryLines` lines
 * (the whole text is copied). */
export const pasteHistoryWindowWidth = 380;
export const pasteHistoryMaxHeight = 440;
export const pasteHistoryEntryLines = 3;
/** The window's padding and title, over its list: the list scrolls within the rest. */
export const pasteHistoryChromeHeight = 44;
/** The paste history is a card of the overlay's glass (owner, 2026-10-09: with "the same glow"), its
 * corners as round as the chat window's, in a transparent window this much larger on each side for
 * its glow and shadow (`glassShadowReach`, which comes later in this file): `pasteHistoryWindowWidth`
 * and `pasteHistoryMaxHeight` are the card's. */
export const pasteHistoryShadowMargin = 24;
export const pasteHistoryCornerRadius = 20;

// MARK: Screen context

/** How long a dictation's upload waits for the screen read, which the cleanup's variables travel with.
 * The read started at key-down, so it is usually done. One not done by then is asked to answer with
 * what it has read so far (ADR-DESK-053), waited for as long again; if that does not come either, the
 * cleanup runs without it (ADR-DESK-008). */
export const contextWait = 500;
/** How long agent mode waits for that read once its transcript is ready: it needs all of it (the
 * selection decides between Edit and Compose), so longer than a dictation. One not done by then is
 * asked for what it has read so far, waited for as long again; a read that gives nothing even then
 * (a hung app) leaves the request without the screen rather than holding it up. */
export const agentScreenWait = 5_000;
/** The cleanup gets only the screen text around the caret, not the whole screen: this much before
 * the caret and after it, in UTF-16 code units, rounded to whole characters. Owner, 2026-09-28: the
 * whole screen (often 4k–13k characters) made the cleanup slow, so it got about a paragraph (500 and
 * 200); 2026-10-28 (#310), measured: up to 8,000 in all; 2026-10-29, the owner: half before the caret
 * and half after. Agent mode still gets all of it. */
export const cleanupContextBefore = 4_000;
export const cleanupContextAfter = 4_000;
/** How far from each edge where the screen helper's own limits cut its read (`ScreenContext.cuts`, `caretCuts`) the
 * cleanup's screen text leaves text out, in multiples of the privacy filter's look-ahead (`unheldEndLookAhead`): a
 * value there may have lost its cue or its end to the cut, so the filter cannot find it (ADR-DESK-008). */
export const cleanupCutEdgeLookAheads = 2;
/** The backend's limit on each cleanup field (its `transcription.json` `cleanup.maxFieldChars`,
 * ADR-027), in UTF-16 code units. Over it the backend refuses the whole request, the transcription
 * included, so every field is cut to it (`DictationCleanup.variables`): a window title is whatever
 * the app or web page sets. */
export const cleanupFieldMaxLength = 30_000;

// MARK: Backend

export const productionBackendURL = "https://api.tabmail.ai";
export const developmentBackendURL = "https://api.tabmail.dev";
export const transcribePath = "dictation/transcribe";
export const completionsPath = "completions/chat";
/** The key-down warm-up's request (`TranscriptionClient.warmUp`), and the longest it may take. */
export const warmUpPath = "whoami";
export const warmUpRequestTimeout = 10_000;
/** Sent as `X-Client-Type` to identify this client to the backend, on every platform (ADR-DESK-009).
 * Usage is recorded under it, and the admin panel shows it as the Voice device. */
export const clientType = "voice";
/** Sent as `X-Client-Protocol`: the version, on Thunderbird's and iOS's version line, at which the
 * backend picks this app's prompts and tools (ADR-DESK-064), so it shares theirs rather than keeping
 * copies. Raised only with the backend's prompts and tools at the new version in place; the app's own
 * version (`X-Client-Version`) is the one users see. */
export const clientProtocol = "2.0.2";
/** Longest a dictation waits for its text after the release, every request and retry included, and
 * a long dictation's polish (owner, 2026-10-08: "nobody waits for dictation more than 10" seconds;
 * ADR-DESK-039). The backend gives the speech model 8 s and the cleanup 1.5 s inside it. */
export const transcriptionDeadline = 10_000;
/** Longest one transcription request may stay silent, the backend's cleanup included (the backend gives
 * the cleanup 1.5 s, owner 2026-09-28; backend ADR-027). Longer than `transcriptionDeadline` on
 * purpose: after the release that deadline ends the wait; before it, a long dictation's chunk is
 * uploaded and transcribed while the user goes on, and is not given up on just for taking longer. */
export const transcriptionRequestTimeout = 45_000;
/** A transcription that failed on the server's side (a 5xx: the speech model behind the backend was
 * rate limited or failed) or lost its connection is tried again after each of these waits, in
 * milliseconds, while `transcriptionDeadline` allows: owner, 2026-09-29, rather than make the user
 * say it again. (Was eight waits over about a minute, owner 2026-10-03; cut to what fits in the
 * 10 s, owner 2026-10-08.) */
export const transcriptionRetryDelays: readonly number[] = [500, 1_500, 3_000];
/** How long after the first server error the pill says it is retrying: a retry that answers sooner
 * shows nothing but a dictation taking a moment longer (owner, 2026-10-02: the note on every brief
 * rate limit was the annoying part, not the wait). */
export const transcriptionRetryNoticeDelay = 2_000;
/** Longest pause in an agent-mode completions response stream (the backend sends keepalives while
 * the model works). */
export const completionsRequestTimeout = 30_000;

// MARK: Dictionary (ADR-DESK-038)

/** The terms sent with each dictation (`dictationVocabulary`, ADR-DESK-038, #309, #310). The backend
 * gives a speech model only the first ones it takes (AssemblyAI at most 100, Whisper about 20, 200
 * bytes), so the first `vocabularyModelMaxTerms` are the most important, in shares (owner,
 * 2026-10-28): the screen's terms keep up to `vocabularyScreenShare`, and of the rest the typed words
 * take at most `vocabularyTypedShare` while learned words fill the others; room a group can't fill
 * passes on. Only with the cleanup do more follow: the rest of the screen's and the whole window's
 * terms, up to `cleanupScreenMaxTerms` more of theirs (counted apart from those in the first ones,
 * owner 2026-10-29), and the cleanup's own dictionary gets up to
 * `cleanupDictionaryMaxWords` of the user's words (typed, then learned, each most recently used
 * first). Measured 2026-10-28 (#310): the cleanup gets slower and fixes fewer words as its lists
 * grow, several seconds past 2,000 dictionary words, so each list stops at 500 (the screen's terms
 * at 500 past the first ones, owner 2026-10-29). Both stay under the
 * backend's limits (`vocabulary.maxTerms` 1,000; 500 words of at most `dictionaryWordMaxChars`, one
 * per line, under `cleanupFieldMaxLength`). */
export const vocabularyModelMaxTerms = 100;
export const vocabularyScreenShare = 30;
export const vocabularyTypedShare = 50;
export const cleanupScreenMaxTerms = 500;
export const cleanupDictionaryMaxWords = 500;
/** The longest a dictation waits, at its upload, for how often the screen's words are seen
 * (ADR-DESK-038, amended 2026-11-05): the main helper answers in about a millisecond for a screen
 * read, its word list read when the app starts. Past it, no screen terms go. */
export const wordFrequenciesTimeout = 500;
/** The most one `wordFrequencies` request's words take, in UTF-8 bytes as JSON: a screen's words go
 * in as many requests as this needs, since the Windows and Linux main helpers end on a request line
 * of 1 MiB (a whole window's read, with a word list open, holds more). */
export const wordFrequenciesRequestMaxBytes = 512 * 1024;
/** Where a screen word stops being rare, in Zipf tenths (log10 of how often it is seen per billion
 * words, times ten): a word the word list sees at least this often is ordinary, no term
 * (ADR-DESK-038, amended 2026-11-05 and 2026-11-06; chosen for FrequencyWords' subtitle counts by the
 * validation recorded there). TabMail on iOS uses the same number. */
export const screenTermCommonZipf = 35;
/** The dictionary keeps at most this many words, at most `dictionaryMaxTypedWords` of them typed, and
 * learned words in the rest, far more than a dictation sends (#310): a learned word kept is sent when
 * it is among the most recently used. Each word is at most `dictionaryWordMaxChars` characters and
 * `dictionaryWordMaxWords` space-separated words, the backend's limits. */
export const dictionaryMaxEntries = 5_000;
export const dictionaryMaxTypedWords = 100;
export const dictionaryWordMaxChars = 50;
export const dictionaryWordMaxWords = 6;
/** After a dictation's paste, the field is read this often, for this long (counted from the paste,
 * however long each read takes), to learn the user's corrections to it. A correction counts once the
 * field has not changed for one interval. */
export const correctionPollInterval = 500;
export const correctionWatchDuration = 30_000;
/** A field longer than this (UTF-16 code units) is not read: a whole document, not a message. */
export const correctionMaxFieldLength = 20_000;
/** A correction is learned only if it changed at most this share of the dictation's words (more is a
 * rewrite), and it respells a word rather than replacing it: the edit distance between the heard and
 * the corrected spelling is at most this share of the longer ("Zivora" → "Xyvora" is 2 of 6). */
export const correctionMaxChangedShare = 0.5;
export const correctionMaxEditShare = 0.65;
/** A lowercase correction that keeps at least this share of the shorter spelling's start, changing
 * only its end, is another form of the same word ("report" → "reports", "send" → "sent"), not
 * learned. */
export const correctionMinStemShare = 0.5;
/** A corrected word shorter than this (characters) is not learned. */
export const correctionMinWordLength = 3;
/** Everyday English words, never learned: replacing one with another ("then" → "than") is a change
 * of wording, not a name or term to spell. */
export const correctionCommonWords: ReadonlySet<string> = new Set(
  `about after again also always another any are around back because been before being best better
  between both but came can come could day did does done down each even every few find first for from
  get give going good got great had has have her here him his how into its just keep know last left
  like little long look made make many may might more most much must never new next not now off okay
  old once one only other our out over own put said same saw say see she should since some still
  such take than that the their them then there these they thing think this those though thought
  through too two under until upon use very want was way well went were what when where which while
  who why will with work would yes yet you your`.split(/\s+/),
);

// MARK: Agent mode (Space during the hold)

/** The backend prompt of agent mode's tool loop (`DesktopAgent.run`). */
export const agentPrompt = "system_prompt_desktop_agent_loop";
/** The backend's own tools the loop may call, through Answer, always listed in its
 * `available_tools`: they run on the server, read nothing of the user's, and answer "what day is next
 * Friday" right. */
export const answerServerTools: readonly string[] = ["date_to_day", "time_delta"];
/** What the model reads for a Compose or Edit it called beside other tools: the text is held, the
 * other calls run, and the held text is pasted once the loop ends (owner, 2026-10-19). */
export const agentWritingHeld = "Held: this text is pasted when you finish. Call it again only to change the text; otherwise finish with a short reply.";
/** What the model reads for a tool call the user declined in the chat window. */
export const connectorToolDeclined = "The user declined, so nothing was done.";
/** What a tool call returns when its request ended (canceled or superseded) before its question
 * could be asked; a question left unanswered is declined instead (owner, 2026-10-20). */
export const connectorToolUnanswered = "The user didn't confirm in time, so nothing was done.";
/** The tool the model answers a question with for the user, once they answered it aloud: it runs
 * the call that asked (`confirmed` true) or drops it (false). It does nothing unless such an answer
 * is waiting, so the model cannot confirm what the user said nothing to. */
export const confirmationTool = "confirmation_answer";
/** `text` in quotes, on one line. Line breaks and control characters become a space; every other character stays as written. */
const quotedLine = (text: string): string => JSON.stringify(text.replace(/\p{Cc}+/gu, " "));

/** What the model reads when the user answered a tool's question aloud instead of clicking: the
 * question, their words, the question's id (`questionID`), and how to answer the question for them. */
export const connectorToolAnsweredAloud = (question: string, answer: string, questionID: string): string =>
  `Nothing was done yet. The user was asked: ${quotedLine(question)} and answered aloud: ${quotedLine(answer)}. Answer the question for them: if that answer agrees, call ${confirmationTool} with question_id ${JSON.stringify(questionID)} and confirmed true, which runs this as the user was shown it; if it declines, call ${confirmationTool} with question_id ${JSON.stringify(questionID)} and confirmed false. If it asks for a change, call this tool again with the changed arguments: the user is asked about those. If you cannot tell, call nothing and ask the user.`;
/** What the model reads when it calls `confirmationTool` with no spoken answer waiting under the
 * question_id it gave. */
export const confirmationToolNothingWaiting = "Error: no question with that question_id is waiting for an answer, so nothing was done. A tool that asks the user must be called first, the user must have answered it aloud, and the confirmation comes in a later turn with the question_id that answer gave. If the user agreed to a question that is no longer waiting, call its tool again and the user is asked again.";
/** What the model reads when it calls `confirmationTool` without saying which way. */
export const confirmationToolNoAnswer = "Error: confirmed must be true or false. Nothing was done.";
/** The longest range `calendar_read` reads at once, in days: EventKit reads at most four years of
 * events for one request and silently drops the rest, so a longer range is refused, not cut short. */
export const calendarReadMaxDays = 4 * 365;

/** How long an event the user gave no end or duration for lasts (minutes; `AppSettings.eventDuration`):
 * Settings' choices, its default and the range `change_setting` takes, as Thunderbird's and iOS's. */
export const eventDurationChoices: readonly number[] = [15, 30, 45, 60, 90, 120];
export const eventDurationDefault = 45;
export const eventDurationMin = 5;
export const eventDurationMax = 12 * 60;
/** The most events one `calendar_read` page lists; the model reads the next with `page_index`. */
export const calendarReadPageSize = 50;
/** An event `calendar_event_read` looks up by `start_iso` starts within this long of it (ms): the
 * model gives seconds, the calendar keeps finer times. */
export const calendarEventStartTolerance = 1_000;
/** The most contacts one search returns to the model; more say so, for a narrower search. */
export const contactsSearchMaxResults = 10;
/** The most items one file search returns to the model, newest first; more say so. */
export const filesSearchMaxResults = 10;
/** The most notes one search returns to the model, each in full, newest first; more say so. */
export const notesSearchMaxResults = 5;
/** Longest a Notes or Messages script waits for the app to answer one command, in seconds
 * (AppleScript's `with timeout`): past it the request fails rather than hangs. A whole run has no
 * deadline; the user ends it by canceling. */
export const appleScriptTimeoutSeconds = 60;
/** The most a Notes or Messages script may return, in bytes: every note a search matches comes back
 * in full, and more than this fails the search rather than cutting a note short. */
export const appleScriptMaxOutputBytes = 64 * 1024 * 1024;
/** The fewest digits a phone number `messages_send` sends to has. */
export const phoneNumberMinDigits = 5;
/** The backend's web search, which the Web switch lists (`Connector.serverTools`); while it is listed
 * the request says `web_search_enabled`, without which the backend refuses `web_read` and `web_open`. */
export const webSearchTool = "search_web";
/** `web_read`, as the Thunderbird add-on reads a page: its timeout and the User-Agent it is asked with. How much of
 * a page it reads and sends is the privacy filter's, the same in every app (its config's `toolSources`). */
export const webReadTimeout = 30_000;
export const webUserAgent = "TabMail/1.0 (macOS; +https://tabmail.app)";

// MARK: Memory (past agent-mode requests, on this computer: ADR-DESK-061)

/** The agent loop's memory tools, as the backend names them. */
export const memorySearchTool = "memory_search";
export const memoryReadTool = "memory_read";
/** The agent loop's tool that reads the whole window of the app in front (ADR-DESK-016, 2026-10-25):
 * the request is given what the window shows, and the model asks for the rest only when it needs it,
 * so a long page costs its tokens only then. */
export const screenReadTool = "screen_read";
/** What the chat window says while `screen_read` waits for the whole window. */
export const screenReadProgressLabel = "Reading the whole window";
export const screenReadBubbleName = "Screen Read";
export const screenReadBubbleDescription = "Reads the rest of the window when your request needs it.";
/** What `screen_read` tells the model when the whole window gave nothing, even when asked for what it
 * had read so far. */
export const screenReadUnavailable = "The window could not be read.";
/** The memory helper starts when memory is first used and ends after this long unused (ms), once
 * its embedding model has loaded: it holds a large read cache and the model, so it is not kept
 * between uses. One that started without the model (its download failed) is kept until the app
 * quits, as each start downloads the model again; so is one whose latest size-limit trim is
 * unfinished, as it finishes that trim while idle, in its process only (ADR-DESK-061). */
export const memoryHelperIdleTimeout = 2 * 60 * 1_000;
/** Longest the memory helper's `init` may take (ms): the first one downloads the embedding model
 * (about 87 MB) before it answers. */
export const memoryInitTimeout = 5 * 60 * 1_000;
/** Longest any other memory request may take (ms): Thunderbird's own limit for the same helper.
 * A size-limit trim stops itself well inside it. */
export const memoryRequestTimeout = 60_000;
/** Clear All ends the memory helper and deletes memory's files once it exits; a helper still running
 * this long after its stdin closed (ms) is ended outright, so no file of memory's stays open (Windows
 * deletes none that is). */
export const memoryHelperExitTimeout = 10_000;
/** The size limit offered in Settings (bytes), and its default: when memory reaches it, the oldest
 * exchanges are removed first. Thunderbird offers the same choices. */
export const memorySizeLimitChoices: readonly number[] = [100, 250, 500, 1_024, 2_048, 5_120].map((megabytes) => megabytes * 1_024 * 1_024);
export const memorySizeLimitDefault = 1_024 * 1_024 * 1_024;
/** `memory_search`: results per page, and the best matches one search fetches, in one request, as
 * Thunderbird's tool. A listing (no query) ends there too. */
export const memorySearchPageSize = 20;
export const memorySearchMaxResults = 100;
/** `memory_search` with no query lists every exchange, each in full, so it asks the helper for this
 * many at a time (plus one, to know whether more follow) rather than all its pages' worth in one
 * reply, as Thunderbird's tool does. */
export const memoryListFetchRows = 5;
/** A search result without a snippet shows this many characters of its exchange. */
export const memorySearchPreviewLength = 400;
/** The marks the memory helper's snippet carries when asked for `marks` (native-fts ADR-NF-028): each match between
 * U+0001 and U+0002, which the privacy filter removes, and U+2026 where it cut, as Thunderbird's `searchExcerptMarks`. */
export const memorySearchExcerptMarks = Object.freeze({ open: "\u0001", close: "\u0002", ellipsis: "\u2026" });
/** `memory_read`: the window around the timestamp it is given (minutes), unless the model gives
 * one, and the most exchanges it returns, centred on the closest, as Thunderbird's tool. */
export const memoryReadToleranceMinutes = 10;
export const memoryReadMaxTurns = 20;
/** Settings' Memory list: how many exchanges it shows, newest first or best match first. */
export const memoryListLimit = 200;

/** The shortest search word Settings › Memory marks in a listed request and reply (#246), as
 * Thunderbird's Chat History, in UTF-16 code units (JavaScript's length): a lone letter would mark
 * most of every entry. */
export const memoryHighlightMinLength = 2;

/** Settings › Memory's Remove Old (#247), as Thunderbird's Delete Old: the days it offers first and
 * the most it takes; the exchanges it lists in each request, the newest of those older first; and the
 * preview each comes with (characters), as short as the helper gives, since only its id is read. */
export const memoryRemoveOldDaysDefault = 30;
export const memoryRemoveOldDaysMax = 365;
export const memoryRemoveOldFetchRows = 500;
export const memoryRemoveOldPreviewChars = 1;
/** The longest search Settings' Memory field takes (characters), and the longest exchange id it may
 * name to remove (`turn:` and a UUID, with room). */
export const memorySearchMaxLength = 500;
export const memoryIDMaxLength = 100;
/** What the chat window says while a memory tool runs. */
export const memoryToolProgressLabel = "Looking through past requests";
/** The bubble of memory and the knowledge base, which runs while their tools do (owner, 2026-10-19). */
export const memoryBubbleName = "Memory";
export const memoryBubbleDescription = "Looks back at your earlier requests, and keeps what you ask it to remember.";

// MARK: The app's data folder

/** The permissions of the app's data folder and of the files the app writes there, set on every
 * platform rather than left to the system's defaults: the user's alone (root ADR-035). */
export const privateFolderMode = 0o700;
export const privateFileMode = 0o600;

// MARK: Knowledge base and writing style (ADR-DESK-063)

/** The agent loop's knowledge-base tools, as the backend names them. */
export const kbAddTool = "kb_add";
export const kbDelTool = "kb_del";
/** What `kb_add` and `kb_del` tell the model when the user changed the knowledge base or writing style in
 * Settings, or the account changed, since the request began: not saved (root ADR-035). */
export const kbChangedSinceRequest = "not saved: the knowledge base was changed in Settings, or the account changed, while this request ran";
/** Settings' history of the knowledge base and writing style: at most this many entries, the oldest
 * dropped first; an edit is recorded once edits have stopped for this long (ms), as on iOS. */
export const promptHistoryMax = 100;
export const promptHistoryQuietPeriod = 2_000;
/** The longest bullet the Settings fields take (characters). */
export const personalizationBulletMaxLength = 2_000;
/** The longest history entry id Settings may name to restore. */
export const promptHistoryIDMaxLength = 100;

// MARK: Device Sync (root ADR-021, ADR-DESK-066; the connection's numbers are iOS's `DeviceSyncService`'s)

/** The relay's socket, and the development one debug mode uses (ADR-DESK-018); each gives its connect
 * pass at `/ws/pass` on the same host, over HTTPS. */
export const deviceSyncURL = "wss://sync.tabmail.ai/ws";
export const deviceSyncDevelopmentURL = "wss://sync.tabmail.dev/ws";
/** The longest the relay may stay silent on a request for a connect pass (ms). */
export const deviceSyncPassTimeout = 15_000;
/** How often the connection is kept alive (ms). */
export const deviceSyncPingInterval = 30_000;
/** A lost connection is tried again after the first delay (ms), doubled each time up to the second
 * (ms), at most this many times; then at the computer's next wake or return online. */
export const deviceSyncReconnectBaseDelay = 5_000;
export const deviceSyncReconnectMaxDelay = 300_000;
export const deviceSyncReconnectAttempts = 10;
/** The budget of one message (bytes, DS-CHUNK): below the relay's 128 KiB, over which it drops a
 * message saying nothing. A field's state over it is sent in parts. */
export const deviceSyncMessageMaxBytes = 126_976;
/** How often the main process looks whether the computer came back online (ms). */
export const deviceSyncOnlineCheckInterval = 30_000;

// MARK: Apps excluded from screen reading

/** The password managers the screen is never read in, in every installation (owner, 2026-09-30), by
 * bundle identifier, in the order Settings names them. The user adds any other app in Settings ›
 * Privacy. */
export const builtInExcludedApps: readonly { bundleIdentifier: string; name: string }[] = [
  { bundleIdentifier: "com.apple.Passwords", name: "Passwords" },
  { bundleIdentifier: "com.apple.keychainaccess", name: "Keychain Access" },
  { bundleIdentifier: "com.1password.1password", name: "1Password" },
  { bundleIdentifier: "com.agilebits.onepassword7", name: "1Password 7" },
  { bundleIdentifier: "com.bitwarden.desktop", name: "Bitwarden" },
  { bundleIdentifier: "org.keepassxc.keepassxc", name: "KeePassXC" },
  { bundleIdentifier: "com.nordsec.nordpass", name: "NordPass" },
];
/** Windows executable identities, verified with the installed vendor package; NordPass's, there to
 * match the Mac list, is its executable's usual name and was not checked against an installation. */
export const windowsBuiltInExcludedApps: readonly { bundleIdentifier: string; name: string }[] = [
  { bundleIdentifier: "1Password.exe", name: "1Password" },
  { bundleIdentifier: "Bitwarden.exe", name: "Bitwarden" },
  { bundleIdentifier: "KeePassXC.exe", name: "KeePassXC" },
  { bundleIdentifier: "NordPass.exe", name: "NordPass" },
];
/** The most apps, and the most websites, the user can exclude: a bound far past any real list, so a
 * list never grows without end (owner, 2026-10-01). One more is refused with the reason. */
export const exclusionsMax = 1_000;
/** The longest bundle identifier and name kept for an excluded app. */
export const bundleIdentifierMaxLength = 255;
export const excludedAppNameMaxLength = 255;
/** The password managers' web vaults excluded from screen reading in every installation, by host;
 * a host covers its subdomains. */
export const builtInExcludedSites: readonly string[] = [
  "1password.com",
  "1password.ca",
  "1password.eu",
  "vault.bitwarden.com",
  "vault.bitwarden.eu",
  "passwords.google.com",
  "lastpass.com",
  "lastpass.eu",
  "app.dashlane.com",
  "pass.proton.me",
  "app.nordpass.com",
];
/** The longest a host name can be (DNS). */
export const hostMaxLength = 253;
/** The longest text taken as a website to exclude: an address pasted whole. */
export const excludedSiteInputMaxLength = 2_000;
/** Where the app picker for an excluded app opens (macOS). */
export const applicationsDirectory = "/Applications";

// MARK: Thunderbird connector (drives TabMail's chat window from outside)

/** The email apps the Thunderbird tool can drive (TabMail's add-on runs in them), in the order
 * Settings lists them: Thunderbird (release and ESR) and Thunderbird Beta. */
export const thunderbirdBundleIdentifiers: readonly string[] = ["org.mozilla.thunderbird", "org.mozilla.thunderbirdbeta"];
/** Where Thunderbird keeps `profiles.ini` and its profiles, relative to the home directory. */
export const thunderbirdDataDirectory = "Library/Thunderbird";
/** TabMail's add-on (`browser_specific_settings.gecko.id` in its manifest). */
export const tabMailAddonID = "thunderbird@tabmail.ai";
/** The TabMail chat window's title (`chat/chat.html`). */
export const thunderbirdChatWindowTitle = "TabMail Chat";
/** Longest a Thunderbird that was not running may take to show its first window. */
export const thunderbirdLaunchTimeout = 20_000;
/** After that first window, the add-on still has to load and register its shortcut. */
export const thunderbirdAddonSettle = 3_000;
/** Longest Thunderbird may take to come to the front. */
export const thunderbirdActivateTimeout = 3_000;
/** The chat's input, a contenteditable that Gecko reports as a text area. The chat focuses it only
 * once it is ready for a message (`awaitUserInput` in `chat/modules/converse.js`). */
export const thunderbirdChatInputRole = "AXTextArea";
/** Longest the chat may take, after the shortcut, to open and be ready for a message. */
export const thunderbirdChatTimeout = 15_000;
/** How often those waits check. */
export const thunderbirdPollInterval = 100;

// MARK: Account (Supabase auth)

/** A sign-in project: its host and its Supabase publishable key (public by design, shipped in every
 * TabMail client; it names the project, the session decides what a caller may do). */
export interface AuthProject {
  readonly baseURL: string;
  readonly publishableKey: string;
  /** The website whose sign-in page signs in to this project (ADR-DESK-070). */
  readonly siteURL: string;
}

export const productionAuth: AuthProject = {
  baseURL: "https://auth.tabmail.ai",
  publishableKey: "sb_publishable_1mtT87g-94P0yxFgM19Itw_P3ih9PUD",
  siteURL: "https://tabmail.ai",
};
/** Debug mode's sign-in project, at the dev project's own host (a sign-in name on the dev domain would
 * need a paid add-on). The development servers accept only its sessions. */
export const developmentAuth: AuthProject = {
  baseURL: "https://oyvjfhhkhsbgqwsgtrzd.supabase.co",
  publishableKey: "sb_publishable_orr_g_XrZXc2BC6GCmA3Ww_XDzqzUXi",
  siteURL: "https://tabmail.dev",
};
export const authRequestTimeout = 15_000;
/** Sign-in through the website (ADR-DESK-070): the longest the app waits for the browser to hand the
 * session back, in milliseconds (15 minutes), after which the loopback listener closes and the one-time key is
 * dropped. */
export const browserSignInTimeout = 900_000;
/** The address the loopback listener binds to, and the one the website navigates to: the literal IPv4
 * loopback address, never `localhost`, which may resolve elsewhere first. */
export const browserSignInHost = "127.0.0.1";
/** The one path the loopback listener answers. */
export const browserSignInPath = "/callback";
/** Refresh the access token when it expires within this many seconds. */
export const tokenRefreshLeewaySeconds = 60;
export const keychainService = "ai.tabmail.voice.session";
export const keychainAccount = "session";
/** The credential store service of each account's privacy key (`KeychainPrivacyKeyStore`), one item per account id. */
export const privacyKeyKeychainService = "ai.tabmail.voice.privacy-key";

// MARK: Permissions

/** While Accessibility is not yet granted, how often to re-check (the grant happens in System
 * Settings). */
export const accessibilityPollInterval = 1_000;

// MARK: Native helpers

/** Longest a request to the macOS helper may take before it counts as failed. */
export const helperRequestTimeout = 3_000;
/** Allow IPC scheduling under load while staying inside the normal hold-reveal interval.
 * The native compositor call has its own shorter deadline; this bounds a stalled helper. */
export const linuxCaretRequestTimeout = 200;
/** Longest a screen read may run in voice-screen-reader (`ScreenReader`) before that process is
 * ended: past the longest dictation, nothing it reads is used. A read has no time limit of its own; a
 * dictation that stops waiting for it (`contextWait`, agent mode `agentScreenWait`) asks it for what it
 * has read so far. */
export const screenReaderTimeout = maxRecordingDuration;
/** Longest a request to voice-field-reader (`FieldReader`) may run before that process is ended
 * (ms): a read longer than a whole correction watch is not waited for. */
export const fieldReaderTimeout = correctionWatchDuration;
/** Longest a Calendar or Reminders request to the helper may take: the first one waits while
 * macOS asks the user for access. */
export const eventStoreRequestTimeout = 120_000;
/** Longest a Contacts request to the helper may take: the first one waits while macOS asks the user
 * for access, as for Calendar. */
export const contactStoreRequestTimeout = eventStoreRequestTimeout;
/** Longest a Spotlight search or an open may take in the helper: a search over the whole home
 * folder, or an app launching to open a document. */
export const fileStoreRequestTimeout = 30_000;
/** A crashed helper is restarted after this long. */
export const helperRestartDelay = 1_000;
/** Quitting waits at most this long (milliseconds) for all the helpers together to end; then a reader
 * still running is killed, and quitting goes on (ADR-DESK-053). The readers end within about 50 ms;
 * one that is stuck, as in a read of another app, takes longer. No longer than
 * `recordingsDeleteAtQuitTimeout`, waited for alongside, and with `quitPause` within the 1.3 s the
 * Windows installer gives the app to end. */
export const helperStopTimeout = 1_000;
/** The last quit comes this long (milliseconds) after the helpers' end (ADR-DESK-053). On Windows the
 * app could stay running after quitting: Electron cancelled its watch on a process or a registry key,
 * and Windows never confirmed it. That a helper ending at that moment sets it off is our reading of
 * the measurements, not proven. This only waits; it makes nothing certain. */
export const quitPause = 50;
/** On macOS the Dock icon, shown while Settings, the welcome wizard or the last screen context is
 * open (ADR-DESK-065), is hidden no sooner than this long after it was shown: Electron ignores a
 * `dock.hide()` within a second of `dock.show()` (macOS can otherwise leave two icons), which would
 * leave the icon in the Dock after a window opened and closed quickly. */
export const dockHideAfterShowDelay = 1_200;
/** `voice-microphone` exits with this after each dictation and when its capture ends, on every
 * platform (`VoiceMicrophoneRestartExitCode` in the shared core's header): it asks to be started
 * afresh, at once. */
export const microphoneHelperRestartExitCode = 75;

// MARK: Updates

/** Packaged builds look for an update this long after launch, once the helpers and the welcome
 * wizard are up, and then this often (ADR-DESK-041). "Check for Updates…" in the menu looks at once. */
export const updateFirstCheckDelay = 10_000;
export const updateCheckInterval = 4 * 60 * 60 * 1_000;
/** The longest proving a downloaded update ours may take (ms): Windows checks its signature's
 * certificate chain, revocation included (ADR-DESK-050). */
export const updateVerifyTimeout = 120_000;
/** Who a Windows update must be signed by: the common name and the organization of its Authenticode
 * certificate, as the release's signing names them (ADR-DESK-050). */
export const windowsUpdatePublisher = "Lisem AI LTD";
/** The Mac apps' update feeds, one folder per architecture: `<this>-arm64` and `<this>-x64`
 * (ADR-DESK-041). `electron-builder.json`'s publish URL is this, with no architecture: the
 * universal app's two halves must be built with the same `app-update.yml`, and the app appends the
 * architecture it runs as. */
export const macUpdateFeedURL = "https://cdn.tabmail.ai/releases/voice/macos";
/** What checks a Linux AppImage update's signature (ADR-DESK-059): GnuPG's `gpgv`, as apt checks
 * the repository's, with the keys the app carries. Every Ubuntu Desktop has it (apt depends on it). */
export const gpgvPath = "/usr/bin/gpgv";
/** Where the Linux AppImage looks for updates, `-x64` or `-arm64` appended (ADR-DESK-059): the
 * folders the packages are in. */
export const linuxUpdateFeedURL = "https://cdn.tabmail.ai/releases/voice/linux";
/** How often the shell that opens the updated AppImage looks whether the old app has quit (s). */
export const linuxRelaunchPollSeconds = 0.2;

// MARK: Welcome wizard

export const termsURL = "https://tabmail.ai/terms";
export const privacyURL = "https://tabmail.ai/privacy";
export const welcomeWindowSize = { width: 560, height: 660 };
/** An app's icon beside its switch in Settings and the welcome wizard. */
export const settingsToolIconSize = 14;
/** Top rail, as in the Thunderbird welcome wizard: category labels over one bubble per step. */
export const welcomeRailBubbleSize = 8;
/** The current step's bubble is drawn this much larger. */
export const welcomeRailActiveBubbleScale = 1.4;
export const welcomeRailCategorySpacing = 32;
export const welcomeRailBubbleSpacing = 6;
/** A category not being shown is drawn at this opacity. */
export const welcomeRailInactiveOpacity = 0.35;
export const welcomeIconSize = 56;
/** The icon beside each of the consent page's points, as SwiftUI draws a label's beside body text. */
export const welcomeLabelIconSize = 16;
/** The indent of a setting the wizard adds to a VS Code settings file with none to copy: VS
 * Code's own. */
export const vscodeSettingsIndent = 4;
/** Settings: a sidebar of sections (frosted on macOS) beside the chosen section's cards (owner,
 * 2026-09-27: "themed and look professional", not the bland gray; chose the branded sidebar). */
export const settingsWindowSize = { width: 700, height: 500 };
/** Settings opens at `settingsWindowSize` and can be resized from there (owner, 2026-11-04: "a fixed
 * size ... is super annoying"), down to this: the sidebar beside a pane wide enough for a card. */
export const settingsWindowMinSize = { width: 520, height: 360 };
export const settingsSidebarWidth = 200;
export const settingsAppIconSize = 36;
export const settingsSectionIconSize = 16;
export const contextDebugWindowSize = { width: 720, height: 560 };

// MARK: Overlay

/** Gap between the caret's line and the top of the pill. */
export const overlayCaretGap = 4;
export const overlayFontSize = 13;
/** The pill's height, the circle's and the listening pill's alike, so nothing under it moves as one
 * becomes the other (owner, 2026-10-20: the listening pill, then 30 points, moved the bubbles and the
 * chat window up and down as it became the circle). */
export const pillHeight = 26;
export const pillHorizontalPadding = 14;
/** The listening pill's padding at its ends: 2 points less than a message's, as its top and bottom
 * came 2 points closer to the waveform when it took the circle's height (owner, 2026-10-20). */
export const listeningPillHorizontalPadding = 12;
/** Keeps text off the pill's rounded top and bottom when a message wraps. */
export const pillVerticalPadding = 5;
export const pillContentSpacing = 8;
export const pillMaxTextWidth = 360;
export const pillMaxTextLines = 3;
export const pillBorderWidth = 1;
/** The glass every floating surface is made of (owner, 2026-10-09; its colors are `palette`'s
 * `glass…`, `rim`, `glow`, `contact` and `ambient`): its fill this opaque (97%, chosen on a page of
 * the theme with a slider, first 95%, then "only subtle things showing up in the back"), no blur
 * (the overlay is one transparent window, which a native blur would fill whole, and Linux has none),
 * a hairline edge, the brand's glow, and a crisp shadow as a Mac window's: a tight contact shadow at
 * its edge, which gives it a defined border, under a wide, faint ambient one (owner, 2026-10-09: the
 * soft one alone made the edge "slightly too soft"). */
export const overlayGlassOpacity = 0.97;
export const glassHairlineWidth = 0.5;
export const pillGlowRadius = 10;
export const glassContactEdgeRadius = 1;
export const glassContactOffsetY = 1;
export const glassContactRadius = 2;
export const glassAmbientOffsetY = 6;
export const glassAmbientRadius = 18;
/** How far the glass's glow and shadow reach past a surface: room a tip leaves under itself, and the
 * chat window and paste history around themselves. */
export const glassShadowReach = Math.max(pillGlowRadius, glassAmbientOffsetY + glassAmbientRadius);
/** In agent mode the pill glows as neon, a sign of the mode (owner, 2026-09-28: "make the sort of the
 * neon glow very apparent for the pills"): a tight bright glow in a wide one, in `palette`'s
 * `agentPillGlowInner` and `agentPillGlowOuter` (owner, 2026-09-29: "right now it's not as
 * apparent"). The bubbles keep the plain glow. */
export const agentPillGlowInnerRadius = 4;
export const agentPillGlowInnerOpacity = 0.9;
export const agentPillGlowOuterRadius = 16;
export const agentPillGlowOuterOpacity = 0.75;
/** How far the pill's glow reaches past its edge, in either mode. The pill is never wider than the
 * window it is drawn in less this on each side, so the glow is never cut off at the window's edge (a
 * long message under the chat window was as wide as the window). */
export const pillGlowReach = Math.max(pillGlowRadius, agentPillGlowOuterRadius);
/** The pill grows out of the swirl from this fraction of its size. */
export const pillAppearScale = 0.2;
export const pillSpringResponseSeconds = 0.25;
/** CSS's stand-in for that spring: a little overshoot. */
export const pillSpringEasing = "cubic-bezier(0.3, 1.25, 0.5, 1)";
/** Warm-up swirl: particles spiral from `swirlStartRadius` to `swirlOrbitRadius`. */
export const swirlParticleCount = 14;
export const swirlStartRadius = 36;
export const swirlOrbitRadius = 7;
export const swirlSpiralSpread = 0.6;
export const swirlGatherSeconds = 0.3;
export const swirlRevolutionsPerSecond = 1.4;
export const swirlParticleSize = 5;
/** Number of bars in the pill's waveform. */
export const overlayMeterBarCount = 9;
export const overlayMeterBarWidth = 3;
export const overlayMeterBarSpacing = 3;
export const overlayMeterMinBarHeight = 3;
export const overlayMeterMaxBarHeight = 18;
/** The language badge left of the waveform: a circle as tall as the waveform, inset (inside the
 * pill's border) so it is concentric with the pill's rounded end. */
export const languageBadgeDiameter = overlayMeterMaxBarHeight;
export const languageBadgeInset = (pillHeight - languageBadgeDiameter) / 2 - pillBorderWidth;
export const languageBadgeFontSize = 8;
/** Bar height follows level^exponent (< 1 lifts quieter speech), times the gain. */
export const waveformLevelExponent = 1;
export const waveformGain = 1;
/** The bars always ripple this much (0…1) while listening, so the pill looks alive between words. */
export const waveformIdleLevel = 0.05;
/** The bars move with speech only (`LevelEnvelope`): a voice-band reading less than this many dB over
 * the room's noise there reads as nothing, so a nearly silent room leaves them still (owner,
 * 2026-10-22, issue #251)… */
export const waveformGateDecibels = 4;
/** …and full height is at least this many dB over that gate, so the room's noise just past it barely
 * moves them. */
export const waveformMinimumRange = 12;
/** The bars ease toward each new level, every frame, with these time constants (seconds): up quickly
 * with a word, down gently after it. A level arrives ~12 times a second (`audioChunkFrames`). */
export const waveformRiseSeconds = 0.06;
export const waveformFallSeconds = 0.18;
/** Every color change in the overlay eases over this long, in seconds: the waveform's, from
 * `palette.waveformWaiting` to `palette.waveformVoiced` once a voice is heard, and the thinking
 * circle's, to and from its retry colors (owner, 2026-10-03: "the transition time should be a
 * variable configured globally"). */
export const colorTransitionSeconds = 0.4;
/** The bars take their recording color (`palette.waveformVoiced`) once a voice is heard: a reading
 * of the voice band this many dB above the room's noise there (a floor of its own in
 * `LevelEnvelope`, carried from one dictation to the next, left without the first this many
 * readings, ≈ 0.34 s, where a start-up blip would hold it low); loudness only, so a loud noise in
 * the band counts too. */
export const waveformVoiceAboveNoiseDecibels = 6;
export const waveformVoiceWarmupReadings = 4;
/** The voice band (`VoiceBand`, telephone speech's), in which a voice is told from the room: a room's
 * hum and rumble sit below it. On `Scripts/stt-compare`'s ten recordings (2026-10-09) speech stands
 * 5–10 dB above the room over the full band (the 10th to the 90th percentile of the readings), and
 * 8–14 dB in this band. */
export const voiceBandLowHertz = 300;
export const voiceBandHighHertz = 3_400;
/** Each bar's ripple speed differs by up to this fraction, so the motion looks organic. */
export const waveformSpeedVariance = 0.2;
/** Outer bars reach this fraction of the center bar's height. */
export const overlayMeterEdgeBarWeight = 0.45;
/** Traveling ripple across the bars (radians per second, radians per bar, share of height). */
export const waveformRippleSpeed = 9;
export const waveformRipplePhase = 0.7;
export const waveformRippleDepth = 0.25;
/** While transcribing, the pill is a circle with a gradient arc circling its rim. */
export const thinkingRimWidth = 2.5;
/** How far, in points, a circling rim's inner edge fades from clear to drawn (the thinking circle's,
 * the working pill's and a running bubble's): wide enough to blur its edge's pixel steps. */
export const ringEdgeSoftness = 1;
export const thinkingArcFraction = 0.7;
/** How fast everything that spins turns, one speed for all so none looks out of step with another
 * (owner, 2026-10-20): the thinking circle's rim, a running bubble's border, the chat window's
 * activity spinner and a question answered aloud. The warm-up swirl's particles orbit at their own
 * `swirlRevolutionsPerSecond`. */
export const spinnerRevolutionsPerSecond = 1.2;
export const thinkingTrackOpacity = 0.2;
/** The arc runs from blue to this point on the blue → purple gradient. While a transcription is
 * tried again after a server error, the arc and its track fade to `palette.retryArcStart` →
 * `palette.retryArcEnd`, a sign of the retry before its note takes the circle's place (owner,
 * 2026-10-02). */
export const thinkingArcEndColor = 0.6;
/** The overlay stays up this long after the dictation ends, for the exit animation. */
export const overlayDismissDuration = Math.round(swirlGatherSeconds * 1000) + 100;
/** Agent mode's bubbles in a row under the pill, one per tool and connector: icon-only circles,
 * slightly smaller than the pill at rest (owner, 2026-09-28), grown to `agentBubbleRunningDiameter`
 * or `agentBubbleHoverDiameter`. */
export const agentBubbleDiameter = 20;
/** Gap between the pill and the bubbles: clear of the pill with one grown about its center. */
export const agentBubbleGap = 10;
/** Gap between neighboring bubbles: wide enough that two running side by side, grown, don't touch. */
export const agentBubbleSpacing = 16;
/** The row shows this many bubbles in full, centered under the pill (`bubbleRow`), and the next
 * `agentBubbleRowFadeCount` fading away to the right: four at most (owner, 2026-09-28: "only show like
 * three or so, and it just fades away to the right"; "we should show 4 entries tops"). */
export const agentBubbleRowVisibleCount = 3;
export const agentBubbleRowFadeCount = 1;
/** A bubble's move along the row as the one that ran moves to its front. */
export const agentBubbleMoveDurationSeconds = 0.35;
/** A bubble under the mouse pointer grows to this size (about its center, as a running one does),
 * and a tooltip says what it is (owner, 2026-09-28: "when mouse hovers over them, make them sort of
 * enlarged and also show tooltips on what this tool is"). */
export const agentBubbleHoverDiameter = 31;
export const agentBubbleHoverScale = agentBubbleHoverDiameter / agentBubbleDiameter;
/** The hovered bubble's tooltip: its name over what it does, at most this wide, `bubbleTooltipGap`
 * clear of the bubble, drawn as the tips are (`tip…`). */
export const bubbleTooltipMaxWidth = 240;
export const bubbleTooltipGap = 6;
export const bubbleTooltipPadding = 8;
export const bubbleTooltipNameFontSize = 13;
export const bubbleTooltipFontSize = 12;
export const bubbleTooltipLineSpacing = 2;
/** An app tool's icon (Thunderbird's) in its bubble. */
export const agentBubbleAppIconSize = 13;
/** A tool's symbol in its bubble. */
export const agentBubbleSymbolSize = 10;

// MARK: Tips

/** A tip (`DictationTip`): what it says and how long it shows, all set here (owner, 2026-09-27:
 * "the exact text and duration … at a single location"); each shows until its "Don't show again" is
 * clicked (owner, 2026-12-17). `lines` are the tooltip's `tipLineCount` lines; any `[key]` in a line is drawn as a
 * keycap reading `key` (`[space]`, `[esc]`), except `[hotkey]`, the dictation key's.
 * `displayDuration` null: shown for as long as it applies. */
export interface TipSettings {
  readonly lines: readonly string[];
  readonly displayDuration: number | null;
}

/** Space switches to agent mode, and a triple tap shows the paste history: shown as a hold starts
 * listening (owner, 2026-09-30: "press space to enter agent mode or triple tap to see history"),
 * longer than one hint needs, as it has two. */
export const agentAndHistoryTip: TipSettings = {
  lines: ["Press [space] for agent mode,", "triple-tap [hotkey] for history"],
  displayDuration: 4_000,
};
/** A double tap dictates without holding: shown once a hold passes `doubleTapTipHoldDuration`. */
export const doubleTapTip: TipSettings = {
  lines: ["Double-tap [hotkey]", "to dictate", "without holding"],
  displayDuration: 4_000,
};
/** How hands-free listening ends: shown the whole time it listens, every time until its "Don't show again" (owner, 2026-09-27; 2026-12-17), in
 * two wider lines (owner, 2026-09-30: three "looks so bad"). */
export const handsFreeTip: TipSettings = {
  lines: ["Tap [hotkey] to finish dictating,", "or tap [esc] to cancel"],
  displayDuration: null,
};
/** No name set for agent mode: shown as agent mode is switched on, every time until one is set (owner,
 * 2026-09-28: a neutral, inviting nag; unset is fine). */
export const setNameTip: TipSettings = {
  lines: ["Add your name in Settings", "so agent mode knows", "which messages are yours"],
  displayDuration: 4_000,
};
/** What's new: agent mode keeps its requests on this computer and can look them up (ADR-DESK-061),
 * and what the user asks it to remember there too (ADR-DESK-063), shown ahead of the other
 * tips (owner, 2026-10-03: "really punchy"), long enough to read twice. It took the place of the one
 * for memory alone (`agentMemory`), which took that of the one for long dictations (ADR-DESK-049). */
export const agentKnowledgeBaseTip: TipSettings = {
  lines: ["New: agent mode remembers", "your requests and what you", "ask it to, on this computer"],
  displayDuration: 6_000,
};
/** A Bluetooth input is slower to start, and the built-in mic can be picked instead (`bluetoothMic`). */
export const bluetoothMicTip: TipSettings = {
  lines: ["Bluetooth mic: slower to start.", "Built-in mic in Settings > Dictation"],
  displayDuration: 5_000,
};
/** The longest name the welcome wizard and Settings take for the user. */
export const userNameMaxLength = 100;
/** A hold this long shows the double-tap tip: this user dictates at length, and need not hold. */
export const doubleTapTipHoldDuration = 20_000;

/** The tooltip a tip is drawn in: centered under the listening pill (or over it, `tipGoesAbove`), a
 * few words around keycaps, on the overlay's glass (owner, 2026-10-09; it was dark in light and dark
 * mode alike, as macOS HUDs are). */
export const tipFontSize = 13;
/** A tip is at most `tipLineCount` centered lines of a few words, each `tipLineHeight` tall, then its
 * "Don't show again" (`tipDismiss…`); its box is as tall as those (`tipBoxHeight`), and the overlay
 * leaves room for the tallest (`tipHeight`). */
export const tipLineCount = 3;
export const tipLineHeight = 18;
export const tipLineSpacing = 1;
export const tipVerticalPadding = 6;
/** Each tip's own "Don't show again" (owner, 2026-12-17): a small faint button on a row under its
 * lines; clicked, that tip never shows again. */
export const tipDismissLabel = "Don't show again";
export const tipDismissFontSize = 11;
export const tipDismissHeight = 16;
export const tipDismissSpacing = 3;
export const tipDismissPadding = 6;
export const tipDismissCornerRadius = 4;
export function tipBoxHeight(lines: number): number {
  return 2 * tipVerticalPadding + lines * tipLineHeight + (lines - 1) * tipLineSpacing + tipDismissSpacing + tipDismissHeight;
}
export const tipHeight = tipBoxHeight(tipLineCount);
export const tipHorizontalPadding = 10;
export const tipSpacing = 5;
export const tipCornerRadius = 12;
/** The keycap: a faint inset key with a hairline border. */
export const tipKeyFontSize = 12;
export const tipKeyPadding = 5;
export const tipKeyHeight = 17;
export const tipKeyCornerRadius = 3.5;
/** The tooltip's arrow, pointing at the pill. */
export const tipArrowWidth = 10;
export const tipArrowHeight = 5;
/** Gap between the pill (or the bubbles over it) and the tip of the hint's arrow. */
export const tipGap = 4;
/** Room the hint takes beside the pill: the gap, the arrow and the box. */
export const tipFootprint = tipGap + tipArrowHeight + tipHeight;
/** Transparent canvas the overlay draws in; the pill sizes itself inside it. The one-line pill sits
 * vertically centered, with room on each side for agent mode's row of bubbles (under the pill or over
 * it, `bubblesFitUnder`) and a tip (and its glow) past it. */
export const overlayCanvasSize = {
  width: 440,
  height: pillHeight + 2 * (agentBubbleGap + agentBubbleDiameter + tipFootprint + glassShadowReach),
};
/** The not-pasted note is never taller than this, whatever the fonts make of its lines: placed, it
 * keeps this much of the work area under the pill's top (`overlayOrigin`), and it fits the canvas
 * under the pill's top (owner, 2026-10-09: the note shows the text it copies). */
export const noteMaxHeight = 140;
/** Agent mode's sparkles in the pill while it rests, fainter, under the chat window and nothing runs;
 * a working pill shows none. */
export const agentRestingSymbolSize = 12;
export const agentRestingSymbolOpacity = 0.6;
/** A bubble whose tool is not the one running fades to this opacity. */
export const agentBubbleIdleOpacity = 0.45;
/** The running tool's bubble: a gradient arc circling its border. */
export const agentBubbleRimWidth = 2;
/** The running tool's bubble grows to this size, about its center, on a bouncy spring that overshoots
 * a little ("a genie effect", so the tool in use is obvious). */
export const agentBubbleRunningDiameter = 34;
export const agentBubbleRunningScale = agentBubbleRunningDiameter / agentBubbleDiameter;
export const agentBubbleRunningSpringResponseSeconds = 0.35;
/** CSS's stand-in for that spring: a bouncier overshoot than the pill's. */
export const agentBubbleRunningSpringEasing = "cubic-bezier(0.3, 1.7, 0.5, 1)";
/** How long an error message stays on the overlay. */
export const overlayErrorDisplayDuration = 3_000;
/** How long the note for a text not pasted (the user switched apps) stays at the mouse pointer,
 * copying the text when clicked, with a bar under it showing the time left (owner, 2026-10-08). */
export const notPastedDisplayDuration = 10_000;
/** How often a dictation asks its helper to save the clipboard, from key-down until the paste writes
 * (ADR-DESK-002, amended 2026-10-09): a copy made while the words are transcribed is saved, to be
 * put back after the paste. The helper reads only a clipboard that changed. */
export const clipboardSaveInterval = 250;

// MARK: Chat window (the Answer tool's replies, over the pill)

/** Left untouched, the chat window closes after this long; a hover, click or scroll, or a follow-up,
 * keeps it open until closed (owner, 2026-09-26). */
export const chatTimeout = 30_000;
/** How long the chat window's question shows before an answer to it counts: a double-click on the
 * last question's Confirm, or a click aimed at its card as the next question replaces it, never
 * answers the next one, which the user has not seen (a double-click's two clicks come within about
 * half a second on macOS by default). */
export const chatConfirmationMinimumDisplay = 500;
/** The chat window's question is declined when left unanswered this long, a bar under it showing the
 * time left, as the chat window's own (owner, 2026-09-28: "Confirmation should get a time limit of 30
 * seconds max, and it should show a timer ticking, similar to the undo toast"). A touch doesn't stop it. */
export const chatConfirmationTimeout = 30_000;
/** Visible inset from display edges for the pill/tool strip and chat, in points. */
export const overlayEdgeInset = agentBubbleGap;
export const chatWidth = 380;
/** The chat grows with its conversation up to this height, then scrolls. */
export const chatMaxHeight = 320;
/** Room around the chat window in the overlay window, for its glow and shadow. */
export const chatShadowMargin = glassShadowReach;
/** The chat window sits this far over the pill (or under its bubbles, `chatSide`), which stays
 * where it was (owner, 2026-09-28: the answer box "appears smoothly above in a subtle way"). */
export const chatPillGap = 10;
/** A press on the chat window that moves this far (points) drags it, with its pill and bubbles
 * (ADR-DESK-036); less is a click. */
export const chatDragThreshold = 4;
/** The pill and its row of bubbles under it: what the chat window leaves room for beside it. */
export const chatStripHeight = pillHeight + agentBubbleGap + agentBubbleDiameter;
/** Room over the pill's side of the window for a hovered bubble's tooltip (`bubbleTooltipCenter`). */
export const chatBubbleTooltipRoom = 80;
/** The chat window grows out of its pill as it opens, from this scale, fading in on the pill's spring,
 * and shrinks back into it as it closes, fading out (owner, 2026-10-09: "it should seem like it's
 * growing out of the pill"; closing, "sucked back into the agent pill"). The overlay keeps the chat's
 * frame while it shrinks. */
export const chatOpenDurationSeconds = 0.35;
export const chatCloseDurationSeconds = 0.25;
export const chatPillScale = 0.1;
/** The chat window grows to its new height over this long as a line or turn joins it. */
export const chatGrowDurationSeconds = 0.2;
/** Rounder, as macOS 26's surfaces (owner, 2026-10-09); what sits inside rounder too. */
export const chatCornerRadius = 20;
export const chatPadding = 12;
export const chatTurnSpacing = 10;
export const chatBubblePadding = 8;
export const chatBubbleCornerRadius = 12;
/** The user's words, in a flat pale bubble with a hairline border on the right (its colors are
 * `palette.chatRequestFill` and `chatRequestBorder`), as far as this share of the chat's width; the
 * reply in plain text under it, as TabMail's chat in Thunderbird shows them (`chat.css`:
 * `.user-message`, `.agent-message`). */
export const chatRequestMaxWidthFraction = 0.72;
export const chatFontSize = 13;
/** Line height, in ems; space between a reply's paragraphs; a list's indent, as Thunderbird's. */
export const chatLineHeight = 1.4;
export const chatParagraphSpacing = 6;
export const chatListIndent = 18;
/** A reply shows one line or list item at a time, this many milliseconds apart, each fading in as it
 * rises this far over `chatRevealFadeDuration` (Thunderbird's `streamDelayMs` and `tm-fade-down`). */
export const chatRevealStepInterval = 100;
export const chatRevealFadeDuration = 180;
export const chatRevealRise = 4;
/** What the chat window says while the answer is worked out and no tool runs, as Thunderbird's. */
export const chatThinkingLabel = "Thinking…";
export const chatCaptionFontSize = 11;
export const chatCloseButtonSize = 18;
/** A question once answered stays where it was asked (owner, 2026-10-20: chosen from a page of
 * candidates): a label takes its buttons' place, saying what confirming did (a calendar event's by
 * its action) with a tick, that it was declined with a cross, or, while the model reads the answer
 * given aloud, a spinner (`questionReadingLabel` for a screen reader). */
export const questionConfirmedLabels = { question: "Confirmed", add: "Added", change: "Saved", delete: "Deleted" } as const;
export const questionDeclinedLabel = "Declined";
export const questionReadingLabel = "Answered aloud";
/** While the model reads an answer given aloud, the thinking circle's spinner takes the buttons'
 * place, this small (owner, 2026-10-20: the words "Answered aloud" were "not really obvious"). A
 * screen reader hears `questionReadingLabel`. */
export const questionReadingSpinnerSize = 13;
export const questionReadingSpinnerRimWidth = 2;
/** A question declined fades to this opacity, and its Declined button to the next. */
export const chatQuestionDeclinedOpacity = 0.35;
export const chatQuestionDeclinedButtonOpacity = 0.7;
/** A calendar question's card (owner, 2026-10-18: the date tile, chosen from a page of candidates): a
 * small calendar page for the event's day beside its title and time, then a line for each other
 * thing, with an icon. Its button says what confirming does. */
export const eventQuestionButtons = { add: "Add", change: "Save", delete: "Delete" } as const;
export const eventPageWidth = 46;
export const eventPageCornerRadius = 9;
/** The page's month and weekday, and its day. */
export const eventPageLabelFontSize = 9;
export const eventPageDayFontSize = 19;
/** The month's letters, apart by this share of their size, as a printed calendar's. */
export const eventPageMonthTracking = 0.06;
/** The page's lines sit close, as a printed page's. */
export const eventPageLineHeight = 1.1;
export const eventPagePadding = 4;
/** Between the page and the title, and before each line's text. */
export const eventPageGap = 10;
export const eventLineIconGap = 6;
export const eventTitleFontSize = 14;
export const eventLineFontSize = 12;
export const eventLineIconSize = 12;
/** Between the card's caption, its page and its lines, and between lines. */
export const eventCardGap = 6;
export const eventLineGap = 4;
/** The people a question invites, and those it removes, each a list under one icon and a small
 * label (owner, 2026-10-18: grouped, each "name <address>"). */
export const eventPeopleLabelFontSize = 10;
export const eventPeopleLabelTracking = 0.04;
export const eventPeopleGap = 2;
/** The not-pasted note's x, which dismisses it: a faint glyph until the pointer is over it. */
export const noteCloseButtonSize = 16;
export const noteCloseFontSize = 10;
/** The not-pasted note is a card this wide (or the overlay's width, if less), its corners this round,
 * this far inside its edge: its message as a small caption with the x, then the text it copies, as
 * many lines as `noteTextMaxLines` and cut short after them, then a "Copy" link (owner, 2026-10-09:
 * "show what was dictated there"; then, from pages of candidates, minimal and rounder, no box). */
export const noteWidth = 320;
export const noteCornerRadius = 20;
export const noteVerticalPadding = 12;
export const noteHorizontalPadding = 16;
export const noteSpacing = 6;
export const noteCaptionFontSize = 11;
export const noteMessageMaxLines = 2;
export const noteTextFontSize = 14;
export const noteTextLineHeight = 1.35;
export const noteTextMaxLines = 3;
export const noteCopyIconSize = 12;
/** The spinner beside what a tool the answer's model called is doing, while it runs (turning at
 * `spinnerRevolutionsPerSecond`). */
export const chatActivitySpinnerLineWidth = 1.5;
/** The timeout bar along the bottom of the chat, its question or the note, shrinking from right to
 * left as the time runs out (like the iOS app's `PendingSendToast`): a faint hairline this far over
 * the bottom edge, inset from the sides by the corner's radius, never across the surface (owner,
 * 2026-10-09). */
export const chatTimeoutBarHeight = 2;
export const timeoutBarBottomInset = 4;

// MARK: Local PDF reading (`file_read_pdf`)

/** The most pages one read returns, and the most UTF-8 bytes of text across them. */
export const pdfMaxPages = 10;
export const pdfMaxTextBytes = 64 * 1024;
/** How much of the text around the pages returned (UTF-16 units each side: the previous page's end,
 * the next page's start or a cut page's rest) the redactor reads with them, so a secret continuing
 * past an edge is recognized whole. Longer than any one-line secret the redactor matches; a private key
 * can be longer, and its body is found by its lines (`private-key-body`, `private-key-lines`, ADR-DESK-051). */
export const pdfRedactionContext = 4 * 1024;
/** The largest local file the agent may read (20 MiB), and how much of it one read call takes. */
export const documentMaxBytes = 20 * 1024 * 1024;
export const documentReadChunkBytes = 64 * 1024;
/** The disposable process PDF.js runs in: its deadline, the working set (KiB) at which the parent
 * ends it, and how often the parent samples that. */
export const pdfProcessTimeout = 15_000;
export const pdfProcessMemoryKiB = 512 * 1024;
export const pdfProcessPollInterval = 100;
/** The interpreter PDF.js runs in, inside that process: its one WebAssembly memory in 64 KiB pages
 * (256 MiB, fixed: it never grows), its stack, and the longest text-encoding label it may ask the
 * host to decode with. */
export const pdfRealmMemoryPages = 4_096;
export const pdfRealmStackBytes = 1024 * 1024;
export const pdfRealmEncodingLabelMax = 64;
/** Timers the parser may have pending at once; more is refused as a runaway document. */
export const pdfRealmTimerMax = 256;
/** The largest predefined CMap (the bundled Adobe CJK encodings PDF.js reads fonts with) the parser
 * may load, and the longest file name it may ask for; the largest PDF.js ships is about 53 KB. */
export const pdfCMapMaxBytes = 128 * 1024;
export const pdfCMapNameMax = 64;
/** Explicit document text the native redactor takes (the Rust core refuses more), how long it gets,
 * and the largest reply accepted. */
export const redactionTextMaxBytes = 128 * 1024;
export const textRedactionTimeout = 5_000;
export const redactionReplyMaxBytes = 1024 * 1024;
