import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const source = await readFile(new URL('./voice-caret@tabmail.ai/extension.js', import.meta.url), 'utf8');
class Signals {
    callbacks = new Map();
    next = 0;
    connect(name, callback) { const id = ++this.next; this.callbacks.set(id, {name, callback}); return id; }
    disconnect(id) { assert.ok(this.callbacks.delete(id)); }
    emit(name, ...args) { return [...this.callbacks.values()].filter(item => item.name === name).map(item => item.callback(this, ...args)); }
}
const KEY = {space: 0x20, Escape: 0xff1b, Alt_R: 0xffea, Meta_R: 0xffe8, a: 0x61, d: 0x64, ISO_Level3_Shift: 0xfe03, Super_L: 0xffeb, Super_R: 0xffec};
// What Clutter.keyval_name names them.
const KEY_NAMES = new Map(Object.entries(KEY).map(([name, symbol]) => [symbol, name]));
// Physical keys: Right Alt's code is the same whatever the layout calls it.
const CODE = {rightAlt: 108, space: 65, a: 38};
const FLAG_REPEATED = 8;
async function fixture(failExport = false) {
    const window = Object.assign(new Signals(), {get_frame_rect: () => ({x: 100, y: 100, width: 500, height: 400}),
        get_client_content_rect: () => ({x: 110, y: 140, width: 480, height: 350}),
        get_id: () => 7000, get_pid: () => 4242});
    const theme = {scale_factor: 1};
    const display = Object.assign(new Signals(), {focus_window: window});
    const inputMethod = Object.assign(new Signals(), {currentFocus: {}});
    const overview = Object.assign(new Signals(), {visible: false});
    const sessionMode = Object.assign(new Signals(), {isLocked: false});
    const ibus = new Signals();
    let exported = false;
    let exportXML, exportPath;
    const grabs = new Map(), allowed = new Map(), actions = [];
    // The Shell's event filters, by id; each sees what the Shell itself handles.
    const filters = new Map();
    let nextFilter = 0;
    let lostOwner = null, failKey = null, nextGrab = 100;
    // Mutter's `overlay-key` setting (GNOME's default, as Ubuntu has it).
    let overlayKey = 'Super';
    // The key event an accelerator fires on: Right Alt, named Alt_R, unless a test says otherwise.
    let pressed = {get_key_symbol: () => KEY.Alt_R, get_key_code: () => CODE.rightAlt};
    // The Shell's modal stack: the keyboard hold pushes one; a test may push the Shell's own (`shellModal`).
    const modals = [], added = [];
    let shellModals = 0, main = null;
    const modalCount = () => main?.setExport('modalCount', modals.length + shellModals);
    class Actor extends Signals {
        constructor(props) { super(); Object.assign(this, props); this.destroyed = false; }
        destroy() { this.destroyed = true; }
    }
    display.grab_accelerator = key => {
        if (key === failKey) return 0;
        const id = ++nextGrab; grabs.set(id, key); return id;
    };
    display.ungrab_accelerator = id => assert.ok(grabs.delete(id));
    // The live windows (`global.get_window_actors`) and the app the Shell's window tracker names for each.
    const actors = [{meta_window: window}];
    const apps = new Map();
    // Each bus connection's process and that process's parent (`GetConnectionUnixProcessID`, `/proc/<pid>/status`);
    // a test may hold the lookups (`holdLookups`) and answer them later.
    const processes = new Map();
    const lookups = [];
    let holdLookups = false;
    const session = {emit_signal: (...args) => actions.push(args),
        call(name, path, iface, method, parameters, type, _flags, _timeout, _cancellable, done) {
            assert.deepEqual([name, path, iface, method, type.type], ['org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'GetConnectionUnixProcessID', '(u)']);
            const answer = () => done(session, parameters.value[0]);
            if (holdLookups) lookups.push(answer); else answer();
        },
        call_finish(sender) {
            if (!processes.has(sender)) throw new Error('synthetic: no such connection');
            return {deepUnpack: () => [processes.get(sender)[0]]};
        }};
    const procStatus = path => {
        const entry = [...processes.values()].find(([pid]) => path === `/proc/${pid}/status`);
        if (!entry) throw new Error('synthetic: no such process');
        return [true, new TextEncoder().encode(`Name:\tvoice-hotkey\nPPid:\t${entry[1]}\nUid:\t1000\n`)];
    };
    const context = vm.createContext({global: {display, stage: {}, get_window_actors: () => actors}, TextDecoder});
    const dependencies = {
        'gi://GLib': {default: {Variant: class {constructor(type, value) {this.type = type; this.value = value;}},
            VariantType: class {constructor(type) {this.type = type;}}, file_get_contents: procStatus}},
        'gi://Clutter': {default: {Actor, EventFlags: {FLAG_REPEATED}, EVENT_STOP: true, EVENT_PROPAGATE: false,
            EventType: {MOTION: 3, BUTTON_PRESS: 6, BUTTON_RELEASE: 7, TOUCH_BEGIN: 9},
            Event: {add_filter: (stage, filter) => { assert.equal(stage, context.global.stage); filters.set(++nextFilter, filter); return nextFilter; },
                remove_filter: id => assert.ok(filters.delete(id))},
            KEY_space: KEY.space, KEY_Escape: KEY.Escape, KEY_Alt_R: KEY.Alt_R, KEY_Meta_R: KEY.Meta_R,
            keyval_name: symbol => KEY_NAMES.get(symbol) ?? null,
            get_current_event: () => pressed}},
        'gi://Meta': {default: {KeyBindingFlags: {IGNORE_AUTOREPEAT: 1}, external_binding_name_for_action: id => String(id)}},
        'gi://Shell': {default: {ActionMode: {NORMAL: 1, NONE: 0}, WindowTracker: {get_default: () => ({get_window_app: each => apps.get(each) ?? null})}}},
        'gi://St': {default: {ThemeContext: {get_for_stage: () => theme}}},
        'gi://Gio': {default: {BusNameWatcherFlags: {NONE: 0}, DBusCallFlags: {NONE: 0},
            Settings: class {
                constructor({schema_id: schema}) { assert.equal(schema, 'org.gnome.mutter'); }
                get_string(key) { assert.equal(key, 'overlay-key'); return overlayKey; }
            },
            bus_watch_name_on_connection(_bus, _name, _flags, _appeared, vanished) {lostOwner = vanished; return 1;},
            bus_unwatch_name() {lostOwner = null;},
            DBus: {session}, DBusExportedObject: {wrapJSObject: xml => { exportXML = xml; return ({
            export(_bus, path) { exportPath = path; if (failExport) throw new Error("synthetic export failure"); exported = true; }, unexport() { exported = false; },
        }); }}}},
        'resource:///org/gnome/shell/extensions/extension.js': {Extension: class {}},
        'resource:///org/gnome/shell/ui/main.js': {inputMethod, overview, sessionMode, modalCount: 0, wm: {allowKeybinding: (id, mode) => allowed.set(id, mode)},
            layoutManager: {uiGroup: {add_child: actor => added.push(actor)}},
            pushModal(actor, params) {
                const grab = new Signals();
                modals.push({actor, params, grab});
                modalCount();
                return grab;
            },
            popModal(grab) { assert.equal(modals.pop()?.grab, grab, 'the hold pops its own modal'); modalCount(); }},
        'resource:///org/gnome/shell/misc/ibusManager.js': {getIBusManager: () => ibus},
    };
    const module = new vm.SourceTextModule(source, {context});
    await module.link(name => {
        const exports = dependencies[name];
        assert.ok(exports, name);
        const linked = new vm.SyntheticModule(Object.keys(exports), function () {
            for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
        }, {context});
        if (name === 'resource:///org/gnome/shell/ui/main.js') main = linked;
        return linked;
    });
    await module.evaluate();
    const extension = new module.namespace.default();
    if (failExport) assert.throws(() => extension.enable(), /synthetic export failure/);
    else {
        extension.enable();
        // Enabling tells every helper, not one, that the keys can be asked for.
        assert.deepEqual(actions.map(([destination, , , , value]) => [destination, value.value[0]]), [[null, 'ready']]);
        actions.length = 0;
    }
    const caret = (x = 200, y = 200) => inputMethod.emit('cursor-location-changed', {origin: {x, y}, size: {width: 0, height: 20}});
    const recording = (active, owner = ':1.42') => {
        let result;
        extension.SetRecordingAsync([active], {get_sender: () => owner, return_value: value => {result = value.value[0];}});
        return result;
    };
    const hotkey = (active, owner = ':1.42') => {
        let result;
        extension.SetHotkeyAsync([active], {get_sender: () => owner, return_value: value => {result = value.value[0];}});
        return result;
    };
    // A key event to the actor holding the keyboard; what its handlers returned.
    const key = (type, symbol, repeated = false, code = {[KEY.Alt_R]: CODE.rightAlt, [KEY.Meta_R]: CODE.rightAlt, [KEY.space]: CODE.space}[symbol] ?? CODE.a) =>
        modals.at(-1).actor.emit(`key-${type}-event`,
            {get_key_symbol: () => symbol, get_key_code: () => code, get_flags: () => (repeated ? FLAG_REPEATED : 0)});
    const pressing = (symbol, code = CODE.rightAlt) => { pressed = {get_key_symbol: () => symbol, get_key_code: () => code}; };
    const chat = (open, owner = ':1.42') => {
        let result;
        extension.SetChatOpenAsync([open], {get_sender: () => owner, return_value: value => {result = value.value[0];}});
        return result;
    };
    const shellModal = open => { shellModals += open ? 1 : -1; modalCount(); };
    const call = (method, parameters, owner = ':1.42') => {
        let result;
        extension[`${method}Async`](parameters, {get_sender: () => owner, return_value: value => {result = value.value[0];}});
        return result;
    };
    const setKey = (code, dictation, agent = [], owner) => call('SetKey', [code, dictation, agent], owner);
    // A capture asked by `owner`, a process (pid 5000 on) started by `app`.
    const capture = (app = 4242, owner = ':1.42') => {
        processes.set(owner, [processes.get(owner)?.[0] ?? 5000 + processes.size, app]);
        return call('Capture', [], owner);
    };
    const endCapture = owner => call('EndCapture', [], owner);
    // A key event to the capture: `typed` is what it types.
    const captured = (type, symbol, code, {repeated = false, typed = ''} = {}) =>
        modals.at(-1).actor.emit(`key-${type}-event`,
            {get_key_symbol: () => symbol, get_key_code: () => code, get_flags: () => (repeated ? FLAG_REPEATED : 0), get_key_unicode: () => typed});
    const overlay = name => { overlayKey = name; };
    return {call, setKey, capture, endCapture, processes, lookups, holdLookups: value => {holdLookups = value;}, captured, overlay, filters, theme, recording, chat, hotkey, key, pressing, modals, shellModal, added, grabs, allowed, actions, disconnectOwner: () => lostOwner(), failGrab: key => {failKey = key;}, extension, display, window, actors, apps, inputMethod, overview, sessionMode, ibus, caret, exported: () => exported, protocol: () => ({xml: exportXML, path: exportPath})};
}

test('Wayland caret survives delayed IBus focus-out and follows the new field', async () => {
    const f = await fixture();
    assert.equal(f.extension.Read(), 'null');
    f.caret();
    f.ibus.emit('focus-out');
    assert.deepEqual(JSON.parse(f.extension.Read()), {x: 200, y: 200, width: 1, height: 20, source: 'wayland'});
    f.caret(300, 250);
    f.ibus.emit('focus-out');
    assert.equal(JSON.parse(f.extension.Read()).x, 300);
    f.inputMethod.currentFocus = null;
    assert.equal(f.extension.Read(), 'null');
    f.inputMethod.currentFocus = {};
    assert.equal(f.extension.Read(), 'null');
    f.extension.disable();
});

test('X11 IBus coordinates only apply without a Wayland focus and clear on focus-out', async () => {
    const f = await fixture();
    const rect = {x: 250, y: 210, width: 1, height: 20};
    f.ibus.emit('set-cursor-location', rect);
    assert.equal(f.extension.Read(), 'null');
    f.inputMethod.currentFocus = null;
    f.ibus.emit('set-cursor-location', rect);
    assert.deepEqual(JSON.parse(f.extension.Read()), {...rect, source: 'x11'});
    f.inputMethod.currentFocus = {};
    assert.equal(f.extension.Read(), 'null');
    f.inputMethod.currentFocus = null;
    f.ibus.emit('focus-out');
    assert.equal(f.extension.Read(), 'null');
    f.extension.disable();
});

test('window changes, overview, lock, invalid coordinates and disable invalidate geometry', async () => {
    const f = await fixture();
    for (const name of ['position-changed', 'size-changed', 'unmanaged']) {
        f.caret(); f.window.emit(name); assert.equal(f.extension.Read(), 'null');
    }
    for (const point of [[NaN, 200], [Infinity, 200], [99, 200], [600, 200], [200, 490]]) {
        f.caret(...point); assert.equal(f.extension.Read(), 'null');
    }
    f.caret(); f.overview.visible = true; assert.equal(f.extension.Read(), 'null');
    f.overview.emit('showing'); f.overview.visible = false; assert.equal(f.extension.Read(), 'null');
    f.caret(); f.sessionMode.isLocked = true; assert.equal(f.extension.Read(), 'null');
    f.sessionMode.emit('updated');
    f.sessionMode.isLocked = false;
    assert.equal(f.extension.Read(), 'null');
    f.display.focus_window = null; f.display.emit('notify::focus-window');
    f.caret(); assert.equal(f.extension.Read(), 'null');
    assert.equal(f.window.callbacks.size, 0);
    assert.ok(f.exported());
    f.extension.disable();
    assert.equal(f.exported(), false);
    for (const object of [f.display, f.inputMethod, f.overview, f.ibus, f.sessionMode]) assert.equal(object.callbacks.size, 0);
});


test('partial enable failure disconnects all listeners and allows retry', async () => {
    const f = await fixture(true);
    assert.equal(f.exported(), false);
    assert.equal(f.extension.Read(), 'null');
    for (const object of [f.display, f.inputMethod, f.overview, f.ibus, f.sessionMode, f.window]) assert.equal(object.callbacks.size, 0);
    assert.throws(() => f.extension.enable(), /synthetic export failure/);
    for (const object of [f.display, f.inputMethod, f.overview, f.ibus, f.sessionMode, f.window]) assert.equal(object.callbacks.size, 0);
    f.extension.disable();
});


test('an empty input-method rectangle is unavailable, not a caret at the window origin', async () => {
    const f = await fixture();
    f.caret();
    f.inputMethod.emit('cursor-location-changed', {origin: {x: 100, y: 100}, size: {width: 0, height: 0}});
    assert.equal(f.extension.Read(), 'null');
    f.caret();
    assert.equal(JSON.parse(f.extension.Read()).height, 20);
    f.extension.disable();
});


test('recording grabs are scoped to owner and disappear on end, disconnect, lock and disable', async () => {
    const f = await fixture();
    assert.equal(f.grabs.size, 0);
    assert.equal(f.recording(true), true);
    assert.deepEqual([...f.grabs.values()], ['space', 'Escape']);
    assert.equal(f.recording(true), true);
    assert.equal(f.grabs.size, 2);
    assert.equal(f.recording(false, ':1.99'), false);
    const space = [...f.grabs.keys()][0];
    f.display.emit('accelerator-activated', space);
    assert.equal(f.actions[0][0], ':1.42');
    assert.equal(f.actions[0][4].value[0], 'toggleMode');
    assert.equal(f.recording(false), true);
    assert.equal(f.grabs.size, 0);
    f.display.emit('accelerator-activated', space);
    assert.equal(f.actions.length, 1);
    f.recording(true); f.disconnectOwner(); assert.equal(f.grabs.size, 0);
    f.recording(true); f.sessionMode.isLocked = true; f.sessionMode.emit('updated');
    assert.equal(f.grabs.size, 0);
    assert.equal(f.recording(true), false);
    f.sessionMode.isLocked = false;
    f.recording(true); f.extension.disable(); assert.equal(f.grabs.size, 0);
    assert.ok([...f.allowed.values()].every(mode => mode === 0));
});

test('Escape releases grabs immediately and a partial grab failure rolls back', async () => {
    const f = await fixture();
    f.failGrab('Escape');
    assert.equal(f.recording(true), false);
    assert.equal(f.grabs.size, 0);
    f.failGrab(null); assert.equal(f.recording(true), true);
    f.display.emit('accelerator-activated', [...f.grabs.keys()][1]);
    assert.equal(f.actions[0][4].value[0], 'cancel');
    assert.equal(f.grabs.size, 0);
    f.extension.disable();
});

test('an open chat window keeps Escape alone, through a dictation, until it closes', async () => {
    const f = await fixture();
    assert.equal(f.chat(true), true);
    assert.deepEqual([...f.grabs.values()], ['Escape'], 'Space reaches the app in front');
    assert.equal(f.chat(false, ':1.99'), false, 'another client cannot release it');
    assert.equal(f.recording(true), true);
    assert.deepEqual([...f.grabs.values()].sort(), ['Escape', 'space']);
    assert.equal(f.recording(false), true);
    assert.deepEqual([...f.grabs.values()], ['Escape'], 'the dictation ending leaves the chat its Escape');
    f.display.emit('accelerator-activated', [...f.grabs.keys()][0]);
    assert.equal(f.actions[0][4].value[0], 'cancel');
    assert.equal(f.grabs.size, 0);
    assert.equal(f.chat(true), true);
    assert.equal(f.chat(false), true);
    assert.equal(f.grabs.size, 0);
    assert.equal(f.chat(true, ':1.99'), true, 'released, it is anyone\'s again');
    f.sessionMode.isLocked = true; f.sessionMode.emit('updated');
    assert.equal(f.grabs.size, 0);
    assert.equal(f.chat(true), false);
    f.extension.disable();
});

test('while the chat window is open, the focus moving to another window, or none, is told to its helper alone', async () => {
    const f = await fixture();
    const other = Object.assign(new Signals(), {get_id: () => 7001, get_pid: () => 4243, get_frame_rect: () => ({x: 0, y: 0, width: 10, height: 10})});
    const told = () => f.actions.filter(([, , , , value]) => value.value[0] === 'chatFocusChanged').map(([destination]) => destination);
    f.display.focus_window = other; f.display.emit('notify::focus-window');
    assert.deepEqual(told(), [], 'told with no chat window open');
    assert.equal(f.chat(true), true);
    f.display.emit('notify::focus-window');
    assert.deepEqual(told(), [], 'told with the focus where it was');
    f.display.focus_window = f.window; f.display.emit('notify::focus-window');
    assert.deepEqual(told(), [':1.42']);
    f.display.focus_window = null; f.display.emit('notify::focus-window');
    assert.deepEqual(told(), [':1.42', ':1.42']);
    assert.equal(f.chat(false), true);
    f.display.focus_window = other; f.display.emit('notify::focus-window');
    assert.deepEqual(told(), [':1.42', ':1.42'], 'told after the chat window closed');
    f.extension.disable();
});

test('while the chat window is open, a click in the window in front or on the Shell is told to its helper alone, and every press goes on', async () => {
    const f = await fixture();
    const other = Object.assign(new Signals(), {get_id: () => 7001, get_pid: () => 4243, get_frame_rect: () => ({x: 0, y: 0, width: 10, height: 10})});
    const told = () => f.actions.filter(([, , , , value]) => value.value[0] === 'chatMouseDown').map(([destination]) => destination);
    const press = type => [...f.filters.values()].map(filter => filter({type: () => type}));
    f.window.emit('raised');
    assert.deepEqual(told(), [], 'told with no helper');
    // The helper holds the dictation key, with no chat window open: still nothing.
    assert.equal(f.hotkey(true), true);
    f.window.emit('raised');
    assert.deepEqual(told(), [], 'told with no chat window open');
    assert.equal(f.filters.size, 0, 'nothing filtered with no chat window open');
    assert.equal(f.chat(true), true);
    assert.equal(f.filters.size, 1);
    // A click inside the window in front raises it again.
    f.window.emit('raised');
    assert.deepEqual(told(), [':1.42']);
    // A press on the Shell's own UI, or a touch, goes on where it was going; a move or a release is no click.
    assert.deepEqual(press(6), [false]);
    assert.deepEqual(press(9), [false]);
    assert.deepEqual(press(3), [false]);
    assert.deepEqual(press(7), [false]);
    assert.deepEqual(told(), [':1.42', ':1.42', ':1.42']);
    // Opening the chat window again adds no second filter.
    assert.equal(f.chat(true), true);
    assert.equal(f.filters.size, 1);
    // The window that was in front is followed no more; the new one is.
    f.display.focus_window = other; f.display.emit('notify::focus-window');
    f.window.emit('raised');
    assert.deepEqual(told(), [':1.42', ':1.42', ':1.42']);
    other.emit('raised');
    assert.deepEqual(told(), [':1.42', ':1.42', ':1.42', ':1.42']);
    assert.equal(f.chat(false), true);
    assert.equal(f.filters.size, 0);
    other.emit('raised');
    assert.deepEqual(told(), [':1.42', ':1.42', ':1.42', ':1.42'], 'told after the chat window closed');
    // A helper that goes away while its chat window is open leaves no filter.
    assert.equal(f.chat(true), true);
    f.disconnectOwner();
    assert.equal(f.filters.size, 0);
    other.emit('raised');
    assert.deepEqual(told(), [':1.42', ':1.42', ':1.42', ':1.42']);
    assert.equal(f.chat(true), true);
    f.extension.disable();
    assert.equal(f.filters.size, 0, 'disabling leaves no filter');
    // Turned on again, the Shell tells every helper it is ready, and the helper whose chat window is
    // still open tells it so again: clicks and focus changes are followed as before.
    f.actions.length = 0;
    f.extension.enable();
    assert.deepEqual(f.actions.map(([destination, , , , value]) => [destination, value.value[0]]), [[null, 'ready']]);
    f.actions.length = 0;
    other.emit('raised');
    assert.deepEqual(told(), [], 'told before the chat window was told again');
    assert.equal(f.chat(true), true);
    assert.equal(f.filters.size, 1);
    other.emit('raised');
    assert.deepEqual(press(6), [false]);
    f.display.focus_window = f.window; f.display.emit('notify::focus-window');
    assert.deepEqual(told(), [':1.42', ':1.42']);
    assert.ok(f.actions.some(([destination, , , , value]) => destination === ':1.42' && value.value[0] === 'chatFocusChanged'));
    f.extension.disable();
    assert.equal(f.filters.size, 0);
});

test('a window-relative caret is placed in the focused window\'s content, scaled, and refused outside it', async () => {
    const f = await fixture();
    assert.deepEqual(JSON.parse(f.extension.FromWindow(30, 40, 0, 18)), {x: 140, y: 180, width: 1, height: 18, source: 'accessibility'});
    f.theme.scale_factor = 2;
    assert.deepEqual(JSON.parse(f.extension.FromWindow(30, 40, 2, 18)), {x: 170, y: 220, width: 4, height: 36, source: 'accessibility'});
    f.theme.scale_factor = 1;
    for (const outside of [[-1, 40, 1, 18], [30, -1, 1, 18], [480, 40, 1, 18], [30, 340, 1, 18]])
        assert.equal(f.extension.FromWindow(...outside), 'null', String(outside));
    for (const invalid of [[NaN, 40, 1, 18], [30, 40, -1, 18], [30, 40, 1, 0], [30, Infinity, 1, 18]])
        assert.equal(f.extension.FromWindow(...invalid), 'null', String(invalid));
    f.overview.visible = true; assert.equal(f.extension.FromWindow(30, 40, 1, 18), 'null'); f.overview.visible = false;
    f.sessionMode.isLocked = true; assert.equal(f.extension.FromWindow(30, 40, 1, 18), 'null'); f.sessionMode.isLocked = false;
    f.display.focus_window = null; assert.equal(f.extension.FromWindow(30, 40, 1, 18), 'null');
    f.extension.disable();
});

test('exported protocol matches the native GNOME peer and unicast Action envelope', async () => {
    const f = await fixture();
    const {xml, path} = f.protocol();
    assert.equal(path, '/ai/tabmail/Voice/Caret');
    assert.match(xml, /<interface name="ai\.tabmail\.Voice\.Caret">/);
    assert.match(xml, /<method name="Version"><arg type="u" direction="out"\/><\/method>/);
    assert.match(xml, /<method name="Read"><arg type="s" direction="out"\/><\/method>/);
    assert.match(xml, /<method name="SetRecording"><arg type="b" direction="in"\/><arg type="b" direction="out"\/><\/method>/);
    assert.match(xml, /<method name="SetChatOpen"><arg type="b" direction="in"\/><arg type="b" direction="out"\/><\/method>/);
    assert.match(xml, /<method name="FromWindow"><arg type="d" direction="in"\/><arg type="d" direction="in"\/><arg type="d" direction="in"\/><arg type="d" direction="in"\/><arg type="s" direction="out"\/><\/method>/);
    assert.match(xml, /<signal name="Action"><arg type="s"\/><\/signal>/);
    assert.match(xml, /<method name="SetHotkey"><arg type="b" direction="in"\/><arg type="b" direction="out"\/><\/method>/);
    assert.match(xml, /<method name="Holding"><arg type="b" direction="out"\/><\/method>/);
    assert.match(xml, /<method name="Focus"><arg type="t" direction="out"\/><arg type="u" direction="out"\/><\/method>/);
    assert.match(xml, /<method name="App"><arg type="t" direction="in"\/><arg type="s" direction="out"\/><arg type="s" direction="out"\/><\/method>/);
    assert.match(xml, /<method name="SetKey"><arg type="u" direction="in"\/><arg type="au" direction="in"\/><arg type="au" direction="in"\/><arg type="b" direction="out"\/><\/method>/);
    assert.match(xml, /<method name="TryKey"><arg type="u" direction="in"\/><arg type="au" direction="in"\/><arg type="b" direction="out"\/><\/method>/);
    assert.match(xml, /<method name="Capture"><arg type="b" direction="out"\/><\/method>/);
    assert.match(xml, /<method name="EndCapture"><arg type="b" direction="out"\/><\/method>/);
    assert.match(xml, /<signal name="CaptureKey"><arg type="u"\/><arg type="u"\/><arg type="b"\/><arg type="b"\/><arg type="b"\/><arg type="u"\/><\/signal>/);
    assert.match(xml, /<signal name="CaptureEnded"><arg type="s"\/><\/signal>/);
    assert.equal(f.extension.Version(), 6);
    assert.equal(f.recording(true), true);
    f.display.emit('accelerator-activated', [...f.grabs.keys()][0]);
    assert.deepEqual(f.actions[0].slice(0, 4), [':1.42', path, 'ai.tabmail.Voice.Caret', 'Action']);
    assert.equal(f.actions[0][4].type, '(s)');
    assert.equal(f.actions[0][4].value[0], 'toggleMode');
    f.extension.disable();
});

test('Focus names the Shell\'s focus window by id and process, through the dictation hold, and none when locked or the Shell has the keyboard', async () => {
    const f = await fixture();
    Object.assign(f.window, {get_id: () => 7000, get_pid: () => 4242});
    assert.deepEqual([...f.extension.Focus()], [7000, 4242]);
    // The hold takes the keyboard to the Shell; the focus window, and so the answer, stay.
    assert.equal(f.hotkey(true), true);
    f.display.emit('accelerator-activated', grabOf(f, 'Alt_R'));
    assert.equal(f.modals.length, 1);
    assert.deepEqual([...f.extension.Focus()], [7000, 4242]);
    // The Shell's own interface over the hold (a system dialog) has the keyboard: no window has it.
    f.shellModal(true);
    assert.deepEqual([...f.extension.Focus()], [0, 0]);
    f.shellModal(false);
    f.key('release', KEY.Alt_R);
    assert.equal(f.modals.length, 0);
    assert.deepEqual([...f.extension.Focus()], [7000, 4242]);
    // The overview, the window switcher or a menu has the keyboard, the focus window unchanged: none.
    f.shellModal(true);
    assert.deepEqual([...f.extension.Focus()], [0, 0]);
    f.shellModal(false);
    assert.deepEqual([...f.extension.Focus()], [7000, 4242]);
    const other = {get_id: () => 7001, get_pid: () => -1};
    f.display.focus_window = other;
    assert.deepEqual([...f.extension.Focus()], [7001, 0], 'a window with no known process names none');
    f.sessionMode.isLocked = true; assert.deepEqual([...f.extension.Focus()], [0, 0]); f.sessionMode.isLocked = false;
    f.display.focus_window = null; assert.deepEqual([...f.extension.Focus()], [0, 0]);
    f.extension.disable();
});

test('App names a live window\'s app as the Shell\'s window tracker does, none for a window it can\'t name, and an error for no live window', async () => {
    const f = await fixture();
    // The answer the D-Bus invocation is given: the reply's values, or the error's name.
    const App = id => {
        let answer;
        f.extension.AppAsync([id], {
            return_value: variant => { assert.equal(variant.type, '(ss)'); answer = [...variant.value]; },
            return_dbus_error: (name, message) => { assert.equal(typeof message, 'string'); answer = name; },
        });
        return answer;
    };
    const noWindow = 'ai.tabmail.Voice.Caret.Error.NoWindow';
    const app = (id, name, windowBacked = false) => ({get_id: () => id, get_name: () => name, is_window_backed: () => windowBacked});
    // Snap Chromium: its process names no launcher, the Shell names its desktop file.
    f.apps.set(f.window, app('chromium_chromium.desktop', 'Chromium Web Browser'));
    assert.deepEqual(App(7000), ['chromium_chromium.desktop', 'Chromium Web Browser']);
    // Another live window, and only the window asked about: by its id, not the window in front.
    const other = {get_id: () => 7001, get_pid: () => 4343};
    f.actors.push({meta_window: other});
    f.apps.set(other, app('org.gnome.TextEditor.desktop', 'Text Editor'));
    assert.deepEqual(App(7001), ['org.gnome.TextEditor.desktop', 'Text Editor']);
    assert.deepEqual(App(7000), ['chromium_chromium.desktop', 'Chromium Web Browser']);
    // An app with no name still has its id.
    f.apps.set(other, app('org.gnome.TextEditor.desktop', null));
    assert.deepEqual(App(7001), ['org.gnome.TextEditor.desktop', '']);
    // A live window whose app the Shell names by the window alone (no desktop file), one with no id, or none: no app.
    f.apps.set(other, app('window:7001', 'Synthetic window', true));
    assert.deepEqual(App(7001), ['', '']);
    f.apps.set(other, app(null, 'Synthetic window'));
    assert.deepEqual(App(7001), ['', '']);
    f.apps.delete(other);
    assert.deepEqual(App(7001), ['', '']);
    // No live window has the id (0, a closed window's, or one that was never the Shell's): the error, not an
    // empty answer, so the window's launcher can't stand in for the Shell.
    assert.equal(App(7002), noWindow);
    assert.equal(App(0), noWindow);
    f.actors.length = 0;
    assert.equal(App(7000), noWindow);
    f.extension.disable();
});

const sent = f => f.actions.map(([destination, , , , value]) => `${destination} ${value.value[0]}`);
const grabOf = (f, key) => [...f.grabs].find(([, name]) => name === key)?.[0];
const RIGHT_ALT = ['Alt_R', '<Shift>Alt_R', '<Alt>Alt_R', '<Shift><Alt>Alt_R'];

test('Right Alt held takes the whole keyboard: Space switches mode, Escape cancels, the rest is swallowed, its release ends the hold', async () => {
    const f = await fixture();
    f.caret();
    assert.equal(f.hotkey(true), true);
    assert.deepEqual([...f.grabs.values()], RIGHT_ALT);
    assert.ok([...f.allowed.values()].every(mode => mode === 1));
    assert.equal(f.extension.Holding(), false);
    f.display.emit('accelerator-activated', grabOf(f, 'Alt_R'));
    assert.deepEqual(sent(f), [':1.42 hotkeyDown']);
    assert.equal(f.modals.length, 1);
    assert.equal(f.modals[0].params.actionMode, 0, 'no Shell keybinding runs during the hold');
    assert.deepEqual(f.added, [f.modals[0].actor]);
    assert.equal(f.modals[0].actor.reactive, true);
    assert.equal(f.extension.Holding(), true);
    // The app in front lost its keyboard focus to the hold: the caret read as the key went down stays.
    f.inputMethod.currentFocus = null;
    assert.equal(JSON.parse(f.extension.Read()).x, 200);
    f.display.emit('accelerator-activated', grabOf(f, 'Alt_R'));
    assert.equal(f.modals.length, 1, 'one hold');
    assert.deepEqual(f.key('press', KEY.space), [true]);
    assert.deepEqual(f.key('press', KEY.space, true), [true], 'a held Space repeats nothing');
    assert.deepEqual(f.key('release', KEY.space), [true]);
    assert.deepEqual(f.key('press', KEY.a), [true], 'another key reaches no app');
    assert.deepEqual(f.key('release', KEY.a), [true]);
    assert.deepEqual(sent(f), [':1.42 hotkeyDown', ':1.42 toggleMode']);
    assert.deepEqual(f.key('release', KEY.Alt_R), [true]);
    assert.deepEqual(sent(f).slice(2), [':1.42 hotkeyUp']);
    assert.equal(f.modals.length, 0);
    assert.ok(f.added[0].destroyed);
    assert.equal(f.extension.Holding(), false);
    assert.equal(f.extension.Read(), 'null', 'after the hold the caret is read live again');
    f.extension.disable();
});

test('Shift with Right Alt is agent mode, and its release (Meta_R with Shift down) ends the hold', async () => {
    const f = await fixture();
    f.hotkey(true);
    // With Shift down, a Latin layout names Right Alt Meta_R: it is still the dictation key.
    f.pressing(KEY.Meta_R);
    f.display.emit('accelerator-activated', grabOf(f, '<Shift>Alt_R'));
    assert.equal(f.modals.length, 1);
    assert.equal(f.grabs.size, RIGHT_ALT.length, 'the key is kept');
    f.key('release', KEY.Meta_R);
    assert.deepEqual(sent(f), [':1.42 hotkeyAgentDown', ':1.42 hotkeyUp']);
    f.pressing(KEY.Alt_R);
    // A latched Alt (Sticky Keys) is on the next press: it still starts a hold.
    f.display.emit('accelerator-activated', grabOf(f, '<Alt>Alt_R'));
    f.key('release', KEY.Alt_R);
    f.display.emit('accelerator-activated', grabOf(f, '<Shift><Alt>Alt_R'));
    f.key('release', KEY.Alt_R);
    assert.deepEqual(sent(f).slice(2), [':1.42 hotkeyDown', ':1.42 hotkeyUp', ':1.42 hotkeyAgentDown', ':1.42 hotkeyUp']);
    assert.equal(f.modals.length, 0);
    assert.equal(f.hotkey(false, ':1.99'), false, 'another client cannot release it');
    assert.equal(f.hotkey(false), true);
    assert.equal(f.grabs.size, 0);
    assert.equal(f.hotkey(true, ':1.99'), true, 'released, it is anyone\'s again');
    f.extension.disable();
});

test('Escape during the hold cancels and lets go of the recording keys; the hold lasts until Right Alt is up', async () => {
    const f = await fixture();
    f.hotkey(true);
    f.display.emit('accelerator-activated', grabOf(f, 'Alt_R'));
    assert.equal(f.recording(true), true);
    assert.equal(f.chat(true), true);
    f.key('press', KEY.Escape);
    assert.deepEqual(sent(f), [':1.42 hotkeyDown', ':1.42 cancel']);
    assert.deepEqual([...f.grabs.values()], RIGHT_ALT, 'the recording keys and the chat\'s Escape are let go');
    assert.equal(f.modals.length, 1);
    f.key('release', KEY.Alt_R);
    assert.deepEqual(sent(f).slice(2), [':1.42 hotkeyUp']);
    f.extension.disable();
});

test('a grab over the hold (a system dialog) ends it', async () => {
    const f = await fixture();
    f.hotkey(true);
    f.display.emit('accelerator-activated', grabOf(f, 'Alt_R'));
    f.modals[0].grab.revoked = true;
    f.modals[0].grab.emit('notify::revoked');
    assert.deepEqual(sent(f), [':1.42 hotkeyDown', ':1.42 hotkeyUp']);
    assert.equal(f.modals.length, 0);
    assert.equal(f.extension.Holding(), false);
    f.extension.disable();
});

test('a grab under the hold ending (an app\'s popup closing) leaves the hold', async () => {
    const f = await fixture();
    f.hotkey(true);
    f.display.emit('accelerator-activated', grabOf(f, 'Alt_R'));
    // Mutter notifies the topmost grab when any grab is unlinked; this one is not revoked.
    f.modals[0].grab.revoked = false;
    f.modals[0].grab.emit('notify::revoked');
    assert.deepEqual(sent(f), [':1.42 hotkeyDown']);
    assert.equal(f.modals.length, 1);
    assert.equal(f.extension.Holding(), true);
    f.key('release', KEY.Alt_R);
    assert.deepEqual(sent(f).slice(1), [':1.42 hotkeyUp']);
    f.extension.disable();
});

test('the hold ends when Right Alt comes up under another name (the layout switched while it was held)', async () => {
    const f = await fixture();
    f.hotkey(true);
    f.display.emit('accelerator-activated', grabOf(f, 'Alt_R'));
    f.key('release', KEY.ISO_Level3_Shift, false, CODE.rightAlt);
    assert.deepEqual(sent(f), [':1.42 hotkeyDown', ':1.42 hotkeyUp']);
    assert.equal(f.modals.length, 0);
    assert.equal(f.extension.Holding(), false);
    f.extension.disable();
});

/** Mutter finds Alt_R through a fallback layout where the one in use has none (Greek, Hebrew,
 * Arabic), so the grab succeeds and Right Alt still arrives, as AltGr. */
test('Right Alt pressed as AltGr starts no hold, is given back, and the helper is told why', async () => {
    const f = await fixture();
    f.hotkey(true);
    f.pressing(KEY.ISO_Level3_Shift);
    f.display.emit('accelerator-activated', grabOf(f, 'Alt_R'));
    assert.equal(f.modals.length, 0, 'the keyboard is not held');
    assert.equal(f.extension.Holding(), false);
    assert.equal(f.grabs.size, 0, 'Right Alt types again');
    assert.deepEqual(sent(f), [':1.42 hotkeyUnavailable']);
    // During a dictation the recording keys stay.
    f.pressing(KEY.Alt_R);
    f.hotkey(true); f.recording(true);
    f.pressing(KEY.ISO_Level3_Shift);
    f.display.emit('accelerator-activated', grabOf(f, '<Shift>Alt_R'));
    assert.deepEqual([...f.grabs.values()], ['space', 'Escape']);
    assert.deepEqual(sent(f).slice(1), [':1.42 hotkeyUnavailable']);
    f.extension.disable();
});

test('the dictation key outlives each dictation, its Escape and its chat', async () => {
    const f = await fixture();
    f.hotkey(true);
    assert.equal(f.recording(true), true);
    assert.deepEqual([...f.grabs.values()].sort(), [...RIGHT_ALT, 'Escape', 'space'].sort());
    f.display.emit('accelerator-activated', grabOf(f, 'Escape'));
    assert.deepEqual(sent(f), [':1.42 cancel']);
    assert.deepEqual([...f.grabs.values()], RIGHT_ALT);
    f.chat(true); f.recording(true); f.recording(false); f.chat(false);
    assert.deepEqual([...f.grabs.values()], RIGHT_ALT);
    f.failGrab('space');
    assert.equal(f.recording(true), false);
    assert.deepEqual([...f.grabs.values()], RIGHT_ALT, 'a recording key that cannot be had leaves the dictation key');
    assert.deepEqual(sent(f).slice(1), [], 'only the dictation key says it is unavailable');
    f.failGrab(null);
    assert.equal(f.recording(true), true);
    f.extension.disable();
});

test('a dictation key that cannot be had keeps the keys already held, and the helper is told why', async () => {
    const f = await fixture();
    f.recording(true);
    // Right Alt is AltGr on this layout: the Shell has no Alt_R key to hold.
    f.failGrab('Alt_R');
    assert.equal(f.hotkey(true), false);
    assert.deepEqual([...f.grabs.values()], ['space', 'Escape']);
    assert.deepEqual(sent(f), [':1.42 hotkeyUnavailable']);
    f.failGrab('<Shift>Alt_R');
    assert.equal(f.hotkey(true, ':1.99'), false, 'another client is refused without a reason');
    assert.deepEqual(sent(f), [':1.42 hotkeyUnavailable']);
    f.extension.disable();
});

test('a lock, a lost helper or disabling ends a hold; unlocking asks helpers again', async () => {
    const f = await fixture();
    f.hotkey(true);
    f.display.emit('accelerator-activated', grabOf(f, 'Alt_R'));
    f.sessionMode.isLocked = true; f.sessionMode.emit('updated');
    assert.deepEqual(sent(f), [':1.42 hotkeyDown', ':1.42 hotkeyUp']);
    assert.equal(f.modals.length, 0);
    assert.equal(f.grabs.size, 0);
    assert.equal(f.hotkey(true), false);
    f.sessionMode.isLocked = false; f.sessionMode.emit('updated');
    assert.deepEqual(sent(f).slice(2), ['null ready']);
    assert.equal(f.hotkey(true), true);
    f.display.emit('accelerator-activated', grabOf(f, 'Alt_R'));
    f.disconnectOwner();
    assert.equal(f.modals.length, 0);
    assert.equal(f.grabs.size, 0);
    f.hotkey(true);
    f.display.emit('accelerator-activated', grabOf(f, 'Alt_R'));
    f.extension.disable();
    assert.equal(f.modals.length, 0);
    assert.equal(f.grabs.size, 0);
    assert.deepEqual(sent(f).slice(-1), [':1.42 hotkeyUp']);
});

// The signals sent, as `<destination> <name> <values>`.
const signals = f => f.actions.map(([destination, , , name, value]) => `${destination} ${name} ${JSON.stringify(value.value)}`);
const D = 40; // the D key's X key code

test('a recorded key is held by its key code with the helper\'s masks, for dictation and agent mode, whatever it types', async () => {
    const f = await fixture();
    assert.equal(f.hotkey(true), true);
    assert.deepEqual([...f.grabs.values()], RIGHT_ALT);
    // Another key: Right Alt is let go first, and the recorded key's accelerators name it by its code.
    assert.equal(f.setKey(D, [1], [5]), true);
    assert.deepEqual([...f.grabs.values()], ['<Control>0x28', '<Control><Shift>0x28']);
    f.pressing(KEY.a, D); // a layout where the key types something else: still the key, and no AltGr refusal
    f.display.emit('accelerator-activated', grabOf(f, '<Control>0x28'));
    assert.deepEqual(sent(f), [':1.42 hotkeyDown']);
    assert.equal(f.modals.length, 1, 'the keyboard is held');
    f.key('release', KEY.a, false, D);
    assert.deepEqual(sent(f), [':1.42 hotkeyDown', ':1.42 hotkeyUp']);
    f.actions.length = 0;
    f.display.emit('accelerator-activated', grabOf(f, '<Control><Shift>0x28'));
    assert.deepEqual(sent(f), [':1.42 hotkeyAgentDown']);
    f.key('release', KEY.a, false, D);
    // Every modifier, and a key code below 0x10 still two digits (Mutter reads `0xa` as a keysym).
    assert.equal(f.setKey(9 + 1, [15]), true);
    assert.deepEqual([...f.grabs.values()], ['<Control><Alt><Shift><Super>0x0a']);
    // Changing it while it is held ends the hold first.
    f.display.emit('accelerator-activated', grabOf(f, '<Control><Alt><Shift><Super>0x0a'));
    assert.equal(f.modals.length, 1);
    f.actions.length = 0;
    assert.equal(f.setKey(D, [0], [4]), true);
    assert.equal(f.modals.length, 0);
    assert.deepEqual(sent(f), [':1.42 hotkeyUp']);
    assert.deepEqual([...f.grabs.values()], ['0x28', '<Shift>0x28']);
    // The same key again changes nothing.
    const ids = [...f.grabs.keys()];
    assert.equal(f.setKey(D, [0], [4]), true);
    assert.deepEqual([...f.grabs.keys()], ids);
    // Right Alt again, by its keysym.
    assert.equal(f.hotkey(true), true);
    assert.deepEqual([...f.grabs.values()], RIGHT_ALT);
    // No masks is no key: refused, and the key held stays held (the helper lets a key go with SetHotkey(false)).
    assert.equal(f.setKey(D, [1]), true);
    const held = [...f.grabs.values()];
    assert.equal(f.setKey(D, [], []), false);
    assert.deepEqual([...f.grabs.values()], held);
    assert.equal(f.hotkey(false), true);
    assert.equal(f.grabs.size, 0);
    f.extension.disable();
});

test('a recorded key the helper could not have sent, or another client\'s, is refused and changes nothing', async () => {
    const f = await fixture();
    assert.equal(f.setKey(D, [1]), true);
    const held = [...f.grabs.values()];
    const many = Array.from({length: 17}, (_, index) => index % 16);
    for (const [code, dictation, agent] of [[7, [0], []], [256, [0], []], [1.5, [0], []], [D, [16], []], [D, [-1], []], [D, [0.5], []],
        [D, many, []], [D, [], [4]], [D, [0], [16]]])
        assert.equal(f.setKey(code, dictation, agent), false, `${code} ${dictation} ${agent}`);
    assert.equal(f.setKey(D, [0], [], ':1.99'), false, 'another client');
    assert.deepEqual([...f.grabs.values()], held);
    // Another client's key changes nothing either: not the hold under way, not the keys the helper asks for next.
    f.pressing(KEY.a, D);
    f.display.emit('accelerator-activated', grabOf(f, '<Control>0x28'));
    f.actions.length = 0;
    assert.equal(f.setKey(D + 1, [0], [], ':1.99'), false);
    assert.equal(f.modals.length, 1, 'the hold goes on');
    assert.deepEqual(sent(f), [], 'and is not ended');
    f.key('release', KEY.a, false, D);
    assert.equal(f.recording(true), true);
    assert.deepEqual([...f.grabs.values()].filter(key => key.includes('0x')), held, 'the helper\'s own key, still');
    f.extension.disable();
});

test('a recorded key the Shell cannot hold is refused without the AltGr signal, and the other keys stay', async () => {
    const f = await fixture();
    assert.equal(f.recording(true), true);
    f.failGrab('<Control>0x28');
    assert.equal(f.setKey(D, [1]), false);
    assert.deepEqual([...f.grabs.values()], ['space', 'Escape']);
    assert.deepEqual(sent(f), [], 'its refusal is the answer; hotkeyUnavailable is Right Alt\'s AltGr');
    f.extension.disable();
});

test('a recorded key the Shell cannot hold, with nothing else held, is refused without the AltGr signal too', async () => {
    const f = await fixture();
    // Right Alt first, let go: the next key set is the recorded key's own.
    assert.equal(f.hotkey(true), true);
    assert.equal(f.hotkey(false), true);
    for (const ask of [() => f.setKey(D, [1]), () => f.setKey(D, [1])]) {
        f.failGrab('<Control>0x28');
        f.actions.length = 0;
        assert.equal(ask(), false);
        assert.equal(f.grabs.size, 0);
        assert.deepEqual(sent(f), [], 'a recorded key is no AltGr');
    }
    // Right Alt itself still says AltGr when the Shell can't hold it.
    f.failGrab('Alt_R');
    assert.equal(f.hotkey(true), false);
    assert.deepEqual(sent(f), [':1.42 hotkeyUnavailable']);
    f.extension.disable();
});

test('the trial hold takes each accelerator and lets it go, and counts the key already held', async () => {
    const f = await fixture();
    assert.equal(f.extension.TryKey(D, [1, 5]), true);
    assert.equal(f.grabs.size, 0, 'nothing kept');
    f.failGrab('<Control><Shift>0x28');
    assert.equal(f.extension.TryKey(D, [1, 5]), false);
    assert.equal(f.grabs.size, 0, 'the one taken is let go');
    f.failGrab(null);
    assert.equal(f.setKey(D, [1], [5]), true);
    f.failGrab('<Control>0x28'); // held already, by this extension
    assert.equal(f.extension.TryKey(D, [1, 5]), true);
    assert.equal(f.grabs.size, 2);
    for (const [code, masks] of [[7, [0]], [D, []], [D, [16]], [D, 'x']]) assert.equal(f.extension.TryKey(code, masks), false);
    f.extension.disable();
});

test('a capture streams every key to its helper under a modal grab while the app\'s window has the focus', async () => {
    const f = await fixture();
    assert.equal(f.capture(1), false, 'another process\'s window is in front');
    assert.equal(f.modals.length, 0);
    assert.equal(f.capture(4242), true);
    assert.equal(f.modals.length, 1);
    assert.equal(f.modals[0].params.actionMode, 0, 'no action: no accelerator and no overlay');
    assert.equal(f.added.length, 1);
    assert.equal(f.captured('press', KEY.d, D, {typed: 'd'})[0], true, 'kept from everyone');
    f.captured('press', KEY.d, D, {repeated: true, typed: 'd'});
    f.captured('release', KEY.d, D);
    f.captured('press', KEY.Super_L, 133);
    f.captured('press', KEY.Super_R, 134);
    f.captured('press', 0xffe1, 50); // no character, no name
    assert.deepEqual(signals(f), [
        `:1.42 CaptureKey [${D},${KEY.d},true,false,false,100]`,
        `:1.42 CaptureKey [${D},${KEY.d},true,true,false,100]`,
        `:1.42 CaptureKey [${D},${KEY.d},false,false,false,0]`,
        `:1.42 CaptureKey [133,${KEY.Super_L},true,false,true,0]`,
        `:1.42 CaptureKey [134,${KEY.Super_R},true,false,true,0]`,
        `:1.42 CaptureKey [50,${0xffe1},true,false,false,0]`,
    ]);
    // Another client cannot end it; the helper can, and is not told back.
    f.actions.length = 0;
    assert.equal(f.endCapture(':1.99'), true);
    assert.equal(f.modals.length, 1);
    assert.equal(f.endCapture(), true);
    assert.equal(f.modals.length, 0);
    assert.ok(f.added[0].destroyed);
    assert.deepEqual(signals(f), []);
    // With nothing held the session is anyone's again.
    assert.equal(f.capture(4242, ':1.99'), true);
    f.endCapture(':1.99');
    // A setting naming one key: only that key is it. None set: no key is it.
    f.overlay('Super_L');
    assert.equal(f.capture(), true);
    f.captured('press', KEY.Super_L, 133);
    f.captured('press', KEY.Super_R, 134);
    assert.deepEqual(signals(f), [`:1.42 CaptureKey [133,${KEY.Super_L},true,false,true,0]`, `:1.42 CaptureKey [134,${KEY.Super_R},true,false,false,0]`]);
    f.actions.length = 0;
    f.overlay('');
    assert.equal(f.capture(), true);
    f.captured('press', KEY.Super_L, 133);
    assert.deepEqual(signals(f), [`:1.42 CaptureKey [133,${KEY.Super_L},true,false,false,0]`]);
    f.extension.disable();
});

test('a capture starts only for the app that started its caller, and a start still being looked up can be called off', async () => {
    const f = await fixture();
    // A capture whose answer comes later: its result, once answered.
    const later = (owner = ':1.42') => {
        const answer = {};
        f.extension.CaptureAsync([], {get_sender: () => owner, return_value: value => {answer.started = value.value[0];}});
        return answer;
    };
    // A caller started by another process than the focused window's: refused, no grab.
    assert.equal(f.capture(4243), false);
    assert.equal(f.modals.length, 0);
    // A caller the bus can't name a process for: refused.
    assert.equal(f.call('Capture', [], ':1.77'), false);
    assert.equal(f.modals.length, 0);
    // The app's own helper: started.
    assert.equal(f.capture(), true);
    assert.equal(f.modals.length, 1);
    f.endCapture();
    assert.equal(f.modals.length, 0);
    // EndCapture while the app is still being looked up: the start does not happen.
    f.holdLookups(true);
    const ended = later();
    f.endCapture();
    f.lookups.shift()();
    assert.equal(ended.started, false);
    assert.equal(f.modals.length, 0);
    // Another client's EndCapture calls nothing off.
    const kept = later();
    f.endCapture(':1.99');
    f.lookups.shift()();
    assert.equal(kept.started, true);
    assert.equal(f.modals.length, 1);
    f.endCapture();
    // A newer request: the older one starts nothing, the newer does.
    const older = later(), newer = later();
    f.lookups.shift()();
    f.lookups.shift()();
    assert.deepEqual([older.started, newer.started], [false, true]);
    assert.equal(f.modals.length, 1);
    f.endCapture();
    // Disabling the extension: a start still being looked up starts nothing.
    const disabled = later();
    f.extension.disable();
    f.lookups.shift()();
    assert.equal(disabled.started, false);
    assert.equal(f.modals.length, 0);
});

test('a chat or a dictation let go during a capture leaves the capture and the session as they are', async () => {
    const f = await fixture();
    for (const [want, release] of [[() => f.chat(true), () => f.chat(false)], [() => f.recording(true), () => f.recording(false)]]) {
        assert.equal(want(), true);
        assert.equal(f.capture(), true);
        f.actions.length = 0;
        assert.equal(release(), true);
        assert.equal(f.modals.length, 1, 'the capture keeps the keyboard');
        assert.deepEqual(signals(f).filter(each => each.includes('CaptureEnded')), [], 'and does not end');
        assert.equal(f.capture(4242, ':1.99'), false, 'the session is still the helper\'s');
        f.endCapture();
        assert.equal(f.modals.length, 0);
    }
    f.extension.disable();
});

test('a capture ends at a click, a focus change, a Shell dialog, a lock or the helper leaving, and says why', async () => {
    const f = await fixture();
    const ended = () => signals(f).filter(line => line.includes('CaptureEnded'));
    for (const signal of ['button-press-event', 'touch-event']) {
        f.actions.length = 0;
        assert.equal(f.capture(), true);
        f.modals[0].actor.emit(signal);
        assert.equal(f.modals.length, 0);
        assert.deepEqual(ended(), [':1.42 CaptureEnded ["cancel"]']);
    }
    f.actions.length = 0;
    assert.equal(f.capture(), true);
    const other = Object.assign(new Signals(), {get_frame_rect: f.window.get_frame_rect, get_id: () => 7001, get_pid: () => 4243});
    f.display.focus_window = other; f.display.emit('notify::focus-window');
    assert.equal(f.modals.length, 0);
    assert.deepEqual(ended(), [':1.42 CaptureEnded ["focusLost"]']);
    f.display.focus_window = f.window; f.display.emit('notify::focus-window');
    f.actions.length = 0;
    assert.equal(f.capture(), true);
    const {grab} = f.modals[0];
    grab.revoked = false; grab.emit('notify::revoked');
    assert.equal(f.modals.length, 1, 'a grab ending under it is no revocation');
    grab.revoked = true; grab.emit('notify::revoked');
    assert.equal(f.modals.length, 0);
    assert.deepEqual(ended(), [':1.42 CaptureEnded ["focusLost"]']);
    f.actions.length = 0;
    assert.equal(f.capture(), true);
    f.sessionMode.isLocked = true; f.sessionMode.emit('updated');
    assert.equal(f.modals.length, 0);
    assert.deepEqual(ended(), [':1.42 CaptureEnded ["focusLost"]']);
    f.sessionMode.isLocked = false; f.sessionMode.emit('updated');
    assert.equal(f.capture(), true);
    f.disconnectOwner();
    assert.equal(f.modals.length, 0);
    assert.equal(f.capture(4242, ':1.99'), true, 'the session is let go with it');
    f.extension.disable();
    assert.equal(f.modals.length, 0);
});

test('a capture never starts over a dictation hold, a lock, a Shell modal or another helper, and a newer one replaces it', async () => {
    const f = await fixture();
    assert.equal(f.hotkey(true), true);
    f.display.emit('accelerator-activated', grabOf(f, 'Alt_R'));
    assert.equal(f.capture(), false, 'a dictation hold');
    f.key('release', KEY.Alt_R);
    f.shellModal(true);
    assert.equal(f.capture(), false, 'the Shell has the keyboard');
    f.shellModal(false);
    f.sessionMode.isLocked = true;
    assert.equal(f.capture(), false, 'locked');
    f.sessionMode.isLocked = false;
    assert.equal(f.capture(4242, ':1.99'), false, 'another helper owns the session');
    f.display.focus_window = null;
    assert.equal(f.capture(), false, 'no window has the focus');
    f.display.focus_window = f.window;
    f.actions.length = 0;
    assert.equal(f.capture(), true);
    assert.equal(f.capture(), true);
    assert.equal(f.modals.length, 1, 'one capture at a time');
    assert.ok(f.added.at(-2).destroyed && !f.added.at(-1).destroyed);
    assert.deepEqual(signals(f), [], 'the helper replaced it itself');
    // The dictation key stays held through it, and after it.
    f.endCapture();
    assert.deepEqual([...f.grabs.values()], RIGHT_ALT);
    f.extension.disable();
});
