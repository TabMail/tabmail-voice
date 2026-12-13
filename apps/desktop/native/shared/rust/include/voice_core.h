/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
#ifndef TABMAIL_VOICE_CORE_H
#define TABMAIL_VOICE_CORE_H
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#ifdef __cplusplus
extern "C" {
#endif
/* Callers own their input, which must be readable for length bytes, and provide
 * a distinct writable output slot. The library retains no input after return.
 * Output is UTF-8 JSON, not NUL terminated. Free a successful output once.
 * Status: 0 success, 1 invalid request, 2 panic/refusal, 3 internal refusal.
 * Every nonzero status leaves an empty output; never fall back to raw input. */
typedef struct { uint8_t *data; size_t length; } VoiceCoreBuffer;
uint32_t voice_core_abi_version(void);
uint32_t voice_core_redact_json(const uint8_t *data, size_t length, VoiceCoreBuffer *output);
uint32_t voice_core_viewport_json(const uint8_t *data, size_t length, VoiceCoreBuffer *output);
uint32_t voice_core_context_json(const uint8_t *data, size_t length, VoiceCoreBuffer *output);
uint32_t voice_core_policy_json(const uint8_t *data, size_t length, VoiceCoreBuffer *output);
uint32_t voice_core_address_json(const uint8_t *data, size_t length, VoiceCoreBuffer *output);
uint32_t voice_core_redact_text_json(const uint8_t *data, size_t length, VoiceCoreBuffer *output);
/* The screen read's whole reply (ADR-DESK-054): what the walk found, with the read's exclusions,
 * in; the reply the app receives, or {"hidden":true} for an excluded page, out. */
uint32_t voice_core_screen_json(const uint8_t *data, size_t length, VoiceCoreBuffer *output);
/* Request rules every helper shares (ADR-DESK-054): {"field":{maxLength[,text]}} validates a focused
 * field read's bound, and with the text as read gives its {value} (null when too long, else redacted);
 * {"insert":{text[,deadline,now]}} validates a paste's text and deadline, giving {wait}. */
uint32_t voice_core_request_json(const uint8_t *data, size_t length, VoiceCoreBuffer *output);
/* The screen walk's rules every helper shares (ADR-DESK-054): {"node":{role,focus,...}} gives what to do
 * with one element ({action}), {"look":{read,found}} what a look inside a part read whole for an
 * excluded page decides ({outcome}), {"census":{visited,late,page,intoPages,password}} one step of that
 * look ({step}), {"stop":{nodes,elapsed,textFull}} why a walk stops ({stopped}), {"limits":true} its
 * budgets. */
uint32_t voice_core_walk_json(const uint8_t *data, size_t length, VoiceCoreBuffer *output);
/* The screen terms' test (ADR-DESK-038, amended 2026-11-05): how often words are seen, by the word
 * list the app ships (41 languages' lists merged).
 * voice_core_word_frequencies_json: {"folder":absolute folder,"words":[word…]} gives
 * {"zipf":[tenths|null…]}, one a word: the most often any form a list written in its script gives
 * it is seen, in Zipf tenths (0: none is listed), or null when no list is written in its script.
 * The word list is read once for the process; the first ask starts reading it in the background. */
uint32_t voice_core_word_frequencies_json(const uint8_t *data, size_t length, VoiceCoreBuffer *output);
void voice_core_buffer_free(VoiceCoreBuffer buffer);
/* Semantic text ABI. One policy for all platforms; no platform-selected limits.
 * Kinds: 1 row, 2 heading, 3 link. Decisions: 1 read approved root, 2 read
 * approved descendants, 3 complete, 4 presentation budget full (stop reading).
 * Events: 1 root, 2 descendant, 3 descendants complete, 4 traversal interrupted.
 * End events carry no text. Invalid text or events poison the handle. Inputs
 * must be valid UTF-8, <=256 KiB per fragment; no input pointer is retained.
 * Handles are exclusive owners: free once; no concurrent calls or copied owners.
 * Finish returns SOURCE text, retaining the complete last fragment for combined
 * redaction. Never expose it before shared screen redaction/presentation limiting.
 * It is not NUL terminated; free with voice_core_buffer_free. */
typedef struct VoiceSemanticText VoiceSemanticText;
uint32_t voice_core_semantic_new(uint32_t kind, VoiceSemanticText **output, uint32_t *decision);
uint32_t voice_core_semantic_offer(VoiceSemanticText *state, uint32_t event, const uint8_t *data, size_t length, uint32_t *decision);
uint32_t voice_core_semantic_finish(const VoiceSemanticText *state, VoiceCoreBuffer *output);
/* Projected offers use JSON [private-before, visible, private-after].
 * Projected finish returns private {text,runs}, where runs are [text,visible].
 * Once projected source is accepted, legacy string finish refuses. Pass the
 * mapped result through admitSemantic and final context redaction; never publish
 * runs. Invalid JSON/metadata poisons the owner. */
uint32_t voice_core_semantic_offer_projected(VoiceSemanticText *state, uint32_t event, const uint8_t *data, size_t length, uint32_t *decision);
uint32_t voice_core_semantic_finish_projected(const VoiceSemanticText *state, VoiceCoreBuffer *output);
void voice_core_semantic_free(VoiceSemanticText *state);

/* Bounded native source acquisition. Exclusive handles: free once, no copied owners or
 * concurrent calls. Native adapters retain provider identity/privacy/deadline checks.
 * The constructors take counts/endpoints in UTF-16 units or Unicode scalars.
 * next returns a start/length in those native units (<=4096); zero means complete.
 * utf16_offer accepts exactly that many aligned uint16_t units, including split
 * surrogate pairs. utf8_offer accepts valid UTF-8 encoding exactly that many
 * scalars (<=16384 bytes). Offers must match the constructor's encoding.
 * Invalid offers poison the handle. No input pointer is retained.
 * finish requires completion and returns private caretWindow JSON source; pass it
 * through combined screen redaction before publication. Free its buffer normally.
 * Output slots must be writable, distinct and nonoverlapping with input/handle. */
typedef struct VoiceSource VoiceSource;
uint32_t voice_core_source_utf16_new(size_t count, size_t start, size_t end, VoiceSource **output);
uint32_t voice_core_source_scalar_new(size_t count, size_t start, size_t end, VoiceSource **output);
/* Field owners read only [start,end), using the common field byte allowance.
 * finish returns {text,complete}; complete describes acquisition of the requested
 * interval, not the whole document. Unknown document edges are withheld by Rust.
 * For a whole-field attempt, incomplete means request native visible ranges.
 * The returned text is private recognition source, still requiring redaction. */
/* Ordinary text/name source uses the shared final-block allowance rather than
 * the smaller semantic-fragment/field allowance. Same finish protocol/ownership. */
uint32_t voice_core_block_utf16_new(size_t count, size_t start, size_t end, VoiceSource **output);
uint32_t voice_core_block_scalar_new(size_t count, size_t start, size_t end, VoiceSource **output);
uint32_t voice_core_field_utf16_new(size_t count, size_t start, size_t end, VoiceSource **output);
uint32_t voice_core_field_scalar_new(size_t count, size_t start, size_t end, VoiceSource **output);
/* Visible-field owners also acquire bounded adjacent recognition source.
 * finish returns {parts:[before,visible,after],complete}; pass all parts to
 * admitField / the block source property. Never render or strip the sides before
 * combined redaction. An omitted visible tail never joins nonadjacent after text. */
uint32_t voice_core_visible_field_utf16_new(size_t count, size_t start, size_t end, VoiceSource **output);
uint32_t voice_core_visible_field_scalar_new(size_t count, size_t start, size_t end, VoiceSource **output);
uint32_t voice_core_source_next(const VoiceSource *state, size_t *start, size_t *length);
uint32_t voice_core_source_utf16_offer(VoiceSource *state, const uint16_t *data, size_t length);
uint32_t voice_core_source_utf8_offer(VoiceSource *state, const uint8_t *data, size_t length);
/* A caret source only, once, before finish: what starts at the caret as JSON
 * {paragraph,line,lineText} (the caret window's caretStarts). A refusal fails the source. */
uint32_t voice_core_source_caret_starts(VoiceSource *state, const uint8_t *data, size_t length);
/* A caret source only, once, before finish: where the provider starts each paragraph near the
 * caret, `count` ascending offsets in the source's units; `caret_ends_line`: the selection starts
 * at the end of the line above a paragraph starting at its offset, so that break follows it.
 * A refusal fails the source. */
uint32_t voice_core_source_paragraph_starts(VoiceSource *state, const size_t *starts, size_t count,
                                            bool caret_ends_line);
uint32_t voice_core_source_finish(const VoiceSource *state, VoiceCoreBuffer *output);
void voice_core_source_free(VoiceSource *state);

/* Gesture ABI: zero-initialize state, then set durations and chatOpen. All fields
 * have value semantics; internal fields are reserved to the core. Caller holds
 * exclusive access during mutation. No allocation, callbacks, or retained pointers.
 * Keys: 0 other, 1 Space, 2 Escape. Actions: 0 none, otherwise VoiceGestureAction.
 * Ownership is queried BEFORE dispatching key-down; native monitors own key-up
 * suppression and platform key filtering. Invalid scalar events do not mutate. */
typedef struct {
    double tapMaxDuration, doubleTapWindow, pressedAt, lastTapReleasedAt, handsFreeReleasedAt;
    uint32_t holding, handsFree, chatOpen, holdOver, doubleTap, hasLastTap, hasHandsFreeTap;
} VoiceGestureState;
enum VoiceGestureAction {
    VoiceGestureStart = 1, VoiceGestureStartHandsFree = 2,
    VoiceGestureStartAgent = 3, VoiceGestureStartAgentHandsFree = 4,
    VoiceGestureListenHandsFree = 5, VoiceGestureFinish = 6, VoiceGestureCancel = 7,
    VoiceGestureToggleMode = 8, VoiceGestureCloseChat = 9, VoiceGestureShowHistory = 10
};
uint32_t voice_core_gesture_modifier(VoiceGestureState *state, uint32_t down, double time, uint32_t agent);
uint32_t voice_core_gesture_key(VoiceGestureState *state, uint32_t key, uint32_t repeat);
uint32_t voice_core_gesture_owns(const VoiceGestureState *state, uint32_t key);
void voice_core_gesture_ended(VoiceGestureState *state);

/* The dictation key's recording and press (ADR-DESK-069): zero-initialize one VoiceCaptureState per
 * recording and one VoicePressState per recorded key that is no modifier, while that key is up. Fields
 * are reserved to the core, but for VoicePressState.modifiers, which the caller sets once; caller holds
 * exclusive access during mutation. No allocation, callbacks or retained pointers. Invalid scalar
 * events do not mutate (a press's held modifiers with an unknown bit are no invalid event: they never match).
 * Modifier slots: 2 * bit index + side (Control 0-1, Alt 2-3, Shift 4-5, Meta 6-7; side 0 left).
 * Masks: Control 1, Alt 2, Shift 4, Meta 8, either side. Keys: 0 other, 1 Space, 2 Escape.
 * A capture event returns 0 while it goes on, otherwise VoiceCaptureOutcome; it ends once. */
typedef struct { uint32_t held, pressed, done; } VoiceCaptureState;
enum VoiceCaptureOutcome {
    VoiceCaptureKey = 1, VoiceCaptureLoneModifier = 2, VoiceCaptureCancel = 3,
    VoiceCaptureRefusedGestureKey = 4, VoiceCaptureRefusedModifiersOnly = 5
};
uint32_t voice_core_capture_modifier(VoiceCaptureState *state, uint32_t slot, uint32_t down);
uint32_t voice_core_capture_key(VoiceCaptureState *state, uint32_t key, uint32_t repeat);
/* The modifiers held now (the key's, when a capture ends on VoiceCaptureKey). */
uint32_t voice_core_capture_mask(const VoiceCaptureState *state);
/* Gestures a recorded key loses: VoiceLosesShiftAgent when its mask has Shift or it is a Shift key. */
enum { VoiceLosesShiftAgent = 1 };
uint32_t voice_core_capture_loses(uint32_t mask, uint32_t shiftKey);
/* Modifiers held at a recorded key's press: 0 another shortcut, 1 the key, 2 the key in agent mode. */
uint32_t voice_core_hotkey_match(uint32_t required, uint32_t held);
/* A recorded key's events (`repeat`: a key-down that is the key's auto-repeat): a press owns the key
 * until its release, so a matched press's repeats and release are VoicePressRepeat and
 * VoicePressRelease, and a typing press's stay VoicePressTyping, whatever is held by then. A repeat
 * with no press seen is typing, as are its later repeats and release. */
typedef struct { uint32_t modifiers, down; } VoicePressState;
enum VoicePressEvent { VoicePressTyping = 0, VoicePress = 1, VoicePressAgent = 2, VoicePressRepeat = 3, VoicePressRelease = 4 };
uint32_t voice_core_press_feed(VoicePressState *state, uint32_t down, uint32_t repeat, uint32_t held);

/* Microphone sessions ABI (voice-microphone, ADR-DESK-032): zero-initialize one state per helper
 * process; its fields are reserved to the core. Caller holds exclusive access during mutation. No
 * allocation, callbacks, or retained pointers. Sessions are positive; any other number changes
 * nothing. A stop returns 1 when it stopped the running session (`session` or an older one), which
 * ends the process; so do a failed start (report it with `failed`) and VoiceMicrophoneEndsProcess.
 * `running` is the running session, 0 for none. */
typedef struct {
    int64_t running, lastStopped;
    uint32_t started;
} VoiceMicrophoneSessions;
enum VoiceMicrophoneStart {
    VoiceMicrophoneRuns = 1, VoiceMicrophoneSkipped = 2, VoiceMicrophoneEndsProcess = 3
};
/* The exit code voice-microphone ends itself with to be started afresh: the app's
 * `microphoneHelperRestartExitCode`. */
enum { VoiceMicrophoneRestartExitCode = 75 };
uint32_t voice_core_microphone_start(VoiceMicrophoneSessions *state, int64_t session);
uint32_t voice_core_microphone_stop(VoiceMicrophoneSessions *state, int64_t session);
void voice_core_microphone_failed(VoiceMicrophoneSessions *state, int64_t session);
uint32_t voice_core_microphone_may_prepare(const VoiceMicrophoneSessions *state);
int64_t voice_core_microphone_running(const VoiceMicrophoneSessions *state);

/* Screen read stops ABI (`readScreenStop`, ADR-DESK-053): zero-initialize one state per reader
 * process and never touch its field; the core owns the rule. The app numbers its reads from 1; a stop
 * asks that read, and every read numbered before it, to end at its next element with what it has read
 * so far. A read numbered after the highest stop, or with no number (0), is never asked; a number
 * below 1 stops nothing. Both calls may run at once on different threads (atomic); no allocation,
 * callbacks or retained pointers. `asked` returns 1 when the read is asked to stop. */
typedef struct { int64_t stopped; } VoiceScreenReadStops;
void voice_core_screen_read_stop(const VoiceScreenReadStops *state, int64_t read);
uint32_t voice_core_screen_read_asked(const VoiceScreenReadStops *state, int64_t read);

#ifdef __cplusplus
}
#endif
#endif
