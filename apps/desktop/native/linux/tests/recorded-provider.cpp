// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

// A browser's window as `record-tree.cpp` recorded it in a test machine, given back to the real
// helper mains (voice-linux, voice-screen-reader, voice-field-reader) in place of AT-SPI: linked
// only into the replay programs `browser-replay.mjs` runs. Every AT-SPI call the helpers make is
// answered from the recording (`VOICE_RECORDED_TREE`, the file), and a call it cannot answer ends
// the program, so no replayed read stands on an answer the recording does not hold. It is still not
// the live read: an answer the browser failed to give was recorded as failed and is given back
// failing, the focus is the first focused element the helpers' start finds (no focus events come),
// and the Shell is a stand-in. The Shell holds no key,
// names no focused window (accessibility's focus decides, as without the GNOME extension), names
// the app as it did in the recording, and places a caret as the extension's `FromWindow` does.
#include "../src/accessibility.h"
#include <algorithm>
#include <cmath>
#include <cstdlib>
#include <fstream>
#include <iostream>
#include <map>
#include <nlohmann/json.hpp>

namespace {
using JSON = nlohmann::json;
JSON recording;
std::vector<AtspiAccessible*> objects;
std::map<const void*, int> ids;
// Each hyperlink object: its element and the link's index there.
std::map<const void*, std::pair<int, int>> hyperlinks;
// The recorded app's process: past the kernel's largest pid (2^22), so no real process's launcher is looked up.
constexpr guint process = 4194305;
// The recorded window: the desktop's app's only frame (`record-tree.cpp`).
constexpr int recordedWindow = 2;

[[noreturn]] void unrecorded(const char* what) {
    std::cerr << "recorded provider: the recording cannot answer " << what << "\n";
    std::abort();
}
template<class T> int idOf(T* value) {
    const auto found = ids.find(value);
    if (found == ids.end()) unrecorded("an element it does not hold");
    return found->second;
}
const JSON& node(const void* value) { return recording["nodes"][idOf(value)]; }
AtspiAccessible* ref(int id) { return static_cast<AtspiAccessible*>(g_object_ref(objects.at(id))); }
template<class T> T* iface(AtspiAccessible* value, bool has) { return has ? reinterpret_cast<T*>(g_object_ref(value)) : nullptr; }
const JSON& text(const void* value) {
    const auto& each = node(value);
    if (!each.contains("text")) unrecorded("text of an element with none");
    return each["text"];
}
gint characters(const void* value) { return g_utf8_strlen(text(value)["text"].get_ref<const std::string&>().c_str(), -1); }
GHashTable* table(const JSON& values) {
    auto result = g_hash_table_new_full(g_str_hash, g_str_equal, g_free, g_free);
    for (const auto& [key, value] : values.items()) g_hash_table_insert(result, g_strdup(key.c_str()), g_strdup(value.get<std::string>().c_str()));
    return result;
}
void fail(GError** error) { g_set_error_literal(error, g_quark_from_static_string("recorded"), 1, "not given in the recording"); }
}

extern "C" int __wrap_atspi_init() {
    const char* path = g_getenv("VOICE_RECORDED_TREE");
    if (!path) unrecorded("anything: VOICE_RECORDED_TREE names no recording");
    std::ifstream file(path);
    recording = JSON::parse(file);
    for (size_t id = 0; id < recording["nodes"].size(); ++id) {
        auto object = static_cast<AtspiAccessible*>(g_object_new(ATSPI_TYPE_ACCESSIBLE, nullptr));
        ids[object] = static_cast<int>(id);
        objects.push_back(object);
    }
    // The recorded window as `captureTarget` names it, by its app's bus and its object path, as a live
    // window gives them: the replay asks for the hold's target as the app does at key-down.
    if (objects.size() > recordedWindow) {
        auto window = ATSPI_OBJECT(objects[recordedWindow]);
        auto app = static_cast<AtspiApplication*>(g_object_new(ATSPI_TYPE_APPLICATION, nullptr));
        app->bus_name = g_strdup(":1.recorded");
        window->app = app;
        window->path = g_strdup("/org/a11y/atspi/accessible/recorded");
    }
    return 0;
}
extern "C" void __wrap_atspi_event_main() { auto loop = g_main_loop_new(nullptr, FALSE); g_main_loop_run(loop); g_main_loop_unref(loop); }
extern "C" gboolean __wrap_atspi_event_listener_register(AtspiEventListener*, const gchar*, GError**) { return TRUE; }
extern "C" gboolean __wrap_atspi_event_listener_deregister(AtspiEventListener*, const gchar*, GError**) { return TRUE; }
extern "C" AtspiAccessible* __wrap_atspi_get_desktop(gint) { return ref(0); }
extern "C" void __wrap_atspi_accessible_clear_cache(AtspiAccessible*) {}
extern "C" AtspiRole __wrap_atspi_accessible_get_role(AtspiAccessible* value, GError**) { return node(value)["role"].get<AtspiRole>(); }
extern "C" gchar* __wrap_atspi_accessible_get_name(AtspiAccessible* value, GError**) { return g_strdup(node(value)["name"].get<std::string>().c_str()); }
extern "C" AtspiStateSet* __wrap_atspi_accessible_get_state_set(AtspiAccessible* value) {
    auto states = atspi_state_set_new(nullptr);
    for (const auto& state : node(value)["states"]) atspi_state_set_add(states, state.get<AtspiStateType>());
    // The window was the one in front when recorded (voice-linux's `captureTarget` named it), but a
    // browser need not mark it active, and the helpers start from the active window
    // (`Foreground::bootstrap`): given as active, as it was in front.
    if (idOf(value) == recordedWindow) atspi_state_set_add(states, ATSPI_STATE_ACTIVE);
    return states;
}
extern "C" GHashTable* __wrap_atspi_accessible_get_attributes(AtspiAccessible* value, GError** error) {
    const auto& values = node(value)["attributes"];
    if (values.is_null()) { fail(error); return nullptr; }
    return table(values);
}
extern "C" gint __wrap_atspi_accessible_get_child_count(AtspiAccessible* value, GError**) { return static_cast<gint>(node(value)["children"].size()); }
extern "C" AtspiAccessible* __wrap_atspi_accessible_get_child_at_index(AtspiAccessible* value, gint index, GError** error) {
    const auto& child = node(value)["children"].at(index);
    if (child.is_null()) { fail(error); return nullptr; }
    return ref(child.get<int>());
}
extern "C" AtspiAccessible* __wrap_atspi_accessible_get_parent(AtspiAccessible* value, GError**) {
    const auto& parent = node(value)["parent"];
    return parent.is_null() ? nullptr : ref(parent.get<int>());
}
extern "C" guint __wrap_atspi_accessible_get_process_id(AtspiAccessible* value, GError**) { return idOf(value) == 0 ? 0 : process; }
extern "C" AtspiCollection* __wrap_atspi_accessible_get_collection_iface(AtspiAccessible* value) { return iface<AtspiCollection>(value, node(value)["collection"].get<bool>()); }
extern "C" AtspiComponent* __wrap_atspi_accessible_get_component_iface(AtspiAccessible* value) { return iface<AtspiComponent>(value, node(value).contains("frame")); }
extern "C" AtspiDocument* __wrap_atspi_accessible_get_document_iface(AtspiAccessible* value) { return iface<AtspiDocument>(value, node(value).contains("document")); }
extern "C" AtspiText* __wrap_atspi_accessible_get_text_iface(AtspiAccessible* value) { return iface<AtspiText>(value, node(value).contains("text")); }
extern "C" AtspiHypertext* __wrap_atspi_accessible_get_hypertext_iface(AtspiAccessible* value) { return iface<AtspiHypertext>(value, node(value).contains("links")); }
extern "C" AtspiRect* __wrap_atspi_component_get_extents(AtspiComponent* value, AtspiCoordType type, GError** error) {
    if (type != ATSPI_COORD_TYPE_WINDOW) unrecorded("a frame in other than window coordinates");
    const auto& frame = node(value)["frame"];
    if (frame.is_null()) { fail(error); return nullptr; }
    auto result = g_new0(AtspiRect, 1);
    result->x = frame[0]; result->y = frame[1]; result->width = frame[2]; result->height = frame[3];
    return result;
}
extern "C" GHashTable* __wrap_atspi_document_get_document_attributes(AtspiDocument* value, GError** error) {
    const auto& values = node(value)["document"];
    if (values.is_null()) { fail(error); return nullptr; }
    return table(values);
}
// The roles the screen read's privacy census asks for, in the order the walk meets them: the
// elements under `root`, depth first, as a provider's canonical order.
extern "C" GArray* __wrap_atspi_collection_get_matches(AtspiCollection* value, AtspiMatchRule* rule, AtspiCollectionSortOrder,
    gint count, gboolean traverse, GError**) {
    if (!traverse || rule->rolematchtype != ATSPI_Collection_MATCH_ANY) unrecorded("a census other than the screen read's");
    const auto wanted = [rule](int role) { return role >= 0 && role < 128 && (rule->roles[role / 32] & (1 << (role % 32))); };
    auto result = g_array_new(FALSE, FALSE, sizeof(AtspiAccessible*));
    std::vector<int> stack;
    for (auto child = node(value)["children"].rbegin(); child != node(value)["children"].rend(); ++child) if (child->is_number()) stack.push_back(*child);
    while (!stack.empty() && (count <= 0 || static_cast<gint>(result->len) < count)) {
        const int id = stack.back(); stack.pop_back();
        const auto& each = recording["nodes"][id];
        if (wanted(each["role"].get<int>())) { auto match = ref(id); g_array_append_val(result, match); }
        for (auto child = each["children"].rbegin(); child != each["children"].rend(); ++child) if (child->is_number()) stack.push_back(*child);
    }
    return result;
}
extern "C" gint __wrap_atspi_text_get_character_count(AtspiText* value, GError**) { return characters(value); }
extern "C" gchar* __wrap_atspi_text_get_text(AtspiText* value, gint from, gint to, GError**) {
    const auto& whole = text(value)["text"].get_ref<const std::string&>();
    const auto count = characters(value);
    if (to < 0 || to > count) to = count;
    if (from < 0 || from > to) return g_strdup("");
    return g_utf8_substring(whole.c_str(), from, to);
}
extern "C" gint __wrap_atspi_text_get_caret_offset(AtspiText* value, GError**) { return text(value)["caret"].get<gint>(); }
extern "C" gint __wrap_atspi_text_get_n_selections(AtspiText* value, GError**) { return static_cast<gint>(text(value)["selections"].size()); }
extern "C" AtspiRange* __wrap_atspi_text_get_selection(AtspiText* value, gint index, GError** error) {
    const auto& selections = text(value)["selections"];
    if (index < 0 || static_cast<size_t>(index) >= selections.size()) { fail(error); return nullptr; }
    auto result = g_new0(AtspiRange, 1);
    result->start_offset = selections[index][0]; result->end_offset = selections[index][1];
    return result;
}
extern "C" AtspiRect* __wrap_atspi_text_get_character_extents(AtspiText* value, gint offset, AtspiCoordType type, GError** error) {
    if (type != ATSPI_COORD_TYPE_WINDOW) unrecorded("a character box in other than window coordinates");
    const auto& boxes = text(value)["boxes"];
    if (offset < 0 || static_cast<size_t>(offset) >= boxes.size() || boxes[offset].is_null()) { fail(error); return nullptr; }
    const auto& box = boxes[offset];
    auto result = g_new0(AtspiRect, 1);
    result->x = box[0]; result->y = box[1]; result->width = box[2]; result->height = box[3];
    return result;
}
extern "C" GArray* __wrap_atspi_text_get_bounded_ranges(AtspiText*, gint, gint, gint, gint, AtspiCoordType, AtspiTextClipType, AtspiTextClipType, GError**) {
    unrecorded("the text within a rectangle");
}
extern "C" gint __wrap_atspi_text_get_offset_at_point(AtspiText*, gint, gint, AtspiCoordType, GError**) { unrecorded("the offset at a point"); }
extern "C" AtspiTextRange* __wrap_atspi_text_get_string_at_offset(AtspiText*, gint, AtspiTextGranularity, GError**) { unrecorded("a line at an offset"); }
extern "C" gint __wrap_atspi_hypertext_get_n_links(AtspiHypertext* value, GError**) { return static_cast<gint>(node(value)["links"].size()); }
extern "C" AtspiHyperlink* __wrap_atspi_hypertext_get_link(AtspiHypertext* value, gint index, GError** error) {
    const auto& links = node(value)["links"];
    if (index < 0 || static_cast<size_t>(index) >= links.size() || links[index].is_null()) { fail(error); return nullptr; }
    auto link = static_cast<AtspiHyperlink*>(g_object_new(ATSPI_TYPE_HYPERLINK, nullptr));
    hyperlinks[link] = {idOf(value), index};
    return link;
}
extern "C" gint __wrap_atspi_hypertext_get_link_index(AtspiHypertext* value, gint offset, GError**) {
    const auto& links = node(value)["links"];
    for (size_t i = 0; i < links.size(); ++i)
        if (!links[i].is_null() && links[i]["start"].get<int>() <= offset && offset < links[i]["end"].get<int>()) return static_cast<gint>(i);
    return -1;
}
namespace {
const JSON& link(AtspiHyperlink* value) {
    const auto found = hyperlinks.find(value);
    if (found == hyperlinks.end()) unrecorded("a link it did not give");
    return recording["nodes"][found->second.first]["links"][found->second.second];
}
}
extern "C" gint __wrap_atspi_hyperlink_get_start_index(AtspiHyperlink* value, GError**) { return link(value)["start"].get<gint>(); }
extern "C" AtspiAccessible* __wrap_atspi_hyperlink_get_object(AtspiHyperlink* value, gint, GError** error) {
    const auto& object = link(value)["object"];
    if (object.is_null()) { fail(error); return nullptr; }
    return ref(object.get<int>());
}
// The Shell, as the recording's machine had it, but for which window is in front: accessibility's
// focus says that, the Shell naming none. Every other call to the bus is answered by no one.
extern "C" GVariant* __wrap_g_dbus_connection_call_sync(GDBusConnection*, const gchar*, const gchar*, const gchar*,
    const gchar* method, GVariant* args, const GVariantType*, GDBusCallFlags, gint, GCancellable*, GError** error) {
    const std::string name = method;
    // The GNOME extension's `FromWindow`, with the window's content at the screen's origin: the replay
    // judges carets against each other only, as on Wayland, so where the window sits does not matter.
    // The Shell's scale is the page's (`scale`, its devicePixelRatio), the same at the test machines'
    // whole-number scaling with the browser's zoom at 100%. The extension's last check, that the box
    // lies within the window's content, is left out: the recording has no content rectangle, and the
    // live run that recorded the page already passed (or failed) that check.
    std::string placed;
    if (name == "FromWindow") {
        double x, y, width, height;
        g_variant_get(args, "(dddd)", &x, &y, &width, &height);
        if (!recording.contains("scale") || !recording["scale"].is_number()) unrecorded("the screen's scale");
        const double scale = recording["scale"].get<double>();
        const bool valid = std::isfinite(x) && std::isfinite(y) && std::isfinite(width) && std::isfinite(height) && width >= 0 && height > 0;
        placed = valid ? JSON{{"x", scale * x}, {"y", scale * y}, {"width", scale * std::max(1.0, width)}, {"height", scale * height},
            {"source", "accessibility"}}.dump() : "null";
    }
    if (args) g_variant_unref(g_variant_ref_sink(args));
    if (name == "Holding") return g_variant_ref_sink(g_variant_new("(b)", FALSE));
    if (name == "App") {
        const auto& app = recording["app"];
        return g_variant_ref_sink(g_variant_new("(ss)", app["id"].get<std::string>().c_str(), app["name"].get<std::string>().c_str()));
    }
    if (name == "FromWindow") return g_variant_ref_sink(g_variant_new("(s)", placed.c_str()));
    g_set_error_literal(error, G_DBUS_ERROR, G_DBUS_ERROR_SERVICE_UNKNOWN, "no Shell");
    return nullptr;
}
