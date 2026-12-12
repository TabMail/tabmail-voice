// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

// A window for the real recorder (`record-tree.cpp`) to record, in place of AT-SPI: linked only into
// voice-record-tree-fixture, which `record-tree.mjs` runs. The window is a scenario file
// (`VOICE_RECORD_SCENARIO`) of elements as a recording holds them, plus each app's bus (`bus`) and the
// windows' object paths (`path`). Any answer may be "fail" (the call fails, as a provider's does) or
// `{"then": [first, second, ...]}` at an element's top level (each call gets the next, the last
// repeats), so a page can change between the recorder's check and its recording. An answer the
// scenario leaves out ends the program: a scenario with no name or text in it shows the recorder
// refused before it read any.
#include "../src/accessibility.h"
#include <algorithm>
#include <cstdlib>
#include <fstream>
#include <iostream>
#include <map>
#include <nlohmann/json.hpp>

namespace {
using JSON = nlohmann::json;
JSON scenario;
std::vector<AtspiAccessible*> objects;
std::map<const void*, int> ids;
std::map<std::pair<int, std::string>, size_t> calls;
// Each hyperlink object: its element and the link's index there.
std::map<const void*, std::pair<int, int>> hyperlinks;

[[noreturn]] void unanswered(const std::string& what) {
    std::cerr << "record-tree provider: the scenario gives no " << what << "\n";
    std::abort();
}
int idOf(const void* value) {
    const auto found = ids.find(value);
    if (found == ids.end()) unanswered("such element");
    return found->second;
}
AtspiAccessible* ref(int id) { return static_cast<AtspiAccessible*>(g_object_ref(objects.at(id))); }
// The answer to this call for `key` of the element: a `then` list gives each call the next one.
const JSON& answer(const void* value, const char* key) {
    const int id = idOf(value);
    const auto& each = scenario["nodes"][id];
    if (!each.contains(key)) unanswered(std::string(key) + " of element " + std::to_string(id));
    const auto& given = each[key];
    if (!given.is_object() || !given.contains("then")) return given;
    const auto& list = given["then"];
    auto& count = calls[{id, key}];
    const auto& result = list.at(std::min(count, list.size() - 1));
    ++count;
    return result;
}
// A part of an answer: missing ends the program, as a whole answer does.
const JSON& part(const JSON& whole, const char* key) {
    if (!whole.is_object() || !whole.contains(key)) unanswered(key);
    return whole[key];
}
const JSON& item(const JSON& list, gint index, const char* what) {
    if (!list.is_array() || index < 0 || static_cast<size_t>(index) >= list.size()) unanswered(what);
    return list[index];
}
bool failed(const JSON& value, GError** error) {
    if (value != "fail") return false;
    g_set_error_literal(error, g_quark_from_static_string("scenario"), 1, "failed in the scenario");
    return true;
}
template<class T> T* iface(AtspiAccessible* value, const char* key) {
    const auto& each = scenario["nodes"][idOf(value)];
    return each.contains(key) ? reinterpret_cast<T*>(g_object_ref(value)) : nullptr;
}
GHashTable* table(const JSON& values) {
    auto result = g_hash_table_new_full(g_str_hash, g_str_equal, g_free, g_free);
    for (const auto& [key, value] : values.items()) g_hash_table_insert(result, g_strdup(key.c_str()), g_strdup(value.get<std::string>().c_str()));
    return result;
}
AtspiRect* rectangle(const JSON& box) {
    auto result = g_new0(AtspiRect, 1);
    result->x = box.at(0); result->y = box.at(1); result->width = box.at(2); result->height = box.at(3);
    return result;
}
const JSON& text(const void* value) { return answer(value, "text"); }
}

extern "C" int __wrap_atspi_init() {
    const char* path = g_getenv("VOICE_RECORD_SCENARIO");
    if (!path) unanswered("scenario: VOICE_RECORD_SCENARIO names none");
    std::ifstream file(path);
    scenario = JSON::parse(file);
    for (size_t id = 0; id < scenario["nodes"].size(); ++id) {
        auto object = static_cast<AtspiAccessible*>(g_object_new(ATSPI_TYPE_ACCESSIBLE, nullptr));
        ids[object] = static_cast<int>(id);
        objects.push_back(object);
    }
    // The bus of each app and the object path of each window, as the helpers find a captured window.
    for (size_t id = 0; id < objects.size(); ++id) {
        const auto& each = scenario["nodes"][id];
        if (each.contains("bus")) {
            auto application = static_cast<AtspiApplication*>(g_object_new(ATSPI_TYPE_APPLICATION, nullptr));
            application->bus_name = g_strdup(each["bus"].get<std::string>().c_str());
            ATSPI_OBJECT(objects[id])->app = application;
        }
        if (each.contains("path")) ATSPI_OBJECT(objects[id])->path = g_strdup(each["path"].get<std::string>().c_str());
    }
    return 0;
}
// The accessibility bridge's switch is the session bus's: none here, so the recorder goes on without it.
extern "C" GDBusConnection* __wrap_g_bus_get_sync(GBusType, GCancellable*, GError**) { return nullptr; }
extern "C" AtspiAccessible* __wrap_atspi_get_desktop(gint) { return ref(0); }
extern "C" AtspiRole __wrap_atspi_accessible_get_role(AtspiAccessible* value, GError** error) {
    const auto& role = answer(value, "role");
    return failed(role, error) ? ATSPI_ROLE_INVALID : role.get<AtspiRole>();
}
extern "C" gchar* __wrap_atspi_accessible_get_name(AtspiAccessible* value, GError** error) {
    const auto& name = answer(value, "name");
    return failed(name, error) ? nullptr : g_strdup(name.get<std::string>().c_str());
}
extern "C" AtspiStateSet* __wrap_atspi_accessible_get_state_set(AtspiAccessible* value) {
    const auto& given = answer(value, "states");
    // libatspi answers a failed GetState with no set at all.
    if (given == "fail") return nullptr;
    auto states = atspi_state_set_new(nullptr);
    for (const auto& state : given) atspi_state_set_add(states, state.get<AtspiStateType>());
    return states;
}
extern "C" GHashTable* __wrap_atspi_accessible_get_attributes(AtspiAccessible* value, GError** error) {
    const auto& values = answer(value, "attributes");
    return failed(values, error) ? nullptr : table(values);
}
extern "C" gint __wrap_atspi_accessible_get_child_count(AtspiAccessible* value, GError** error) {
    const auto& children = answer(value, "children");
    return failed(children, error) ? -1 : static_cast<gint>(children.size());
}
extern "C" AtspiAccessible* __wrap_atspi_accessible_get_child_at_index(AtspiAccessible* value, gint index, GError** error) {
    const auto& child = item(answer(value, "children"), index, "child at that index");
    return failed(child, error) ? nullptr : ref(child.get<int>());
}
extern "C" AtspiAccessible* __wrap_atspi_accessible_get_parent(AtspiAccessible* value, GError** error) {
    const auto& parent = answer(value, "parent");
    if (failed(parent, error)) return nullptr;
    return parent.is_null() ? nullptr : ref(parent.get<int>());
}
extern "C" AtspiCollection* __wrap_atspi_accessible_get_collection_iface(AtspiAccessible* value) {
    return answer(value, "collection").get<bool>() ? reinterpret_cast<AtspiCollection*>(g_object_ref(value)) : nullptr;
}
extern "C" AtspiComponent* __wrap_atspi_accessible_get_component_iface(AtspiAccessible* value) { return iface<AtspiComponent>(value, "frame"); }
extern "C" AtspiDocument* __wrap_atspi_accessible_get_document_iface(AtspiAccessible* value) { return iface<AtspiDocument>(value, "document"); }
extern "C" AtspiText* __wrap_atspi_accessible_get_text_iface(AtspiAccessible* value) { return iface<AtspiText>(value, "text"); }
extern "C" AtspiHypertext* __wrap_atspi_accessible_get_hypertext_iface(AtspiAccessible* value) { return iface<AtspiHypertext>(value, "links"); }
extern "C" AtspiRect* __wrap_atspi_component_get_extents(AtspiComponent* value, AtspiCoordType type, GError** error) {
    if (type != ATSPI_COORD_TYPE_WINDOW) unanswered("frame in other than window coordinates");
    const auto& frame = answer(value, "frame");
    return failed(frame, error) ? nullptr : rectangle(frame);
}
extern "C" GHashTable* __wrap_atspi_document_get_document_attributes(AtspiDocument* value, GError** error) {
    const auto& values = answer(value, "document");
    return failed(values, error) ? nullptr : table(values);
}
// The character count is the text's in characters, unless the scenario gives one (or fails it).
extern "C" gint __wrap_atspi_text_get_character_count(AtspiText* value, GError** error) {
    const auto& given = text(value);
    if (given.contains("count")) return failed(given["count"], error) ? -1 : given["count"].get<gint>();
    return g_utf8_strlen(part(given, "text").get_ref<const std::string&>().c_str(), -1);
}
extern "C" gchar* __wrap_atspi_text_get_text(AtspiText* value, gint from, gint to, GError** error) {
    const auto& whole = part(text(value), "text");
    if (failed(whole, error)) return nullptr;
    // As a provider does: an end past the text is the text's end (a count the scenario gives may be past it).
    const auto& characters = whole.get_ref<const std::string&>();
    return g_utf8_substring(characters.c_str(), from, std::min<glong>(to, g_utf8_strlen(characters.c_str(), -1)));
}
extern "C" gint __wrap_atspi_text_get_caret_offset(AtspiText* value, GError** error) {
    const auto& caret = part(text(value), "caret");
    return failed(caret, error) ? -1 : caret.get<gint>();
}
extern "C" gint __wrap_atspi_text_get_n_selections(AtspiText* value, GError** error) {
    const auto& selections = part(text(value), "selections");
    return failed(selections, error) ? -1 : static_cast<gint>(selections.size());
}
extern "C" AtspiRange* __wrap_atspi_text_get_selection(AtspiText* value, gint index, GError** error) {
    const auto& selection = item(part(text(value), "selections"), index, "selection at that index");
    if (failed(selection, error)) return nullptr;
    auto result = g_new0(AtspiRange, 1);
    result->start_offset = selection.at(0); result->end_offset = selection.at(1);
    return result;
}
extern "C" AtspiRect* __wrap_atspi_text_get_character_extents(AtspiText* value, gint offset, AtspiCoordType type, GError** error) {
    if (type != ATSPI_COORD_TYPE_WINDOW) unanswered("character box in other than window coordinates");
    const auto& box = item(part(text(value), "boxes"), offset, "character box at that offset");
    return failed(box, error) ? nullptr : rectangle(box);
}
extern "C" gint __wrap_atspi_hypertext_get_n_links(AtspiHypertext* value, GError** error) {
    const auto& links = answer(value, "links");
    return failed(links, error) ? -1 : static_cast<gint>(links.size());
}
extern "C" AtspiHyperlink* __wrap_atspi_hypertext_get_link(AtspiHypertext* value, gint index, GError** error) {
    const auto& link = item(answer(value, "links"), index, "link at that index");
    if (failed(link, error)) return nullptr;
    auto result = static_cast<AtspiHyperlink*>(g_object_new(ATSPI_TYPE_HYPERLINK, nullptr));
    hyperlinks[result] = {idOf(value), index};
    return result;
}
namespace {
const JSON& link(AtspiHyperlink* value) {
    const auto found = hyperlinks.find(value);
    if (found == hyperlinks.end()) unanswered("link it did not give");
    return scenario["nodes"][found->second.first]["links"][found->second.second];
}
}
extern "C" gint __wrap_atspi_hyperlink_get_start_index(AtspiHyperlink* value, GError** error) {
    const auto& start = part(link(value), "start");
    return failed(start, error) ? -1 : start.get<gint>();
}
extern "C" gint __wrap_atspi_hyperlink_get_end_index(AtspiHyperlink* value, GError** error) {
    const auto& end = part(link(value), "end");
    return failed(end, error) ? -1 : end.get<gint>();
}
extern "C" AtspiAccessible* __wrap_atspi_hyperlink_get_object(AtspiHyperlink* value, gint, GError** error) {
    const auto& object = part(link(value), "object");
    return failed(object, error) ? nullptr : ref(object.get<int>());
}
