// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

#pragma once
#include <oleacc.h>
#include "Privacy/ScreenPrivacy.h"
#include "Privacy/ScreenAccess.h"
#include "accessible_text.h"
#include "uia_caret_source.h"
#include "page_selection.h"
#include "look_tree.h"
#include "edit_caret_source.h"
#include <UIAutomation.h>
#include <string>
#include <string_view>
#include <algorithm>
#include <array>
#include <optional>
#include <iostream>
#include <cmath>
#include "com.h"
#include "text.h"
#include "screen_context.h"
#include "../../shared/context/SemanticText.h"
#include "helper_config.h"
#include <vector>
#include <nlohmann/json.hpp>

namespace voice {
using JSON = nlohmann::json;
class Automation {
    HWND screenTarget = nullptr;
    DWORD screenPid = 0;
    bool screenCurrent(HWND window) const {
        if (!screenTarget) return GetForegroundWindow() == window;
        DWORD pid = 0; GetWindowThreadProcessId(window, &pid);
        return window == screenTarget && IsWindow(window) && pid == screenPid;
    }
public:
    // CUIAutomation8 (Windows 8 and later) gives IUIAutomation2, whose per-call time limit bounds a look's one copy
    // call (`lookCopy`); it also ends a call a provider never answers at its default time limits.
    Automation() { require(CoCreateInstance(CLSID_CUIAutomation8, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&automation))); }
    ComPtr<IUIAutomationElement> ownedFocus(HWND expected, const char** refusal = nullptr) {
        if (refusal) *refusal = "foreground-changed";
        if (!expected || GetForegroundWindow() != expected) return {};
        ComPtr<IUIAutomationElement> element;
        require(automation->GetFocusedElement(&element));
        if (refusal) *refusal = "no-focused-element";
        if (!element) return {};
        if (refusal) *refusal = "focus-not-owned";
        return owns(expected, element.Get()) ? element : ComPtr<IUIAutomationElement>{};
    }
    bool owns(HWND expected, IUIAutomationElement* element) {
        if (!expected || !element || GetForegroundWindow() != expected) return false;
        ComPtr<IUIAutomationTreeWalker> walker;
        require(automation->get_RawViewWalker(&walker));
        ComPtr<IUIAutomationElement> ancestor = element;
        bool owned = false;
        for (unsigned depth = 0; ancestor && depth < 64; ++depth) {
            UIA_HWND window = nullptr;
            require(ancestor->get_CurrentNativeWindowHandle(&window));
            if (window && GetAncestor(static_cast<HWND>(window), GA_ROOT) == expected) { owned = true; break; }
            ComPtr<IUIAutomationElement> parent;
            require(walker->GetParentElement(ancestor.Get(), &parent));
            ancestor = parent;
        }
        return owned && GetForegroundWindow() == expected;
    }
    ComPtr<IUIAutomationElement> focused(HWND expected, const char** refusal = nullptr) {
        auto element = ownedFocus(expected, refusal);
        if (!element) return {};
        BOOL password = TRUE;
        require(element->get_CurrentIsPassword(&password));
        if (refusal) *refusal = "protected-field";
        return password ? ComPtr<IUIAutomationElement>{} : element;
    }
    bool same(IUIAutomationElement* first, IUIAutomationElement* second) {
        BOOL result = FALSE;
        require(automation->CompareElements(first, second, &result));
        return result != FALSE;
    }
    bool editable(IUIAutomationElement* element) {
        if (!element) return false;
        BOOL enabled = FALSE;
        require(element->get_CurrentIsEnabled(&enabled));
        if (!enabled) return false;
        ComPtr<IUIAutomationValuePattern> value;
        if (SUCCEEDED(element->GetCurrentPatternAs(UIA_ValuePatternId, IID_PPV_ARGS(&value))) && value) {
            BOOL readOnly = TRUE;
            require(value->get_CurrentIsReadOnly(&readOnly));
            return !readOnly;
        }
        ComPtr<IUIAutomationTextEditPattern> edit;
        return SUCCEEDED(element->GetCurrentPatternAs(UIA_TextEditPatternId, IID_PPV_ARGS(&edit))) && edit;
    }
    JSON caret(HWND window) {
        const char* refusal = nullptr;
        auto element = focused(window, &refusal);
        if (!element) {
            std::cerr << "debug caret lookup: " << refusal << '\n';
            return nullptr;
        }
        if (!caretEligible(element.Get())) {
            std::cerr << "debug caret lookup: ineligible-focused-element\n";
            return nullptr;
        }
        const bool isEditable = editable(element.Get());
        JSON result = nullptr;
        ComPtr<IUIAutomationTextPattern2> text;
        if (SUCCEEDED(element->GetCurrentPatternAs(UIA_TextPattern2Id, IID_PPV_ARGS(&text))) && text) {
            BOOL active = FALSE;
            ComPtr<IUIAutomationTextRange> range;
            require(text->GetCaretRange(&active, &range));
            if (active && range) result = rangeRect(range.Get());
        }
        const char* source = result.is_null() ? "none" : "text-pattern-caret";
        if (result.is_null()) {
            result = editCaret(element.Get(), window);
            if (!result.is_null()) source = "win32-edit-caret";
        }
        if (result.is_null()) {
            result = accessibleCaret(element.Get(), window);
            if (!result.is_null()) source = "accessible-caret";
        }
        // Firefox draws a caret at a line's start, or on an empty line, over the line above too, and
        // gives that rectangle from both sources (#380): the core puts it on its own line.
        if (!result.is_null() && std::string_view(source) != "win32-edit-caret") result = caretLine(element.Get(), result);
        // Geometry capabilities are independent of editable-value capabilities.
        // Providers without an editable value may expose an active TextPattern2
        // caret or a collapsed TextPattern selection (for example terminal grids).
        if (result.is_null()) {
            result = textAnchor(element.Get(), !isEditable);
            if (!result.is_null()) source = "text-selection";
        }
        if (result.is_null() && isEditable) {
            // Like the Mac locator, use a field-sized focus frame when no text range
            // exposes geometry. Refuse a page-sized element or an off-screen field.
            BOOL offscreen = TRUE;
            RECT frame{};
            require(element->get_CurrentIsOffscreen(&offscreen));
            require(element->get_CurrentBoundingRectangle(&frame));
            const double height = static_cast<double>(frame.bottom) - frame.top;
            if (!offscreen && height <= 120.0 * GetDpiForWindow(window) / 96.0) {
                result = rectangle(frame.left, frame.top, static_cast<double>(frame.right) - frame.left, height);
                if (!result.is_null()) source = "focused-field-frame";
            }
        }
        auto current = focused(window);
        if (!current || !caretEligible(current.Get()) || !same(element.Get(), current.Get()) || GetForegroundWindow() != window) {
            std::cerr << "debug caret lookup: focus-changed-during-lookup\n";
            return nullptr;
        }
        if (result.is_null()) std::cerr << "debug caret lookup: no-caret-geometry\n";
        else std::cerr << "debug caret source: " << source << '\n';
        return result;
    }
    JSON fieldValue(HWND window, unsigned maxLength, const ScreenExclusions& exclusions) {
        const char* refusal = nullptr;
        auto element = focused(window, &refusal);
        if (!element && refusal && std::string_view(refusal) == "protected-field") return {{"value", nullptr}};
        if (!element) return nullptr;
        if (refusedPages(window, element.Get(), exclusions, 200, true)) return {{"value", nullptr}};
        // A terminal's text is its scrollback and no editable field: its field is the box around its
        // cursor, which the shared core cuts from the viewport the screen read takes (`terminal_box`).
        if (isTerminal(window)) {
            size_t visited=0;
            const JSON viewport=terminalViewport(window,element.Get(),exclusions,GetTickCount64(),visited,HelperConfig::terminalFieldReadMs);
            if (viewport.is_null() || viewport==hiddenScreen() || GetForegroundWindow()!=window) return {{"value", nullptr}};
            return core::request({{"field", {{"maxLength", maxLength}, {"viewport", viewport}}}}, voice_core_request_json);
        }
        if (!editable(element.Get())) return nullptr;
        // The look for a password inside the field is bounded by its elements alone, as a screen
        // read is: a rich editor's takes longer than any fixed time on a slow machine, and a field
        // refused for time ends the correction watch.
        if (!safeTextSubtree(element.Get())) return {{"value", nullptr}};
        std::optional<std::wstring> value;
        auto logical = AccessibleText::focused(window, automation.Get());
        if (logical) {
            // Preflight the metadata of the exact IA2 text object. Its bridged
            // identity can differ from the native provider's focused element.
            if (!logical->valid() || !owns(window, logical->metadata()) ||
                refusedPages(window, logical->metadata(), exclusions, 200, true) ||
                !safeTextSubtree(logical->metadata())) return {{"value", nullptr}};
            value = logical->value(maxLength);
        }
        // A field IA2 does not give is read through UI Automation. A rich editor's, whose paragraphs
        // and links IA2 gives as embedded objects, is read through its elements (`AccessibleText`).
        if (!logical) {
            ComPtr<IUIAutomationTextPattern> pattern;
            if (SUCCEEDED(element->GetCurrentPatternAs(UIA_TextPatternId, IID_PPV_ARGS(&pattern))) && pattern) {
                ComPtr<IUIAutomationTextRange> document;
                require(pattern->get_DocumentRange(&document));
                if (!document) return nullptr;
                BSTR text = nullptr;
                // One extra UTF-16 unit distinguishes a complete field from truncation.
                require(document->GetText(static_cast<int>(maxLength) + 1, &text));
                if (!text) value = std::wstring{};
                else {
                    const auto length = SysStringLen(text);
                    if (length <= maxLength) value = std::wstring(text, length);
                    SysFreeString(text);
                }
            } else value = editValue(element.Get(), maxLength);
        }
        if (!value) return nullptr;
        // Chromium's empty textarea TextPattern can expose an embedded-object
        // placeholder. Only treat it as empty when its ValuePattern confirms that.
        if (*value == L"\uFFFC" && emptyValue(element.Get())) value = std::wstring{};
        auto current = focused(window);
        if (!current || !editable(current.Get()) || !same(element.Get(), current.Get()) || GetForegroundWindow() != window) return nullptr;
        return core::request({{"field", {{"maxLength", maxLength}, {"text", utf8(*value)}}}}, voice_core_request_json);
    }

    JSON readScreen(HWND window, const ScreenExclusions& exclusions, bool targeted = false) {
        if (targeted) { screenTarget = window; GetWindowThreadProcessId(window, &screenPid); }
        if (!window || !screenCurrent(window)) return nullptr;
        // Without a focused element in this window (none at all, or the focus is in another
        // of the app's windows) the window is still read, without a caret, as on the Mac.
        auto element = ownedFocus(window);
        if (!screenCurrent(window)) return nullptr;
        BOOL protectedFocus = FALSE;
        if (element) {
            protectedFocus = TRUE;
            require(element->get_CurrentIsPassword(&protectedFocus));
        }
        const auto started = GetTickCount64();
        const std::wstring app = executableName(window);
        const bool terminal = isTerminal(window);
        std::optional<PageHost> focusedPage;
        if (element && refusedPages(window, element.Get(), exclusions, std::nullopt, false, &focusedPage))
            return hiddenScreen();
        // A protected focus contributes only the caret marker. Never ask it for
        // value/text patterns, including the editable capability probe.
        const bool isEditable = element && !protectedFocus && editable(element.Get());
        // A page that has the focus itself and can't be edited is no field: the walk reads
        // it as it is laid out, and only what is selected in it is kept, as on the Mac.
        // Terminals use visible native ranges and an independent caret anchor, before the
        // generic field reader can request scrollback or whole-field context.
        if (terminal) return readTerminalScreen(window, element.Get(), app, exclusions, started);
        const bool pageInFocus = element && !protectedFocus && !isEditable && !terminal && isDocument(element.Get());
        std::optional<CaretSource> caret;
        auto logical = isEditable ? AccessibleText::focused(window, automation.Get()) : std::nullopt;
        if (logical) {
            if (!logical->valid()) return nullptr;
            if (!owns(window, logical->metadata())) {
                std::cerr << "debug accessible text: metadata ownership unavailable\n";
                return nullptr;
            }
            if (refusedPages(window, logical->metadata(), exclusions, std::nullopt, false)) return hiddenScreen();
            // A field that can't be shown safe gives no caret text, and the rest of the
            // window is still read, as for a field read through UI Automation below.
            // A rich editor's caret is read through its elements, whose breaks the core puts back
            // (`AccessibleText`, as on Linux).
            if (safeTextSubtree(logical->metadata())) caret = logical->caret();
            else std::cerr << "debug accessible text: protected or incomplete subtree\n";
        } else if (isEditable) {
            if (safeTextSubtree(element.Get())) caret = textParts(element.Get());
        } else if (pageInFocus && !walk::readingWholeWindow()) {
            caret = selectedInPage(window, element.Get(), exclusions);
        }
        else if (element && !protectedFocus && terminal) caret = readOnlyParts(element.Get());
        // Keep approved page sides privately until redaction projects only the selection. The
        // whole-window read carries no independent caret source.
        const auto keep = walk::around(isEditable);
        const auto source = keep.selection && caret ? *caret : CaretSource{};
        const bool selectionUnavailable = source.selectionUnavailable;
        const auto& selection = source.parts[1];
        VisibleContext context(source.parts, keep.selection && !keep.around);
        // Only a page that is excluded, or whose address is unknown, is reported as hidden;
        // a read that stopped because the window lost the foreground is no context.
        bool hiddenPage = false;
        std::optional<std::wstring> walkedHost;
        const FocusRead focus{element.Get(), protectedFocus || (isEditable && caret.has_value()), !selection.empty()};
        if (!readVisible(window, focus, context, exclusions, hiddenPage, walkedHost)) {
            return hiddenPage ? hiddenScreen() : JSON(nullptr);
        }
        wchar_t title[513]{};
        GetWindowTextW(window, title, 513);
        auto current = ownedFocus(window);
        if (!screenCurrent(window) || !element != !current) return nullptr;
        if (element) {
            BOOL password = TRUE, unchanged = FALSE;
            require(element->get_CurrentIsPassword(&password));
            require(automation->CompareElements(element.Get(), current.Get(), &unchanged));
            if (password != protectedFocus || !unchanged || (logical && !logical->valid())) return nullptr;
        }
        // The page the focus is in; without one, the first page the walk reached, as on the Mac.
        const auto pageName = focusedPage && focusedPage->kind == PageHost::Kind::host ? std::optional<std::wstring>(focusedPage->name) : walkedHost;
        return context.reply({{"appName", utf8(app)}, {"bundleID", nullptr}, {"windowTitle", utf8(title)},
            {"host", pageName ? JSON(utf8(*pageName)) : JSON(nullptr)}, {"terminalProgram", nullptr}, {"focusedRole", isEditable ? "editable text" : "control"}},
            source.parts, selectionUnavailable, exclusions.lists(), GetTickCount64() - started, source.addedBreaks);
    }

private:
    std::optional<PageHost> pageHost(IUIAutomationElement* element) {
        CONTROLTYPEID type = 0;
        require(element->get_CurrentControlType(&type));
        if (type != UIA_DocumentControlTypeId) return std::nullopt;
        // Notepad's or Word's text is a document too, and no page: a document of a native framework
        // is read. Any other is a page with an address, whichever browser or app runs it; one that
        // gives no framework, or one not known as native, is taken for a page (fail closed).
        BSTR framework = nullptr;
        if (FAILED(element->get_CurrentFrameworkId(&framework))) return PageHost{};
        const std::wstring frameworkName(framework ? framework : L"", framework ? SysStringLen(framework) : 0);
        SysFreeString(framework);
        if (std::any_of(std::begin(HelperConfig::nativeDocumentFrameworks), std::end(HelperConfig::nativeDocumentFrameworks),
            [&](const wchar_t* native) { return frameworkName == native; })) return std::nullopt;
        // Chromium's native UIA ValueValue property is often unsupported for a
        // document, while its standard LegacyIAccessible value is the page URL.
        // Ask the document itself, never the editable browser address field.
        ComPtr<IUIAutomationLegacyIAccessiblePattern> legacy;
        const HRESULT status = element->GetCurrentPatternAs(UIA_LegacyIAccessiblePatternId, IID_PPV_ARGS(&legacy));
        if (SUCCEEDED(status) && legacy) {
            BSTR address = nullptr;
            if (FAILED(legacy->get_CurrentValue(&address))) return PageHost{};
            const std::wstring value(address ? address : L"", address ? SysStringLen(address) : 0);
            SysFreeString(address);
            if (!value.empty()) return hostOfAddress(value);
        } else if (FAILED(status) && status != UIA_E_NOTSUPPORTED) return PageHost{};
        // A property-cache query can turn a provider's failed Value read into
        // NotSupported; even the pattern getter can return a default empty string.
        // An advertised address therefore needs an actual string property value
        // to establish emptiness. Missing data is unknown, not an addressless page.
        ComPtr<IUIAutomationValuePattern> addressPattern;
        const HRESULT patternStatus = element->GetCurrentPatternAs(UIA_ValuePatternId, IID_PPV_ARGS(&addressPattern));
        if (SUCCEEDED(patternStatus) && addressPattern) {
            BSTR address = nullptr;
            if (FAILED(addressPattern->get_CurrentValue(&address))) return PageHost{};
            const std::wstring value(address ? address : L"", address ? SysStringLen(address) : 0);
            SysFreeString(address);
            if (!value.empty()) return hostOfAddress(value);
        }
        if (FAILED(patternStatus) && patternStatus != UIA_E_NOTSUPPORTED) return PageHost{};
        VARIANT value;
        VariantInit(&value);
        const HRESULT result = element->GetCurrentPropertyValueEx(UIA_ValueValuePropertyId, TRUE, &value);
        PageHost page;
        if (SUCCEEDED(result)) {
            if (value.vt == VT_BSTR) page = hostOfAddress(std::wstring(value.bstrVal ? value.bstrVal : L"", value.bstrVal ? SysStringLen(value.bstrVal) : 0));
            else {
                BOOL unsupported = FALSE;
                if (!addressPattern && (value.vt == VT_EMPTY ||
                    (SUCCEEDED(automation->CheckNotSupported(value, &unsupported)) && unsupported)))
                    page = {PageHost::Kind::noHost, {}};
            }
        } else if (result == UIA_E_NOTSUPPORTED && !addressPattern) page = {PageHost::Kind::noHost, {}};
        VariantClear(&value);
        return page;
    }
    // The UI Automation side of a look's tree (`LookTree`, look_tree.h): its elements come from one raw-view
    // subtree copy carrying the metadata the checks read (whether an element is a password, and its control type, so
    // only a document is asked what page it is), fetched under a time limit for that one call.
    struct LookElements {
        using Node = ComPtr<IUIAutomationElement>;
        Automation* owner;
        static ULONGLONG now() { return GetTickCount64(); }
        static const void* key(const Node& node) { return node.Get(); }
        static uint64_t uncapped() { return HelperConfig::lookCopyMs; }
        static bool password(const Node& node, bool cached) {
            BOOL password = TRUE;
            require(cached ? node->get_CachedIsPassword(&password) : node->get_CurrentIsPassword(&password));
            return password != FALSE;
        }
        std::optional<PageHost> page(const Node& node, bool cached) const {
            if (cached) {
                CONTROLTYPEID type = 0;
                require(node->get_CachedControlType(&type));
                if (type != UIA_DocumentControlTypeId) return std::nullopt;
            }
            return owner->pageHost(node.Get());
        }
        std::optional<Node> copy(const Node& root, uint64_t ms) const { return owner->lookCopy(root.Get(), ms); }
        // A live tree's walk, through the raw view.
        ComPtr<IUIAutomationTreeWalker> walker;
        std::optional<Node> firstChild(const Node& node) const {
            Node child;
            require(walker->GetFirstChildElement(node.Get(), &child));
            return child ? std::optional<Node>(child) : std::nullopt;
        }
        std::optional<Node> nextSibling(const Node& node) const {
            Node next;
            require(walker->GetNextSiblingElement(node.Get(), &next));
            return next ? std::optional<Node>(next) : std::nullopt;
        }
        static std::vector<Node> children(const Node& node) {
            std::vector<Node> result;
            ComPtr<IUIAutomationElementArray> found;
            require(node->GetCachedChildren(&found));
            int count = 0;
            if (found) require(found->get_Length(&count));
            for (int index = 0; index < count; ++index) {
                Node child;
                require(found->GetElement(index, &child));
                if (child) result.push_back(std::move(child));
            }
            return result;
        }
    };
    using PageTree = LookTree<LookElements>;
    PageTree pageTree(ULONGLONG started, std::optional<ULONGLONG> budget, bool live = false) {
        ComPtr<IUIAutomationTreeWalker> walker;
        if (live) require(automation->get_RawViewWalker(&walker));
        return PageTree(LookElements{this, walker}, started, budget, live);
    }
    // `root`'s raw-view subtree with each element's password flag and control type, in one call that may take at most
    // `ms`; none when the provider did not finish in time. UI Automation's time limit is per call, set on the client
    // for this call only and put back after it.
    std::optional<ComPtr<IUIAutomationElement>> lookCopy(IUIAutomationElement* root, uint64_t ms) {
        ComPtr<IUIAutomationCacheRequest> request;
        require(automation->CreateCacheRequest(&request));
        require(request->AddProperty(UIA_IsPasswordPropertyId));
        require(request->AddProperty(UIA_ControlTypePropertyId));
        require(request->put_TreeScope(TreeScope_Subtree));
        ComPtr<IUIAutomationCondition> raw;
        require(automation->get_RawViewCondition(&raw));
        require(request->put_TreeFilter(raw.Get()));
        ComPtr<IUIAutomation2> limited;
        require(automation.As(&limited));
        DWORD before = 0;
        require(limited->get_TransactionTimeout(&before));
        require(limited->put_TransactionTimeout(static_cast<DWORD>(std::min<uint64_t>(ms, MAXDWORD))));
        ComPtr<IUIAutomationElement> copied;
        const HRESULT status = root->BuildUpdatedCache(request.Get(), &copied);
        require(limited->put_TransactionTimeout(before));
        if (status == UIA_E_TIMEOUT) return std::nullopt;
        require(status);
        if (!copied) throw std::runtime_error("missing look copy");
        return copied;
    }
    bool safeTextSubtree(IUIAutomationElement* root, std::optional<ULONGLONG> budget = std::nullopt) {
        auto tree = pageTree(GetTickCount64(), budget);
        if (!tree.withinBudget()) {
            std::cerr << "debug aggregate text refused: time budget\n";
            return false;
        }
        const auto safe = walk::holdsNoPassword(tree, ComPtr<IUIAutomationElement>(root));
        if (!safe) {
            // Categories only: never log provider text or accessibility identity.
            std::cerr << "debug aggregate text refused: "
                << (tree.protectedNode ? "protected descendant" : !tree.withinBudget() ? "time budget" : "incomplete census") << '\n';
        }
        return safe;
    }
    bool refusedPages(HWND window, IUIAutomationElement* focus, const ScreenExclusions& exclusions,
                      std::optional<ULONGLONG> budget, bool field, std::optional<PageHost>* focusedPage = nullptr) {
        const auto started = GetTickCount64();
        auto tree = pageTree(started, budget);
        ComPtr<IUIAutomationTreeWalker> walker;
        require(automation->get_RawViewWalker(&walker));
        ComPtr<IUIAutomationElement> node = focus;
        for (size_t depth = 0; node && depth < walk::limits().focusDepth && tree.withinBudget(); ++depth) {
            if (!tree.isPassword(node)) {
                const auto page = tree.page(node);
                if (focusedPage && !*focusedPage && page) *focusedPage = page;
                if (page && exclusions.excludes(*page)) {
                    std::cerr << "debug screen access: excluded or unknown page not read\n";
                    return true;
                }
            }
            ComPtr<IUIAutomationElement> parent;
            require(walker->GetParentElement(node.Get(), &parent));
            node = parent;
        }
        // A look that ran out of budget lets the read go on (ADR-DESK-047): each part the walk
        // reads whole is looked through again first, and the focused field by `safeTextSubtree`.
        if (walk::lookForExcludedPage(tree, ComPtr<IUIAutomationElement>(focus), exclusions, true) == walk::PageLook::excluded) {
            std::cerr << "debug screen access: excluded or unknown page not read\n";
            return true;
        }
        if (field) {
            ComPtr<IUIAutomationElement> root;
            require(automation->ElementFromHandle(window, &root));
            // The window look never goes inside a page: it walks live, in the same time, so the provider is never
            // asked to copy every page in the window (this runs on every correction poll).
            auto windowLook = pageTree(started, budget, true);
            if (root && walk::lookForExcludedPage(windowLook, root, exclusions, false) == walk::PageLook::excluded) {
                std::cerr << "debug screen access: excluded or unknown page not read\n";
                return true;
            }
        }
        return false;
    }
    static bool caretEligible(IUIAutomationElement* element) {
        BOOL enabled = FALSE, focused = FALSE, offscreen = TRUE;
        require(element->get_CurrentIsEnabled(&enabled));
        require(element->get_CurrentHasKeyboardFocus(&focused));
        require(element->get_CurrentIsOffscreen(&offscreen));
        if (!enabled || !focused || offscreen) return false;
        ComPtr<IUIAutomationValuePattern> value;
        if (SUCCEEDED(element->GetCurrentPatternAs(UIA_ValuePatternId, IID_PPV_ARGS(&value))) && value) {
            BOOL readOnly = TRUE;
            require(value->get_CurrentIsReadOnly(&readOnly));
            if (readOnly) return false;
        }
        return true;
    }
    static std::string elementName(IUIAutomationElement* element) {
        struct Name { BSTR value = nullptr; ~Name() { SysFreeString(value); } } name;
        if (FAILED(element->get_CurrentName(&name.value)) || !name.value) return {};
        return readUtf16Snapshot(std::wstring_view(name.value, SysStringLen(name.value))).text;
    }
    static void appendVisibleField(IUIAutomationElement* element, VisibleContext& context,
                                   std::optional<ContextFrame> frame) {
        ComPtr<IUIAutomationTextPattern> text;
        const auto status = element->GetCurrentPatternAs(UIA_TextPatternId, IID_PPV_ARGS(&text));
        if (status == UIA_E_NOTSUPPORTED || (SUCCEEDED(status) && !text)) return appendValueField(element, context, frame);
        require(status);
        UiaCaretSource::appendField(text.Get(), context, frame);
    }
    // A classic edit control has no text pattern: it is read by its value, as the caret read reads
    // it, and whole only as `fieldPlan` allows (with no visible ranges, nothing of a longer one).
    static void appendValueField(IUIAutomationElement* element, VisibleContext& context, std::optional<ContextFrame> frame) {
        const auto limit = UiaCaretSource::fieldPlan(nlohmann::json::object()).at("wholeBytes").get<size_t>();
        // UTF-16 units never outnumber UTF-8 bytes, so a value longer than this in units is too long.
        const auto value = editValue(element, static_cast<unsigned>(limit));
        if (!value) return;
        const auto whole = utf8(*value);
        if (UiaCaretSource::fieldPlan({{"text", whole}}).at("useWhole").get<bool>()) context.appendField({"", whole, ""}, frame);
    }
    static std::string controlText(IUIAutomationTextPattern* document, IUIAutomationElement* element, const RECT& frame) {
        if (!document) return {};
        ComPtr<IUIAutomationTextRange> range;
        if (FAILED(document->RangeFromChild(element, &range)) || !range) return {};
        SAFEARRAY* rectangles = nullptr;
        if (FAILED(range->GetBoundingRectangles(&rectangles)) || !rectangles) return {};
        LONG first = 0, last = -1;
        bool valid = SafeArrayGetDim(rectangles) == 1 && SUCCEEDED(SafeArrayGetLBound(rectangles, 1, &first)) &&
            SUCCEEDED(SafeArrayGetUBound(rectangles, 1, &last)) && last >= first &&
            (last - first + 1) % 4 == 0 && last - first < 256;
        bool visible = false;
        for (LONG index = first; valid && index <= last; index += 4) {
            double rect[4]{};
            for (LONG part = 0; part < 4; ++part) {
                LONG position = index + part;
                if (FAILED(SafeArrayGetElement(rectangles, &position, &rect[part])) || !std::isfinite(rect[part])) valid = false;
            }
            if (rect[2] < 0 || rect[3] < 0 || rect[0] < frame.left - 1 || rect[1] < frame.top - 1 ||
                rect[0] + rect[2] > frame.right + 1 || rect[1] + rect[3] > frame.bottom + 1) valid = false;
            visible = visible || (rect[2] > 0 && rect[3] > 0);
        }
        SafeArrayDestroy(rectangles);
        if (!valid || !visible) return {};
        const auto result = UiaCaretSource::rangeSource(range.Get());
        // An embedded-object marker is not a visible caption.
        return result == "\xEF\xBF\xBC" ? "" : result;
    }
    // Where an element's text starts and ends on screen: the boxes of its first and last lines in
    // the page's text (`RangeFromChild`). A piece that wraps has one frame over all its lines, which
    // says nothing of where it meets the piece before or after it. None when the page gives no lines.
    static std::optional<std::array<ContextFrame, 2>> textEnds(IUIAutomationTextPattern* document, IUIAutomationElement* element) {
        if (!document) return {};
        ComPtr<IUIAutomationTextRange> range;
        if (FAILED(document->RangeFromChild(element, &range)) || !range) return {};
        SAFEARRAY* rectangles = nullptr;
        if (FAILED(range->GetBoundingRectangles(&rectangles)) || !rectangles) return {};
        std::optional<ContextFrame> first, last;
        LONG lower = 0, upper = -1;
        bool valid = SafeArrayGetDim(rectangles) == 1 && SUCCEEDED(SafeArrayGetLBound(rectangles, 1, &lower)) &&
            SUCCEEDED(SafeArrayGetUBound(rectangles, 1, &upper));
        // Counted wide, so bounds a provider gives near the ends of LONG never overflow.
        const long long count = static_cast<long long>(upper) - lower + 1;
        valid = valid && count % 4 == 0;
        for (long long offset = 0; valid && offset + 4 <= count; offset += 4) {
            double rect[4]{};
            for (LONG part = 0; part < 4; ++part) {
                LONG position = static_cast<LONG>(lower + offset + part);
                if (FAILED(SafeArrayGetElement(rectangles, &position, &rect[part])) || !std::isfinite(rect[part])) valid = false;
            }
            if (!valid || rect[2] <= 0 || rect[3] <= 0) continue;
            if (!first) first = ContextFrame{rect[0], rect[1], rect[2], rect[3]};
            last = ContextFrame{rect[0], rect[1], rect[2], rect[3]};
        }
        SafeArrayDestroy(rectangles);
        if (!valid || !first) return {};
        return std::array<ContextFrame, 2>{*first, *last};
    }
    // A selected page value needs its approved bounded neighbors for recognition. The entire
    // TextPattern source domain must be safe before any of that text is requested.
    CaretSource selectedInPage(HWND window, IUIAutomationElement* page, const ScreenExclusions& exclusions) {
        CONTROLTYPEID type = 0;
        if (FAILED(page->get_CurrentControlType(&type)) || type != UIA_DocumentControlTypeId) return {};
        ComPtr<IUIAutomationTextPattern> pattern;
        if (FAILED(page->GetCurrentPatternAs(UIA_TextPatternId, IID_PPV_ARGS(&pattern))) || !pattern) return {};
        ComPtr<IUIAutomationTextRangeArray> selections;
        if (FAILED(pattern->GetSelection(&selections)) || !selections) return {};
        int count = 0;
        if (FAILED(selections->get_Length(&count)) || count != 1) return {};
        ComPtr<IUIAutomationTextRange> selected, whole;
        if (FAILED(selections->GetElement(0, &selected)) || !selected) return {};
        if (FAILED(pattern->get_DocumentRange(&whole)) || !whole) return {};
        // A caret alone selects nothing, and is asked for no text.
        int extent = 0;
        if (FAILED(selected->CompareEndpoints(TextPatternRangeEndpoint_Start, selected.Get(), TextPatternRangeEndpoint_End, &extent)) || extent == 0) return {};
        // Reading sides expands beyond the selected subtree. Approve the actual document's
        // enclosing subtree, including protected and excluded descendants, within the same
        // metadata budget. A failed census withholds the selection, never reads a bare value.
        ComPtr<IUIAutomationElement> enclosing;
        if (FAILED(whole->GetEnclosingElement(&enclosing)) || !enclosing) return CaretSource{{}, true};
        try {
            if (!owns(window, enclosing.Get())) return CaretSource{{}, true};
            auto tree = pageTree(GetTickCount64(), HelperConfig::contextSelectionScanMs);
            return pageSelectionSource(tree, enclosing, exclusions, [&] { return UiaCaretSource::read(pattern.Get(), {}, whole.Get()); });
        } catch (const std::exception&) {
            return CaretSource{{}, true};
        }
    }
    // The text around the caret in a terminal's focused pane, which is no editable field.
    // None when it gives no text selection or can't be shown safe.
    std::optional<CaretSource> readOnlyParts(IUIAutomationElement* element) {
        ComPtr<IUIAutomationTextPattern> pattern;
        if (FAILED(element->GetCurrentPatternAs(UIA_TextPatternId, IID_PPV_ARGS(&pattern))) || !pattern) return std::nullopt;
        try {
            if (!safeTextSubtree(element, HelperConfig::contextSelectionScanMs)) return std::nullopt;
            return textParts(element);
        } catch (const std::exception&) {
            return std::nullopt;
        }
    }
    static bool isDocument(IUIAutomationElement* element) {
        CONTROLTYPEID type = 0;
        return SUCCEEDED(element->get_CurrentControlType(&type)) && type == UIA_DocumentControlTypeId;
    }
    // The shared walk's role (walk.rs) of a UI Automation element: a text or link with a
    // heading level is a heading, a document a page (a native one too: it is walked like one).
    static std::string sharedRole(IUIAutomationElement* node, CONTROLTYPEID type) {
        switch (type) {
            case UIA_DocumentControlTypeId: return "page";
            case UIA_TextControlTypeId:
            case UIA_HyperlinkControlTypeId: {
                VARIANT heading;
                VariantInit(&heading);
                const HRESULT status = node->GetCurrentPropertyValue(UIA_HeadingLevelPropertyId, &heading);
                const bool isHeading = SUCCEEDED(status) && heading.vt == VT_I4 &&
                    heading.lVal >= HeadingLevel1 && heading.lVal <= HeadingLevel9;
                VariantClear(&heading);
                return isHeading ? "heading" : type == UIA_HyperlinkControlTypeId ? "link" : "text";
            }
            case UIA_DataItemControlTypeId: return "row";
            case UIA_ListItemControlTypeId: return "listItem";
            case UIA_EditControlTypeId: return "field";
            case UIA_ButtonControlTypeId: case UIA_SplitButtonControlTypeId: case UIA_CheckBoxControlTypeId:
            case UIA_RadioButtonControlTypeId: case UIA_ComboBoxControlTypeId: return "control";
            case UIA_ToolBarControlTypeId: return "toolbar";
            case UIA_MenuBarControlTypeId: case UIA_MenuControlTypeId: case UIA_MenuItemControlTypeId: case UIA_ImageControlTypeId:
            case UIA_ScrollBarControlTypeId: case UIA_SliderControlTypeId: case UIA_SpinnerControlTypeId: return "chrome";
            default: return "other";
        }
    }
    // Where an element is: its box, whether UIA calls it off screen, and its place in the text
    // geometry when it has a size. Whether it shows anything is the shared core's rule.
    struct Placement {
        bool offscreen;
        std::optional<ContextFrame> geometry;
        RECT frame;
    };
    static std::optional<Placement> placement(IUIAutomationElement* node) {
        BOOL offscreen = TRUE;
        RECT frame{};
        if (FAILED(node->get_CurrentIsOffscreen(&offscreen)) || FAILED(node->get_CurrentBoundingRectangle(&frame))) return std::nullopt;
        const double width = static_cast<double>(frame.right) - frame.left;
        const double height = static_cast<double>(frame.bottom) - frame.top;
        const std::optional<ContextFrame> geometry = width > 0 && height > 0 ?
            std::optional<ContextFrame>{{static_cast<double>(frame.left), static_cast<double>(frame.top), width, height}} : std::nullopt;
        return Placement{offscreen != FALSE, geometry, frame};
    }
    // An element's children in the provider's order: no more than the walk could still visit.
    static std::vector<ComPtr<IUIAutomationElement>> childrenOf(IUIAutomationTreeWalker* walker, IUIAutomationElement* node,
                                                                 size_t limit) {
        std::vector<ComPtr<IUIAutomationElement>> children;
        ComPtr<IUIAutomationElement> child;
        if (FAILED(walker->GetFirstChildElement(node, &child))) return children;
        while (child && children.size() < limit) {
            children.push_back(child);
            ComPtr<IUIAutomationElement> next;
            if (FAILED(walker->GetNextSiblingElement(child.Get(), &next))) break;
            child = next;
        }
        return children;
    }
    struct WalkFrame { RECT window; double scale; };
    static walk::Frame frameOf(const RECT& rect) {
        return {static_cast<double>(rect.left), static_cast<double>(rect.top),
                static_cast<double>(rect.right) - rect.left, static_cast<double>(rect.bottom) - rect.top};
    }
    // What UI Automation says about one element, for the shared walk (`walk::node`). A password
    // element is asked nothing more: no control type, name, value, text pattern or page.
    // None when the provider gives no answer: the element is passed over. One whose control type
    // can't be read fails the read, and an excluded page whose place can't be read is one the
    // window may show, so the core refuses it.
    std::optional<walk::Facts> factsOf(IUIAutomationElement* node, bool inPage, const WalkFrame& within,
                                       const ScreenExclusions& exclusions, CONTROLTYPEID& type,
                                       std::optional<PageHost>& page, std::optional<Placement>& place) {
        walk::Facts facts;
        facts.inPage = inPage;
        facts.scale = within.scale;
        facts.window = frameOf(within.window);
        BOOL password = TRUE;
        if (FAILED(node->get_CurrentIsPassword(&password))) return std::nullopt;
        facts.password = password != FALSE;
        if (facts.password) return facts;
        require(node->get_CurrentControlType(&type));
        facts.role = sharedRole(node, type);
        if (facts.role == "page") {
            page = pageHost(node);
            facts.pageExcluded = page && exclusions.excludes(*page);
            // Native editors such as Notepad expose their document's text through
            // TextPattern, with no text children. Read it by the bounded field path
            // even without focus; web documents keep the page walk and host checks.
            if (!page) {
                ComPtr<IUIAutomationTextPattern> text;
                if (SUCCEEDED(node->GetCurrentPatternAs(UIA_TextPatternId, IID_PPV_ARGS(&text))) && text)
                    facts.role = "field";
            }
        }
        place = placement(node);
        if (!place) return facts.pageExcluded ? std::optional<walk::Facts>(facts) : std::nullopt;
        // `IsOffscreen` is true of what is only scrolled out of view: out of what the window
        // shows, but read with the whole window (ADR-DESK-016 amendment).
        facts.offscreen = place->offscreen;
        facts.frame = frameOf(place->frame);
        return facts;
    }
    // A look inside an element for a page of an excluded website.
    walk::PageLook lookInside(const ComPtr<IUIAutomationElement>& element, const ScreenExclusions& exclusions) {
        auto tree = pageTree(GetTickCount64(), std::nullopt);
        return walk::lookForExcludedPage(tree, element, exclusions, true, true);
    }
    // Text of a heading, link or row gathered from what is under it, as the walk reads it: its
    // text, its fields' and in a page its controls' captions, each part as the shared walk says
    // (`part`). False when a page of an excluded website is among them.
    bool subtreeText(IUIAutomationElement* root, IUIAutomationTreeWalker* walker, SemanticText& reducer, bool inPage,
                     IUIAutomationTextPattern* document, const WalkFrame& within,
                     const ScreenExclusions& exclusions, VisibleContext& context) {
        const auto& limits = walk::limits();
        const auto stopped = [&] {
            const auto reason = walk::stop(context.nodes, false);
            if (reason) context.stopped = *reason;
            return reason.has_value();
        };
        struct Part { ComPtr<IUIAutomationElement> element; bool inPage; };
        std::vector<Part> stack;
        const auto push = [&](IUIAutomationElement* parent, bool childrenInPage) {
            auto children = childrenOf(walker, parent, limits.nodeBudget + 1 - std::min(context.nodes, limits.nodeBudget));
            for (auto child = children.rbegin(); child != children.rend(); ++child) stack.push_back({std::move(*child), childrenInPage});
        };
        if (stopped()) {
            reducer.offer(SemanticText::Event::interrupted);
            return true;
        }
        push(root, inPage);
        while (reducer.decision() == SemanticText::Decision::descendants && !stack.empty()) {
            if (stopped()) break;
            auto part = std::move(stack.back());
            stack.pop_back();
            ++context.nodes;
            auto* node = part.element.Get();
            CONTROLTYPEID type = 0;
            std::optional<PageHost> page;
            std::optional<Placement> place;
            auto facts = factsOf(node, part.inPage, within, exclusions, type, page, place);
            if (!facts) continue;
            facts->part = true;
            const auto step = walk::node(*facts);
            if (step.action == "refuse") return false;
            if (step.action == "skip") {
                // One that shows nothing is looked inside first: an excluded page under it refuses the window.
                if (!step.look.empty() && walk::look(step.look, lookInside(part.element, exclusions)) == "refuse") return false;
                continue;
            }
            if (step.action == "field") {
                // Read by its value, never walked into: one holding an excluded page, or too large
                // to look through, is not read, and the row says that something there is hidden.
                if (walk::look("field", lookInside(part.element, exclusions)) != "read") {
                    reducer.offer(SemanticText::Event::descendant, VisibleContext::hiddenMarker());
                    continue;
                }
                if (safeTextSubtree(node)) {
                    VisibleContext field;
                    appendVisibleField(node, field, {});
                    for (const auto& parts : field.fieldSources()) {
                        if (reducer.decision() != SemanticText::Decision::descendants) break;
                        reducer.offerProjected(SemanticText::Event::descendant, parts);
                    }
                    continue;
                }
                // Descend safely instead of aggregating a protected child.
            } else if (step.action == "text" || step.action == "caption") {
                const auto outcome = walk::look(step.action, lookInside(part.element, exclusions));
                if (outcome == "refuse") return false;
                if (outcome == "marker") {
                    reducer.offer(SemanticText::Event::descendant, VisibleContext::hiddenMarker());
                    continue;
                }
                const auto piece = !safeTextSubtree(node) ? std::string() :
                    step.action == "caption" ? controlText(document, node, place->frame) : elementName(node);
                // A piece of text with no name of its own, or a control with no caption, is
                // walked into: Chromium keeps such text in its children.
                if (!piece.empty()) {
                    reducer.offer(SemanticText::Event::descendant, piece);
                    continue;
                }
            }
            push(node, step.childrenInPage);
        }
        if (reducer.decision() == SemanticText::Decision::descendants)
            reducer.offer(stack.empty() && !stopped() ? SemanticText::Event::complete : SemanticText::Event::interrupted);
        return true;
    }
    std::optional<nlohmann::json> semanticText(IUIAutomationElement* root, IUIAutomationTreeWalker* walker, SemanticText::Kind kind, bool inPage,
                                           IUIAutomationTextPattern* document, const WalkFrame& within,
                                           const ScreenExclusions& exclusions, VisibleContext& context) {
        SemanticText reducer(kind);
        // Its own label can be made of what it holds, so it is looked through first: one that
        // holds an excluded page refuses the window, one too large to look through gives the marker.
        const auto rootText = [&]() -> std::optional<std::string> {
            const auto outcome = walk::look("semantic", lookInside(ComPtr<IUIAutomationElement>(root), exclusions));
            if (outcome == "refuse") return std::nullopt;
            if (outcome == "marker") return VisibleContext::hiddenMarker();
            return safeTextSubtree(root) ? elementName(root) : std::string();
        };
        const auto offerRoot = [&] {
            const auto text = rootText();
            if (text) reducer.offer(SemanticText::Event::root, *text);
            return text.has_value();
        };
        if (reducer.decision() == SemanticText::Decision::root && !offerRoot()) return std::nullopt;
        if (reducer.decision() == SemanticText::Decision::descendants &&
            !subtreeText(root, walker, reducer, inPage, document, within, exclusions, context)) return std::nullopt;
        if (reducer.decision() == SemanticText::Decision::root && !offerRoot()) return std::nullopt;
        return std::optional<nlohmann::json>(std::in_place, reducer.projectedSource());
    }
    JSON readTerminalScreen(HWND window, IUIAutomationElement* focus, const std::wstring& app,
                            const ScreenExclusions& exclusions, ULONGLONG started) {
        size_t visited=0;
        const JSON viewport=terminalViewport(window,focus,exclusions,started,visited);
        if (viewport.is_null() || viewport==hiddenScreen()) return viewport;
        wchar_t title[513]{};GetWindowTextW(window,title,513);
        // The same window and focus as the viewport was read with, as before its title was asked.
        const auto current=ownedFocus(window);
        if (!screenCurrent(window) || !((focus && current && same(focus,current.Get())) || (!focus && !current))) return nullptr;
        return screenReply({{"appName",utf8(app)},{"bundleID",nullptr},{"windowTitle",utf8(title)},{"host",nullptr},
            {"terminalProgram",nullptr},{"focusedRole","terminal"},{"viewport",viewport}},exclusions.lists(),visited,GetTickCount64()-started,"");
    }
    // Whether the window is a terminal's (`HelperConfig::terminalApps`), read by its viewport.
    bool isTerminal(HWND window) {
        const std::wstring app = executableName(window);
        return std::any_of(std::begin(HelperConfig::terminalApps), std::end(HelperConfig::terminalApps),
            [&](const wchar_t* name) { return _wcsicmp(app.c_str(), name) == 0; });
    }
    // A terminal window's viewport as the shared core's `collect` finishes it, the source of the
    // screen read's projection and of the field read's box around the cursor; nullptr when it can't
    // be read, `hiddenScreen()` when it shows an excluded page. `budget`: none for the screen read,
    // which runs in voice-screen-reader; a field read runs in voice-field-reader, which the app
    // ends past `fieldReaderTimeout`, and gives nothing once its budget is spent.
    JSON terminalViewport(HWND window, IUIAutomationElement* focus, const ScreenExclusions& exclusions,
                          ULONGLONG started, size_t& visited, std::optional<ULONGLONG> budget = std::nullopt) {
        ComPtr<IUIAutomationElement> root;
        require(automation->ElementFromHandle(window, &root));
        ComPtr<IUIAutomationTreeWalker> walker;
        require(automation->get_RawViewWalker(&walker));
        RECT windowFrame{};
        if (!root || !GetWindowRect(window, &windowFrame)) return nullptr;
        // The same window and focus throughout; the text itself is read once and kept, even if
        // output arrives or the window moves meanwhile (owner, 2026-10-05: the screen as at key-down).
        const auto valid = [&] {
            auto current = ownedFocus(window);
            return screenCurrent(window) &&
                ((focus && current && same(focus,current.Get())) || (!focus && !current));
        };
        auto privacyTree = pageTree(started, budget);
        // What is left of the budget, for the looks through each surface.
        const auto left=[&]() -> std::optional<ULONGLONG> {
            if (!budget) return std::nullopt;
            const ULONGLONG spent=GetTickCount64()-started;
            return spent<*budget ? *budget-spent : 0;
        };
        // The surfaces are read whole: a window not looked through whole is not read (ADR-DESK-054).
        switch (walk::lookForExcludedPage(privacyTree,root,exclusions,true)) {
            case walk::PageLook::excluded: return hiddenScreen();
            case walk::PageLook::notSeenWhole: return nullptr;
            case walk::PageLook::none: break;
        }
        std::vector<ComPtr<IUIAutomationElement>> focusPath;
        ComPtr<IUIAutomationElement> ancestor=focus;
        while (ancestor && focusPath.size()<walk::limits().focusDepth && valid()) {
            focusPath.push_back(ancestor);
            if (same(ancestor.Get(),root.Get())) break;
            ComPtr<IUIAutomationElement> parent;
            require(walker->GetParentElement(ancestor.Get(),&parent)); ancestor=parent;
        }
        // What is gathered, how much, and what the viewport says are the shared core's (`collect`).
        JSON collected=core::request({{"collect",{{"start",true}}}},voice_core_viewport_json);
        visited=0;
        struct Entry { ComPtr<IUIAutomationElement> node; RECT clip; };
        struct Capture { ComPtr<IUIAutomationElement> node; };
        std::vector<Entry> stack{{root,windowFrame}};
        std::vector<ComPtr<IUIAutomationElement>> seen;
        std::vector<Capture> captures;
        bool complete=true;
        while (!stack.empty()) {
            if (!privacyTree.withinBudget()) return nullptr;
            if (!valid() || visited>=walk::limits().nodeBudget) { complete=false;break; }
            auto entry=std::move(stack.back()); stack.pop_back();
            if (std::any_of(seen.begin(),seen.end(),[&](const auto& prior){return same(prior.Get(),entry.node.Get());})) continue;
            seen.push_back(entry.node);++visited;
            BOOL password=TRUE; require(entry.node->get_CurrentIsPassword(&password));
            if (password) {complete=false;continue;}
            const auto place=placement(entry.node.Get());
            if (!place || !place->geometry || !walk::shown(frameOf(place->frame),frameOf(entry.clip),GetDpiForWindow(window)/96.0,place->offscreen)) continue;
            RECT clip{};
            if (!IntersectRect(&clip,&entry.clip,&place->frame)) continue;
            if (const auto page=pageHost(entry.node.Get());page && exclusions.excludes(*page)) return hiddenScreen();
            ComPtr<IUIAutomationTextPattern> pattern;
            if (SUCCEEDED(entry.node->GetCurrentPatternAs(UIA_TextPatternId,IID_PPV_ARGS(&pattern))) && pattern) {
                // A clipped ancestor cannot be trusted solely from GetVisibleRanges.
                // Refuse this aggregate until a provider-specific range clip is proven.
                if (!EqualRect(&clip,&place->frame) || !safeTextSubtree(entry.node.Get(),left())) {complete=false;continue;}
                const JSON next=core::request({{"collect",{{"state",collected},{"next",true}}}},voice_core_viewport_json);
                if (!next.at("read").get<bool>()) {complete=false;break;}
                if (!valid()) return nullptr;
                const bool ownsFocus=std::any_of(focusPath.begin(),focusPath.end(),[&](const auto& node){return same(node.Get(),entry.node.Get());});
                JSON value;
                try { value=UiaCaretSource::viewportSurface(pattern.Get(),next.at("id").get<size_t>(),*place->geometry,ownsFocus,next.at("bytes").get<size_t>()); }
                catch(const std::exception&) {complete=false;continue;}
                // A surface over the bytes left refuses the read.
                try { collected=core::request({{"collect",{{"state",collected},{"take",value},{"focused",ownsFocus}}}},voice_core_viewport_json); }
                catch(const std::exception&) {return nullptr;}
                captures.push_back({entry.node});
                continue;
            }
            if(stack.size()>=walk::limits().nodeBudget-visited) {complete=false;break;}
            auto children=privacyTree.children(entry.node,walk::limits().nodeBudget-visited-stack.size());
            for(auto child=children.rbegin();child!=children.rend();++child) stack.push_back({*child,clip});
        }
        if(!valid()) return nullptr;
        switch (walk::lookForExcludedPage(privacyTree,root,exclusions,true)) {
            case walk::PageLook::excluded: return hiddenScreen();
            case walk::PageLook::notSeenWhole: return nullptr;
            case walk::PageLook::none: break;
        }
        for(const auto& capture:captures) if(!safeTextSubtree(capture.node.Get(),left())) return nullptr;
        if(!valid() || !privacyTree.withinBudget()) return nullptr;
        return core::request({{"collect",{{"state",collected},{"finish",{{"complete",complete}}}}}},voice_core_viewport_json);
    }
    // The focused element as the walk treats it. `element` is null when the window has none.
    struct FocusRead {
        IUIAutomationElement* element;
        bool field;         // The caret's field: its caret text was read, or it is a protected field.
        bool selected;      // Something is selected in it (a field's selection, or a page's that has the focus itself).
    };
    // Depth-first in the provider's child order, as the Mac walk; what to do with each element
    // is the shared core's (`walk::node`, ADR-DESK-054), and this walk says what UI Automation
    // tells it about the element. Chrome is skipped; what is outside the window or scrolled out of
    // view is read (ADR-DESK-016 amendment). Each piece of text keeps its frame, and the focused
    // field becomes the caret block at its place (a page in focus, and reading the whole window a
    // field in focus, is read like any element, after its selection). The focused element's ancestors are
    // always walked into and never read.
    // A box that shows nothing is walked into, as on every platform (owner, 2026-10-05; Slack
    // keeps its message list in one), though Chromium reports its children's frames unclipped
    // here, so a screen-reader-only label's text can be read (ADR-DESK-054). A focused element
    // that is no field is read like any other, where the Mac leaves it out.
    bool readVisible(HWND window, const FocusRead& target, VisibleContext& context, const ScreenExclusions& exclusions, bool& hiddenPage,
                     std::optional<std::wstring>& walkedHost) {
        auto* const focus = target.element;
        const auto& limits = walk::limits();
        ComPtr<IUIAutomationElement> root;
        require(automation->ElementFromHandle(window, &root));
        if (!root) return true;
        ComPtr<IUIAutomationTreeWalker> walker;
        require(automation->get_RawViewWalker(&walker));
        WalkFrame within{{}, GetDpiForWindow(window) / 96.0};
        if (!GetWindowRect(window, &within.window)) return true;
        std::vector<ComPtr<IUIAutomationElement>> focusPath;
        ComPtr<IUIAutomationElement> ancestor;
        if (focus && SUCCEEDED(walker->GetParentElement(focus, &ancestor))) {
            while (ancestor && focusPath.size() < limits.focusDepth) {
                focusPath.push_back(ancestor);
                if (same(ancestor.Get(), root.Get())) break;
                ComPtr<IUIAutomationElement> parent;
                if (FAILED(walker->GetParentElement(ancestor.Get(), &parent))) break;
                ancestor = parent;
            }
        }
        const auto refuse = [&] {
            std::cerr << "debug screen access: excluded or unknown page not read\n";
            hiddenPage = true;
            return false;
        };
        // Walk only this window. Its desktop siblings are never queried. An explicit
        // continuation stack preserves provider child order without recursive depth.
        struct Entry { ComPtr<IUIAutomationElement> element; bool inPage; ComPtr<IUIAutomationTextPattern> document; };
        std::vector<Entry> stack{{root, false, {}}};
        while (!stack.empty()) {
            if (const auto stopped = walk::stop(context.nodes, context.textBudgetFull)) {
                context.stopped = *stopped;
                break;
            }
            if (!context.stopped.empty()) break;
            if (!screenCurrent(window)) return false;
            auto entry = std::move(stack.back());
            stack.pop_back();
            ++context.nodes;
            auto* node = entry.element.Get();
            const bool isFocus = focus && same(node, focus);
            const bool onPath = !isFocus && std::any_of(focusPath.begin(), focusPath.end(),
                [&](const auto& parent) { return same(node, parent.Get()); });
            CONTROLTYPEID type = 0;
            std::optional<PageHost> page;
            std::optional<Placement> place;
            auto facts = factsOf(node, entry.inPage, within, exclusions, type, page, place);
            if (!facts) continue;
            facts->focus = isFocus ? "self" : onPath ? "path" : "";
            facts->focusedField = isFocus && target.field;
            facts->selection = isFocus && target.selected;
            const auto step = walk::node(*facts);
            if (step.action == "refuse") return refuse();
            // Text whose box says nothing of where it is (Chrome squashes what is scrolled out of
            // view to a point-thin strip) is laid out with no frame: it starts a line of its own.
            const std::optional<ContextFrame> placed = place ? place->geometry : std::nullopt;
            const std::optional<ContextFrame> geometry = step.unplaced ? std::nullopt : placed;
            // A page in focus with a selection: the selection, then the page like any page.
            // The caret's block is where the core puts the text around the caret: it sends none.
            if (step.caretFirst) context.append(ContextKind::caret, "", placed);
            if (step.action == "caret") {
                // A protected field gives only the caret, and nothing of where it is.
                context.append(ContextKind::caret, "", facts->password ? std::optional<ContextFrame>{} : placed);
                continue;
            }
            if (step.action == "skip") {
                // One that shows nothing is looked inside first: an excluded page under it refuses the window.
                if (!step.look.empty() && walk::look(step.look, lookInside(entry.element, exclusions)) == "refuse") return refuse();
                continue;
            }
            if (type == UIA_DocumentControlTypeId) {
                ComPtr<IUIAutomationTextPattern> document;
                if (SUCCEEDED(node->GetCurrentPatternAs(UIA_TextPatternId, IID_PPV_ARGS(&document)))) entry.document = document;
            }
            // A part read in one piece is looked through first: its label can be made of what it
            // holds. One that holds an excluded page refuses the window (a field: the marker), and
            // one too large to look through is withheld behind the marker.
            const auto look = [&](const char* read) { return walk::look(read, lookInside(entry.element, exclusions)); };
            if (step.action == "text") {
                const auto outcome = look("text");
                if (outcome == "refuse") return refuse();
                if (outcome == "marker") {
                    context.append(ContextKind::text, VisibleContext::hiddenMarker(), geometry);
                    continue;
                }
                const auto name = safeTextSubtree(node) ? elementName(node) : "";
                context.append(ContextKind::text, name, geometry,
                               geometry && !name.empty() ? textEnds(entry.document.Get(), node) : std::nullopt);
                // A piece of text with no name of its own is walked into: Chromium keeps its text
                // in its children.
                if (!normalizedContextText(name).empty()) continue;
            } else if (step.action == "field") {
                if (look("field") != "read") {
                    context.append(ContextKind::field, VisibleContext::hiddenMarker(), geometry);
                    continue;
                }
                if (safeTextSubtree(node)) {
                    appendVisibleField(node, context, geometry);
                    continue;
                }
                // Descend safely instead of aggregating a protected child.
            } else if (step.action == "semantic") {
                const auto kind = step.kind == "heading" ? SemanticText::Kind::heading : step.kind == "link" ? SemanticText::Kind::link : SemanticText::Kind::row;
                const auto gathered = semanticText(node, walker.Get(), kind, entry.inPage, entry.document.Get(), within, exclusions, context);
                if (!gathered) return refuse();
                context.appendSemantic(step.kind == "heading" ? ContextKind::heading : step.kind == "link" ? ContextKind::link : ContextKind::row,
                                       *gathered, geometry,
                                       geometry && step.kind == "link" ? textEnds(entry.document.Get(), node) : std::nullopt);
                continue;
            } else if (step.action == "caption") {
                // A page's control: its drawn caption, not its Name, which can be an undrawn
                // aria-label; without one, its children. One not shown is not read.
                const auto outcome = look("caption");
                if (outcome == "refuse") return refuse();
                if (outcome == "marker") {
                    if (step.shown) context.append(ContextKind::caption, VisibleContext::hiddenMarker(), geometry);
                    continue;
                }
                const auto caption = safeTextSubtree(node) ? controlText(entry.document.Get(), node, place->frame) : "";
                if (!caption.empty()) {
                    if (step.shown) context.append(ContextKind::caption, caption, geometry);
                    continue;
                }
            } else if (step.host && !walkedHost && page && page->kind == PageHost::Kind::host) {
                // The first page the walk reaches off the focus's ancestors, as on the Mac.
                walkedHost = page->name;
            }
            auto children = childrenOf(walker.Get(), node, limits.nodeBudget + 1 - std::min(context.nodes, limits.nodeBudget));
            for (auto child = children.rbegin(); child != children.rend(); ++child)
                stack.push_back({std::move(*child), step.childrenInPage, entry.document});
        }
        // A provider may omit the focus node from its tree. Retain the independently
        // bounded caret context rather than dropping it from a partial screen read.
        if ((target.field || target.selected) && !context.hasCaret) context.append(ContextKind::caret, "");
        return true;
    }
    static JSON rectangle(double x, double y, double width, double height) {
        if (!std::isfinite(x) || !std::isfinite(y) || !std::isfinite(width) || !std::isfinite(height) ||
            std::abs(x) > 1'000'000 || std::abs(y) > 1'000'000 || width < 0 || width > 32768 || height <= 0 || height > 32768) return nullptr;
        RECT frame{static_cast<LONG>(std::floor(x)), static_cast<LONG>(std::floor(y)),
            static_cast<LONG>(std::ceil(x + std::max(width, 1.0))), static_cast<LONG>(std::ceil(y + height))};
        if (!MonitorFromRect(&frame, MONITOR_DEFAULTTONULL)) return nullptr;
        return {{"x", x}, {"y", y}, {"width", width}, {"height", height}};
    }
    static JSON rangeRect(IUIAutomationTextRange* range) {
        SAFEARRAY* rectangles = nullptr;
        require(range->GetBoundingRectangles(&rectangles));
        if (!rectangles) return nullptr;
        JSON result = nullptr;
        LONG first = 0, last = -1;
        if (SafeArrayGetDim(rectangles) == 1 && SUCCEEDED(SafeArrayGetLBound(rectangles, 1, &first)) &&
            SUCCEEDED(SafeArrayGetUBound(rectangles, 1, &last)) && last - first >= 3) {
            double values[4]{};
            bool valid = true;
            for (LONG index = 0; index < 4; ++index) {
                LONG position = first + index;
                if (FAILED(SafeArrayGetElement(rectangles, &position, &values[index]))) valid = false;
            }
            if (valid) result = rectangle(values[0], values[1], values[2], values[3]);
        }
        SafeArrayDestroy(rectangles);
        return result;
    }
    static bool emptyValue(IUIAutomationElement* element) {
        ComPtr<IUIAutomationValuePattern> value;
        if (FAILED(element->GetCurrentPatternAs(UIA_ValuePatternId, IID_PPV_ARGS(&value))) || !value) return false;
        BSTR text = nullptr;
        require(value->get_CurrentValue(&text));
        const bool empty = !text || SysStringLen(text) == 0;
        SysFreeString(text);
        return empty;
    }
    static void clampRange(IUIAutomationTextRange* range, IUIAutomationTextRange* document) {
        // Chromium can normalize a collapsed end selection to the next page node.
        // Clamp provider ranges before querying text or geometry so every read stays
        // inside the original focused field, including selections spanning its boundary.
        int relative = 0;
        require(range->CompareEndpoints(TextPatternRangeEndpoint_Start, document, TextPatternRangeEndpoint_Start, &relative));
        if (relative < 0) require(range->MoveEndpointByRange(TextPatternRangeEndpoint_Start, document, TextPatternRangeEndpoint_Start));
        require(range->CompareEndpoints(TextPatternRangeEndpoint_End, document, TextPatternRangeEndpoint_End, &relative));
        if (relative > 0) require(range->MoveEndpointByRange(TextPatternRangeEndpoint_End, document, TextPatternRangeEndpoint_End));
    }
    static JSON textAnchor(IUIAutomationElement* element, bool collapsedOnly = false) {
        ComPtr<IUIAutomationTextPattern> pattern;
        if (FAILED(element->GetCurrentPatternAs(UIA_TextPatternId, IID_PPV_ARGS(&pattern))) || !pattern) return nullptr;
        ComPtr<IUIAutomationTextRangeArray> selections;
        require(pattern->GetSelection(&selections));
        if (!selections) return nullptr;
        int count = 0;
        require(selections->get_Length(&count));
        if (count != 1) return nullptr;
        ComPtr<IUIAutomationTextRange> selected, document, range;
        require(selections->GetElement(0, &selected));
        require(pattern->get_DocumentRange(&document));
        if (!selected || !document) return nullptr;
        if (collapsedOnly) {
            int length = 0;
            require(selected->CompareEndpoints(TextPatternRangeEndpoint_Start, selected.Get(), TextPatternRangeEndpoint_End, &length));
            // Without an editable-value contract, require an insertion point;
            // selected document/output text alone does not establish a caret.
            if (length != 0) return nullptr;
        }
        require(selected->Clone(&range));
        clampRange(range.Get(), document.Get());
        // Keep the insertion point used by adjacent-character fallback bounded too.
        require(range->Clone(&selected));
        int relative = 0;
        int selectionLength = 0;
        require(range->CompareEndpoints(TextPatternRangeEndpoint_Start, range.Get(), TextPatternRangeEndpoint_End, &selectionLength));
        // Some providers return the field's leading edge for a collapsed range,
        // even when its endpoints correctly identify the end of the text. Prefer
        // adjacent-character geometry for insertion points; retain a direct
        // collapsed rectangle when a neighboring glyph supports its affinity,
        // or when neither adjacent character has geometry.
        const JSON direct = rangeRect(range.Get());
        JSON result = selectionLength == 0 ? JSON(nullptr) : direct;
        bool trailing = false;
        bool adjacent = false;
        if (result.is_null()) {
            adjacent = true;
            // Empty ranges legitimately have no rectangles. Query one adjacent character,
            // clamped to the focused field, without changing the application's selection.
            require(range->MoveEndpointByRange(TextPatternRangeEndpoint_End, range.Get(), TextPatternRangeEndpoint_Start));
            require(range->CompareEndpoints(TextPatternRangeEndpoint_Start, document.Get(), TextPatternRangeEndpoint_End, &relative));
            int moved = 0;
            if (relative < 0) {
                require(range->MoveEndpointByUnit(TextPatternRangeEndpoint_End, TextUnit_Character, 1, &moved));
                require(range->CompareEndpoints(TextPatternRangeEndpoint_End, document.Get(), TextPatternRangeEndpoint_End, &relative));
                if (relative > 0) require(range->MoveEndpointByRange(TextPatternRangeEndpoint_End, document.Get(), TextPatternRangeEndpoint_End));
            } else {
                trailing = true;
                require(range->MoveEndpointByUnit(TextPatternRangeEndpoint_Start, TextUnit_Character, -1, &moved));
                require(range->CompareEndpoints(TextPatternRangeEndpoint_Start, document.Get(), TextPatternRangeEndpoint_Start, &relative));
                if (relative < 0) require(range->MoveEndpointByRange(TextPatternRangeEndpoint_Start, document.Get(), TextPatternRangeEndpoint_Start));
            }
            result = rangeRect(range.Get());
            if (result.is_null() && !trailing) {
                // Chromium may expose a trailing paragraph separator with no geometry.
                // At that insertion point use the preceding visible character instead.
                require(range->MoveEndpointByRange(TextPatternRangeEndpoint_End, selected.Get(), TextPatternRangeEndpoint_Start));
                require(range->MoveEndpointByRange(TextPatternRangeEndpoint_Start, selected.Get(), TextPatternRangeEndpoint_Start));
                require(range->MoveEndpointByUnit(TextPatternRangeEndpoint_Start, TextUnit_Character, -1, &moved));
                require(range->CompareEndpoints(TextPatternRangeEndpoint_Start, document.Get(), TextPatternRangeEndpoint_Start, &relative));
                if (relative < 0) require(range->MoveEndpointByRange(TextPatternRangeEndpoint_Start, document.Get(), TextPatternRangeEndpoint_Start));
                result = rangeRect(range.Get());
                trailing = true;
            }
        }
        if (selectionLength == 0 && adjacent && !direct.is_null()) {
            // Preserve the provider's caret affinity at bidi and wrapped-line boundaries
            // when it lies beside a real neighboring glyph. A collapsed field-origin
            // rectangle (as exposed by some URL editors) fails this local check.
            const auto supportsCaret = [&](const JSON& glyph) {
                if (glyph.is_null()) return false;
                const double x = direct["x"].get<double>(), y = direct["y"].get<double>();
                const double left = glyph["x"].get<double>(), top = glyph["y"].get<double>();
                return x >= left - 2 && x <= left + glyph["width"].get<double>() + 2 &&
                    std::abs(y - top) <= 2;
            };
            bool supported = supportsCaret(result);
            if (!supported && !trailing) {
                ComPtr<IUIAutomationTextRange> previous;
                require(selected->Clone(&previous));
                int moved = 0;
                require(previous->MoveEndpointByUnit(TextPatternRangeEndpoint_Start, TextUnit_Character, -1, &moved));
                clampRange(previous.Get(), document.Get());
                if (moved) supported = supportsCaret(rangeRect(previous.Get()));
            }
            if (supported) { result = direct; trailing = false; adjacent = false; }
        }
        if (result.is_null()) { result = direct; trailing = false; adjacent = false; }
        if (!result.is_null()) {
            const double width = result["width"].get<double>();
            bool rightToLeft = false;
            if (adjacent) {
                VARIANT direction;
                VariantInit(&direction);
                const HRESULT status = range->GetAttributeValue(UIA_TextFlowDirectionsAttributeId, &direction);
                if (SUCCEEDED(status) && direction.vt == VT_I4) {
                    rightToLeft = (direction.lVal & FlowDirections_RightToLeft) != 0;
                }
                VariantClear(&direction);
            }
            // The Mac locator also anchors a line/selection box at its leading edge.
            // Adjacent glyphs run in logical text order, which can reverse their edges.
            if (trailing != rightToLeft) result["x"] = result["x"].get<double>() + width;
            if (width > 4 || adjacent) result["width"] = 0;
        }
        return result;
    }
    // The caret on its own line (the core's `caretLine`), from what the field's text has just above
    // the caret's bottom: the character there, or the empty line's place. A field with no text
    // pattern, or nothing there, leaves the caret where it is drawn. The lookup runs on every caret
    // read, because only the character's rectangle shows whether the caret covers two lines: in
    // Firefox it adds about 20 ms to a caret read (median, measured 2026-11-08 on a loaded Windows
    // 11 ARM64 machine, no timeouts), once per placement of the pill, never in a loop.
    static JSON caretLine(IUIAutomationElement* element, const JSON& caret) {
        ComPtr<IUIAutomationTextPattern> text;
        if (FAILED(element->GetCurrentPatternAs(UIA_TextPatternId, IID_PPV_ARGS(&text))) || !text) return caret;
        const POINT point{
            static_cast<LONG>(std::floor(caret["x"].get<double>())) + HelperConfig::caretLinePointRight,
            static_cast<LONG>(std::floor(caret["y"].get<double>() + caret["height"].get<double>())) - HelperConfig::caretLinePointAbove};
        ComPtr<IUIAutomationTextRange> at, character;
        if (FAILED(text->RangeFromPoint(point, &at)) || !at || FAILED(at->Clone(&character)) || !character ||
            FAILED(character->ExpandToEnclosingUnit(TextUnit_Character))) return caret;
        const JSON drawn = rangeRect(character.Get());
        if (drawn.is_null()) return caret;
        const JSON line = core::request({{"blockStarts", {{"caretLine", {{"caret", caret}, {"drawn", drawn}}}}}}, voice_core_context_json).at("caretLine");
        if (line != caret) std::cerr << "debug caret line: the caret covered the line above; placed on its own\n";
        return line;
    }
    static JSON accessibleCaret(IUIAutomationElement* element, HWND expected) {
        GUITHREADINFO info{}; info.cbSize = sizeof(info);
        if (!GetGUIThreadInfo(GetWindowThreadProcessId(expected, nullptr), &info) ||
            !info.hwndFocus || GetAncestor(info.hwndFocus, GA_ROOT) != expected) return nullptr;
        ComPtr<IAccessible> caret;
        if (FAILED(AccessibleObjectFromWindow(info.hwndFocus, static_cast<DWORD>(OBJID_CARET),
            IID_PPV_ARGS(&caret))) || !caret) return nullptr;
        VARIANT child; VariantInit(&child); child.vt = VT_I4; child.lVal = CHILDID_SELF;
        VARIANT state; VariantInit(&state);
        const HRESULT status = caret->get_accState(child, &state);
        const bool visible = SUCCEEDED(status) && state.vt == VT_I4 &&
            !(state.lVal & (STATE_SYSTEM_INVISIBLE | STATE_SYSTEM_OFFSCREEN));
        VariantClear(&state);
        if (!visible) return nullptr;
        long x = 0, y = 0, width = 0, height = 0;
        if (FAILED(caret->accLocation(&x, &y, &width, &height, child)) ||
            width < 0 || height <= 0 || GetForegroundWindow() != expected) return nullptr;
        RECT frame{};
        require(element->get_CurrentBoundingRectangle(&frame));
        // A window-level caret must belong to the already validated focused field.
        if (x < frame.left - 2 || x > frame.right + 2 || y < frame.top - 2 ||
            static_cast<double>(y) + height > static_cast<double>(frame.bottom) + 2) return nullptr;
        return rectangle(x, y, width, height);
    }
    static JSON editCaret(IUIAutomationElement* element, HWND expected) {
        UIA_HWND native = nullptr;
        require(element->get_CurrentNativeWindowHandle(&native));
        const HWND edit = static_cast<HWND>(native);
        wchar_t name[16]{};
        if (!edit || !GetClassNameW(edit, name, 16) || _wcsicmp(name, L"Edit") != 0) return nullptr;
        if (GetWindowLongPtrW(edit, GWL_STYLE) & (ES_PASSWORD | ES_READONLY)) return nullptr;
        GUITHREADINFO info{};
        info.cbSize = sizeof(info);
        if (!GetGUIThreadInfo(GetWindowThreadProcessId(edit, nullptr), &info) || info.hwndFocus != edit || info.hwndCaret != edit) return nullptr;
        POINT corners[] = {{info.rcCaret.left, info.rcCaret.top}, {info.rcCaret.right, info.rcCaret.bottom}};
        if (!ClientToScreen(edit, &corners[0]) || !ClientToScreen(edit, &corners[1])) return nullptr;
        if (GetForegroundWindow() != expected || corners[1].y <= corners[0].y || corners[1].x < corners[0].x) return nullptr;
        return {{"x", corners[0].x}, {"y", corners[0].y}, {"width", corners[1].x - corners[0].x}, {"height", corners[1].y - corners[0].y}};
    }
    static std::optional<std::wstring> editValue(IUIAutomationElement* element, unsigned maxLength) {
        UIA_HWND native = nullptr;
        require(element->get_CurrentNativeWindowHandle(&native));
        const HWND edit = static_cast<HWND>(native);
        wchar_t name[16]{};
        if (!edit || !GetClassNameW(edit, name, 16) || _wcsicmp(name, L"Edit") != 0) return std::nullopt;
        if ((GetWindowLongPtrW(edit, GWL_STYLE) & (ES_PASSWORD | ES_READONLY)) || !IsWindowEnabled(edit)) return std::nullopt;
        const auto send = [edit](UINT message, WPARAM value, LPARAM data) {
            DWORD_PTR result = 0;
            if (!SendMessageTimeoutW(edit, message, value, data, SMTO_ABORTIFHUNG | SMTO_BLOCK | SMTO_ERRORONEXIT, 200, &result)) {
                throw std::runtime_error("edit control did not answer");
            }
            return result;
        };
        if (send(WM_GETTEXTLENGTH, 0, 0) > maxLength) return std::nullopt;
        std::wstring text(static_cast<size_t>(maxLength) + 2, L'\0');
        const auto count = send(WM_GETTEXT, static_cast<WPARAM>(text.size()), reinterpret_cast<LPARAM>(text.data()));
        if (count > maxLength || send(WM_GETTEXTLENGTH, 0, 0) > maxLength ||
            (GetWindowLongPtrW(edit, GWL_STYLE) & (ES_PASSWORD | ES_READONLY))) return std::nullopt;
        text.resize(static_cast<size_t>(count));
        return text;
    }

    static std::optional<CaretSource> editText(IUIAutomationElement* element) {
        UIA_HWND native = nullptr;
        require(element->get_CurrentNativeWindowHandle(&native));
        return EditCaretSource::read(static_cast<HWND>(native));
    }
    std::optional<CaretSource> textParts(IUIAutomationElement* element) {
        ComPtr<IUIAutomationTextPattern> pattern;
        if (FAILED(element->GetCurrentPatternAs(UIA_TextPatternId, IID_PPV_ARGS(&pattern))) || !pattern) return editText(element);
        auto result = UiaCaretSource::read(pattern.Get(), UiaCaretSource::layout(automation.Get(), element, pattern.Get()));
        if (!result.selectionUnavailable && result.parts[0] + result.parts[1] + result.parts[2] == "\xEF\xBF\xBC" && emptyValue(element))
            return CaretSource{};
        return result;
    }
    ComPtr<IUIAutomation> automation;
};
}
