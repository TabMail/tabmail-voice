// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

// The replay provider (`recorded-provider.cpp`) over a small recording: it answers as the recording
// says, and a call the recording cannot answer ends the program. A helper turns a thrown error into
// an ordinary refused read, so an error there would let a replay pass a read the recording never
// held, or count it as a read recorded as failing. Each such call runs in a child process that
// catches everything: only an abort ends it with SIGABRT.
#include "../src/accessibility.h"
#include <csignal>
#include <cstdlib>
#include <functional>
#include <iostream>
#include <nlohmann/json.hpp>
#include <string>
#include <sys/wait.h>
#include <vector>
#include <unistd.h>

namespace {
using JSON = nlohmann::json;
int failures = 0;
void expect(bool passed, const std::string& what) {
    if (passed) return;
    std::cerr << "FAIL " << what << "\n";
    ++failures;
}
bool aborts(const std::function<void()>& call) {
    std::cout.flush();
    std::cerr.flush();
    const pid_t child = fork();
    if (child == 0) {
        try { call(); } catch (...) {}
        _exit(0);
    }
    int status = 0;
    if (waitpid(child, &status, 0) != child) return false;
    return WIFSIGNALED(status) && WTERMSIG(status) == SIGABRT;
}
voice::Node child(const voice::Node& node, int index) {
    voice::Error error;
    auto result = voice::own(atspi_accessible_get_child_at_index(node.get(), index, &error.value));
    error.check();
    return result;
}
GVariant* call(const char* method, GVariant* args, GError** error = nullptr) {
    return g_dbus_connection_call_sync(nullptr, "org.gnome.Shell", "/org/gnome/Shell/Extensions/VoiceCaret", "ai.tabmail.Voice.Caret",
        method, args, nullptr, G_DBUS_CALL_FLAGS_NONE, -1, nullptr, error);
}
std::string shell(const char* method, GVariant* args) {
    auto reply = call(method, args);
    if (!reply) return "(no reply)";
    const gchar* value = nullptr;
    g_variant_get(reply, "(&s)", &value);
    std::string result = value;
    g_variant_unref(reply);
    return result;
}
// The recording written to a scratch file for `atspi_init` to read.
bool load(const JSON& recording) {
    char path[] = "/tmp/voice-recorded-provider-XXXXXX";
    const int file = mkstemp(path);
    if (file < 0) { std::cerr << "no scratch file\n"; return false; }
    const auto text = recording.dump();
    const bool written = write(file, text.data(), text.size()) == static_cast<ssize_t>(text.size());
    close(file);
    g_setenv("VOICE_RECORDED_TREE", path, TRUE);
    const bool initialized = written && atspi_init() == 0;
    unlink(path);
    if (!initialized) std::cerr << "replay provider did not start\n";
    return initialized;
}
// The elements of `roles` the screen read's census finds under `root`, at most `count` (0: all).
std::vector<AtspiAccessible*> census(const voice::Node& root, std::vector<AtspiRole> roles, gint count) {
    auto collection = voice::own(atspi_accessible_get_collection_iface(root.get()));
    auto wanted = g_array_new(FALSE, FALSE, sizeof(AtspiRole));
    g_array_append_vals(wanted, roles.data(), roles.size());
    auto rule = voice::own(atspi_match_rule_new(nullptr, ATSPI_Collection_MATCH_ALL, nullptr, ATSPI_Collection_MATCH_ALL, wanted,
        ATSPI_Collection_MATCH_ANY, nullptr, ATSPI_Collection_MATCH_ALL, FALSE));
    g_array_unref(wanted);
    auto matches = atspi_collection_get_matches(collection.get(), rule.get(), ATSPI_Collection_SORT_ORDER_CANONICAL, count, TRUE, nullptr);
    std::vector<AtspiAccessible*> found;
    for (guint i = 0; i < matches->len; ++i) {
        auto each = g_array_index(matches, AtspiAccessible*, i);
        found.push_back(each);
        g_object_unref(each);
    }
    g_array_unref(matches);
    return found;
}
}

int main() {
    // The desktop, the app, its window (2), a page (3) holding a text field (4) and a section (6); the
    // field's characters 3 to 5 are a link, its child (5), and its character 0 a link whose element
    // was recorded as failed.
    const JSON recording = {{"app", {{"id", "firefox_firefox"}, {"name", "Firefox"}}}, {"scale", 2}, {"nodes", JSON::array({
        {{"role", ATSPI_ROLE_DESKTOP_FRAME}, {"name", "main"}, {"states", JSON::array()}, {"attributes", JSON::object()}, {"children", {1}},
            {"collection", false}, {"parent", nullptr}},
        {{"role", ATSPI_ROLE_APPLICATION}, {"name", "Firefox"}, {"states", JSON::array()}, {"attributes", nullptr}, {"children", {2}},
            {"collection", false}, {"parent", 0}},
        {{"role", ATSPI_ROLE_FRAME}, {"name", "Page"}, {"states", {ATSPI_STATE_SHOWING}}, {"attributes", JSON::object()}, {"children", {3}},
            {"collection", true}, {"frame", {0, 0, 800, 600}}, {"parent", 1}},
        {{"role", ATSPI_ROLE_DOCUMENT_WEB}, {"name", "Page"}, {"states", {ATSPI_STATE_SHOWING}}, {"attributes", JSON::object()}, {"children", {4, 6}},
            {"collection", true}, {"document", {{"DocURL", "http://127.0.0.1:8123/compose.html?size=short"}}}, {"parent", 2}},
        {{"role", ATSPI_ROLE_ENTRY}, {"name", ""}, {"states", {ATSPI_STATE_FOCUSED, ATSPI_STATE_SHOWING}}, {"attributes", JSON::object()},
            {"children", {5}}, {"collection", false}, {"frame", nullptr},
            {"text", {{"text", "Aé go"}, {"caret", 2}, {"selections", {{4, 1}}}, {"boxes", {{10, 20, 8, 18}, nullptr, {26, 20, 8, 18}, {34, 20, 8, 18}, {42, 20, 8, 18}, nullptr}}}},
            {"links", {{{"start", 3}, {"end", 5}, {"object", 5}}, {{"start", 0}, {"end", 1}, {"object", nullptr}}}}, {"parent", 3}},
        {{"role", ATSPI_ROLE_LINK}, {"name", "go"}, {"states", {ATSPI_STATE_SHOWING}}, {"attributes", JSON::object()}, {"children", JSON::array()},
            {"collection", false}, {"parent", 4}},
        {{"role", ATSPI_ROLE_SECTION}, {"name", ""}, {"states", {ATSPI_STATE_SHOWING}}, {"attributes", JSON::object()}, {"children", JSON::array()},
            {"collection", false}, {"parent", 3}},
    })}};
    if (!load(recording)) return 1;

    const auto desktop = voice::own(atspi_get_desktop(0));
    const auto window = child(child(desktop, 0), 0);
    const auto field = child(child(window, 0), 0);
    auto fieldText = voice::own(atspi_accessible_get_text_iface(field.get()));
    expect(static_cast<bool>(fieldText), "the field has text");
    if (!fieldText) return 1;

    // Answers as recorded: characters, not bytes; the selection's ends in the order recorded.
    expect(atspi_text_get_character_count(fieldText.get(), nullptr) == 5, "five characters in \"Aé go\"");
    std::unique_ptr<gchar, decltype(&g_free)> middle(atspi_text_get_text(fieldText.get(), 1, 3, nullptr), &g_free);
    expect(middle && std::string(middle.get()) == "é ", "characters 1 to 3");
    expect(atspi_text_get_caret_offset(fieldText.get(), nullptr) == 2, "the caret");
    std::unique_ptr<AtspiRange, decltype(&g_free)> selection(atspi_text_get_selection(fieldText.get(), 0, nullptr), &g_free);
    expect(selection && selection->start_offset == 4 && selection->end_offset == 1, "the selection as recorded");
    // An answer recorded as failed is a failed call, never a made-up one or an end of the program.
    voice::Error boxError;
    auto box = atspi_text_get_character_extents(fieldText.get(), 1, ATSPI_COORD_TYPE_WINDOW, &boxError.value);
    expect(!box && boxError.value, "a box recorded as failed");
    g_free(box);
    voice::Error attributesError;
    auto attributes = atspi_accessible_get_attributes(child(desktop, 0).get(), &attributesError.value);
    expect(!attributes && attributesError.value, "attributes recorded as failed");
    if (attributes) g_hash_table_unref(attributes);
    // The window was in front: active, whatever the browser marked.
    auto states = voice::own(atspi_accessible_get_state_set(window.get()));
    expect(states && atspi_state_set_contains(states.get(), ATSPI_STATE_ACTIVE) && atspi_state_set_contains(states.get(), ATSPI_STATE_SHOWING), "the window active and showing");
    // The Shell places a caret box as the GNOME extension does, at the page's scale; an empty or bad box is none.
    expect(shell("FromWindow", g_variant_new("(dddd)", 1.0, 2.0, 0.0, 4.0)) == R"({"height":8.0,"source":"accessibility","width":2.0,"x":2.0,"y":4.0})", "a caret box placed");
    expect(shell("FromWindow", g_variant_new("(dddd)", 1.0, 2.0, 3.0, 0.0)) == "null", "a box with no height placed nowhere");
    // The rest of the Shell: the app as recorded, no key held, and no window named in front.
    if (auto app = call("App", g_variant_new("(t)", static_cast<guint64>(1)))) {
        const gchar *id = nullptr, *name = nullptr;
        g_variant_get(app, "(&s&s)", &id, &name);
        expect(std::string(id) == "firefox_firefox" && std::string(name) == "Firefox", "the app as recorded");
        g_variant_unref(app);
    } else expect(false, "the app as recorded");
    if (auto holding = call("Holding", nullptr)) {
        gboolean held = TRUE;
        g_variant_get(holding, "(b)", &held);
        expect(!held, "no key held");
        g_variant_unref(holding);
    } else expect(false, "no key held");
    voice::Error focusError;
    auto focus = call("Focus", nullptr, &focusError.value);
    expect(!focus && focusError.value && g_error_matches(focusError.value, G_DBUS_ERROR, G_DBUS_ERROR_SERVICE_UNKNOWN), "no window named in front");
    if (focus) g_variant_unref(focus);
    // The recorded app's process is no real one's; the desktop's is none.
    expect(atspi_accessible_get_process_id(window.get(), nullptr) == 4194305 && atspi_accessible_get_process_id(desktop.get(), nullptr) == 0, "the app's process");

    // The text asked past its end, or backwards, as a provider answers it.
    const auto textOf = [&](gint from, gint to) {
        std::unique_ptr<gchar, decltype(&g_free)> value(atspi_text_get_text(fieldText.get(), from, to, nullptr), &g_free);
        return value ? std::string(value.get()) : std::string("(none)");
    };
    expect(textOf(4, 6) == "o" && textOf(5, 6).empty() && textOf(0, -1) == "Aé go" && textOf(3, 2).empty(), "the text past its end or backwards");
    // The link: its characters, from its start up to (not at) its end, and the element it is.
    const auto page = child(window, 0);
    const auto link = child(field, 0);
    const auto section = child(page, 1);
    auto hypertext = voice::own(atspi_accessible_get_hypertext_iface(field.get()));
    expect(atspi_hypertext_get_link_index(hypertext.get(), 3, nullptr) == 0 && atspi_hypertext_get_link_index(hypertext.get(), 4, nullptr) == 0,
        "a link's characters are its");
    expect(atspi_hypertext_get_link_index(hypertext.get(), 2, nullptr) == -1 && atspi_hypertext_get_link_index(hypertext.get(), 5, nullptr) == -1,
        "the characters around a link are not");
    auto first = voice::own(atspi_hypertext_get_link(hypertext.get(), 0, nullptr));
    expect(first && atspi_hyperlink_get_start_index(first.get(), nullptr) == 3, "the link's start");
    auto object = first ? voice::own(atspi_hyperlink_get_object(first.get(), 0, nullptr)) : voice::Node{};
    expect(object && object.get() == link.get(), "the link's element");
    // The census: the roles asked for under the root (never the root), depth first, as many as asked.
    expect(census(window, {ATSPI_ROLE_DOCUMENT_WEB, ATSPI_ROLE_LINK, ATSPI_ROLE_SECTION}, 0) == std::vector<AtspiAccessible*>{page.get(), link.get(), section.get()},
        "the census, depth first");
    expect(census(window, {ATSPI_ROLE_DOCUMENT_WEB, ATSPI_ROLE_LINK, ATSPI_ROLE_SECTION}, 2) == std::vector<AtspiAccessible*>{page.get(), link.get()},
        "the census, as many as asked");
    expect(census(window, {ATSPI_ROLE_FRAME, ATSPI_ROLE_ENTRY}, 0) == std::vector<AtspiAccessible*>{field.get()}, "the census, of the roles asked for under the root");

    // The rest of what the helpers read, as recorded: a character's box and an element's frame in
    // window coordinates (a frame recorded as failed fails), the parent (the desktop has none), the
    // name, the children, the selections and links counted, and a page's address.
    std::unique_ptr<AtspiRect, decltype(&g_free)> firstBox(atspi_text_get_character_extents(fieldText.get(), 0, ATSPI_COORD_TYPE_WINDOW, nullptr), &g_free);
    expect(firstBox && firstBox->x == 10 && firstBox->y == 20 && firstBox->width == 8 && firstBox->height == 18, "a character's box as recorded");
    auto windowComponent = voice::own(atspi_accessible_get_component_iface(window.get()));
    std::unique_ptr<AtspiRect, decltype(&g_free)> windowFrame(
        windowComponent ? atspi_component_get_extents(windowComponent.get(), ATSPI_COORD_TYPE_WINDOW, nullptr) : nullptr, &g_free);
    expect(windowFrame && windowFrame->x == 0 && windowFrame->y == 0 && windowFrame->width == 800 && windowFrame->height == 600, "the window's frame as recorded");
    auto fieldComponent = voice::own(atspi_accessible_get_component_iface(field.get()));
    voice::Error frameError;
    auto fieldFrame = fieldComponent ? atspi_component_get_extents(fieldComponent.get(), ATSPI_COORD_TYPE_WINDOW, &frameError.value) : nullptr;
    expect(fieldComponent && !fieldFrame && frameError.value, "a frame recorded as failed");
    g_free(fieldFrame);
    auto fieldParent = voice::own(atspi_accessible_get_parent(field.get(), nullptr));
    expect(fieldParent && fieldParent.get() == page.get(), "the field's parent is the page");
    expect(!atspi_accessible_get_parent(desktop.get(), nullptr), "the desktop has no parent");
    std::unique_ptr<gchar, decltype(&g_free)> linkName(atspi_accessible_get_name(link.get(), nullptr), &g_free);
    expect(linkName && std::string(linkName.get()) == "go", "the link's name");
    expect(atspi_accessible_get_child_count(page.get(), nullptr) == 2, "the page's children");
    expect(atspi_text_get_n_selections(fieldText.get(), nullptr) == 1, "one selection");
    expect(atspi_hypertext_get_n_links(hypertext.get(), nullptr) == 2, "two links");
    auto pageDocument = voice::own(atspi_accessible_get_document_iface(page.get()));
    auto pageAttributes = pageDocument ? atspi_document_get_document_attributes(pageDocument.get(), nullptr) : nullptr;
    const auto* address = pageAttributes ? static_cast<const gchar*>(g_hash_table_lookup(pageAttributes, "DocURL")) : nullptr;
    expect(address && std::string(address) == "http://127.0.0.1:8123/compose.html?size=short", "the page's address");
    if (pageAttributes) g_hash_table_unref(pageAttributes);
    // An interface the recording does not hold for an element is not offered.
    expect(!voice::own(atspi_accessible_get_text_iface(section.get())) && !voice::own(atspi_accessible_get_hypertext_iface(section.get()))
        && !voice::own(atspi_accessible_get_component_iface(section.get())) && !voice::own(atspi_accessible_get_document_iface(section.get())),
        "no interface the recording does not hold");
    // A link's element recorded as failed fails.
    auto second = voice::own(atspi_hypertext_get_link(hypertext.get(), 1, nullptr));
    voice::Error objectError;
    auto missing = second ? atspi_hyperlink_get_object(second.get(), 0, &objectError.value) : nullptr;
    expect(second && !missing && objectError.value, "a link's element recorded as failed");
    if (missing) g_object_unref(missing);

    // A call the recording cannot answer ends the program.
    expect(aborts([&] { atspi_text_get_bounded_ranges(fieldText.get(), 0, 0, 10, 10, ATSPI_COORD_TYPE_WINDOW, ATSPI_TEXT_CLIP_NONE, ATSPI_TEXT_CLIP_NONE, nullptr); }),
        "the text within a rectangle ends the program");
    expect(aborts([&] { atspi_text_get_offset_at_point(fieldText.get(), 1, 1, ATSPI_COORD_TYPE_WINDOW, nullptr); }), "the offset at a point ends the program");
    expect(aborts([&] { g_free(atspi_text_get_string_at_offset(fieldText.get(), 0, ATSPI_TEXT_GRANULARITY_LINE, nullptr)); }), "a line at an offset ends the program");
    expect(aborts([&] { g_free(atspi_text_get_character_extents(fieldText.get(), 0, ATSPI_COORD_TYPE_SCREEN, nullptr)); }), "a box on the screen ends the program");
    expect(aborts([&] {
        auto component = voice::own(atspi_accessible_get_component_iface(window.get()));
        g_free(atspi_component_get_extents(component.get(), ATSPI_COORD_TYPE_SCREEN, nullptr));
    }), "a frame on the screen ends the program");
    expect(aborts([&] { atspi_text_get_character_count(reinterpret_cast<AtspiText*>(window.get()), nullptr); }), "the text of an element with none ends the program");
    expect(aborts([&] {
        auto collection = voice::own(atspi_accessible_get_collection_iface(window.get()));
        auto rule = atspi_match_rule_new(nullptr, ATSPI_Collection_MATCH_NONE, nullptr, ATSPI_Collection_MATCH_NONE, nullptr, ATSPI_Collection_MATCH_NONE,
            nullptr, ATSPI_Collection_MATCH_NONE, FALSE);
        atspi_collection_get_matches(collection.get(), rule, ATSPI_Collection_SORT_ORDER_CANONICAL, 0, TRUE, nullptr);
    }), "a census other than the screen read's ends the program");
    expect(aborts([&] { atspi_accessible_get_role(static_cast<AtspiAccessible*>(g_object_new(ATSPI_TYPE_ACCESSIBLE, nullptr)), nullptr); }),
        "an element the recording does not hold ends the program");
    expect(aborts([&] { atspi_hyperlink_get_start_index(static_cast<AtspiHyperlink*>(g_object_new(ATSPI_TYPE_HYPERLINK, nullptr)), nullptr); }),
        "a link it did not give ends the program");
    expect(aborts([&] {
        auto unscaled = recording;
        unscaled.erase("scale");
        if (load(unscaled)) shell("FromWindow", g_variant_new("(dddd)", 1.0, 2.0, 0.0, 4.0));
    }), "a caret placed with no scale recorded ends the program");
    // And the control: a call it can answer, in the same child, ends normally.
    expect(!aborts([&] { atspi_text_get_caret_offset(fieldText.get(), nullptr); }), "an answered call does not end the program");

    if (failures) return 1;
    std::cout << "recorded provider: all checks passed\n";
    return 0;
}
