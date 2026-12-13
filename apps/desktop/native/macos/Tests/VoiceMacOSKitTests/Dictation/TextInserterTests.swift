// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import AppKit
import Carbon.HIToolbox
import Testing
import VoiceHelperSupport
@testable import VoiceMacOSKit

/// Uses a private, uniquely named pasteboard and a stub keystroke, so tests never touch the
/// user's clipboard or type into another app.
@MainActor
struct TextInserterTests {
    private let pasteboard = NSPasteboard(name: NSPasteboard.Name("ai.tabmail.voice.tests.\(UUID().uuidString)"))
    private let customType = NSPasteboard.PasteboardType("ai.tabmail.test.custom")

    private func inserter(onPaste: @escaping @MainActor () -> Void = {}) -> TextInserter {
        TextInserter(clipboard: ClipboardKeeper(pasteboard: pasteboard), pasteKeystroke: { onPaste() })
    }

    /// Every key press a helper posts is made by `keystroke`: both its events carry exactly the asked flags and the
    /// helpers' mark, so voice-hotkey lets them through untouched. Made, never posted.
    @Test func everyPostedKeystrokeIsMarkedAsTheHelpers() throws {
        let (down, up) = try #require(TextInserter.keystroke(CGKeyCode(kVK_ANSI_V), flags: .maskCommand))
        for event in [down, up] {
            #expect(PostedKeys.isOurs(event))
            #expect(event.flags == .maskCommand)
            #expect(event.getIntegerValueField(.keyboardEventKeycode) == Int64(kVK_ANSI_V))
        }
        #expect(down.type == .keyDown && up.type == .keyUp)
    }

    @Test func pastesTheTextMarkedTransient() async {
        var seenAtPaste: String?
        var typesAtPaste: [NSPasteboard.PasteboardType] = []
        let pasteboard = self.pasteboard
        await inserter {
            seenAtPaste = pasteboard.string(forType: .string)
            typesAtPaste = pasteboard.types ?? []
        }.insert("Dictated text")
        #expect(seenAtPaste == "Dictated text")
        #expect(typesAtPaste.contains(ClipboardKeeper.transientType))
        #expect(typesAtPaste.contains(ClipboardKeeper.concealedType))
    }

    /// The paste itself never reads the clipboard (`ClipboardKeeper.save` does, ahead of it): an app
    /// that hands its clipboard over late can't hold the paste up.
    @Test func thePasteNeverReadsTheClipboard() async {
        let provider = LateProvider()
        let item = NSPasteboardItem()
        item.setDataProvider(provider, forTypes: [.string, customType])
        pasteboard.clearContents()
        pasteboard.writeObjects([item])

        await inserter().insert("Dictated text")

        #expect(provider.asked == 0)
    }

    /// The paste's steps, the clipboard's save and its put-back included, are timed in the debug
    /// log (stderr, which the app keeps in debug mode), with nothing of the text or the clipboard.
    /// The paste runs in a process of its own, whose stderr is read whole: stderr is never pointed
    /// elsewhere in the process the other tests share, where they write theirs at the same time.
    @Test func timesThePasteStepsWithoutTheText() async throws {
        let marker = "Dictated \(UUID().uuidString)"
        let copied = "Copied \(UUID().uuidString)"
        let result = try await #require(processExitsWith: .success, observing: [\.standardErrorContent]) { [marker = marker as String, copied = copied as String] in
            await Self.paste(marker, over: copied)
        }

        let lines = String(decoding: result.standardErrorContent, as: UTF8.self).split(separator: "\n").map(String.init)
        let steps = ["ClipboardKeeper: clipboard saved", "TextInserter: clipboard written", "TextInserter: paste keystroke sent", "ClipboardKeeper: clipboard put back"].map { step in
            lines.firstIndex { $0.wholeMatch(of: try! Regex("debug \(step) after \\d+ms")) != nil }
        }
        #expect(steps.allSatisfy { $0 != nil })
        #expect(!lines.contains { $0.contains(copied) })
        #expect(!lines.contains { $0.contains(marker) })
    }

    /// One paste of `text` over a clipboard holding `copied`, its save and put-back included.
    private static func paste(_ text: String, over copied: String) async {
        let pasteboard = NSPasteboard(name: NSPasteboard.Name("ai.tabmail.voice.tests.\(UUID().uuidString)"))
        defer { pasteboard.releaseGlobally() }
        pasteboard.clearContents()
        pasteboard.setString(copied, forType: .string)
        let keeper = ClipboardKeeper(pasteboard: pasteboard, rules: .init(readWait: 200, restoreDelay: 20, maxBytes: 1024, maxFormats: 8))
        keeper.save()
        await keeper.saveTask?.value
        await TextInserter(clipboard: keeper, pasteKeystroke: { _ = pasteboard.string(forType: .string) }).insert(text)
        await keeper.restoreTask?.value
    }
}

/// Clipboard data an app hands over only when asked, counting the asks.
private final class LateProvider: NSObject, NSPasteboardItemDataProvider {
    var asked = 0

    func pasteboard(_ pasteboard: NSPasteboard?, item: NSPasteboardItem, provideDataForType type: NSPasteboard.PasteboardType) {
        asked += 1
        item.setString("user text", forType: type)
    }
}

/// Every key event a macOS helper posts is made in one place, `TextInserter.keystroke`, which marks it as the
/// helpers' own (`PostedKeys`): a key event made anywhere else would reach voice-hotkey's tap unmarked and be taken
/// for typing. Reads the helpers' sources, each line's comment cut off.
struct PostedKeySourceTests {
    @Test func keyEventsAreMadeOnlyByTheOneMarkingFunction() throws {
        let sources = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("Sources")
        let files = try #require(FileManager.default.enumerator(at: sources, includingPropertiesForKeys: nil))
            .compactMap { $0 as? URL }.filter { $0.pathExtension == "swift" }
        #expect(files.count > 20, "the helpers' sources not found at \(sources.path)")
        var makers: [String: Int] = [:]
        for file in files {
            let code = try String(contentsOf: file, encoding: .utf8).split(separator: "\n", omittingEmptySubsequences: false)
                .map { line in line.range(of: "//").map { String(line[..<$0.lowerBound]) } ?? String(line) }
                .joined(separator: "\n")
            for maker in ["CGEvent(keyboardEventSource:", "keyboardSetUnicodeString", "postToPid", "AXUIElementPostKeyboardEvent"] {
                let count = code.components(separatedBy: maker).count - 1
                if count > 0 { makers["\(file.lastPathComponent) \(maker)", default: 0] += count }
            }
            if file.lastPathComponent == "TextInserter.swift" {
                let begin = try #require(code.range(of: "static func keystroke("))
                let rest = code[begin.upperBound...]
                let end = rest.range(of: #"\n    [^ \n}]"#, options: .regularExpression)
                let body = rest[..<(end?.lowerBound ?? rest.endIndex)]
                #expect(body.components(separatedBy: "CGEvent(keyboardEventSource:").count - 1 == 2, "keystroke makes the key-down and key-up")
                #expect(body.contains("PostedKeys.mark("), "keystroke marks what it makes")
            }
        }
        #expect(makers == ["TextInserter.swift CGEvent(keyboardEventSource:": 2], "key events made outside TextInserter.keystroke: \(makers)")
    }
}
