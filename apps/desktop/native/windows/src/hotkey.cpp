// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

#include <windows.h>
#include <tlhelp32.h>
#include <nlohmann/json.hpp>
#include <algorithm>
#include <atomic>
#include <cmath>
#include <iostream>
#include <memory>
#include <optional>
#include <string>
#include <thread>
#include "capture_reply.h"
#include "key_router.h"
#include "output.h"

using JSON = nlohmann::json;
namespace {
constexpr UINT requestMessage = WM_APP + 1;
constexpr UINT captureEndMessage = WM_APP + 2;
constexpr size_t maxRequestBytes = 1024 * 1024;
DWORD hookThread = 0;
voice::Output* output = nullptr;
HHOOK hook = nullptr;
// While the chat window is open: a mouse button going down anywhere, and the window in front changing.
HHOOK mouseHook = nullptr;
HWINEVENTHOOK foregroundHook = nullptr;
std::atomic<unsigned> queuedRequests{0};
voice::KeyRouter router;
std::string boundHotkey; // what `configure` last bound
// The app's main process, which owns every window of the app: a recording takes keys only while one is in front.
DWORD appProcess = 0;
// The recording under way: its `captureKey` request, answered when it ends, and its deadline's thread timer.
std::optional<JSON> captureRequest;
UINT_PTR captureTimer = 0;
// A recording the hook ended, answered on the loop's next turn (no JSON in the hook).
std::optional<voice::CaptureEnd> hookEnd;
// An unassigned virtual key, which apps normally ignore: after it Windows counts the Alt release as
// Alt used with another key, not a lone Alt press (which opens the menu bar). Best effort.
constexpr WORD menuMaskKey = 0xE8;

// A blocked/broken parent must not leave a helper owning keys. Windows bounds the message
// queue; exhaustion ends this process and removes its hook instead of dropping an action.
void post(DWORD thread, UINT message, WPARAM value = 0, LPARAM data = 0) {
    if (!PostThreadMessageW(thread, message, value, data)) ExitProcess(1);
}
void emit(voice::Action action) { output->action(action); }
void reply(JSON value) { output->send(std::move(value)); }
double monotonicSeconds() { return static_cast<double>(GetTickCount64()) / 1000.0; }

DWORD parentProcess() {
    const DWORD self = GetCurrentProcessId();
    HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snapshot == INVALID_HANDLE_VALUE) return 0;
    PROCESSENTRY32W entry{};
    entry.dwSize = sizeof(entry);
    DWORD parent = 0;
    for (BOOL more = Process32FirstW(snapshot, &entry); more; more = Process32NextW(snapshot, &entry)) {
        if (entry.th32ProcessID == self) { parent = entry.th32ParentProcessID; break; }
    }
    CloseHandle(snapshot);
    return parent;
}

bool appInFront() {
    DWORD process = 0;
    GetWindowThreadProcessId(GetForegroundWindow(), &process);
    return process != 0 && process == appProcess;
}

// What the key types in the layout of the window in front (the app's, as a recording takes keys only then), with
// these modifiers held. The 0x4 flag leaves the keyboard state alone, so a dead key typed before stays pending.
std::optional<std::string> typedText(const voice::RecordedKey& key, uint32_t modifiers) {
    BYTE state[256]{};
    if (modifiers & 1) state[VK_CONTROL] = state[VK_LCONTROL] = 0x80;
    if (modifiers & 2) state[VK_MENU] = state[VK_LMENU] = 0x80;
    if (modifiers & 4) state[VK_SHIFT] = state[VK_LSHIFT] = 0x80;
    const HKL layout = GetKeyboardLayout(GetWindowThreadProcessId(GetForegroundWindow(), nullptr));
    wchar_t text[8]{};
    const int count = ToUnicodeEx(key.key, key.scan & 0xff, state, text, 8, 0x4, layout);
    if (count <= 0) return std::nullopt; // nothing, or a dead key
    for (int index = 0; index < count; ++index) {
        if (text[index] < 0x20 || (text[index] >= 0x7f && text[index] < 0xa0)) return std::nullopt;
    }
    char bytes[32]{};
    const int length = WideCharToMultiByte(CP_UTF8, 0, text, count, bytes, static_cast<int>(sizeof(bytes)), nullptr, nullptr);
    if (length <= 0) return std::nullopt;
    return std::string(bytes, static_cast<size_t>(length));
}

LRESULT CALLBACK keyboard(int code, WPARAM message, LPARAM data) {
    if (code < 0) return CallNextHookEx(hook, code, message, data);
    const auto& event = *reinterpret_cast<const KBDLLHOOKSTRUCT*>(data);
    const bool down = message == WM_KEYDOWN || message == WM_SYSKEYDOWN;
    const bool up = message == WM_KEYUP || message == WM_SYSKEYUP;
    if (event.vkCode > 0xff || (!down && !up)) return CallNextHookEx(hook, code, message, data);
    voice::KeyEvent key;
    key.key = event.vkCode;
    key.scan = event.scanCode;
    key.extended = (event.flags & LLKHF_EXTENDED) != 0;
    key.injected = (event.flags & LLKHF_INJECTED) != 0;
    key.down = down;
    // Windows passes on the key event of a hook that answers too late (under heavy load), so the
    // key-down reaches the system anyway; it may also remove the hook, which this does not repair.
    // GetAsyncKeyState, which in a callback answered in time gives the state from before this
    // event, says whether the system holds the key.
    key.systemHolds = (GetAsyncKeyState(static_cast<int>(event.vkCode)) & 0x8000) != 0;
    key.now = monotonicSeconds();
    const auto routed = router.route(key);
    if (routed.maskAlt) {
        // The system holds the selected Alt from a leaked key-down: its release alone would open the menu
        // bar of the app in front. Pressing menuMaskKey now makes it Alt used with another key. The
        // real release still goes through; if the mask is lost, the worst is that menu bar.
        INPUT mask[2]{};
        for (auto& input : mask) { input.type = INPUT_KEYBOARD; input.ki.wVk = menuMaskKey; }
        mask[1].ki.dwFlags = KEYEVENTF_KEYUP;
        if (SendInput(2, mask, sizeof(INPUT)) == 2) router.altMaskSent(); // Injected keys pass this hook.
    }
    if (routed.action) emit(*routed.action);
    if (routed.end) {
        hookEnd = routed.end;
        post(hookThread, captureEndMessage);
    }
    // No JSON encoding, heap allocation or pipe I/O occurs in this callback.
    return routed.owns ? 1 : CallNextHookEx(hook, code, message, data);
}

// Answers the recording under way with how it ended; the dictation key holds again.
void answerCapture(const voice::CaptureEnd& end) {
    if (captureTimer) KillTimer(nullptr, captureTimer);
    captureTimer = 0;
    hookEnd.reset();
    if (!captureRequest) return;
    reply({{"id", *captureRequest}, {"result", voice::captureReply(end, typedText)}});
    captureRequest.reset();
}
// Ends the recording under way from outside the keyboard (the deadline, a cancel, a newer recording). One the hook
// ended already, not yet answered, answers with the hook's end.
void endCapture(voice::CaptureEnd::Kind kind) {
    if (!captureRequest) return;
    voice::CaptureEnd outside;
    outside.kind = kind;
    const auto end = router.endCapture(kind);
    answerCapture(end ? *end : hookEnd ? *hookEnd : outside);
}

// Only observes: every click goes on. No JSON encoding, heap allocation or pipe I/O here either.
LRESULT CALLBACK mouse(int code, WPARAM message, LPARAM data) {
    if (code >= 0 && router.gesture.chatOpen &&
        (message == WM_LBUTTONDOWN || message == WM_RBUTTONDOWN || message == WM_MBUTTONDOWN || message == WM_XBUTTONDOWN)) {
        output->chat(voice::ChatEvent::mouseDown);
    }
    return CallNextHookEx(mouseHook, code, message, data);
}

void CALLBACK foreground(HWINEVENTHOOK, DWORD, HWND window, LONG object, LONG, DWORD, DWORD) {
    if (router.gesture.chatOpen && window && object == OBJID_WINDOW) output->chat(voice::ChatEvent::focusChanged);
}

// Both hooks run on this thread, through its message loop, and only while the chat window is open.
void watchChat(bool open) {
    if (open && !mouseHook) mouseHook = SetWindowsHookExW(WH_MOUSE_LL, mouse, GetModuleHandleW(nullptr), 0);
    if (open && !foregroundHook) {
        foregroundHook = SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, nullptr, foreground, 0, 0,
                                         WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS);
    }
    if (!open && mouseHook) { UnhookWindowsHookEx(mouseHook); mouseHook = nullptr; }
    if (!open && foregroundHook) { UnhookWinEvent(foregroundHook); foregroundHook = nullptr; }
}

// A request's answer, or nothing when it answers later (`captureKey`, once its recording ends).
std::optional<JSON> handle(const JSON& id, const std::string& method, const JSON& params) {
    if (method == "configure") {
        if (!params.is_object()) throw std::runtime_error("configure needs parameters");
        const auto hotkey = params.value("hotkey", std::string());
        const auto recorded = voice::RecordedKey::parse(hotkey);
        if ((hotkey != "rightControl" && hotkey != "rightAlt" && !recorded) ||
            !params.contains("tapMaxDuration") || !params["tapMaxDuration"].is_number() ||
            !params.contains("doubleTapWindow") || !params["doubleTapWindow"].is_number()) {
            throw std::runtime_error("configure needs a supported hotkey and gesture durations");
        }
        const double tap = params["tapMaxDuration"].get<double>();
        const double window = params["doubleTapWindow"].get<double>();
        if (!std::isfinite(tap) || tap < 0 || !std::isfinite(window) || window < 0) {
            throw std::runtime_error("gesture durations must be finite and nonnegative");
        }
        if (boundHotkey != hotkey || router.gesture.tapMaxDuration != tap || router.gesture.doubleTapWindow != window) {
            if (recorded) router.bind(*recorded);
            else router.bind(hotkey == "rightAlt" ? voice::vk::rightAlt : voice::vk::rightControl);
            if (auto cancel = router.restart(tap, window)) emit(*cancel);
            boundHotkey = hotkey;
        }
        if (!hook) router.modifier.seedControls((GetAsyncKeyState(VK_LCONTROL) & 0x8000) != 0, (GetAsyncKeyState(VK_RCONTROL) & 0x8000) != 0);
        if (!hook) router.modifier.seedShifts((GetAsyncKeyState(VK_LSHIFT) & 0x8000) != 0, (GetAsyncKeyState(VK_RSHIFT) & 0x8000) != 0);
        if (!hook) hook = SetWindowsHookExW(WH_KEYBOARD_LL, keyboard, GetModuleHandleW(nullptr), 0);
        // The answer goes out first as a hotkeyState event, which the app reads; the reply repeats it
        // (ADR-DESK-069). Both are queued on the one output thread, so the event is written first.
        // It can record whenever it holds a key: a recording with no hook answers `unavailable`.
        JSON answer = {{"hotkey", hotkey}, {"held", hook != nullptr}, {"canRecord", true}};
        if (!hook) answer["reason"] = "hookFailed";
        JSON event = answer;
        event["event"] = "hotkeyState";
        output->send(std::move(event));
        return answer;
    }
    if (method == "captureKey") {
        if (!params.is_object() || !params.contains("deadline") || !params["deadline"].is_number()) {
            throw std::runtime_error("captureKey needs a deadline");
        }
        const double deadline = params["deadline"].get<double>();
        if (!std::isfinite(deadline) || deadline <= 0) throw std::runtime_error("captureKey needs a deadline");
        if (!hook) return voice::captureUnavailable();
        // A newer recording ends the one under way.
        endCapture(voice::CaptureEnd::Kind::cancel);
        if (auto cancel = router.startCapture()) emit(*cancel);
        captureRequest = id;
        // A thread timer: its WM_TIMER comes through this loop. KillTimer leaves no WM_TIMER of an ended recording.
        const double milliseconds = std::min(std::ceil(deadline * 1000), static_cast<double>(USER_TIMER_MAXIMUM));
        captureTimer = SetTimer(nullptr, 0, static_cast<UINT>(milliseconds), nullptr);
        if (!captureTimer) ExitProcess(1);
        return std::nullopt;
    }
    if (method == "captureCancel") {
        endCapture(voice::CaptureEnd::Kind::cancel);
        return JSON::object();
    }
    if (method == "dictationEnded") {
        router.gesture.dictationEnded();
        return JSON::object();
    }
    if (method == "setChatOpen") {
        if (!params.is_object() || !params.contains("isOpen") || !params["isOpen"].is_boolean()) {
            throw std::runtime_error("setChatOpen needs isOpen");
        }
        router.gesture.chatOpen = params["isOpen"].get<bool>();
        watchChat(router.gesture.chatOpen);
        return JSON::object();
    }
    throw std::runtime_error("unknown method");
}

void request(const JSON& input) {
    if (!input.is_object() || !input.contains("id") || !input["id"].is_number_integer() ||
        !input.contains("method") || !input["method"].is_string()) return;
    const auto id = input["id"];
    try {
        if (auto result = handle(id, input["method"].get<std::string>(), input.value("params", JSON::object()))) {
            reply({{"id", id}, {"result", std::move(*result)}});
        }
    } catch (const std::exception&) {
        // Request bodies can carry private text: never log or echo parser exceptions.
        reply({{"id", id}, {"error", {{"message", "hotkey request failed"}}}});
    }
}
}

int main() {
    hookThread = GetCurrentThreadId();
    appProcess = parentProcess();
    router.isVoiceInFront = appInFront;
    MSG initial{};
    PeekMessageW(&initial, nullptr, 0, 0, PM_NOREMOVE);
    voice::Output writer;
    output = &writer;
    std::thread([] {
        // Bounded input; EOF is the app's lifetime boundary, including EOF mid-request.
        std::string line;
        char byte;
        while (std::cin.get(byte)) {
            if (byte != '\n') {
                if (line.size() == maxRequestBytes) ExitProcess(1);
                line.push_back(byte);
                continue;
            }
            auto parsed = JSON::parse(line, nullptr, false);
            line.clear();
            if (parsed.is_discarded()) continue;
            if (queuedRequests.fetch_add(1) >= 32) ExitProcess(1);
            auto value = std::make_unique<JSON>(std::move(parsed));
            post(hookThread, requestMessage, 0, reinterpret_cast<LPARAM>(value.release()));
        }
        post(hookThread, WM_QUIT);
    }).detach();
    MSG message{};
    while (GetMessageW(&message, nullptr, 0, 0) > 0) {
        if (message.message == requestMessage) {
            std::unique_ptr<JSON> input(reinterpret_cast<JSON*>(message.lParam));
            queuedRequests.fetch_sub(1);
            request(*input);
        } else if (message.message == captureEndMessage) {
            if (hookEnd) answerCapture(*hookEnd);
        } else if (message.message == WM_TIMER && captureTimer && message.wParam == captureTimer) {
            endCapture(voice::CaptureEnd::Kind::deadline);
        }
    }
    if (hook) UnhookWindowsHookEx(hook);
    watchChat(false);
    ExitProcess(0);
}
