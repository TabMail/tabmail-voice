// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

// Records one test page's window as AT-SPI gives it, for `recorded-provider.cpp` to give back to the
// helpers in a unit test: every element of the window with what the helpers ask of it (role, name,
// states, attributes, the interfaces it has, its text, caret, selections, links, the page's address
// and each character's box). Written to stdout as one JSON object. A test tool run by the browser
// pages' `run.mjs --record` in the test machines on synthetic pages only, never built into the app.
//
//   voice-record-tree --bus <name> --path <object> --url <address>
//
// The window is the one voice-linux's `captureTarget` named (its bus and object path), never one this
// tool picks. Before any name, text or attribute is read, every web document in it must be the test
// page at `--url` (or a blank one that holds nothing) and none may hold a password field; otherwise
// nothing is recorded. An answer the
// helpers cannot do without (a role, name, state set, child, text, caret, selection or link) that the
// provider fails to give refuses the whole recording, as does a page whose address cannot be read; one
// they can (attributes, a frame, the address of a document that is not a page, a character's box, a
// link's object) is recorded as failed (null) and replayed failing.
// So a failed call is never saved as an empty answer. Exit 2: wrong arguments; 3: refused (stderr
// says why, never what the window holds).
#include "../src/accessibility.h"
#include "../src/foreground.h"
#include <algorithm>
#include <iostream>
#include <map>
#include <nlohmann/json.hpp>

namespace {
using JSON = nlohmann::json;
// The most elements recorded, past which the window is not one of the test pages.
constexpr size_t elementBudget = 20000;

struct Refused : std::runtime_error { using std::runtime_error::runtime_error; };

// A provider call that must answer: its failure refuses the recording.
template<class Call> auto must(const char* what, Call call) {
    voice::Error error;
    auto value = call(&error.value);
    if (error.value) throw Refused(std::string(what) + " failed");
    return value;
}

std::map<AtspiAccessible*, int> ids;
std::vector<voice::Node> order;

JSON rect(AtspiRect* value) {
    if (!value) return nullptr;
    JSON result = {value->x, value->y, value->width, value->height};
    g_free(value);
    return result;
}

JSON attributes(GHashTable* table) {
    if (!table) return nullptr;
    JSON result = JSON::object();
    GHashTableIter each;
    gpointer key, value;
    g_hash_table_iter_init(&each, table);
    while (g_hash_table_iter_next(&each, &key, &value)) result[static_cast<const char*>(key)] = static_cast<const char*>(value);
    g_hash_table_unref(table);
    return result;
}

// Optional data: an unavailable answer is recorded as null, which the replay gives back as a failure.
JSON optionalRect(AtspiRect* value, voice::Error& error) { return error.value ? (g_free(value), JSON(nullptr)) : rect(value); }
JSON optionalAttributes(GHashTable* value, voice::Error& error) {
    if (error.value) { if (value) g_hash_table_unref(value); return nullptr; }
    return attributes(value);
}

AtspiRole roleOf(const voice::Node& node) {
    return must("role", [&](GError** error) { return atspi_accessible_get_role(node.get(), error); });
}

std::vector<voice::Node> childrenOf(const voice::Node& node) {
    const auto count = must("child count", [&](GError** error) { return atspi_accessible_get_child_count(node.get(), error); });
    if (count < 0) throw Refused("child count failed");
    std::vector<voice::Node> result;
    for (int i = 0; i < count; ++i) {
        auto child = voice::own(must("child", [&](GError** error) { return atspi_accessible_get_child_at_index(node.get(), i, error); }));
        if (!child) throw Refused("child failed");
        result.push_back(child);
    }
    return result;
}

std::vector<int> statesOf(const voice::Node& node) {
    auto set = voice::own(atspi_accessible_get_state_set(node.get()));
    // libatspi answers a failed GetState with no set at all.
    if (!set) throw Refused("state set failed");
    std::vector<int> states;
    for (int state = 0; state < ATSPI_STATE_LAST_DEFINED; ++state)
        if (atspi_state_set_contains(set.get(), static_cast<AtspiStateType>(state))) states.push_back(state);
    return states;
}

bool has(const std::vector<int>& states, AtspiStateType state) { return std::find(states.begin(), states.end(), state) != states.end(); }

// A page, as the helpers take one (`LiveScreenTree::page`).
bool isPage(AtspiRole role) { return role == ATSPI_ROLE_DOCUMENT_WEB || role == ATSPI_ROLE_DOCUMENT_FRAME; }

// The page's address as the helpers read it (`LiveScreenTree::page`): DocURL, else URI.
std::string address(const JSON& document) {
    if (!document.is_object()) return {};
    if (document.contains("DocURL")) return document["DocURL"].get<std::string>();
    if (document.contains("URI")) return document["URI"].get<std::string>();
    return {};
}

// A page that holds nothing: an answered address read whose every value is empty. Chromium keeps
// such a web document in its own window (no address, title or size, no children); nothing of
// another page can be in it, so it is recorded as it is, as the helpers read it, when it also has
// no children and no name.
bool blank(const JSON& document) {
    if (!document.is_object()) return false;
    for (const auto& value : document) if (!value.is_string() || !value.get<std::string>().empty()) return false;
    return true;
}

// Roles and states only, before anything the window holds is read: every page in it is the test
// page or a blank one with no children, at least one test page shows, and no element is a password
// field.
void checkWindow(const voice::Node& window, const std::string& url) {
    std::vector<voice::Node> stack{window};
    size_t visited = 0, shown = 0;
    while (!stack.empty()) {
        if (++visited > elementBudget) throw Refused("too many elements to record");
        const auto node = stack.back();
        stack.pop_back();
        const auto role = roleOf(node);
        if (role == ATSPI_ROLE_PASSWORD_TEXT) throw Refused("the window holds a password field");
        if (isPage(role)) {
            auto document = voice::own(atspi_accessible_get_document_iface(node.get()));
            if (!document) throw Refused("a page without its address");
            const auto values = attributes(must("document attributes", [&](GError** error) {
                return atspi_document_get_document_attributes(document.get(), error); }));
            if (blank(values) && childrenOf(node).empty()) continue;
            if (address(values) != url) throw Refused("the window shows another page");
            if (has(statesOf(node), ATSPI_STATE_SHOWING)) ++shown;
        }
        for (auto& child : childrenOf(node)) stack.push_back(child);
    }
    if (!shown) throw Refused("the window shows no page");
}

int idOf(const voice::Node& node) {
    if (const auto found = ids.find(node.get()); found != ids.end()) return found->second;
    if (order.size() >= elementBudget) throw Refused("too many elements to record");
    const int id = static_cast<int>(order.size());
    ids[node.get()] = id;
    order.push_back(node);
    return id;
}

// One element: what the helpers ask of it, each asked once. `node` is held by value: recording its
// children grows `order`, which would leave a reference into it dangling.
JSON record(const voice::Node node, bool walk = true) {
    JSON result = JSON::object();
    const auto role = roleOf(node);
    // A password field's name and text are never asked for.
    if (role == ATSPI_ROLE_PASSWORD_TEXT) throw Refused("the window holds a password field");
    result["role"] = role;
    std::unique_ptr<gchar, decltype(&g_free)> name(must("name", [&](GError** error) { return atspi_accessible_get_name(node.get(), error); }), &g_free);
    result["name"] = name ? name.get() : "";
    result["states"] = statesOf(node);
    {
        voice::Error error;
        auto values = atspi_accessible_get_attributes(node.get(), &error.value);
        result["attributes"] = optionalAttributes(values, error);
    }
    JSON children = JSON::array();
    if (walk) for (const auto& child : childrenOf(node)) children.push_back(idOf(child));
    result["children"] = children;
    result["collection"] = static_cast<bool>(voice::own(atspi_accessible_get_collection_iface(node.get())));
    if (auto component = voice::own(atspi_accessible_get_component_iface(node.get()))) {
        voice::Error error;
        auto value = atspi_component_get_extents(component.get(), ATSPI_COORD_TYPE_WINDOW, &error.value);
        result["frame"] = optionalRect(value, error);
    }
    if (auto document = voice::own(atspi_accessible_get_document_iface(node.get()))) {
        voice::Error error;
        auto values = atspi_document_get_document_attributes(document.get(), &error.value);
        result["document"] = optionalAttributes(values, error);
    }
    if (auto text = voice::own(atspi_accessible_get_text_iface(node.get()))) {
        const auto characters = must("character count", [&](GError** error) { return atspi_text_get_character_count(text.get(), error); });
        if (characters < 0) throw Refused("character count failed");
        std::unique_ptr<gchar, decltype(&g_free)> value(must("text", [&](GError** error) {
            return atspi_text_get_text(text.get(), 0, characters, error); }), &g_free);
        if (!value) throw Refused("text failed");
        // The replay counts the recorded text's characters: a text not as long as its count would shift every offset after it.
        if (g_utf8_strlen(value.get(), -1) != characters) throw Refused("the text is not as long as its character count");
        JSON textValue = {{"text", value.get()},
            {"caret", must("caret", [&](GError** error) { return atspi_text_get_caret_offset(text.get(), error); })}};
        JSON selections = JSON::array();
        const auto selected = must("selection count", [&](GError** error) { return atspi_text_get_n_selections(text.get(), error); });
        for (int i = 0; i < selected; ++i) {
            std::unique_ptr<AtspiRange, decltype(&g_free)> range(must("selection", [&](GError** error) {
                return atspi_text_get_selection(text.get(), i, error); }), &g_free);
            if (!range) throw Refused("selection failed");
            selections.push_back({range->start_offset, range->end_offset});
        }
        textValue["selections"] = selections;
        // Each character's box, and the box past the last one, which browsers answer each their own way.
        JSON boxes = JSON::array();
        for (int offset = 0; offset <= characters; ++offset) {
            voice::Error error;
            auto box = atspi_text_get_character_extents(text.get(), offset, ATSPI_COORD_TYPE_WINDOW, &error.value);
            boxes.push_back(optionalRect(box, error));
        }
        textValue["boxes"] = boxes;
        result["text"] = textValue;
    }
    if (auto links = voice::own(atspi_accessible_get_hypertext_iface(node.get()))) {
        JSON values = JSON::array();
        const auto count = must("link count", [&](GError** error) { return atspi_hypertext_get_n_links(links.get(), error); });
        for (int i = 0; i < count; ++i) {
            auto link = voice::own(must("link", [&](GError** error) { return atspi_hypertext_get_link(links.get(), i, error); }));
            if (!link) throw Refused("link failed");
            const auto start = must("link start", [&](GError** error) { return atspi_hyperlink_get_start_index(link.get(), error); });
            const auto end = must("link end", [&](GError** error) { return atspi_hyperlink_get_end_index(link.get(), error); });
            voice::Error error;
            auto object = voice::own(atspi_hyperlink_get_object(link.get(), 0, &error.value));
            values.push_back({{"start", start}, {"end", end}, {"object", !error.value && object ? JSON(idOf(object)) : JSON(nullptr)}});
        }
        result["links"] = values;
    }
    return result;
}

int usage() {
    std::cerr << "usage: voice-record-tree --bus <name> --path <object> --url <address>\n";
    return 2;
}
}

int main(int argc, char** argv) try {
    std::map<std::string, std::string> options;
    for (int i = 1; i < argc; i += 2) {
        const std::string flag = argv[i];
        if ((flag != "--bus" && flag != "--path" && flag != "--url") || i + 1 >= argc || !*argv[i + 1] || options.count(flag)) return usage();
        options[flag] = argv[i + 1];
    }
    if (options.size() != 3) return usage();
    // As the helpers do: the bridge switch may be set already, and a failure to set it is not the read's.
    if (!voice::enableAccessibilityBridge()) std::cerr << "accessibility bridge activation unavailable\n";
    if (atspi_init() != 0) { std::cerr << "AT-SPI unavailable\n"; return 1; }
    atspi_set_timeout(2000, 10000);
    const auto window = voice::capturedWindow(JSON{{"bus", options["--bus"]}, {"path", options["--path"]}});
    if (!window) throw Refused("the captured window is gone");
    const auto app = voice::own(must("parent", [&](GError** error) { return atspi_accessible_get_parent(window.get(), error); }));
    if (!app || roleOf(app) != ATSPI_ROLE_APPLICATION) throw Refused("the window's app is gone");
    checkWindow(window, options["--url"]);
    // The desktop holds only the window's app; the app only that window.
    auto desktop = voice::own(atspi_get_desktop(0));
    idOf(desktop);
    idOf(app);
    idOf(window);
    JSON nodes = JSON::array();
    nodes.push_back(JSON{{"role", ATSPI_ROLE_DESKTOP_FRAME}, {"name", "main"}, {"states", JSON::array()}, {"attributes", JSON::object()},
        {"children", {1}}, {"collection", false}});
    JSON appNode = record(app, false);
    appNode["children"] = {2};
    nodes.push_back(appNode);
    for (size_t next = 2; next < order.size(); ++next) nodes.push_back(record(order[next]));
    // The page may have changed since the check: what is written must still be the test page, or a
    // blank one with no children and no name.
    for (const auto& node : nodes) {
        if (!isPage(node["role"].get<AtspiRole>())) continue;
        const auto document = node.value("document", JSON());
        if (blank(document) && node["children"].empty() && node["name"].get<std::string>().empty()) continue;
        if (address(document) != options["--url"]) throw Refused("the window shows another page");
    }
    // Each element's parent, as the walk from it to the desktop goes.
    for (size_t id = 0; id < order.size(); ++id)
        for (const auto& child : nodes[id]["children"]) if (!nodes[child.get<int>()].contains("parent")) nodes[child.get<int>()]["parent"] = id;
    for (auto& node : nodes) if (!node.contains("parent")) node["parent"] = nullptr;
    std::cout << JSON{{"nodes", nodes}}.dump() << "\n";
    return 0;
} catch (const Refused& refused) {
    std::cerr << "refused: " << refused.what() << "\n";
    return 3;
} catch (const std::exception& error) {
    std::cerr << "recording failed: " << error.what() << "\n";
    return 1;
}
