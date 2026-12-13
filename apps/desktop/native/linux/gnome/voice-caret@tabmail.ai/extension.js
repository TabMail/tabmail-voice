// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as IBusManager from 'resource:///org/gnome/shell/misc/ibusManager.js';

const IFACE = `<node><interface name="ai.tabmail.Voice.Caret">
<method name="Read"><arg type="s" direction="out"/></method>
<method name="FromWindow"><arg type="d" direction="in"/><arg type="d" direction="in"/><arg type="d" direction="in"/><arg type="d" direction="in"/><arg type="s" direction="out"/></method>
<method name="Version"><arg type="u" direction="out"/></method>
<method name="SetRecording"><arg type="b" direction="in"/><arg type="b" direction="out"/></method>
<method name="SetChatOpen"><arg type="b" direction="in"/><arg type="b" direction="out"/></method>
<method name="SetHotkey"><arg type="b" direction="in"/><arg type="b" direction="out"/></method>
<method name="SetKey"><arg type="u" direction="in"/><arg type="au" direction="in"/><arg type="au" direction="in"/><arg type="b" direction="out"/></method>
<method name="TryKey"><arg type="u" direction="in"/><arg type="au" direction="in"/><arg type="b" direction="out"/></method>
<method name="Capture"><arg type="b" direction="out"/></method>
<method name="EndCapture"><arg type="b" direction="out"/></method>
<method name="Holding"><arg type="b" direction="out"/></method>
<method name="Target"><arg type="u" direction="in"/><arg type="t" direction="out"/><arg type="u" direction="out"/></method>
<method name="Activate"><arg type="t" direction="in"/><arg type="b" direction="out"/></method>
<method name="Focus"><arg type="t" direction="out"/><arg type="u" direction="out"/></method>
<method name="App"><arg type="t" direction="in"/><arg type="s" direction="out"/><arg type="s" direction="out"/></method>
<signal name="Action"><arg type="s"/></signal>
<signal name="CaptureKey"><arg type="u"/><arg type="u"/><arg type="b"/><arg type="b"/><arg type="b"/><arg type="u"/></signal>
<signal name="CaptureEnded"><arg type="s"/></signal>
</interface></node>`;
// Right Alt as the dictation key. With Alt too: Sticky Keys latches Alt after a lone Right Alt, and Mutter matches an
// accelerator on its exact modifiers, so the next press would otherwise do nothing.
const RIGHT_ALT_KEYS = [['Alt_R', 'hotkeyDown'], ['<Shift>Alt_R', 'hotkeyAgentDown'],
    ['<Alt>Alt_R', 'hotkeyDown'], ['<Shift><Alt>Alt_R', 'hotkeyAgentDown']];
// A recorded key's modifier masks, the shared core's bits (Control 1, Alt 2, Shift 4, Meta 8), as Mutter names them.
const MODIFIER_NAMES = [[1, '<Control>'], [2, '<Alt>'], [4, '<Shift>'], [8, '<Super>']];
const MAX_KEY_MASKS = 16;
// `App`'s answer for an id no live window has.
const NO_WINDOW = 'ai.tabmail.Voice.Caret.Error.NoWindow';

/** Compositor geometry and temporary dictation shortcuts; no text or rendering.
 * Signal sources are the same as GNOME 50's on-screen keyboard FocusTracker.
 * https://gitlab.gnome.org/GNOME/gnome-shell/-/blob/gnome-50/js/ui/keyboard.js
 */
export default class VoiceCaret extends Extension {
    enable() {
        try { this._enable(); } catch (error) { this.disable(); throw error; }
    }

    _enable() {
        this._signals = [];
        this._windowSignals = [];
        this._rect = null;
        this._window = null;
        this._grabs = [];
        this._wanted = {recording: false, chat: false, hotkey: false};
        this._hold = null;
        // The dictation key's accelerators: Right Alt's, or a recorded key's (`SetKey`).
        this._hotkeyKeys = RIGHT_ALT_KEYS;
        // A recording of the dictation key under way (`Capture`), and the latest asked for while its app is looked up:
        // a later request, `EndCapture` from its asker or disabling the extension makes that one start nothing.
        this._capture = null;
        this._captureRequest = 0;
        this._captureAsker = null;
        this._clickFilter = 0;
        const listen = (object, signal, callback) => {
            this._signals.push([object, object.connect(signal, callback)]);
        };
        listen(global.display, 'notify::focus-window', () => this._focusChanged());
        listen(Main.overview, 'showing', () => { this._rect = null; });
        listen(Main.sessionMode, 'updated', () => {
            this._rect = null; this._focus = null;
            if (Main.sessionMode.isLocked) this._releaseRecording();
            else this._announce();
        });
        listen(global.display, 'accelerator-activated', (_display, id) => {
            const action = this._grabs.find(item => item.id === id)?.action;
            if (!action || !this._owner || Main.sessionMode.isLocked) return;
            if (action === 'hotkeyDown' || action === 'hotkeyAgentDown') {
                if (this._hold) return;
                // Mutter finds Alt_R through a fallback layout when the one in use has none (Greek,
                // Hebrew, Arabic): there Right Alt is AltGr and types characters. It is given back
                // and the helper says so; it is not held. A recorded key is held by its key code,
                // whatever it types: the user pressed it so. No device is told apart (the app's own paste
                // is never a recorded key: its helper refuses recording it).
                const press = Clutter.get_current_event();
                if (this._hotkeyKeys === RIGHT_ALT_KEYS && ![Clutter.KEY_Alt_R, Clutter.KEY_Meta_R].includes(press.get_key_symbol())) {
                    const owner = this._owner;
                    this._want(owner, 'hotkey', false);
                    this._send('hotkeyUnavailable', owner);
                    return;
                }
                this._holdKeyboard(press.get_key_code());
            }
            this._send(action);
            if (action === 'cancel') this._cancel();
        });
        listen(Main.inputMethod, 'cursor-location-changed', (_source, rect) => {
            this._accept({x: rect.origin.x, y: rect.origin.y,
                width: rect.size.width, height: rect.size.height}, 'wayland');
        });
        const ibus = IBusManager.getIBusManager();
        listen(ibus, 'set-cursor-location', (_source, rect) => {
            if (!Main.inputMethod.currentFocus)
                this._accept(rect, 'x11');
        });
        // IBus delivers focus-out asynchronously, after the new Wayland caret.
        // It owns X11 focus only; currentFocus identifies Wayland's live surface.
        listen(ibus, 'focus-out', () => {
            if (!Main.inputMethod.currentFocus) this._rect = null;
        });
        this._focusChanged();
        this._export = Gio.DBusExportedObject.wrapJSObject(IFACE, this);
        this._export.export(Gio.DBus.session, '/ai/tabmail/Voice/Caret');
        // GNOME Shell's existing session-bus name owns the exported object.
        this._announce();
    }

    _send(action, destination = this._owner) {
        this._signal('Action', new GLib.Variant('(s)', [action]), destination);
    }

    _signal(name, value, destination = this._owner) {
        Gio.DBus.session.emit_signal(destination, '/ai/tabmail/Voice/Caret', 'ai.tabmail.Voice.Caret', name, value);
    }

    /** Tells every helper the keys can be asked for: after a lock or a Shell restart the
     * dictation key is no one's until its helper asks again. */
    _announce() {
        this._send('ready', null);
    }

    /** The focus window changed. While the chat window is open its helper is told, so the app can
     * close it: a click on another window, or a switch to one, focuses it (the chat window itself
     * never takes the focus). A click inside the window in front raises it again: Mutter gives the
     * click itself to the app, where no Shell event filter sees it, so its `raised` is the click. */
    _focusChanged() {
        for (const [object, id] of this._windowSignals)
            object.disconnect(id);
        this._windowSignals = [];
        this._rect = null;
        const previous = this._window;
        this._window = global.display.focus_window;
        if (this._window) {
            if (this._lastWindow && this._lastWindow.get_pid() !== this._window.get_pid()) this._beforeApp = this._lastWindow;
            this._lastWindow = this._window;
        }
        if (this._owner && this._wanted.chat && this._window !== previous) this._send('chatFocusChanged');
        if (this._capture && this._window !== this._capture.window) this._endCapture('focusLost');
        if (this._window) {
            for (const signal of ['position-changed', 'size-changed', 'unmanaged']) {
                const object = this._window;
                this._windowSignals.push([object, object.connect(signal, () => { this._rect = null; })]);
            }
            this._windowSignals.push([this._window, this._window.connect('raised', () => this._chatClicked())]);
        }
    }

    /** A click elsewhere while the chat window is open: its helper is told, and the app may close it
     * (a click the overlay takes is on the chat, and the app checks that). */
    _chatClicked() {
        if (this._owner && this._wanted.chat) this._send('chatMouseDown');
    }

    /** While the chat window is open, a press on the Shell's own UI (the top bar, the dash) is a
     * click elsewhere too. The filter only looks: every press goes on where it was going. */
    _followChat() {
        const open = Boolean(this._owner) && this._wanted.chat;
        if (open && !this._clickFilter) {
            this._clickFilter = Clutter.Event.add_filter(global.stage, event => {
                const type = event.type();
                if (type === Clutter.EventType.BUTTON_PRESS || type === Clutter.EventType.TOUCH_BEGIN) this._chatClicked();
                return Clutter.EVENT_PROPAGATE;
            });
        } else if (!open && this._clickFilter) {
            Clutter.Event.remove_filter(this._clickFilter);
            this._clickFilter = 0;
        }
    }

    _accept(rect, source) {
        this._rect = null;
        if (!this._window || Main.overview.visible || Main.sessionMode.isLocked ||
            (source === 'wayland' && !Main.inputMethod.currentFocus))
            return;
        const values = [rect.x, rect.y, rect.width, rect.height];
        if (!values.every(Number.isFinite) || rect.width < 0 || rect.height <= 0)
            return;
        const bounds = this._window.get_frame_rect();
        // A zero-width caret is normal; a zero-height rectangle is an unset cursor.
        const width = Math.max(1, rect.width), height = rect.height;
        if (rect.x < bounds.x || rect.y < bounds.y ||
            rect.x + width > bounds.x + bounds.width || rect.y + height > bounds.y + bounds.height)
            return;
        this._rect = {x: rect.x, y: rect.y, width, height, source};
        this._focus = source === 'wayland' ? Main.inputMethod.currentFocus : null;
    }

    Read() {
        if (this._hold)
            return this._hold.caret;
        if (!this._rect || this._window !== global.display.focus_window ||
            Main.overview.visible || Main.sessionMode.isLocked ||
            (this._rect.source === 'wayland' && (!this._focus || this._focus !== Main.inputMethod.currentFocus)) ||
            (this._rect.source === 'x11' && Main.inputMethod.currentFocus))
            return 'null';
        return JSON.stringify(this._rect);
    }

    /** A caret the focused window's accessible reports in window coordinates, on the screen,
     * converted as GNOME Shell's magnifier converts it (js/ui/magnifier.js). Wayland gives
     * accessibility no screen coordinates, and some apps' input-method rectangle isn't
     * their caret (LibreOffice reports the start of the sentence). */
    FromWindow(x, y, width, height) {
        const window = global.display.focus_window;
        if (!window || Main.overview.visible || Main.sessionMode.isLocked ||
            ![x, y, width, height].every(Number.isFinite) || width < 0 || height <= 0)
            return 'null';
        const content = window.get_client_content_rect();
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const rect = {x: content.x + scale * x, y: content.y + scale * y,
            width: scale * Math.max(1, width), height: scale * height};
        if (rect.x < content.x || rect.y < content.y ||
            rect.x + rect.width > content.x + content.width || rect.y + rect.height > content.y + content.height)
            return 'null';
        return JSON.stringify({...rect, source: 'accessibility'});
    }

    Version() { return 6; }

    /** The window with the keyboard focus, as the Shell knows it: its id, which stays the window's for
     * as long as it lives, and its process. Unchanged while the dictation key holds the keyboard (the
     * focus window stays; only the keys come here), and the same whatever the app tells accessibility
     * as the hold begins and ends. 0, 0: none, the screen is locked, or the Shell's own interface has
     * the keyboard (the overview, the window switcher, a menu or a dialog), which leaves the focus
     * window as it was. */
    Focus() {
        const window = global.display.focus_window;
        if (!window || Main.sessionMode.isLocked || Main.modalCount > (this._hold ? 1 : 0)) return [0, 0];
        return [window.get_id(), Math.max(0, window.get_pid())];
    }

    /** The app of the live window `id` as the Shell names it (`Shell.WindowTracker`, as the dock and the
     * window switcher do): its desktop file's id and name, whatever the app's process or environment
     * says (snap Chromium drops the launcher's `GIO_LAUNCHED_DESKTOP_FILE`, and its program is no
     * launcher's). Empty where the Shell knows no desktop file for the window (an app it names by the
     * window alone). No live window with the id (0, a closed window's, or an id that was never the
     * Shell's) is the error `NO_WINDOW`, not an empty answer: the helper then reads nothing, where an
     * empty answer lets the window's launcher name the app. */
    AppAsync([id], invocation) {
        const window = global.get_window_actors().map(actor => actor.meta_window).find(each => each.get_id() === id);
        if (!window) {
            invocation.return_dbus_error(NO_WINDOW, 'No live window has this id');
            return;
        }
        const app = Shell.WindowTracker.get_default().get_window_app(window);
        const named = app && !app.is_window_backed() && app.get_id();
        invocation.return_value(new GLib.Variant('(ss)', named ? [app.get_id(), app.get_name() ?? ''] : ['', '']));
    }

    /** Voice in front targets the exact window of the previous application. Remembered by the
     * compositor even if accessibility's corresponding focus event is still in flight. */
    Target(owner) {
        const [id, pid] = this.Focus();
        if (!id || pid !== owner) return [id, pid];
        const window = this._beforeApp;
        if (!window || !global.get_window_actors().some(actor => actor.meta_window === window)) return [0, 0];
        return [window.get_id(), Math.max(0, window.get_pid())];
    }

    /** Restore only the compositor's exact live window; titles and geometry never identify it. */
    Activate(id) {
        if (Main.sessionMode.isLocked || Main.modalCount > 0) return false;
        const window = global.get_window_actors().map(actor => actor.meta_window)
            .find(window => window.get_id() === id);
        if (!window) return false;
        Main.activateWindow(window, global.get_current_time());
        return true;
    }

    /** Space and Escape while dictating. */
    SetRecordingAsync([active], invocation) {
        invocation.return_value(new GLib.Variant('(b)', [this._want(invocation.get_sender(), 'recording', active)]));
    }

    /** Escape while the chat window is open: the app shows it without taking the keyboard. */
    SetChatOpenAsync([open], invocation) {
        invocation.return_value(new GLib.Variant('(b)', [this._want(invocation.get_sender(), 'chat', open)]));
    }

    /** Right Alt as the dictation key, held to dictate, with Shift for agent mode. Only the
     * Alt_R keysym: where Right Alt is AltGr, it keeps typing characters. */
    SetHotkeyAsync([active], invocation) {
        const owner = invocation.get_sender();
        if (active) this._setHotkeyKeys(owner, RIGHT_ALT_KEYS);
        invocation.return_value(new GLib.Variant('(b)', [this._want(owner, 'hotkey', active)]));
    }

    /** A key recorded as the dictation key (ADR-DESK-069), held as Right Alt is, the whole keyboard until its
     * release: by its key code, so it is the same key on every layout, with each of `dictation`'s modifier masks for
     * dictation and `agent`'s for agent mode. The helper gives the masks (the shared core decides what Shift means). */
    SetKeyAsync([code, dictation, agent], invocation) {
        const owner = invocation.get_sender();
        const down = dictation.length ? this._accelerators(code, dictation) : null;
        const agentDown = agent.length ? this._accelerators(code, agent) : [];
        if (!down || !agentDown) {
            invocation.return_value(new GLib.Variant('(b)', [false]));
            return;
        }
        this._setHotkeyKeys(owner, [...down.map(key => [key, 'hotkeyDown']), ...agentDown.map(key => [key, 'hotkeyAgentDown'])]);
        invocation.return_value(new GLib.Variant('(b)', [this._want(owner, 'hotkey', true)]));
    }

    /** Whether the Shell can hold key `code` with each of `masks` (the trial hold of a recording): each accelerator is
     * taken and let go at once. One this extension already holds can be held (the dictation key recorded again). */
    TryKey(code, masks) {
        const keys = this._accelerators(code, masks);
        if (!keys) return false;
        const taken = [];
        let held = true;
        for (const key of keys) {
            if (this._grabs.some(item => item.key === key)) continue;
            const id = global.display.grab_accelerator(key, Meta.KeyBindingFlags.IGNORE_AUTOREPEAT);
            if (!id) {
                held = false;
                break;
            }
            taken.push(id);
        }
        for (const id of taken) global.display.ungrab_accelerator(id);
        return held;
    }

    /** Mutter accelerators naming key `code` by its X key code (two hex digits at least: Mutter reads `0xa` as a
     * keysym) with each modifier mask; null for anything a helper could not have sent. */
    _accelerators(code, masks) {
        if (!Number.isInteger(code) || code < 8 || code > 255 || !Array.isArray(masks) || !masks.length || masks.length > MAX_KEY_MASKS ||
            !masks.every(mask => Number.isInteger(mask) && mask >= 0 && mask <= 0xf))
            return null;
        const name = `0x${code.toString(16).padStart(2, '0')}`;
        return masks.map(mask => MODIFIER_NAMES.filter(([bit]) => mask & bit).map(([, modifier]) => modifier).join('') + name);
    }

    /** Another dictation key: the old one is let go first (a hold of it ends), so its accelerators never outlive it.
     * Only the owner may change them. */
    _setHotkeyKeys(owner, keys) {
        if (this._owner && this._owner !== owner) return;
        const same = keys.length === this._hotkeyKeys.length &&
            keys.every(([key, action], index) => key === this._hotkeyKeys[index][0] && action === this._hotkeyKeys[index][1]);
        if (same) return;
        if (this._wanted.hotkey) {
            this._letGo();
            this._want(owner, 'hotkey', false);
        }
        this._hotkeyKeys = keys;
    }

    /** Records one key for the helper (ADR-DESK-069) while a window of its app has the focus: under a
     * modal grab with no action allowed, every key comes here and nothing else acts on it (not the overlay key, not
     * an accelerator). Each key event goes to the helper as `CaptureKey` (key code, keysym, press, repeat, whether
     * it is the overlay key, what it types), which decides how the recording ends and ends it (`EndCapture`). It
     * ends here as `CaptureEnded`: `focusLost` when the focus window changes, a Shell dialog takes the keyboard or
     * the screen locks; `cancel` at a click, which no window gets under the grab. A newer capture replaces it. */
    CaptureAsync(_parameters, invocation) {
        const owner = invocation.get_sender();
        const request = ++this._captureRequest;
        this._captureAsker = owner;
        // The app is the process that started the caller (the helper's parent), found here from the caller's connection.
        Gio.DBus.session.call('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'GetConnectionUnixProcessID',
            new GLib.Variant('(s)', [owner]), new GLib.VariantType('(u)'), Gio.DBusCallFlags.NONE, -1, null, (bus, result) => {
                let app = 0;
                try {
                    const [pid] = bus.call_finish(result).deepUnpack();
                    const [, status] = GLib.file_get_contents(`/proc/${pid}/status`);
                    app = Number(/^PPid:\s*(\d+)$/m.exec(new TextDecoder().decode(status))?.[1] ?? 0);
                } catch {
                    // No caller process, or no parent: no app, so no recording.
                }
                const started = request === this._captureRequest && app > 0 && this._startCapture(owner, app);
                invocation.return_value(new GLib.Variant('(b)', [started]));
            });
    }

    _startCapture(owner, pid) {
        if (this._owner && this._owner !== owner) return false;
        this._endCapture();
        const window = global.display.focus_window;
        if (this._hold || Main.sessionMode.isLocked || Main.modalCount > 0 || !window || window.get_pid() !== pid) return false;
        // Read at each recording: the overlay key's release never reaches the grab, so the helper refuses it at its press.
        // The setting names a key (`Super_L`) or, as GNOME's default `Super` does, a modifier: then either of its keys.
        const overlay = new Gio.Settings({schema_id: 'org.gnome.mutter'}).get_string('overlay-key');
        const isOverlay = name => Boolean(overlay) && [overlay, `${overlay}_L`, `${overlay}_R`].includes(name);
        const actor = new Clutter.Actor({reactive: true});
        Main.layoutManager.uiGroup.add_child(actor);
        const grab = Main.pushModal(actor, {actionMode: Shell.ActionMode.NONE});
        this._capture = {actor, grab, window};
        this._own(owner);
        grab.connect('notify::revoked', () => {
            if (grab.revoked && this._capture?.grab === grab) this._endCapture('focusLost');
        });
        const key = (event, down) => {
            const symbol = event.get_key_symbol();
            const typed = event.get_key_unicode();
            this._signal('CaptureKey', new GLib.Variant('(uubbbu)', [event.get_key_code(), symbol, down,
                Boolean(event.get_flags() & Clutter.EventFlags.FLAG_REPEATED), isOverlay(Clutter.keyval_name(symbol)),
                typed ? typed.codePointAt(0) : 0]));
            return Clutter.EVENT_STOP;
        };
        actor.connect('key-press-event', (_actor, event) => key(event, true));
        actor.connect('key-release-event', (_actor, event) => key(event, false));
        for (const signal of ['button-press-event', 'touch-event']) {
            actor.connect(signal, () => {
                this._endCapture('cancel');
                return Clutter.EVENT_STOP;
            });
        }
        return true;
    }

    /** The helper ends its recording. */
    EndCaptureAsync(_parameters, invocation) {
        const sender = invocation.get_sender();
        if (sender === this._captureAsker) this._captureRequest++;
        if (sender === this._owner) this._endCapture();
        invocation.return_value(new GLib.Variant('(b)', [true]));
    }

    /** Gives the keyboard back; `reason` tells the helper why, when it did not end it itself. `settle`: the owner
     * keeps the session only while it holds keys (not when the whole session is being let go). */
    _endCapture(reason = null, settle = true) {
        const capture = this._capture;
        if (!capture) return;
        this._capture = null;
        Main.popModal(capture.grab);
        capture.actor.destroy();
        if (!this._owner) return;
        if (reason) this._signal('CaptureEnded', new GLib.Variant('(s)', [reason]));
        if (settle) this._grab(this._owner);
    }

    /** Whether the keyboard is held for the dictation key, down now: the window in front has lost its
     * keyboard focus to the hold, yet it is still the dictation's target. */
    Holding() {
        return Boolean(this._hold);
    }

    _cancel() {
        this._want(this._owner, 'recording', false);
        this._want(this._owner, 'chat', false);
    }

    /** While the dictation key is held the whole keyboard is the app's, as a game holds it:
     * Space switches to agent mode, Escape cancels, the key's release ends the hold, and every
     * other key is swallowed. Mutter matches an accelerator on its exact modifiers, so Space and
     * Escape grabbed alone never fire with Alt down (and GNOME's own Alt+Space and Alt+Escape
     * would), and a lone modifier's release is no accelerator at all. The release arrives as a
     * key event, so a modifier Sticky Keys latched does not keep the hold going. The app in
     * front loses its keyboard focus meanwhile, so the caret is the one read as the key went
     * down. */
    _holdKeyboard(keyCode) {
        const caret = this.Read();
        const actor = new Clutter.Actor({reactive: true});
        Main.layoutManager.uiGroup.add_child(actor);
        const grab = Main.pushModal(actor, {actionMode: Shell.ActionMode.NONE});
        // A grab over this one (a system dialog) gets the keys, the release among them: the hold
        // ends. Mutter notifies the top grab too when one under it ends, so only a revocation counts.
        grab.connect('notify::revoked', () => {
            if (grab.revoked) this._letGo();
        });
        actor.connect('key-press-event', (_actor, event) => {
            const key = event.get_key_symbol();
            if (event.get_flags() & Clutter.EventFlags.FLAG_REPEATED) {
                // A key held down repeats; it was answered when it went down.
            } else if (key === Clutter.KEY_space) {
                this._send('toggleMode');
            } else if (key === Clutter.KEY_Escape) {
                this._send('cancel');
                this._cancel();
            }
            return Clutter.EVENT_STOP;
        });
        actor.connect('key-release-event', (_actor, event) => {
            // The key that went down, whatever it is called now (Meta_R with Shift down, or
            // another name after a layout switch while it was held).
            if (event.get_key_code() === keyCode)
                this._letGo();
            return Clutter.EVENT_STOP;
        });
        this._hold = {actor, grab, caret};
    }

    /** Gives the keyboard back and tells the helper the key is up. */
    _letGo() {
        if (!this._hold) return;
        const {actor, grab} = this._hold;
        this._hold = null;
        Main.popModal(grab);
        actor.destroy();
        if (this._owner) this._send('hotkeyUp');
    }

    _want(owner, kind, active) {
        // Only the client that acquired the session may change it. A second
        // helper cannot replace a live owner's shortcuts.
        if (this._owner && this._owner !== owner)
            return false;
        if (active && Main.sessionMode.isLocked)
            return false;
        const previous = this._wanted;
        this._wanted = {...previous, [kind]: active};
        try {
            this._grab(owner);
        } catch {
            // Only this request is refused: the keys already held stay, so a recording
            // key that cannot be had leaves the dictation key in place.
            this._wanted = {...previous, [kind]: false};
            this._grab(owner);
            // Right Alt is AltGr on this layout (it types characters): the helper says so. A recorded
            // key's refusal is its answer.
            if (kind === 'hotkey' && this._hotkeyKeys === RIGHT_ALT_KEYS) this._send('hotkeyUnavailable', owner);
        }
        this._followChat();
        // Letting go always succeeds, even when it was the last key and the owner is gone.
        return !active || (Boolean(this._owner) && this._wanted[kind]);
    }

    /** Holds exactly the keys wanted; throws when one cannot be had. */
    _grab(owner) {
        const keys = [];
        if (this._wanted.hotkey) keys.push(...this._hotkeyKeys);
        if (this._wanted.recording) keys.push(['space', 'toggleMode']);
        if (this._wanted.recording || this._wanted.chat) keys.push(['Escape', 'cancel']);
        if (!keys.length && !this._capture) {
            this._releaseRecording();
            return;
        }
        this._own(owner);
        for (const grab of this._grabs.filter(item => !keys.some(([key]) => key === item.key)))
            this._ungrab(grab);
        this._grabs = this._grabs.filter(item => keys.some(([key]) => key === item.key));
        for (const [key, action] of keys) {
            if (this._grabs.some(item => item.key === key)) continue;
            const id = global.display.grab_accelerator(key, Meta.KeyBindingFlags.IGNORE_AUTOREPEAT);
            if (!id) throw new Error(`Cannot acquire ${key}`);
            this._grabs.push({id, key, action});
            Main.wm.allowKeybinding(Meta.external_binding_name_for_action(id), Shell.ActionMode.NORMAL);
        }
    }

    /** The client that asked first owns the session until it lets every key go or leaves the bus. */
    _own(owner) {
        if (this._owner) return;
        this._owner = owner;
        this._ownerWatch = Gio.bus_watch_name_on_connection(Gio.DBus.session,
            owner, Gio.BusNameWatcherFlags.NONE, null, () => this._releaseRecording());
    }

    _ungrab({id}) {
        Main.wm.allowKeybinding(Meta.external_binding_name_for_action(id), Shell.ActionMode.NONE);
        global.display.ungrab_accelerator(id);
    }

    _releaseRecording() {
        // A lock, the helper leaving or the extension going: a recording ends as Voice's window losing the keyboard.
        this._endCapture('focusLost', false);
        this._letGo();
        for (const grab of this._grabs ?? [])
            this._ungrab(grab);
        this._grabs = [];
        // The key set stays: every request for the hotkey names its own (SetHotkey, SetKey), and a refusal read after
        // this release still knows which key was refused.
        this._wanted = {recording: false, chat: false, hotkey: false};
        this._followChat();
        if (this._ownerWatch) Gio.bus_unwatch_name(this._ownerWatch);
        this._ownerWatch = 0;
        this._owner = null;
    }

    disable() {
        this._captureRequest++;
        this._releaseRecording();
        this._export?.unexport();
        this._export = null;
        for (const [object, id] of [...(this._signals ?? []), ...(this._windowSignals ?? [])])
            object.disconnect(id);
        this._signals = [];
        this._windowSignals = [];
        this._window = null;
        this._lastWindow = null;
        this._beforeApp = null;
        this._rect = null;
        this._focus = null;
    }
}
