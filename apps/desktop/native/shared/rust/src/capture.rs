// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

//! The dictation key's recording and its press, shared by every hotkey helper (ADR-DESK-069).
//! The helper that holds the key also records it: it feeds what it observed (each modifier as a
//! sided slot, every other key as Space, Escape or another key) and keeps the key's identity itself.
//! This decides when a capture ends and what it ends as, and what a held recorded key matches.
//! Value state only: no allocation, retained pointers, timers or OS key codes.

/// Unsided modifier bits, the same on every helper.
const CONTROL: u32 = 1;
const ALT: u32 = 2;
const SHIFT: u32 = 4;
const META: u32 = 8;
const MODIFIER_MASK: u32 = CONTROL | ALT | SHIFT | META;
/// A sided modifier slot is `2 * bit index + side` (Control 0-1, Alt 2-3, Shift 4-5, Meta 6-7;
/// side 0 left, 1 right).
const SLOTS: u32 = 8;

// Other keys are 0.
const KEY_SPACE: u32 = 1;
const KEY_ESCAPE: u32 = 2;

// What one capture event ends as.
const GOING: u32 = 0;
/// The key just pressed, with `voice_core_capture_mask`'s modifiers.
const KEY: u32 = 1;
/// The modifier just released, alone: no other key and no other modifier was pressed.
const LONE_MODIFIER: u32 = 2;
/// Escape, with or without modifiers: the user called the recording off.
const CANCEL: u32 = 3;
/// Space, with or without modifiers: the gestures use it while the key is held.
const REFUSED_GESTURE_KEY: u32 = 4;
/// Several modifiers pressed and all released with no other key.
const REFUSED_MODIFIERS_ONLY: u32 = 5;

/// One capture. Only events fed during it count: a modifier already down when it began is not part
/// of the key, and its release changes nothing.
#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct Capture {
    held: u32,
    pressed: u32,
    done: u32,
}

fn unsided(slots: u32) -> u32 {
    (0..4)
        .filter(|bit| slots & (0b11 << (2 * bit)) != 0)
        .fold(0, |mask, bit| mask | 1 << bit)
}

impl Capture {
    fn modifier(&mut self, slot: u32, down: bool) -> u32 {
        if self.done != 0 {
            return GOING;
        }
        let bit = 1 << slot;
        if down {
            self.held |= bit;
            self.pressed |= bit;
            return GOING;
        }
        if self.held & bit == 0 {
            return GOING;
        }
        self.held &= !bit;
        if self.held != 0 {
            return GOING;
        }
        self.done = 1;
        if self.pressed.count_ones() == 1 {
            LONE_MODIFIER
        } else {
            REFUSED_MODIFIERS_ONLY
        }
    }

    fn key(&mut self, key: u32, repeat: bool) -> u32 {
        // A repeat with no press seen is a key that was down before the capture began.
        if self.done != 0 || repeat {
            return GOING;
        }
        self.done = 1;
        match key {
            KEY_ESCAPE => CANCEL,
            KEY_SPACE => REFUSED_GESTURE_KEY,
            _ => KEY,
        }
    }
}

/// Gestures a recorded key cannot have. Holding Shift with the key is agent mode, which a key that
/// needs Shift, or is Shift, cannot tell apart.
const LOSES_SHIFT_AGENT: u32 = 1;

fn loses(mask: u32, shift_key: bool) -> u32 {
    if mask & SHIFT != 0 || shift_key {
        LOSES_SHIFT_AGENT
    } else {
        0
    }
}

// What the modifiers held at a recorded key's press make of it.
const MATCH_NONE: u32 = 0;
const MATCH_DICTATION: u32 = 1;
const MATCH_AGENT: u32 = 2;

/// Exactly the recorded modifiers is the key; those plus Shift, when Shift is not one of them, is
/// the key in agent mode; anything else is another shortcut, left to the app in front.
fn hotkey_match(required: u32, held: u32) -> u32 {
    if required & !MODIFIER_MASK != 0 || held & !MODIFIER_MASK != 0 {
        return MATCH_NONE;
    }
    if held == required {
        return MATCH_DICTATION;
    }
    if required & SHIFT == 0 && held == required | SHIFT {
        return MATCH_AGENT;
    }
    MATCH_NONE
}

// A recorded key that is no modifier, as its events arrive while it is the dictation key.
const PRESS_TYPING: u32 = 0;
const PRESS: u32 = 1;
const PRESS_AGENT: u32 = 2;
const PRESS_REPEAT: u32 = 3;
const PRESS_RELEASE: u32 = 4;

/// A press owns the key until its release: once it matched, the key's repeats and its release are
/// the hotkey's, whatever is held by then; once it was typing (another shortcut), they are typing,
/// whatever is held by then. A release with no press seen is typing, and so is a repeat with no press seen (the key
/// was down before the latch started, as when it became the hotkey while held): it is no press, and nor are its
/// later repeats.
#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct Press {
    modifiers: u32,
    down: u32,
}

// `Press.down`: the key is up, or down since a press that matched, or down since a typing press.
const UP: u32 = 0;
const DOWN_HOTKEY: u32 = 1;
const DOWN_TYPING: u32 = 2;

impl Press {
    fn feed(&mut self, down: bool, repeat: bool, held: u32) -> u32 {
        if !down {
            let was = self.down;
            self.down = UP;
            return if was == DOWN_HOTKEY {
                PRESS_RELEASE
            } else {
                PRESS_TYPING
            };
        }
        match self.down {
            DOWN_HOTKEY => return PRESS_REPEAT,
            DOWN_TYPING => return PRESS_TYPING,
            _ => {}
        }
        if repeat {
            self.down = DOWN_TYPING;
            return PRESS_TYPING;
        }
        match hotkey_match(self.modifiers, held) {
            MATCH_DICTATION => {
                self.down = DOWN_HOTKEY;
                PRESS
            }
            MATCH_AGENT => {
                self.down = DOWN_HOTKEY;
                PRESS_AGENT
            }
            _ => {
                self.down = DOWN_TYPING;
                PRESS_TYPING
            }
        }
    }
}

// These scalar operations have no panicking/allocating path. Native callers own
// initialized state exclusively during mutation; an invalid event leaves it intact.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn voice_core_capture_modifier(
    state: *mut Capture,
    slot: u32,
    down: u32,
) -> u32 {
    if state.is_null() || slot >= SLOTS || down > 1 {
        return GOING;
    }
    unsafe { (&mut *state).modifier(slot, down != 0) }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn voice_core_capture_key(state: *mut Capture, key: u32, repeat: u32) -> u32 {
    if state.is_null() || key > KEY_ESCAPE || repeat > 1 {
        return GOING;
    }
    unsafe { (&mut *state).key(key, repeat != 0) }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn voice_core_capture_mask(state: *const Capture) -> u32 {
    if state.is_null() {
        return 0;
    }
    unsafe { unsided((*state).held) }
}
#[unsafe(no_mangle)]
pub extern "C" fn voice_core_capture_loses(mask: u32, shift_key: u32) -> u32 {
    if mask & !MODIFIER_MASK != 0 || shift_key > 1 {
        return 0;
    }
    loses(mask, shift_key != 0)
}
#[unsafe(no_mangle)]
pub extern "C" fn voice_core_hotkey_match(required: u32, held: u32) -> u32 {
    hotkey_match(required, held)
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn voice_core_press_feed(
    state: *mut Press,
    down: u32,
    repeat: u32,
    held: u32,
) -> u32 {
    if state.is_null() || down > 1 || repeat > 1 || (down == 0 && repeat == 1) {
        return PRESS_TYPING;
    }
    unsafe { (&mut *state).feed(down != 0, repeat != 0, held) }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cases() -> serde_json::Value {
        serde_json::from_str(include_str!("../../hotkey/capture-cases.json")).unwrap()
    }
    fn number(value: &serde_json::Value) -> u32 {
        value.as_u64().unwrap() as u32
    }

    #[test]
    fn capture_traces() {
        let outcomes = [
            "",
            "key",
            "loneModifier",
            "cancel",
            "gestureKey",
            "modifiersOnly",
        ];
        let keys = ["other", "space", "escape"];
        let traces = cases()["capture"].as_array().unwrap().clone();
        assert!(!traces.is_empty());
        for trace in traces {
            let mut state = Capture::default();
            for step in trace["steps"].as_array().unwrap() {
                let outcome = unsafe {
                    match step["event"].as_str().unwrap() {
                        "modifier" => voice_core_capture_modifier(
                            &mut state,
                            number(&step["slot"]),
                            u32::from(step["down"].as_bool().unwrap()),
                        ),
                        "key" => voice_core_capture_key(
                            &mut state,
                            keys.iter()
                                .position(|key| *key == step["key"].as_str().unwrap())
                                .unwrap() as u32,
                            u32::from(step["repeat"].as_bool().unwrap_or(false)),
                        ),
                        _ => panic!("unknown fixture event"),
                    }
                };
                let name = trace["name"].as_str().unwrap();
                assert_eq!(
                    if outcome == GOING {
                        None
                    } else {
                        Some(outcomes[outcome as usize])
                    },
                    step["outcome"].as_str(),
                    "{name}"
                );
                assert_eq!(
                    unsafe { voice_core_capture_mask(&state) },
                    number(&step["mask"]),
                    "{name}: mask"
                );
            }
        }
    }

    #[test]
    fn match_cases() {
        let cases = cases()["match"].as_array().unwrap().clone();
        assert!(!cases.is_empty());
        for case in cases {
            assert_eq!(
                voice_core_hotkey_match(number(&case["required"]), number(&case["held"])),
                number(&case["match"]),
                "{}",
                case["name"]
            );
        }
    }

    #[test]
    fn press_traces() {
        let events = ["typing", "press", "pressAgent", "repeat", "release"];
        let traces = cases()["press"].as_array().unwrap().clone();
        assert!(!traces.is_empty());
        for trace in traces {
            let mut state = Press {
                modifiers: number(&trace["modifiers"]),
                down: 0,
            };
            for step in trace["steps"].as_array().unwrap() {
                let event = unsafe {
                    voice_core_press_feed(
                        &mut state,
                        u32::from(step["down"].as_bool().unwrap()),
                        u32::from(step["repeat"].as_bool().unwrap_or(false)),
                        number(&step["held"]),
                    )
                };
                assert_eq!(
                    events[event as usize],
                    step["event"].as_str().unwrap(),
                    "{}",
                    trace["name"]
                );
            }
        }
    }

    #[test]
    fn loses_cases() {
        let cases = cases()["loses"].as_array().unwrap().clone();
        assert!(!cases.is_empty());
        for case in cases {
            assert_eq!(
                voice_core_capture_loses(
                    number(&case["mask"]),
                    u32::from(case["shiftKey"].as_bool().unwrap())
                ),
                number(&case["loses"]),
                "{}",
                case["name"]
            );
        }
    }

    #[test]
    fn invalid_events_change_nothing() {
        let mut state = Capture::default();
        unsafe {
            assert_eq!(voice_core_capture_modifier(&mut state, SLOTS, 1), GOING);
            assert_eq!(voice_core_capture_modifier(&mut state, 0, 2), GOING);
            assert_eq!(voice_core_capture_key(&mut state, 3, 0), GOING);
            assert_eq!(voice_core_capture_key(&mut state, 0, 2), GOING);
            assert_eq!(
                voice_core_capture_modifier(std::ptr::null_mut(), 0, 1),
                GOING
            );
            assert_eq!(voice_core_capture_key(std::ptr::null_mut(), 0, 0), GOING);
            assert_eq!(voice_core_capture_mask(std::ptr::null()), 0);
            assert_eq!(
                voice_core_press_feed(std::ptr::null_mut(), 1, 0, 0),
                PRESS_TYPING
            );
        }
        assert_eq!((state.held, state.pressed, state.done), (0, 0, 0));
        assert_eq!(voice_core_capture_loses(16, 0), 0);
        assert_eq!(voice_core_capture_loses(0, 2), 0);
        // From a held press, so an invalid event read as a release (which leaves the key up) is seen.
        let mut press = Press {
            modifiers: SHIFT,
            down: UP,
        };
        assert_eq!(
            unsafe { voice_core_press_feed(&mut press, 1, 0, SHIFT) },
            PRESS
        );
        for (down, repeat) in [(2, 0), (1, 2), (0, 1)] {
            assert_eq!(
                unsafe { voice_core_press_feed(&mut press, down, repeat, SHIFT) },
                PRESS_TYPING
            );
            assert_eq!(press.down, DOWN_HOTKEY);
        }
        assert_eq!(
            unsafe { voice_core_press_feed(&mut press, 0, 0, SHIFT) },
            PRESS_RELEASE
        );
    }
}
