// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

//! Request rules every helper shares (ADR-DESK-054): the bound of a focused field's read for
//! correction learning and its reply, a paste's text and deadline, the clipboard a paste saves and
//! puts back, a microphone start's or stop's session and rate, and the input device a prepare or start names. The helper reads the field and checks it is no password field itself;
//! the core decides what of it is sent.

use serde_json::{Value, json};

/// The longest focused field a request may ask to read, in UTF-16 code units.
const FIELD_MAX_LENGTH: u64 = 20_000;
/// The most text one paste carries, in UTF-8 bytes.
const INSERT_TEXT_BYTES: usize = 512 * 1024;
/// What marks a break between a terminal box's rows in its field read, for the app (U+2029).
const ROW_BREAK: char = '\u{2029}';
/// How far past the helper's clock a paste's deadline may be, in milliseconds.
const INSERT_DEADLINE_MILLISECONDS: i64 = 5_000;
/// How long after an app reads a paste's text the clipboard as it was is put back, in milliseconds:
/// an app may read the clipboard more than once as it handles the paste keys (ADR-DESK-002).
const CLIPBOARD_RESTORE_DELAY_MILLISECONDS: u64 = 500;
/// How long after the paste keys the put-back waits for an app to read the paste's text, in
/// milliseconds; a paste no app reads by then goes back anyway. A busy app, under load, handles the
/// keys late, and one that read the clipboard as it was would paste that (ADR-DESK-002, amended
/// 2026-10-20).
const CLIPBOARD_READ_WAIT_MILLISECONDS: u64 = 10_000;
/// The most data a saved clipboard holds, in bytes, all its formats together; a larger one is not
/// saved, and not put back.
const CLIPBOARD_SAVE_BYTES: u64 = 64 * 1024 * 1024;
/// The most formats a saved clipboard holds; one with more is not saved, and not put back.
const CLIPBOARD_SAVE_FORMATS: u64 = 256;
/// The recording rates a microphone start may ask for, in whole hertz.
const MICROPHONE_SAMPLE_RATES: std::ops::RangeInclusive<u64> = 8_000..=96_000;
/// The longest input device a microphone prepare or start may name, in UTF-8 bytes: the OS's own
/// identifier for it (a Core Audio UID, a Windows endpoint ID, a PulseAudio source name), well under
/// this.
const MICROPHONE_DEVICE_BYTES: usize = 1024;

/// `{"field": {"maxLength": n}}` → `{"maxLength": n}` when n is 1 to 20,000; with `"text"` (the
/// field's text as read, or null for none) → `{"value": …}`: null for none or one longer than n
/// UTF-16 units, else the text with secret-looking text taken out. With `"viewport"` instead (a
/// terminal's, as the screen read sends it) the field is the box around the terminal's cursor
/// (`terminal_box`): its rows are lines as the screen shows them, redacted as one text of lines (ADR-DESK-007,
/// 2026-10-07; the viewport's runs were redacted before, as the box is cut from them), then each row break given as U+2029 so the app can tell a row the terminal wrapped
/// from the user's own line break: a terminal's whole text is its scrollback, and its other panes
/// and programs' lines are not the text the dictation went into. None without an exact caret.
/// Another field's U+2029 (a Qt editor gives one between its paragraphs) is given as the line break
/// it is, so U+2029 in the value is only ever a terminal's row break.
fn field(request: &Value) -> Result<Value, u32> {
    let bound = request
        .get("maxLength")
        .and_then(Value::as_u64)
        .filter(|bound| (1..=FIELD_MAX_LENGTH).contains(bound))
        .ok_or(1u32)?;
    let boxed;
    let text = match (request.get("text"), request.get("viewport")) {
        (text, None) => text,
        (None, Some(viewport)) => {
            let bytes = serde_json::to_vec(viewport).map_err(|_| 3u32)?;
            let projected: Value =
                serde_json::from_slice(&crate::viewport::process(&bytes)?).map_err(|_| 3u32)?;
            // The rows were cut from text redacted as it was on screen, between other panes' text;
            // joined as the lines they are, they are redacted again as the box shows them.
            boxed = crate::terminal_box::caret_box(&projected).map_or(Value::Null, |caret| {
                let mut rows = caret.above;
                rows.push(caret.before + &caret.after);
                rows.extend(caret.below);
                Value::String(rows.join("\n"))
            });
            Some(&boxed)
        }
        _ => return Err(1),
    };
    let terminal = request.get("viewport").is_some();
    Ok(match text {
        None => json!({"maxLength": bound}),
        Some(Value::Null) => json!({"value": null}),
        Some(Value::String(text)) if text.encode_utf16().count() as u64 > bound => {
            json!({"value": null})
        }
        Some(Value::String(text)) => {
            let text = if terminal {
                text.clone()
            } else {
                text.replace(ROW_BREAK, "\n")
            };
            let redacted = crate::privacy::redact(&vec![vec![text]]).map_err(|_| 3u32)?;
            if terminal {
                // A box's rows hold no line break of their own: after the redaction, every one
                // left is a row break.
                json!({"value": redacted[0][0].replace('\n', &ROW_BREAK.to_string())})
            } else {
                json!({"value": redacted[0][0]})
            }
        }
        Some(_) => return Err(1),
    })
}

/// `{"insert": {"text": t}}` → `{}` when t is pasteable (not empty, at most 512 KiB, no NUL); with
/// `"deadline"` and `"now"` (Unix milliseconds) also the deadline, no later than 5 s from now →
/// `{"wait": milliseconds left}`.
fn insert(request: &Value) -> Result<Value, u32> {
    let text = request.get("text").and_then(Value::as_str).ok_or(1u32)?;
    if text.is_empty() || text.len() > INSERT_TEXT_BYTES || text.contains('\0') {
        return Err(1);
    }
    insertion_deadline(request)
}

fn insertion_deadline(request: &Value) -> Result<Value, u32> {
    match (request.get("deadline"), request.get("now")) {
        (None, None) => Ok(json!({})),
        (Some(deadline), Some(now)) => {
            let deadline = deadline.as_i64().ok_or(1u32)?;
            let now = now.as_i64().ok_or(1u32)?;
            let wait = deadline.checked_sub(now).ok_or(1u32)?;
            if wait <= 0 || wait > INSERT_DEADLINE_MILLISECONDS {
                return Err(1);
            }
            Ok(json!({"wait": wait}))
        }
        _ => Err(1),
    }
}

/// `{"clipboard": {}}` → `{"readWait": ms, "restoreDelay": ms, "maxBytes": n, "maxFormats": n}`: how
/// long after a paste's keys the put-back waits for an app to read its text, how long after that read
/// the clipboard as it was goes back, and the most a saved clipboard may hold.
fn clipboard(request: &Value) -> Result<Value, u32> {
    if !request.as_object().is_some_and(serde_json::Map::is_empty) {
        return Err(1);
    }
    Ok(json!({
        "readWait": CLIPBOARD_READ_WAIT_MILLISECONDS,
        "restoreDelay": CLIPBOARD_RESTORE_DELAY_MILLISECONDS,
        "maxBytes": CLIPBOARD_SAVE_BYTES,
        "maxFormats": CLIPBOARD_SAVE_FORMATS,
    }))
}

/// The input device a microphone prepare or start names, as `{"device": d}`: none when `device` is
/// absent or null (the system's default input), else d, a string of 1 to 1,024 UTF-8 bytes. The
/// helper opens the device d names when it is connected, else the system's default input.
fn microphone_device(request: &Value) -> Result<Value, u32> {
    match request.get("device") {
        None | Some(Value::Null) => Ok(json!({})),
        Some(Value::String(device)) if !device.is_empty() && device.len() <= MICROPHONE_DEVICE_BYTES => {
            Ok(json!({"device": device}))
        }
        Some(_) => Err(1),
    }
}

/// `{"microphonePrepare": {"device": d}}` → `{"device": d}`, or `{}` for the system's default input
/// (`microphone_device`).
fn microphone_prepare(request: &Value) -> Result<Value, u32> {
    request.as_object().ok_or(1u32)?;
    microphone_device(request)
}

/// `{"microphoneStop": {"session": s}}` → `{"session": s}` when s is a whole number from 1;
/// `{"microphoneStart": {"session": s, "sampleRate": r, "device": d}}` → `{"session": s, "sampleRate": r}`
/// with `"device": d` when it names one (`microphone_device`), when r is also a whole number of hertz
/// from 8,000 to 96,000. The session's order is `microphone`'s.
fn microphone(request: &Value, start: bool) -> Result<Value, u32> {
    let session = request
        .get("session")
        .and_then(Value::as_i64)
        .filter(|session| *session > 0)
        .ok_or(1u32)?;
    if !start {
        return Ok(json!({"session": session}));
    }
    let rate = request
        .get("sampleRate")
        .and_then(Value::as_u64)
        .filter(|rate| MICROPHONE_SAMPLE_RATES.contains(rate))
        .ok_or(1u32)?;
    let mut reply = microphone_device(request)?;
    reply["session"] = json!(session);
    reply["sampleRate"] = json!(rate);
    Ok(reply)
}

/// Native target identity. Numeric handles name Windows/GNOME windows; UUIDs name a retained
/// macOS AX window in one reader instance. Linux also names the exact accessibility frame.
fn target_window(request: &Value) -> Result<Value, u32> {
    const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
    const MAX_ACCESSIBILITY_NAME_BYTES: usize = 1024;
    let object = request.as_object().ok_or(1u32)?;
    if object
        .keys()
        .any(|key| !matches!(key.as_str(), "window" | "pid" | "bus" | "path"))
    {
        return Err(1);
    }
    let window = object.get("window").ok_or(1u32)?;
    let valid_window = window
        .as_u64()
        .is_some_and(|id| id > 0 && id <= MAX_SAFE_INTEGER)
        || window.as_str().is_some_and(|id| {
            id.len() == 36
                && id.bytes().enumerate().all(|(i, c)| {
                    if matches!(i, 8 | 13 | 18 | 23) {
                        c == b'-'
                    } else {
                        c.is_ascii_hexdigit()
                    }
                })
        });
    let valid_pid = object
        .get("pid")
        .and_then(Value::as_u64)
        .is_some_and(|pid| pid > 0 && pid <= u32::MAX as u64);
    if !valid_window || !valid_pid {
        return Err(1);
    }
    match (object.get("bus"), object.get("path")) {
        (None, None) => {}
        (Some(Value::String(bus)), Some(Value::String(path)))
            if window.is_number()
                && bus.starts_with(':')
                && bus.len() <= MAX_ACCESSIBILITY_NAME_BYTES
                && bus.bytes().all(|c| {
                    c.is_ascii_alphanumeric() || matches!(c, b':' | b'.' | b'_' | b'-')
                })
                && path.starts_with('/')
                && path.len() <= MAX_ACCESSIBILITY_NAME_BYTES
                && path
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'/' | b'_')) => {}
        _ => return Err(1),
    }
    Ok(request.clone())
}

/// `{"readScreen": {"read": n, "wholeWindow": bool, "sameWindowAs": m}}` → `{"read": n,
/// "wholeWindow": bool, "sameWindowAs": m}`, `read` null for a read with no number (which can't be
/// stopped), `wholeWindow` false when absent (the read takes what the window shows; with it, the
/// whole window: the walk's `wholeWindow`) and `sameWindowAs` null when absent. `sameWindowAs`, a
/// whole number from 1 and only with `wholeWindow` true, binds the read to the window read `m`
/// read: the helper reads it only when `m` was its last read and that window is still the one in
/// front, and answers null otherwise, so another window that came to the front meanwhile is never
/// read in its place;
/// `{"readScreenStop": {"read": n}}` → `{"read": n}`. `n` is a whole number from 1: the app numbers
/// its screen reads, and a stop asks the read it names, and any before it, to answer with what it
/// has read so far (ADR-DESK-053).
fn screen_read(request: &Value, stop: bool) -> Result<Value, u32> {
    let object = request.as_object().ok_or(1u32)?;
    if object.keys().any(|key| {
        key != "read"
            && (stop || (key != "wholeWindow" && key != "sameWindowAs" && key != "target"))
    }) {
        return Err(1);
    }
    let read = match object.get("read") {
        None if !stop => None,
        Some(read) => Some(read.as_i64().filter(|read| *read > 0).ok_or(1u32)?),
        None => return Err(1),
    };
    if stop {
        return Ok(json!({"read": read}));
    }
    let whole_window = match object.get("wholeWindow") {
        None => false,
        Some(Value::Bool(whole)) => *whole,
        Some(_) => return Err(1),
    };
    let same_window_as = match object.get("sameWindowAs") {
        None => None,
        Some(read) if whole_window => Some(read.as_i64().filter(|read| *read > 0).ok_or(1u32)?),
        Some(_) => return Err(1),
    };
    let mut reply =
        json!({"read": read, "wholeWindow": whole_window, "sameWindowAs": same_window_as});
    if let Some(target) = object.get("target") {
        reply["target"] = target_window(target)?;
    }
    Ok(reply)
}

fn preparation(request: &Value, finish: bool) -> Result<Value, u32> {
    let object = request.as_object().ok_or(1u32)?;
    let operation = object
        .get("operation")
        .and_then(Value::as_u64)
        .filter(|n| *n > 0 && *n <= 9_007_199_254_740_991)
        .ok_or(1u32)?;
    if object.keys().any(|key| {
        key != "operation" && (finish || !matches!(key.as_str(), "text" | "deadline" | "now"))
    }) {
        return Err(1);
    }
    if finish {
        return Ok(json!({"operation": operation}));
    }
    if !object.contains_key("deadline") || !object.contains_key("now") {
        return Err(1);
    }
    let deadline = insert(request)?;
    Ok(json!({"operation": operation, "wait": deadline["wait"]}))
}

fn paste_target(request: &Value) -> Result<Value, u32> {
    let object = request.as_object().ok_or(1u32)?;
    if object
        .keys()
        .any(|key| !matches!(key.as_str(), "target" | "transaction" | "deadline" | "now"))
        || !object.contains_key("deadline")
        || !object.contains_key("now")
    {
        return Err(1);
    }
    let target = target_window(object.get("target").ok_or(1u32)?)?;
    let transaction = object
        .get("transaction")
        .and_then(Value::as_u64)
        .filter(|n| *n <= 9_007_199_254_740_991)
        .ok_or(1u32)?;
    let wait = insertion_deadline(request)?;
    Ok(json!({"target": target, "transaction": transaction, "wait": wait["wait"]}))
}

pub(crate) fn process(bytes: &[u8]) -> Result<Vec<u8>, u32> {
    let input: Value = serde_json::from_slice(bytes).map_err(|_| 1u32)?;
    let object = input
        .as_object()
        .filter(|object| object.len() == 1)
        .ok_or(1u32)?;
    let reply = match object.iter().next() {
        Some((key, request)) if key == "preparePaste" => preparation(request, false)?,
        Some((key, request)) if key == "finishPaste" => preparation(request, true)?,
        Some((key, request)) if key == "pasteTarget" => paste_target(request)?,
        Some((key, request)) if key == "targetWindow" => target_window(request)?,
        Some((key, request)) if key == "field" => field(request)?,
        Some((key, request)) if key == "insert" => insert(request)?,
        Some((key, request)) if key == "clipboard" => clipboard(request)?,
        Some((key, request)) if key == "microphonePrepare" => microphone_prepare(request)?,
        Some((key, request)) if key == "microphoneStart" => microphone(request, true)?,
        Some((key, request)) if key == "microphoneStop" => microphone(request, false)?,
        Some((key, request)) if key == "readScreen" => screen_read(request, false)?,
        Some((key, request)) if key == "readScreenStop" => screen_read(request, true)?,
        _ => return Err(1),
    };
    serde_json::to_vec(&reply).map_err(|_| 3)
}

#[cfg(test)]
mod tests;
