# GNOME dictation integration

The `voice-caret@tabmail.ai` extension supplies focused caret geometry to TabMail
Voice's existing Electron overlay. GNOME 50 is supported. Other desktops, missing
extensions, unavailable input-method coordinates, and busy compositor requests use
the normal work-area fallback. Overview/Search may cover the overlay; the extension
does not render above Shell surfaces or move keyboard focus.

The extension listens to the same input-method signals used by GNOME's on-screen
keyboard: Wayland cursor location and X11 IBus cursor location. It exposes only a
rectangle on the session bus, never field text. During recording it also grabs
Space to change mode and Escape to cancel, using Mutter accelerators.
The grabs belong to the requesting helper connection and are released on recording
end, cancellation, helper disconnect, screen lock, or extension disable. Action
signals are sent only to that helper. No periodic polling, accessibility-tree
traversal, or custom renderer is involved.
The helper allows 25 ms for the bus call; the app bounds the entire request to 200 ms.

Right Alt is the dictation key by default on GNOME, and GNOME integration is part of
the app's keyboard permission there. While Right Alt is the dictation key, the extension also holds it for the helper,
because the portal cannot bind a lone modifier: `Alt_R` starts a dictation and
`<Shift>Alt_R` starts agent mode, both without autorepeat (and the same with `<Alt>`,
which Sticky Keys adds after a lone Right Alt). Mutter reports the press but not the
release, so while the key is down the extension holds the whole keyboard with a Shell
modal grab: Space switches the mode, Escape cancels, other keys are swallowed, and the
release of the same physical key ends the hold and is reported. Meanwhile the window in
front has no keyboard focus; `Holding` tells the helper, which keeps that window as the
target. Only the `Alt_R` keysym is held. Where Right Alt is AltGr the Shell either can't
grab it or (finding `Alt_R` through a fallback layout, as on Greek) sees it pressed as
`ISO_Level3_Shift`, and then lets it go unheld; either way it sends `hotkeyUnavailable`,
which the helper reports to the app as Right Alt not held, reason `altGr`, so Settings can say so. Cancelling a recording
leaves the dictation key held. A screen lock, a lost helper or disabling the extension
lets it go, with a release if it was down; when the extension is enabled or the screen
unlocks, it broadcasts `ready` and the helper asks for the key again.

A key the user records (ADR-DESK-069) is held the same way, by its X key code (`SetKey`: one accelerator such as
`<Control>0x28` per modifier mask the helper gives, for dictation and for agent mode), so it stays the key whatever
the layout calls it. Recording happens here too: `Capture` starts one while a window of the app has the focus (the
extension derives the requesting app itself: the process that started the helper asking), under a modal grab with no action allowed, so every key comes to it (the overlay key and accelerators do
nothing); each key event goes to the helper as `CaptureKey` (key code, keysym, press, repeat, whether it is the overlay
key, what it types), which decides and ends it (`EndCapture`). A click ends it as `cancel`, the focus changing, a Shell
dialog, a lock or the helper leaving as `focusLost` (`CaptureEnded`). `TryKey` is the trial hold: it takes a key's
accelerators and lets them go at once. No device is told apart: the helper refuses recording Voice's own paste chord
(and Left Control alone, its first press) instead, since an accelerator takes the press from every device.

## Installation and activation

The `.deb` installs the extension in GNOME's standard system directory:

`/usr/share/gnome-shell/extensions/voice-caret@tabmail.ai`

The package manager owns these files and removes them when the app is uninstalled.
Open TabMail Voice Settings → Permissions → GNOME integration → Enable to activate
it for the current user. This leaves other extensions unchanged. Newly installed or
updated extensions may require logging out and back in. Settings checks the live
extension protocol (`Version`, now 6) before reporting Enabled; files on disk alone are insufficient,
and an older extension the Shell still runs after an upgrade reads as needing a log-out.
GNOME version validation remains enabled. Allow Keyboard Control in the welcome guide
or Settings enables it first. F8 and F9 remain available as dictation keys; on a GNOME
the extension supports, it holds them too, by key code (`SetKey`), and the portal binds them
only on a GNOME it doesn't support (ADR-DESK-069).

For development only, copy the extension directory into
`${XDG_DATA_HOME:-$HOME/.local/share}/gnome-shell/extensions/`, log out and back in,
and enable it with `gnome-extensions enable voice-caret@tabmail.ai`. A development
user copy overrides the system package; move it out before testing package upgrades.

## Development

Run the JS lifecycle tests through CTest's `voice-gnome-extension`, or:

```sh
node --experimental-vm-modules --test extension.test.mjs
```

Use GNOME's supported `gnome-shell --devkit --wayland` for isolated UI tests. When
launching it from the main Shell, first place it in its own `systemd-run --user --scope`
unit, then create its private bus with `dbus-run-session`. Otherwise the nested Shell
inherits the parent's `org.gnome.Shell` unit and incorrectly tries to start systemd
X11 services on its private bus. Keep its XDG data/config/runtime directories separate, including the activation
environment of its private bus, so test AT-SPI services cannot replace desktop sockets.

References:
- [GNOME extension development](https://gjs.guide/extensions/development/creating.html)
- [GNOME 50 input-method geometry consumer](https://gitlab.gnome.org/GNOME/gnome-shell/-/blob/gnome-50/js/ui/keyboard.js)
- [GNOME's systemd session detection](https://gitlab.gnome.org/GNOME/gnome-shell/-/blob/gnome-50/src/shell-util.c)

- [Mutter temporary accelerators](https://gnome.pages.gitlab.gnome.org/mutter/meta/method.Display.grab_accelerator.html)
- [Blurt dictation extension](https://github.com/QuantiusBenignus/blurt/blob/main/extension.js) (reference only; no code copied)
