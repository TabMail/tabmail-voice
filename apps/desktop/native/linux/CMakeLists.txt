# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at https://mozilla.org/MPL/2.0/.
cmake_minimum_required(VERSION 3.24)
project(TabMailVoiceLinux LANGUAGES CXX)
set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
find_package(PkgConfig REQUIRED)
pkg_check_modules(ATSPI REQUIRED IMPORTED_TARGET atspi-2>=2.56 gobject-2.0 gio-unix-2.0)
pkg_check_modules(PULSE REQUIRED IMPORTED_TARGET libpulse-mainloop-glib)
pkg_check_modules(IBUS REQUIRED IMPORTED_TARGET ibus-1.0)
find_package(nlohmann_json 3.11 REQUIRED)
find_package(Threads REQUIRED)
find_package(ICU REQUIRED COMPONENTS uc i18n)
add_executable(voice-hotkey src/hotkey.cpp)
target_link_libraries(voice-hotkey PRIVATE PkgConfig::ATSPI nlohmann_json::nlohmann_json Threads::Threads voice-core)
target_compile_options(voice-hotkey PRIVATE -Wall -Wextra -Werror)
add_executable(voice-linux src/system.cpp)
target_link_libraries(voice-linux PRIVATE PkgConfig::ATSPI PkgConfig::IBUS nlohmann_json::nlohmann_json Threads::Threads ICU::uc ICU::i18n voice-core)
target_compile_options(voice-linux PRIVATE -Wall -Wextra -Werror)
# The microphone in a process of its own (ADR-DESK-032).
add_executable(voice-microphone src/microphone.cpp)
target_link_libraries(voice-microphone PRIVATE PkgConfig::PULSE nlohmann_json::nlohmann_json Threads::Threads voice-core)
target_compile_options(voice-microphone PRIVATE -Wall -Wextra -Werror)
add_executable(voice-screen-reader src/screen_reader.cpp)
target_link_libraries(voice-screen-reader PRIVATE PkgConfig::ATSPI nlohmann_json::nlohmann_json Threads::Threads ICU::uc ICU::i18n voice-core)
target_compile_options(voice-screen-reader PRIVATE -Wall -Wextra -Werror)
add_executable(voice-field-reader src/field_reader.cpp)
target_link_libraries(voice-field-reader PRIVATE PkgConfig::ATSPI nlohmann_json::nlohmann_json Threads::Threads ICU::uc ICU::i18n voice-core)
target_compile_options(voice-field-reader PRIVATE -Wall -Wextra -Werror)
pkg_check_modules(SPARQL REQUIRED IMPORTED_TARGET tinysparql-3.0)
add_executable(voice-files src/files.cpp)
target_link_libraries(voice-files PRIVATE PkgConfig::SPARQL nlohmann_json::nlohmann_json)
target_compile_options(voice-files PRIVATE -Wall -Wextra -Werror)
pkg_check_modules(EBOOK REQUIRED IMPORTED_TARGET libebook-1.2 libecal-2.0)
add_executable(voice-productivity src/productivity.cpp)
target_link_libraries(voice-productivity PRIVATE PkgConfig::EBOOK nlohmann_json::nlohmann_json)
target_compile_options(voice-productivity PRIVATE -Wall -Wextra -Werror)
include(CTest)
include(../shared/rust/VoiceCore.cmake)
if(BUILD_TESTING)
  add_executable(voice-productivity-process-tests ../shared/productivity/process-test.cpp)
  target_link_libraries(voice-productivity-process-tests PRIVATE nlohmann_json::nlohmann_json)
  add_test(NAME voice-productivity-process COMMAND voice-productivity-process-tests)
endif()

if(BUILD_TESTING)
  add_executable(voice-gesture-tests ../windows/tests/gesture.cpp)
  target_include_directories(voice-gesture-tests PRIVATE ../shared/hotkey ../windows/src)
  target_compile_options(voice-gesture-tests PRIVATE -Wall -Wextra -Werror)
  target_link_libraries(voice-gesture-tests PRIVATE nlohmann_json::nlohmann_json voice-core)
  add_test(NAME voice-gesture COMMAND voice-gesture-tests "${CMAKE_CURRENT_SOURCE_DIR}/../shared/hotkey/gesture-cases.json")
  add_executable(voice-gnome-key-capture-tests tests/gnome-key-capture.cpp)
  target_compile_options(voice-gnome-key-capture-tests PRIVATE -Wall -Wextra -Werror)
  target_link_libraries(voice-gnome-key-capture-tests PRIVATE nlohmann_json::nlohmann_json voice-core)
  add_test(NAME voice-gnome-key-capture COMMAND voice-gnome-key-capture-tests "${CMAKE_CURRENT_SOURCE_DIR}/../shared/hotkey/capture-cases.json")
  add_executable(voice-microphone-sessions-tests ../shared/microphone/session-test.cpp)
  target_link_libraries(voice-microphone-sessions-tests PRIVATE nlohmann_json::nlohmann_json voice-core)
  target_compile_options(voice-microphone-sessions-tests PRIVATE -Wall -Wextra -Werror)
  add_test(NAME voice-microphone-sessions COMMAND voice-microphone-sessions-tests "${CMAKE_CURRENT_SOURCE_DIR}/../shared/microphone/session-cases.json")
  add_executable(voice-last-read-window-tests ../shared/context/last-read-window-test.cpp)
  target_link_libraries(voice-last-read-window-tests PRIVATE nlohmann_json::nlohmann_json voice-core)
  target_compile_options(voice-last-read-window-tests PRIVATE -Wall -Wextra -Werror)
  add_test(NAME voice-last-read-window COMMAND voice-last-read-window-tests)
  add_executable(voice-redactor-tests tests/redactor.cpp)
  target_link_libraries(voice-redactor-tests PRIVATE nlohmann_json::nlohmann_json ICU::uc ICU::i18n voice-core)
  target_compile_options(voice-redactor-tests PRIVATE -Wall -Wextra -Werror)
  add_test(NAME voice-redactor COMMAND voice-redactor-tests "${CMAKE_CURRENT_SOURCE_DIR}/../shared/privacy/redaction-cases.json")
  find_program(DBUS_RUN_SESSION dbus-run-session REQUIRED)
  find_program(PYTHON_EXECUTABLE python3 REQUIRED)
  add_library(voice-productivity-fault SHARED tests/productivity-fault.cpp)
  target_link_libraries(voice-productivity-fault PRIVATE PkgConfig::EBOOK ${CMAKE_DL_LIBS})
  target_compile_options(voice-productivity-fault PRIVATE -Wall -Wextra -Werror)
  add_test(NAME voice-productivity COMMAND ${PYTHON_EXECUTABLE} "${CMAKE_CURRENT_SOURCE_DIR}/tests/productivity.py" $<TARGET_FILE:voice-productivity> $<TARGET_FILE:voice-productivity-fault>)
  set_tests_properties(voice-productivity PROPERTIES TIMEOUT 180)
  add_executable(voice-accessibility-bridge-tests tests/accessibility-bridge.cpp)
  target_link_libraries(voice-accessibility-bridge-tests PRIVATE PkgConfig::ATSPI Threads::Threads)
  target_compile_options(voice-accessibility-bridge-tests PRIVATE -Wall -Wextra -Werror)
  add_test(NAME voice-accessibility-bridge COMMAND ${PYTHON_EXECUTABLE} "${CMAKE_CURRENT_SOURCE_DIR}/tests/private-session.py" ${DBUS_RUN_SESSION} -- $<TARGET_FILE:voice-accessibility-bridge-tests>)
  set_tests_properties(voice-accessibility-bridge PROPERTIES TIMEOUT 10)
  add_executable(voice-input-session-tests tests/input-session.cpp)
  target_link_libraries(voice-input-session-tests PRIVATE PkgConfig::ATSPI nlohmann_json::nlohmann_json Threads::Threads voice-core)
  target_compile_options(voice-input-session-tests PRIVATE -Wall -Wextra -Werror)
  add_test(NAME voice-input-session COMMAND ${PYTHON_EXECUTABLE} "${CMAKE_CURRENT_SOURCE_DIR}/tests/private-session.py" ${DBUS_RUN_SESSION} -- $<TARGET_FILE:voice-input-session-tests>)
  set_tests_properties(voice-input-session PROPERTIES TIMEOUT 24)
  add_executable(voice-shortcut-tests tests/portal-hotkey.cpp)
  target_link_libraries(voice-shortcut-tests PRIVATE PkgConfig::ATSPI nlohmann_json::nlohmann_json Threads::Threads voice-core)
  target_compile_options(voice-shortcut-tests PRIVATE -Wall -Wextra -Werror)
  add_test(NAME voice-shortcut COMMAND ${PYTHON_EXECUTABLE} "${CMAKE_CURRENT_SOURCE_DIR}/tests/private-session.py" ${DBUS_RUN_SESSION} -- ${PYTHON_EXECUTABLE} "${CMAKE_CURRENT_SOURCE_DIR}/tests/shortcut-output.py" $<TARGET_FILE:voice-shortcut-tests>)
  set_tests_properties(voice-shortcut PROPERTIES TIMEOUT 12)
  add_executable(voice-gnome-controls-tests tests/gnome-controls.cpp)
  target_link_libraries(voice-gnome-controls-tests PRIVATE PkgConfig::ATSPI nlohmann_json::nlohmann_json Threads::Threads voice-core)
  target_compile_options(voice-gnome-controls-tests PRIVATE -Wall -Wextra -Werror)
  add_test(NAME voice-gnome-controls COMMAND ${PYTHON_EXECUTABLE} "${CMAKE_CURRENT_SOURCE_DIR}/tests/private-session.py" ${DBUS_RUN_SESSION} -- ${PYTHON_EXECUTABLE} "${CMAKE_CURRENT_SOURCE_DIR}/tests/gnome-controls-output.py" $<TARGET_FILE:voice-gnome-controls-tests>)
  set_tests_properties(voice-gnome-controls PROPERTIES TIMEOUT 8)
  add_executable(voice-gnome-caret-tests tests/gnome-caret.cpp)
  target_link_libraries(voice-gnome-caret-tests PRIVATE PkgConfig::ATSPI nlohmann_json::nlohmann_json Threads::Threads)
  target_compile_options(voice-gnome-caret-tests PRIVATE -Wall -Wextra -Werror)
  add_test(NAME voice-gnome-caret COMMAND ${PYTHON_EXECUTABLE} "${CMAKE_CURRENT_SOURCE_DIR}/tests/private-session.py" ${DBUS_RUN_SESSION} -- $<TARGET_FILE:voice-gnome-caret-tests>)
  set_tests_properties(voice-gnome-caret PROPERTIES TIMEOUT 8)
  add_executable(voice-keyboard-language-tests tests/keyboard-language.cpp)
  target_link_libraries(voice-keyboard-language-tests PRIVATE PkgConfig::ATSPI PkgConfig::IBUS nlohmann_json::nlohmann_json Threads::Threads)
  target_compile_options(voice-keyboard-language-tests PRIVATE -Wall -Wextra -Werror)
  add_test(NAME voice-keyboard-language COMMAND ${PYTHON_EXECUTABLE} "${CMAKE_CURRENT_SOURCE_DIR}/tests/private-session.py" ${DBUS_RUN_SESSION} -- $<TARGET_FILE:voice-keyboard-language-tests>)
  set_tests_properties(voice-keyboard-language PROPERTIES TIMEOUT 8)
  add_executable(voice-ipc-bounds-fixture tests/ipc-bounds.cpp)
  target_link_libraries(voice-ipc-bounds-fixture PRIVATE PkgConfig::ATSPI nlohmann_json::nlohmann_json Threads::Threads)
  target_compile_options(voice-ipc-bounds-fixture PRIVATE -Wall -Wextra -Werror)
  add_test(NAME voice-ipc-bounds COMMAND ${PYTHON_EXECUTABLE} "${CMAKE_CURRENT_SOURCE_DIR}/tests/ipc-bounds.py" $<TARGET_FILE:voice-ipc-bounds-fixture>)
  set_tests_properties(voice-ipc-bounds PROPERTIES TIMEOUT 15)
  add_test(NAME voice-files COMMAND ${PYTHON_EXECUTABLE} "${CMAKE_CURRENT_SOURCE_DIR}/tests/private-session.py" ${DBUS_RUN_SESSION} -- ${PYTHON_EXECUTABLE} "${CMAKE_CURRENT_SOURCE_DIR}/tests/files.py" $<TARGET_FILE:voice-files>)
  set_tests_properties(voice-files PROPERTIES TIMEOUT 20)
  add_test(NAME voice-portal-owner COMMAND ${PYTHON_EXECUTABLE} "${CMAKE_CURRENT_SOURCE_DIR}/tests/private-session.py" ${DBUS_RUN_SESSION} -- ${PYTHON_EXECUTABLE} "${CMAKE_CURRENT_SOURCE_DIR}/tests/portal-owner.py" $<TARGET_FILE:voice-hotkey> $<TARGET_FILE:voice-linux>)
  set_tests_properties(voice-portal-owner PROPERTIES RUN_SERIAL TRUE TIMEOUT 20)
  add_test(NAME voice-gnome-protocol COMMAND ${PYTHON_EXECUTABLE} "${CMAKE_CURRENT_SOURCE_DIR}/tests/private-session.py" ${DBUS_RUN_SESSION} -- ${PYTHON_EXECUTABLE} "${CMAKE_CURRENT_SOURCE_DIR}/tests/gnome-protocol.py" $<TARGET_FILE:voice-hotkey> $<TARGET_FILE:voice-linux>)
  set_tests_properties(voice-gnome-protocol PROPERTIES TIMEOUT 15)
  find_program(NODE_EXECUTABLE node REQUIRED)
  add_test(NAME voice-gnome-extension COMMAND ${NODE_EXECUTABLE} --experimental-vm-modules --test "${CMAKE_CURRENT_SOURCE_DIR}/gnome/extension.test.mjs")
  set_tests_properties(voice-gnome-extension PROPERTIES TIMEOUT 8)
  add_test(NAME voice-hotkey-protocol COMMAND ${PYTHON_EXECUTABLE} "${CMAKE_CURRENT_SOURCE_DIR}/tests/private-session.py" ${DBUS_RUN_SESSION} -- ${NODE_EXECUTABLE} "${CMAKE_CURRENT_SOURCE_DIR}/tests/hotkey-protocol.mjs" $<TARGET_FILE:voice-hotkey>)
  set_tests_properties(voice-hotkey-protocol PROPERTIES RUN_SERIAL TRUE TIMEOUT 20)
  add_test(NAME voice-microphone COMMAND ${NODE_EXECUTABLE} "${CMAKE_CURRENT_SOURCE_DIR}/tests/microphone.mjs" $<TARGET_FILE:voice-microphone>)
  set_tests_properties(voice-microphone PROPERTIES RUN_SERIAL TRUE TIMEOUT 60)
  add_test(NAME voice-system-protocol COMMAND ${NODE_EXECUTABLE} "${CMAKE_CURRENT_SOURCE_DIR}/tests/system-protocol.mjs" $<TARGET_FILE:voice-linux>)
  set_tests_properties(voice-system-protocol PROPERTIES RUN_SERIAL TRUE TIMEOUT 20)
  add_executable(voice-context-tests ../windows/tests/screen-context.cpp)
  target_include_directories(voice-context-tests PRIVATE ../shared/context)
  target_link_libraries(voice-context-tests PRIVATE nlohmann_json::nlohmann_json voice-core)
  target_compile_options(voice-context-tests PRIVATE -Wall -Wextra -Werror)
  add_test(NAME voice-context COMMAND voice-context-tests "${CMAKE_CURRENT_SOURCE_DIR}/../shared/context/context-cases.json")
  add_executable(voice-policy-tests ../windows/tests/policy.cpp)
  target_link_libraries(voice-policy-tests PRIVATE nlohmann_json::nlohmann_json voice-core)
  target_compile_options(voice-policy-tests PRIVATE -Wall -Wextra -Werror)
  add_test(NAME voice-policy COMMAND voice-policy-tests "${CMAKE_CURRENT_SOURCE_DIR}/../shared/privacy/policy-cases.json")
  add_executable(voice-screen-reply-tests ../windows/tests/screen-reply.cpp)
  target_link_libraries(voice-screen-reply-tests PRIVATE nlohmann_json::nlohmann_json voice-core)
  target_compile_options(voice-screen-reply-tests PRIVATE -Wall -Wextra -Werror)
  add_test(NAME voice-screen-reply COMMAND voice-screen-reply-tests "${CMAKE_CURRENT_SOURCE_DIR}/../shared/context/screen-cases.json")
  add_executable(voice-core-cases-tests ../windows/tests/core-cases.cpp)
  target_link_libraries(voice-core-cases-tests PRIVATE nlohmann_json::nlohmann_json voice-core)
  target_compile_options(voice-core-cases-tests PRIVATE -Wall -Wextra -Werror)
  add_test(NAME voice-request COMMAND voice-core-cases-tests request "${CMAKE_CURRENT_SOURCE_DIR}/../shared/context/request-cases.json")
  add_test(NAME voice-walk COMMAND voice-core-cases-tests walk "${CMAKE_CURRENT_SOURCE_DIR}/../shared/context/walk-cases.json")
  add_test(NAME voice-surface COMMAND voice-core-cases-tests viewport "${CMAKE_CURRENT_SOURCE_DIR}/../shared/context/surface-cases.json")
  add_executable(voice-privacy-tests tests/privacy.cpp)
  target_link_libraries(voice-privacy-tests PRIVATE PkgConfig::ATSPI nlohmann_json::nlohmann_json voice-core)
  target_compile_options(voice-privacy-tests PRIVATE -Wall -Wextra -Werror)
  add_test(NAME voice-privacy COMMAND voice-privacy-tests "${CMAKE_CURRENT_SOURCE_DIR}/../shared/privacy/host-exclusion-cases.json" "${CMAKE_CURRENT_SOURCE_DIR}/../shared/privacy/address-cases.json")
  add_executable(voice-screen-tests tests/screen.cpp)
  target_link_libraries(voice-screen-tests PRIVATE PkgConfig::ATSPI nlohmann_json::nlohmann_json ICU::uc ICU::i18n voice-core)
  target_compile_options(voice-screen-tests PRIVATE -Wall -Wextra -Werror)
  add_test(NAME voice-screen COMMAND voice-screen-tests)
  add_executable(voice-live-source-tests tests/live-source.cpp)
  target_link_libraries(voice-live-source-tests PRIVATE PkgConfig::ATSPI nlohmann_json::nlohmann_json ICU::uc ICU::i18n voice-core)
  target_compile_options(voice-live-source-tests PRIVATE -Wall -Wextra -Werror)
  target_link_options(voice-live-source-tests PRIVATE
    -Wl,--wrap=atspi_accessible_get_name
    -Wl,--wrap=atspi_accessible_clear_cache -Wl,--wrap=atspi_accessible_get_text_iface
    -Wl,--wrap=atspi_text_get_character_count -Wl,--wrap=atspi_text_get_n_selections
    -Wl,--wrap=atspi_text_get_selection -Wl,--wrap=atspi_text_get_text
    -Wl,--wrap=atspi_accessible_get_state_set -Wl,--wrap=atspi_text_get_bounded_ranges
    -Wl,--wrap=atspi_text_get_caret_offset -Wl,--wrap=atspi_text_get_character_extents
    -Wl,--wrap=atspi_text_get_offset_at_point -Wl,--wrap=atspi_text_get_string_at_offset)
  add_test(NAME voice-live-source COMMAND voice-live-source-tests)
  add_executable(voice-hypertext-tests tests/hypertext.cpp)
  target_link_libraries(voice-hypertext-tests PRIVATE PkgConfig::ATSPI nlohmann_json::nlohmann_json voice-core)
  target_compile_options(voice-hypertext-tests PRIVATE -Wall -Wextra -Werror)
  add_test(NAME voice-hypertext COMMAND voice-hypertext-tests)
  add_executable(voice-rich-source-tests tests/rich-source.cpp)
  target_link_libraries(voice-rich-source-tests PRIVATE PkgConfig::ATSPI nlohmann_json::nlohmann_json ICU::uc ICU::i18n voice-core)
  target_compile_options(voice-rich-source-tests PRIVATE -Wall -Wextra -Werror)
  target_link_options(voice-rich-source-tests PRIVATE
    -Wl,--wrap=atspi_accessible_clear_cache -Wl,--wrap=atspi_accessible_get_text_iface
    -Wl,--wrap=atspi_text_get_character_count -Wl,--wrap=atspi_text_get_text
    -Wl,--wrap=atspi_text_get_caret_offset -Wl,--wrap=atspi_text_get_n_selections
    -Wl,--wrap=atspi_text_get_selection -Wl,--wrap=atspi_accessible_get_hypertext_iface
    -Wl,--wrap=atspi_hypertext_get_n_links -Wl,--wrap=atspi_hypertext_get_link
    -Wl,--wrap=atspi_hyperlink_get_start_index -Wl,--wrap=atspi_hyperlink_get_object
    -Wl,--wrap=atspi_accessible_get_attributes -Wl,--wrap=atspi_accessible_get_state_set
    -Wl,--wrap=atspi_accessible_get_role -Wl,--wrap=atspi_text_get_character_extents
    -Wl,--wrap=atspi_hypertext_get_link_index -Wl,--wrap=g_free)
  add_test(NAME voice-rich-source COMMAND voice-rich-source-tests)
  add_executable(voice-screen-collection-tests tests/screen-collection.cpp)
  target_link_libraries(voice-screen-collection-tests PRIVATE PkgConfig::ATSPI nlohmann_json::nlohmann_json ICU::uc ICU::i18n voice-core)
  target_compile_options(voice-screen-collection-tests PRIVATE -Wall -Wextra -Werror)
  target_link_options(voice-screen-collection-tests PRIVATE
    -Wl,--wrap=atspi_accessible_get_collection_iface -Wl,--wrap=atspi_collection_get_matches
    -Wl,--wrap=g_array_unref -Wl,--wrap=atspi_accessible_clear_cache)
  add_test(NAME voice-screen-collection COMMAND voice-screen-collection-tests)
  add_executable(voice-browser-accessibility-tests tests/browser-accessibility.cpp)
  target_link_libraries(voice-browser-accessibility-tests PRIVATE PkgConfig::ATSPI nlohmann_json::nlohmann_json ICU::uc ICU::i18n voice-core)
  target_compile_options(voice-browser-accessibility-tests PRIVATE -Wall -Wextra -Werror)
  target_link_options(voice-browser-accessibility-tests PRIVATE
    -Wl,--wrap=atspi_accessible_clear_cache -Wl,--wrap=atspi_accessible_get_attributes
    -Wl,--wrap=atspi_accessible_get_child_count -Wl,--wrap=atspi_accessible_get_child_at_index
    -Wl,--wrap=atspi_accessible_get_role -Wl,--wrap=atspi_accessible_get_document_iface
    -Wl,--wrap=atspi_document_get_document_attributes)
  add_test(NAME voice-browser-accessibility COMMAND voice-browser-accessibility-tests)
  set(FOREGROUND_FIXTURE_WRAPS
    -Wl,--wrap=atspi_init
    -Wl,--wrap=atspi_event_main
    -Wl,--wrap=atspi_event_listener_new
    -Wl,--wrap=atspi_event_listener_register
    -Wl,--wrap=atspi_event_listener_deregister
    -Wl,--wrap=atspi_get_desktop
    -Wl,--wrap=atspi_accessible_clear_cache
    -Wl,--wrap=atspi_accessible_get_attributes
    -Wl,--wrap=atspi_accessible_get_role
    -Wl,--wrap=atspi_accessible_get_state_set
    -Wl,--wrap=atspi_accessible_get_child_count
    -Wl,--wrap=atspi_accessible_get_child_at_index
    -Wl,--wrap=atspi_accessible_get_parent
    -Wl,--wrap=atspi_accessible_get_process_id
    -Wl,--wrap=atspi_accessible_get_collection_iface
    -Wl,--wrap=atspi_accessible_get_component_iface
    -Wl,--wrap=atspi_component_get_extents
    -Wl,--wrap=atspi_text_get_character_extents
    -Wl,--wrap=atspi_text_get_bounded_ranges
    -Wl,--wrap=atspi_accessible_get_document_iface
    -Wl,--wrap=atspi_document_get_document_attributes
    -Wl,--wrap=atspi_accessible_get_name
    -Wl,--wrap=atspi_accessible_get_text_iface
    -Wl,--wrap=atspi_text_get_character_count
    -Wl,--wrap=atspi_text_get_caret_offset
    -Wl,--wrap=atspi_text_get_selection
    -Wl,--wrap=atspi_text_get_n_selections
    -Wl,--wrap=atspi_text_get_text
    -Wl,--wrap=g_dbus_connection_call_sync
  )
  add_executable(voice-foreground-fixture src/system.cpp tests/foreground-provider.cpp)
  target_link_libraries(voice-foreground-fixture PRIVATE PkgConfig::ATSPI PkgConfig::IBUS nlohmann_json::nlohmann_json Threads::Threads ICU::uc ICU::i18n voice-core)
  target_compile_options(voice-foreground-fixture PRIVATE -Wall -Wextra -Werror)
  target_link_options(voice-foreground-fixture PRIVATE ${FOREGROUND_FIXTURE_WRAPS})
  # The screen reader over the same stand-in provider.
  add_executable(voice-foreground-reader-fixture src/screen_reader.cpp tests/foreground-provider.cpp)
  target_link_libraries(voice-foreground-reader-fixture PRIVATE PkgConfig::ATSPI nlohmann_json::nlohmann_json Threads::Threads ICU::uc ICU::i18n voice-core)
  target_compile_options(voice-foreground-reader-fixture PRIVATE -Wall -Wextra -Werror)
  target_link_options(voice-foreground-reader-fixture PRIVATE ${FOREGROUND_FIXTURE_WRAPS})
  # The field reader over the same stand-in provider.
  add_executable(voice-foreground-field-fixture src/field_reader.cpp tests/foreground-provider.cpp)
  target_link_libraries(voice-foreground-field-fixture PRIVATE PkgConfig::ATSPI nlohmann_json::nlohmann_json Threads::Threads ICU::uc ICU::i18n voice-core)
  target_compile_options(voice-foreground-field-fixture PRIVATE -Wall -Wextra -Werror)
  target_link_options(voice-foreground-field-fixture PRIVATE ${FOREGROUND_FIXTURE_WRAPS})
  add_test(NAME voice-foreground-lifecycle COMMAND ${PYTHON_EXECUTABLE} "${CMAKE_CURRENT_SOURCE_DIR}/tests/private-session.py" ${DBUS_RUN_SESSION} -- ${PYTHON_EXECUTABLE} "${CMAKE_CURRENT_SOURCE_DIR}/tests/foreground-lifecycle.py" $<TARGET_FILE:voice-foreground-fixture>)
  set_tests_properties(voice-foreground-lifecycle PROPERTIES TIMEOUT 40)
  add_test(NAME voice-foreground-lifecycle-screen-reader COMMAND ${PYTHON_EXECUTABLE} "${CMAKE_CURRENT_SOURCE_DIR}/tests/private-session.py" ${DBUS_RUN_SESSION} -- ${PYTHON_EXECUTABLE} "${CMAKE_CURRENT_SOURCE_DIR}/tests/foreground-lifecycle.py" $<TARGET_FILE:voice-foreground-reader-fixture> reader)
  set_tests_properties(voice-foreground-lifecycle-screen-reader PROPERTIES TIMEOUT 40)
  add_test(NAME voice-foreground-lifecycle-field-reader COMMAND ${PYTHON_EXECUTABLE} "${CMAKE_CURRENT_SOURCE_DIR}/tests/private-session.py" ${DBUS_RUN_SESSION} -- ${PYTHON_EXECUTABLE} "${CMAKE_CURRENT_SOURCE_DIR}/tests/foreground-lifecycle.py" $<TARGET_FILE:voice-foreground-field-fixture> field)
  set_tests_properties(voice-foreground-lifecycle-field-reader PROPERTIES TIMEOUT 40)
  add_test(NAME voice-accessibility COMMAND ${NODE_EXECUTABLE} "${CMAKE_CURRENT_SOURCE_DIR}/tests/accessibility.mjs" $<TARGET_FILE:voice-linux> "${CMAKE_CURRENT_SOURCE_DIR}/tests/fixture.py")
  set_tests_properties(voice-accessibility PROPERTIES RUN_SERIAL TRUE TIMEOUT 30)
  # Real browser pages as recorded in the test machine (`record-tree.cpp`, run by the browser pages'
  # `run.mjs --record`), given back to the real helper mains (`recorded-provider.cpp`) and judged as
  # the live pages are (`browser-replay.mjs`).
  add_executable(voice-record-tree tests/record-tree.cpp)
  # The window it records is found as the helpers find a captured one (`voice::capturedWindow`), which
  # walks within the shared core's limits.
  target_link_libraries(voice-record-tree PRIVATE PkgConfig::ATSPI nlohmann_json::nlohmann_json Threads::Threads voice-core)
  target_compile_options(voice-record-tree PRIVATE -Wall -Wextra -Werror)
  set(RECORDED_PROVIDER_WRAPS
    -Wl,--wrap=atspi_init -Wl,--wrap=atspi_event_main
    -Wl,--wrap=atspi_event_listener_register -Wl,--wrap=atspi_event_listener_deregister
    -Wl,--wrap=atspi_get_desktop -Wl,--wrap=atspi_accessible_clear_cache
    -Wl,--wrap=atspi_accessible_get_role -Wl,--wrap=atspi_accessible_get_name
    -Wl,--wrap=atspi_accessible_get_state_set -Wl,--wrap=atspi_accessible_get_attributes
    -Wl,--wrap=atspi_accessible_get_child_count -Wl,--wrap=atspi_accessible_get_child_at_index
    -Wl,--wrap=atspi_accessible_get_parent -Wl,--wrap=atspi_accessible_get_process_id
    -Wl,--wrap=atspi_accessible_get_collection_iface -Wl,--wrap=atspi_accessible_get_component_iface
    -Wl,--wrap=atspi_accessible_get_document_iface -Wl,--wrap=atspi_accessible_get_text_iface
    -Wl,--wrap=atspi_accessible_get_hypertext_iface -Wl,--wrap=atspi_component_get_extents
    -Wl,--wrap=atspi_document_get_document_attributes -Wl,--wrap=atspi_collection_get_matches
    -Wl,--wrap=atspi_text_get_character_count -Wl,--wrap=atspi_text_get_text
    -Wl,--wrap=atspi_text_get_caret_offset -Wl,--wrap=atspi_text_get_n_selections
    -Wl,--wrap=atspi_text_get_selection -Wl,--wrap=atspi_text_get_character_extents
    -Wl,--wrap=atspi_text_get_bounded_ranges -Wl,--wrap=atspi_text_get_offset_at_point
    -Wl,--wrap=atspi_text_get_string_at_offset -Wl,--wrap=atspi_hypertext_get_n_links
    -Wl,--wrap=atspi_hypertext_get_link -Wl,--wrap=atspi_hypertext_get_link_index
    -Wl,--wrap=atspi_hyperlink_get_start_index -Wl,--wrap=atspi_hyperlink_get_object
    -Wl,--wrap=g_dbus_connection_call_sync
  )
  foreach(replay IN ITEMS "linux;system.cpp;PkgConfig::IBUS" "screen-reader;screen_reader.cpp;" "field-reader;field_reader.cpp;")
    list(GET replay 0 name)
    list(GET replay 1 main)
    list(GET replay 2 extra)
    add_executable(voice-replay-${name} src/${main} tests/recorded-provider.cpp)
    target_link_libraries(voice-replay-${name} PRIVATE PkgConfig::ATSPI ${extra} nlohmann_json::nlohmann_json Threads::Threads ICU::uc ICU::i18n voice-core)
    target_compile_options(voice-replay-${name} PRIVATE -Wall -Wextra -Werror)
    target_link_options(voice-replay-${name} PRIVATE ${RECORDED_PROVIDER_WRAPS})
  endforeach()
  # The replay provider on its own: it answers as a recording says, and a call no recording can answer
  # ends the program (never a failed read a helper could report).
  add_executable(voice-recorded-provider-tests tests/recorded-provider-tests.cpp tests/recorded-provider.cpp)
  target_link_libraries(voice-recorded-provider-tests PRIVATE PkgConfig::ATSPI nlohmann_json::nlohmann_json Threads::Threads voice-core)
  target_compile_options(voice-recorded-provider-tests PRIVATE -Wall -Wextra -Werror)
  target_link_options(voice-recorded-provider-tests PRIVATE ${RECORDED_PROVIDER_WRAPS})
  add_test(NAME voice-recorded-provider COMMAND voice-recorded-provider-tests)
  # The recorder over scenario windows (`record-tree-provider.cpp`): what it records of the window it
  # is given, and every recording it refuses, before reading what the window holds.
  add_executable(voice-record-tree-fixture tests/record-tree.cpp tests/record-tree-provider.cpp)
  target_link_libraries(voice-record-tree-fixture PRIVATE PkgConfig::ATSPI nlohmann_json::nlohmann_json Threads::Threads voice-core)
  target_compile_options(voice-record-tree-fixture PRIVATE -Wall -Wextra -Werror)
  target_link_options(voice-record-tree-fixture PRIVATE
    -Wl,--wrap=atspi_init -Wl,--wrap=g_bus_get_sync -Wl,--wrap=atspi_get_desktop
    -Wl,--wrap=atspi_accessible_get_role -Wl,--wrap=atspi_accessible_get_name
    -Wl,--wrap=atspi_accessible_get_state_set -Wl,--wrap=atspi_accessible_get_attributes
    -Wl,--wrap=atspi_accessible_get_child_count -Wl,--wrap=atspi_accessible_get_child_at_index
    -Wl,--wrap=atspi_accessible_get_parent -Wl,--wrap=atspi_accessible_get_collection_iface
    -Wl,--wrap=atspi_accessible_get_component_iface -Wl,--wrap=atspi_accessible_get_document_iface
    -Wl,--wrap=atspi_accessible_get_text_iface -Wl,--wrap=atspi_accessible_get_hypertext_iface
    -Wl,--wrap=atspi_component_get_extents -Wl,--wrap=atspi_document_get_document_attributes
    -Wl,--wrap=atspi_text_get_character_count -Wl,--wrap=atspi_text_get_text
    -Wl,--wrap=atspi_text_get_caret_offset -Wl,--wrap=atspi_text_get_n_selections
    -Wl,--wrap=atspi_text_get_selection -Wl,--wrap=atspi_text_get_character_extents
    -Wl,--wrap=atspi_hypertext_get_n_links -Wl,--wrap=atspi_hypertext_get_link
    -Wl,--wrap=atspi_hyperlink_get_start_index -Wl,--wrap=atspi_hyperlink_get_end_index
    -Wl,--wrap=atspi_hyperlink_get_object)
  add_test(NAME voice-record-tree COMMAND ${NODE_EXECUTABLE} "${CMAKE_CURRENT_SOURCE_DIR}/tests/record-tree.mjs" $<TARGET_FILE:voice-record-tree-fixture>)
  add_test(NAME voice-browser-replay COMMAND ${PYTHON_EXECUTABLE} "${CMAKE_CURRENT_SOURCE_DIR}/tests/private-session.py" ${DBUS_RUN_SESSION} -- ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/tests/browser-replay.mjs" "$<TARGET_FILE_DIR:voice-replay-linux>" "${CMAKE_CURRENT_SOURCE_DIR}/../shared/browser-pages/recorded/linux")
  set_tests_properties(voice-browser-replay PROPERTIES TIMEOUT 120)
  # What the reader gives around a caret in real Chromium editors (the macOS cases), when the
  # app's Electron is installed beside the helpers' source.
  set(ELECTRON_EXECUTABLE "${CMAKE_CURRENT_SOURCE_DIR}/../../node_modules/electron/dist/electron" CACHE FILEPATH "Electron executable for Linux integration tests")
  if(EXISTS "${ELECTRON_EXECUTABLE}")
    # GNOME activates a new Wayland window, not a new X11 one, and reads only the active window. On the
    # command line, after the fixture's own arguments: Chromium picks its display before the script
    # runs, and the fixture's run of itself passes its arguments on.
    add_test(NAME voice-electron COMMAND "${ELECTRON_EXECUTABLE}" "${CMAKE_CURRENT_SOURCE_DIR}/tests/electron.mjs" $<TARGET_FILE:voice-linux> --ozone-platform=wayland)
    set_tests_properties(voice-electron PROPERTIES RUN_SERIAL TRUE TIMEOUT 90)
  else()
    message(WARNING "Electron integration test unavailable: install desktop dependencies before configuring native tests")
  endif()
endif()
