// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

// Renders the built windows with sample states, offscreen, and saves each as a PNG, to check the
// UI without running the app (which would start the helpers and read the keychain):
// `npm run build:renderer && npx electron scripts/preview/index.mts [output folder]`.

import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app, BrowserWindow, nativeTheme } from "electron";
import type { SettingsState } from "../../src/shared/ipc.js";

const root = join(import.meta.dirname, "../..");
const output = process.argv[2] ?? join(tmpdir(), "tabmail-voice-preview");

/** `config.memorySizeLimitDefault`. */
const gigabyte = 1_024 * 1_024 * 1_024;
const overlay = { reveal: 1, mode: "dictation", level: 0.5, isHearing: true, hasVoice: true, isRetrying: false, language: "en", tip: null, hotkey: "rightOption", tools: [], readsWindow: false, connectors: [], emailAppIcon: null, opensUpward: false, bubblesFitUnder: true, chat: null, recentBubbles: [], runningBubble: null, chatPlacement: null };
/** `config.overlayCanvasSize`: a script run by Electron cannot import the app's TypeScript. */
/** Every app, as `connectors`. */
const allConnectors = ["calendar", "reminders", "contacts", "files", "email", "notes", "messages", "web", "settings"];
const overlayCanvasSize = { width: 440, height: 288 };
/** The overlay window with the chat window at its tallest (`chatWindowFrame`), and where the pill is
 * in it, over it or under it. */
const chatWindowSize = { width: 412, height: 420 };
const over = { below: false, maxHeight: 320, bubblesUnder: true, pillX: 206 };
const under = { below: true, maxHeight: 320, bubblesUnder: true, pillX: 206 };
/** A conversation: an answer laid out as Thunderbird's chat lays one out, and a follow-up under way. */
const conversation = {
  turns: [
    { id: 0, request: "What's on Friday?", tool: "answer", reply: "Friday has two things:\n\n1. **Launch review** at 10:00\n2. Team lunch at 12:30, at the usual place\n\nWant me to add a reminder?", questions: [] },
  ],
  pendingRequest: null, questions: [],
  closesAt: null,
  touched: true,
  activity: null,
  confirmation: null,
  confirmationEvent: null,
  confirmationExpiresAt: null,
};
/** A calendar question's card for each write: a weekly event with people invited, one occurrence
 * moved with people added and removed, and a series deleted. */
const eventQuestions = {
  add: { action: "add", caption: "New event", month: "Oct", day: 21, weekday: "Wed", title: "Design review", newTitle: null, time: "10:00 – 11:00 AM", newTime: null, lines: [
    { icon: "calendar", text: "Work", detail: "iCloud", tone: "plain" },
    { icon: "repeat", text: "Every week on Wednesday", detail: null, tone: "plain" },
    { icon: "location", text: "Room 5", detail: null, tone: "plain" },
    { icon: "person", text: "Alex Kim", detail: "alex@example.com", tone: "plain" },
    { icon: "person", text: "Sam Lee", detail: "sam@example.com", tone: "plain" },
    { icon: "mail", text: "Invitations are emailed.", detail: null, tone: "note" },
  ] },
  change: { action: "change", caption: "Change this occurrence", month: "Oct", day: 22, weekday: "Thu", title: "Team sync", newTitle: null, time: "10:00 – 10:30 AM", newTime: "3:00 – 3:30 PM", lines: [
    { icon: "person", text: "Pat Doe", detail: "pat@example.com", tone: "added" },
    { icon: "person", text: "Sam Lee", detail: "sam.lee@example.com", tone: "added" },
    { icon: "person", text: "jordan@example.com", detail: null, tone: "added" },
    { icon: "person", text: "Morgan Rivera", detail: "m.rivera@company.com", tone: "added" },
    { icon: "person", text: "alex@example.com", detail: null, tone: "removed" },
    { icon: "person", text: "chris@example.com", detail: null, tone: "removed" },
    { icon: "mail", text: "Invitations are emailed.", detail: null, tone: "note" },
    { icon: "mail", text: "Its attendees are emailed the change.", detail: null, tone: "note" },
  ] },
  "change-every": { action: "change", caption: "Change every occurrence, past ones too", month: "Oct", day: 20, weekday: "Tue", title: "Team sync", newTitle: null, time: "10:00 – 10:30 AM", newTime: "4:00 – 4:30 PM", lines: [
    { icon: "repeat", text: "Every occurrence moves by as much, and any deleted from the series come back.", detail: null, tone: "note" },
    { icon: "mail", text: "Its attendees are emailed the change.", detail: null, tone: "note" },
  ] },
  "delete-one": { action: "delete", caption: "Delete this occurrence", month: "Oct", day: 26, weekday: "Mon", title: "Weekly 1:1", newTitle: null, time: "9:00 – 9:30 AM", newTime: null, lines: [
    { icon: "repeat", text: "The rest of the series stays.", detail: null, tone: "note" },
    { icon: "mail", text: "Its attendees are emailed the change.", detail: null, tone: "note" },
  ] },
  "delete-dates": { action: "delete", caption: "Delete these occurrences", month: "Oct", day: 26, weekday: "Mon", title: "Weekly 1:1", newTitle: null, time: "9:00 – 9:30 AM", newTime: null, lines: [
    { icon: "deleted", text: "Mon, Oct 26, 9:00 AM", detail: null, tone: "removed" },
    { icon: "deleted", text: "Mon, Nov 9, 9:00 AM", detail: null, tone: "removed" },
    { icon: "repeat", text: "The rest of the series stays.", detail: null, tone: "note" },
    { icon: "mail", text: "Its attendees are emailed the change.", detail: null, tone: "note" },
  ] },
  delete: { action: "delete", caption: "Delete every occurrence, past ones too", month: "Oct", day: 26, weekday: "Mon", title: "Weekly 1:1", newTitle: null, time: "9:00 – 9:30 AM", newTime: null, lines: [
    { icon: "mail", text: "Its attendees are emailed a cancellation.", detail: null, tone: "note" },
  ] },
};
const eventRequests = { add: "Set up a weekly design review on Wednesdays at 10 in Room 5 with Alex and Sam", change: "Move Thursday's team sync to 3, add Pat, Sam, Jordan and Morgan, and drop Alex and Chris", "change-every": "Yes, all of them, at 4", "delete-one": "Cancel Monday's one-on-one", "delete-dates": "Cancel my one-on-ones on October 26 and November 9", delete: "All of them" };
/** Bullets as Settings shows them, each under a label of its own. */
const shown = (texts: string[]) => texts.map((text, index) => ({ text, stored: text, labels: [["0000000000000001", index + 1] as [string, number]] }));
const settings = {
  hotkeys: [{ id: "rightOption", name: "Right Option (⌥)" }, { id: "function", name: "Fn / Globe (🌐)" }],
  email: null,
  signIn: { waiting: false, problem: null },
  hotkey: "function",
  canRecordHotkey: true,
  hotkeyRecorder: null,
  hotkeyLoses: [],
  readsScreen: true,
  emailClient: null,
  systemEmailApp: { bundleIdentifier: "com.apple.mail", name: "Mail" },
  installedEmailApps: [{ bundleIdentifier: "org.mozilla.thunderbird", name: "Thunderbird" }],
  hasTabMail: true,
  defaultEmailAppIsSupported: false,
  microphoneGranted: true,
  accessibilityTrusted: false,
  vscodeFix: "notNeeded",
  openAtLogin: false,
  debugAllowed: false,
  debugMode: false,
  version: "1.2.3",
  update: { kind: "idle" },
  dictionary: [],
  learnsWords: true,
  smartDictation: false,
  microphones: [
    { id: "BuiltInMicrophoneDevice", name: "MacBook Pro Microphone", bluetooth: false },
    { id: "AppleUSBAudioEngine:Example:1", name: "USB Microphone", bluetooth: false },
    { id: "00-11-22-33-44-55:input", name: "Headphones", bluetooth: true },
  ],
  microphone: null,
  optsOutOfAI: false,
  syncsDevices: true,
  deviceSyncTooLarge: false,
  closesChatElsewhere: true,
  eventDuration: 45,
  canLearnWords: true,
  excludedApps: [],
  excludedSites: [],
  canExcludeApps: true,
  builtInExcludedApps: [{ bundleIdentifier: "com.1password.1password", name: "1Password" }],
  userName: "Alex Example",
  suggestedName: "Alex Example",
  connectors: ["calendar", "reminders", "contacts", "files", "email", "notes", "messages", "web", "settings"], enabledConnectors: ["calendar", "reminders", "contacts", "files", "email", "notes", "messages", "web", "settings"],
  memory: { sizeLimit: gigabyte, usage: null, unavailable: false, query: "", entries: [], searchFailed: null, status: null },
  personalization: {
    writingStyle: [
      { section: "general", title: "General writing style", bullets: shown(["ALWAYS sign off as the user using the **First Name Only**.", "I want to sound friendly and professional, but not too formal.", "ALWAYS start with a greeting.", "I generally use Cheers or Best, depending on the context."]) },
      { section: "language", title: "Language", bullets: shown(["I write in English Only."]) },
      { section: "links", title: "Useful links to personal website and other resources", bullets: shown(["[Example Website](https://example.com)"]) },
    ],
    knowledgeBase: shown(["User is using TabMail as their AI assistant for emails.", "[Pinned] Prefers meetings in the morning.", "Works with Sam on the launch review."]),
    history: [],
  },
  fileProblems: [],
} satisfies SettingsState;
/** Settings › Personalization with a history: an edit, then a reset. */
const personalization = {
  ...settings.personalization,
  history: [
    { id: "h2", timestamp: new Date(Date.now() - 20 * 60_000).toISOString(), source: "local_edit" as const, fields: ["kb" as const], restores: [], removes: [] },
    { id: "h1", timestamp: new Date(Date.now() - 2 * 86_400_000).toISOString(), source: "reset" as const, fields: ["kb" as const], restores: ["Prefers short replies."], removes: ["[Pinned] Prefers meetings in the morning.", "Works with Sam on the launch review."] },
  ],
};
/** Settings › Memory with requests kept: an answer, a Compose, and an older Edit, the newest first. */
const memory = {
  sizeLimit: gigabyte,
  usage: { docs: 3, usedBytes: 2_000_000 },
  unavailable: false,
  query: "",
  entries: [
    { memId: "turn:3", dateMs: Date.now() - 25 * 60_000, content: "[USER]: What's on Friday?\n\n[AGENT]: Friday has two things: the launch review at 10:00, and team lunch at 12:30 at the usual place. Want me to add a reminder?" },
    { memId: "turn:2", dateMs: Date.now() - 3 * 3_600_000, content: "[USER]: Tell Sam I'll send the slides tonight\n\n[AGENT]: Pasted at the cursor in Messages:\nHi Sam, I'll send the slides over tonight." },
    { memId: "turn:1", dateMs: Date.now() - 2 * 86_400_000, content: "[USER]: Make this more formal\n\n[AGENT]: Replaced the selection in Mail:\nThank you for your patience. I have attached the revised proposal for your review and would welcome your comments by the end of the week." },
  ],
  searchFailed: null,
  status: null,
};
const welcome = { step: "consent", index: 0, categoryIndex: 0, isFirstStep: true, isLastStep: false, canAdvance: false, hasConsented: false, canLearnWords: true, readsScreen: true, microphoneGranted: false, accessibilityTrusted: false, vscodeFix: "notNeeded", userName: null, suggestedName: "Alex Example", connectors: ["calendar", "reminders", "contacts", "files", "email", "notes", "messages", "web", "settings"], enabledConnectors: ["calendar", "reminders", "contacts", "files", "email", "notes", "messages", "web", "settings"] };

/** The paste history: a short entry, a long one clipped to its lines, and an older one. */
const history = {
  entries: [
    { id: 3, text: "Sounds good, see you at ten.", at: Date.now() - 20_000 },
    { id: 2, text: "Thanks for sending the draft over. I read through it this morning and left a few notes in the margins; the second section needs the numbers from last quarter, and the summary could be shorter. Happy to go over it together on Friday if that helps.", at: Date.now() - 4 * 60_000 },
    { id: 1, text: "Can we move the review to Thursday?", at: Date.now() - 3 * 3_600_000 },
  ],
};
/** `config.pasteHistoryWindowWidth` by `config.pasteHistoryMaxHeight`, and `pasteHistoryShadowMargin`
 * round it for the card's glow. */
const historyWindowSize = { width: 380 + 2 * 24, height: 440 + 2 * 24 };

/** `config.settingsWindowSize`: a script run by Electron cannot import the app's TypeScript. */
const settingsWindowSize = { width: 700, height: 500 };
/** `config.welcomeWindowSize`. */
const welcomeWindowSize = { width: 560, height: 660 };

/** `config.pillHeight`: the circle's height, and the listening pill's, so nothing under the pill moves
 * as one becomes the other (owner, 2026-10-20). */
const pillHeight = 26;
/** The phases whose pill is the circle or the waveform, each shot of them checked to be `pillHeight`
 * tall as laid out. */
const pillHeightPhases = new Set(["listening", "transcribing", "running"]);

/** `config.noteTextMaxLines`. */
const noteTextMaxLines = 3;
/** The not-pasted note's shots, each checked as laid out (`noteLayoutProblem`), with the lines its
 * text must render as, where they are known whatever the fonts (null: up to `noteTextMaxLines`). */
const noteLines: Record<string, number | null> = {
  "overlay-not-pasted": null,
  "overlay-not-pasted-long": noteTextMaxLines,
  "overlay-not-pasted-short": 1,
  "overlay-not-pasted-unbroken": noteTextMaxLines,
  "overlay-not-pasted-lines": noteTextMaxLines,
};

/** What is wrong with the not-pasted note as the page laid it out, or null: it shows whole in the
 * window, its message and x over the text, the text in `exactLines` lines (or up to `maxLines`), and
 * under it the Copy, its copy sign drawn, at the card's right. Run in the page, as
 * `(maxLines, exactLines) => …`. */
const noteLayoutProblem = `(maxLines, exactLines) => {
  const element = (selector) => document.querySelector(selector);
  const card = element(".pill.note")?.getBoundingClientRect();
  const header = element(".note-header")?.getBoundingClientRect();
  const close = element(".note-close")?.getBoundingClientRect();
  const text = element(".note-text");
  const copy = element(".note-copy")?.getBoundingClientRect();
  const icon = element(".note-copy svg");
  if (!card || !header || !close || !copy || !(text instanceof HTMLElement) || !(icon instanceof SVGSVGElement)) return "a part of the note is missing";
  const inside = (inner, outer) => inner.left >= outer.left - 0.5 && inner.right <= outer.right + 0.5 && inner.top >= outer.top - 0.5 && inner.bottom <= outer.bottom + 0.5;
  if (!inside(card, new DOMRect(0, 0, innerWidth, innerHeight))) return "the note is cut off by the window";
  const content = text.getBoundingClientRect();
  if (!inside(header, card) || !inside(close, card) || !inside(content, card) || !inside(copy, card)) return "the note cuts off its message, its x, the text or its Copy";
  if (content.top < header.bottom) return "the text is not under the message";
  if (copy.top < content.bottom - 0.5) return "the Copy is not under the text";
  if (card.right - copy.right > card.width / 4) return "the Copy is not at the card's right";
  // One line's height, in the text's own font.
  const probe = text.cloneNode();
  probe.textContent = "X";
  probe.style.position = "absolute";
  probe.style.visibility = "hidden";
  text.parentElement.append(probe);
  const lineHeight = probe.getBoundingClientRect().height;
  probe.remove();
  const lines = Math.round(content.height / lineHeight);
  if (exactLines !== null ? lines !== exactLines : lines < 1 || lines > maxLines) return "the text shows as " + lines + " lines";
  const drawn = icon.getBBox();
  if (drawn.width <= 0 || drawn.height <= 0) return "the copy sign draws nothing";
  if (!inside(icon.getBoundingClientRect(), copy)) return "the copy sign is not in the Copy";
  return null;
}`;

/** What is wrong with the chosen Personalization tab's caption and action as the page laid them out,
 * or null: each sentence on a line of its own, one line tall, and the action (Reset) beside the
 * lines and centered on them, or, asked as its question, under them (owner, 2026-10-28: short
 * captions, a sentence to a line, Reset centered). Run in the page, as `() => …`. */
const introProblem = `() => {
  const intro = document.querySelector('[role="tabpanel"]:not([hidden]) .tab-intro');
  const text = intro?.querySelector(":scope > p");
  const sentences = [...(text?.querySelectorAll(":scope > span") ?? [])];
  if (!intro || !(text instanceof HTMLElement) || sentences.length === 0) return "the tab has no caption";
  // One line's height, in the caption's own font.
  const probe = sentences[0].cloneNode();
  probe.textContent = "X";
  text.append(probe);
  const lineHeight = probe.getBoundingClientRect().height;
  probe.remove();
  let above = null;
  for (const sentence of sentences) {
    const box = sentence.getBoundingClientRect();
    const lines = Math.round(box.height / lineHeight);
    if (lines !== 1) return '"' + sentence.textContent.trim() + '" shows as ' + lines + " lines";
    if (above !== null && box.top < above.bottom - 0.5) return "two sentences share a line";
    above = box;
  }
  const caption = text.getBoundingClientRect();
  const question = intro.querySelector(":scope > .buttons")?.getBoundingClientRect();
  if (question) return question.top < caption.bottom - 0.5 ? "Reset's question is beside the caption, not under it" : null;
  const action = intro.querySelector(":scope > button")?.getBoundingClientRect();
  if (!action) return null;
  if (action.left < caption.right - 0.5) return "Reset is not beside the caption";
  if (Math.abs(action.top + action.bottom - caption.top - caption.bottom) / 2 > 1) return "Reset is not centered on the caption";
  return null;
}`;

/** A shot of `page` with `state`; `whole` names what must show whole in it (the welcome window's
 * buttons, below everything else; a question's buttons in a chat long enough to scroll): inside the
 * window and inside every box above it in the page that clips. */
const shots: { name: string; page: string; size: { width: number; height: number }; state: unknown; transparent?: boolean; dark?: boolean; forcedColors?: boolean; section?: string; tab?: string; reset?: boolean; press?: string; tabInto?: boolean; whole?: string; noteLines?: number | null }[] = [
  ...[
    ["overlay-listening", { phase: { kind: "listening" } }],
    ["overlay-swirl", { phase: { kind: "listening" }, isHearing: false }],
    ["overlay-tip-switch", { phase: { kind: "listening" }, tip: "agentAndHistory" }],
    ["overlay-tip-double-tap", { phase: { kind: "listening" }, tip: "doubleTap", language: null }],
    ["overlay-tip-hands-free", { phase: { kind: "listening" }, tip: "handsFree" }],
    ["overlay-tip-whats-new", { phase: { kind: "listening" }, tip: "agentKnowledgeBase" }],
    ["overlay-tip-bluetooth", { phase: { kind: "listening" }, tip: "bluetoothMic" }],
    ["overlay-tip-hands-free-up", { phase: { kind: "listening" }, tip: "handsFree", opensUpward: true, mode: "agent", tools: ["compose", "thunderbird", "answer"] }],
    ["overlay-transcribing", { phase: { kind: "transcribing" } }],
    ["overlay-transcribing-retry", { phase: { kind: "transcribing" }, isRetrying: true }],
    ["overlay-agent-listening", { phase: { kind: "listening" }, mode: "agent", tools: ["compose", "thunderbird", "answer"] }],
    ["overlay-agent-running", { phase: { kind: "running", tool: "compose" }, mode: "agent", runningBubble: "compose", tools: ["compose", "thunderbird", "answer"] }],
    ["overlay-agent-apps", { phase: { kind: "listening" }, mode: "agent", tools: ["compose", "thunderbird", "answer"], connectors: allConnectors, tip: "agentAndHistory" }],
    ["overlay-agent-apps-up", { phase: { kind: "listening" }, mode: "agent", tools: ["compose", "thunderbird", "answer"], connectors: allConnectors, bubblesFitUnder: false, opensUpward: true, tip: "handsFree" }],
    ["overlay-agent-apps-running", { phase: { kind: "running", tool: null }, mode: "agent", tools: ["compose", "thunderbird", "answer"], connectors: allConnectors, recentBubbles: ["calendar", "answer"], runningBubble: "calendar" }],
    ["overlay-agent-memory-running", { phase: { kind: "running", tool: null }, mode: "agent", tools: ["compose", "answer"], connectors: allConnectors, recentBubbles: ["memory", "answer"], runningBubble: "memory" }],
    ["overlay-agent-history", { phase: { kind: "listening" }, mode: "agent", tools: ["compose", "thunderbird", "answer"], connectors: allConnectors, recentBubbles: ["web", "answer", "notes"] }],
    ["overlay-retrying", { phase: { kind: "retrying", message: "Server error, retrying…" } }],
    ["overlay-failed", { phase: { kind: "failed", message: "Didn't catch that. Try again." } }],
    ["overlay-not-pasted", { phase: { kind: "notPasted", message: "Switched apps. Click to copy.", text: "Let's move the launch review to Friday at ten, and I'll send the agenda tonight." } }],
    // A long text, cut short after its lines.
    ["overlay-not-pasted-long", { phase: { kind: "notPasted", message: "Switched apps. Click to copy.", text: "Thanks for the notes on the draft. I went through each of them and agree with most; the two I'd push back on are the timeline for the second phase, which I think is too tight given the holidays, and the budget line for travel, which we can probably cut in half if we do the kickoff remotely." } }],
    // A word or two.
    ["overlay-not-pasted-short", { phase: { kind: "notPasted", message: "Switched apps. Click to copy.", text: "Sounds good." } }],
    // One unbroken word, wrapped inside the box.
    ["overlay-not-pasted-unbroken", { phase: { kind: "notPasted", message: "Switched apps. Click to copy.", text: `https://example.com/${"a".repeat(400)}` } }],
    // Five lines, kept as lines and cut short after three.
    ["overlay-not-pasted-lines", { phase: { kind: "notPasted", message: "Switched apps. Click to copy.", text: "Line one\nLine two\nLine three\nLine four\nLine five" } }],
    ["overlay-agent-failed-long", { phase: { kind: "failed", message: "The selection holds what looks like a password or key, so it wasn't rewritten." }, mode: "agent" }],
    ["overlay-failed-long", { phase: { kind: "failed", message: "Mail and calendar requests need Thunderbird with TabMail. Choose it in Settings, or make it your default email app." } }],
  ].map(([name, change]) => ({ name: name as string, page: "overlay/index.html", size: overlayCanvasSize, state: { ...overlay, ...(change as object) }, transparent: true, ...(typeof name === "string" && name in noteLines ? { noteLines: noteLines[name] } : {}) })),
  ...(
    [
    // Resting between follow-ups, the last request's bubbles kept, the latest to run first.
    ["overlay-chat-answer", { phase: { kind: "idle" }, mode: "agent", tools: ["answer"], connectors: allConnectors, recentBubbles: ["web", "answer"], chat: conversation, chatPlacement: over }],
    ["overlay-chat-below", { phase: { kind: "idle" }, mode: "agent", tools: ["answer"], connectors: allConnectors, recentBubbles: ["web", "answer"], chat: conversation, chatPlacement: under }],
    // The backend searching the web for a follow-up: the web's bubble circles, the chat says so.
    ["overlay-chat-searching", { phase: { kind: "running", tool: null }, mode: "agent", tools: ["answer"], connectors: allConnectors, recentBubbles: ["web", "answer"], runningBubble: "web", chat: { ...conversation, pendingRequest: "Look up the usual place", questions: [], activity: "Searching the web: usual lunch place" }, chatPlacement: over }],
    // A follow-up that failed under the chat window: the widest message, its neon glow inside the window.
    ["overlay-chat-failed", { phase: { kind: "failed", message: "The selection holds what looks like a password or key, so it wasn't rewritten." }, mode: "agent", tools: ["answer"], connectors: allConnectors, recentBubbles: ["web", "answer"], chat: conversation, chatPlacement: over }],
    // A tool's question in the chat window, a third of its 30 seconds gone.
    ["overlay-chat-confirmation", { phase: { kind: "running", tool: null }, mode: "agent", runningBubble: null, tools: ["answer"], connectors: allConnectors, recentBubbles: ["calendar", "answer"], chat: { turns: [], pendingRequest: "Add the launch review on Friday at ten", questions: [], closesAt: null, touched: false, activity: null, confirmation: "Add “Launch review” to your calendar on Friday at 10:00?", confirmationEvent: null, confirmationExpiresAt: Date.now() + 20_000 }, chatPlacement: over }],
    // A calendar question for each write, as its card: the page, the title and time, and its lines.
    ...(Object.entries(eventQuestions).map(([action, event]) => [`overlay-chat-event-${action}`, { phase: { kind: "running", tool: null }, mode: "agent", runningBubble: null, tools: ["answer"], connectors: allConnectors, recentBubbles: ["calendar", "answer"], chat: { ...conversation, turns: [], touched: false, pendingRequest: eventRequests[action as keyof typeof eventRequests], questions: [], confirmation: "Change this event?", confirmationEvent: event, confirmationExpiresAt: Date.now() + 20_000 }, chatPlacement: over, whole: ".chat-confirm" }])),
    // Questions once answered stay where they were asked (owner, 2026-10-20), the pressed button in
    // their buttons' place: one answered aloud while the model reads the words (a small spinner),
    // the words under it.
    ["overlay-chat-question-reading", { phase: { kind: "running", tool: null }, mode: "agent", runningBubble: null, tools: ["answer"], connectors: allConnectors, recentBubbles: ["calendar", "answer"], chat: { ...conversation, turns: [], touched: false, pendingRequest: eventRequests.add, questions: [{ id: 1, text: "Add this event?", event: eventQuestions.add, spoken: "Yes, go ahead.", answer: null }] }, chatPlacement: over }],
    // Confirmed aloud, and done: "Added" in Confirm's blue, the words under it, then the reply.
    ["overlay-chat-question-confirmed", { phase: { kind: "idle" }, mode: "agent", tools: ["answer"], connectors: allConnectors, recentBubbles: ["calendar", "answer"], chat: { ...conversation, turns: [{ id: 0, request: eventRequests.add, tool: "answer", reply: "Added **Design review** to your Work calendar, every Wednesday at 10:00.", questions: [{ id: 1, text: "Add this event?", event: eventQuestions.add, spoken: "Yes, go ahead.", answer: "confirmed" }] }] }, chatPlacement: over }],
    // Declined aloud: "Declined" in Cancel's grey, the event and its button faded.
    ["overlay-chat-question-declined", { phase: { kind: "idle" }, mode: "agent", tools: ["answer"], connectors: allConnectors, recentBubbles: ["calendar", "answer"], chat: { ...conversation, turns: [{ id: 0, request: eventRequests.add, tool: "answer", reply: "Okay, I didn't add it.", questions: [{ id: 1, text: "Add this event?", event: eventQuestions.add, spoken: "No, not this week.", answer: "declined" }] }] }, chatPlacement: over }],
    // A question in words declined with a click, then one asked again and still asking.
    ["overlay-chat-question-clicked", { phase: { kind: "running", tool: null }, mode: "agent", runningBubble: null, tools: ["answer"], connectors: allConnectors, recentBubbles: ["calendar", "answer"], chat: { ...conversation, turns: [], touched: false, pendingRequest: "Add the launch review on Friday at ten", questions: [{ id: 1, text: "Add “Launch review” to your calendar on Friday at 10:00?", event: null, spoken: null, answer: "declined" }], confirmation: "Add “Launch review” to your calendar on Friday at 11:00?", confirmationEvent: null, confirmationExpiresAt: Date.now() + 20_000 }, chatPlacement: over }],
    // A chat long enough to scroll: the question keeps its height and its buttons show.
    ["overlay-chat-confirmation-long", { phase: { kind: "running", tool: null }, mode: "agent", runningBubble: null, tools: ["answer"], connectors: allConnectors, recentBubbles: ["calendar", "answer"], chat: { turns: [{ id: 0, request: "Can you add this to my calendar?", tool: "answer", reply: "Happy to add it. Which item on the screen do you mean: the date and time, the title, and any other details? What is on screen does not give me the specifics I need yet.", questions: [] }, { id: 1, request: "The launch review, tomorrow at ten.", tool: "answer", reply: "Here is the entry:\n\n- Title: Launch review\n- When: tomorrow at 10:00\n- No location given\n\nShall I go ahead?", questions: [] }], pendingRequest: "Yes.", questions: [], closesAt: null, touched: false, activity: null, confirmation: "Add “Launch review” to your calendar tomorrow at 10:00?", confirmationEvent: null, confirmationExpiresAt: Date.now() + 20_000 }, chatPlacement: over, whole: ".chat-confirm" }],
    ] as [string, Record<string, unknown> & { whole?: string }][]
  ).map(([name, { whole, ...change }]) => ({ name, page: "overlay/index.html", size: chatWindowSize, state: { ...overlay, ...change }, transparent: true, ...(whole === undefined ? {} : { whole }) })),
  { name: "history", page: "history/index.html", size: historyWindowSize, state: history, transparent: true },
  { name: "history-dark", page: "history/index.html", size: historyWindowSize, dark: true, state: history, transparent: true },
  { name: "history-empty", page: "history/index.html", size: historyWindowSize, state: { entries: [] }, transparent: true },
  { name: "settings", page: "settings/index.html", size: settingsWindowSize, state: settings },
  { name: "settings-signin-waiting", page: "settings/index.html", size: settingsWindowSize, state: { ...settings, signIn: { waiting: true, problem: null } } },
  { name: "settings-signed-in", page: "settings/index.html", size: settingsWindowSize, state: { ...settings, email: "user@example.com", hotkey: "rightOption", accessibilityTrusted: true } },
  { name: "settings-dark", page: "settings/index.html", size: settingsWindowSize, dark: true, state: { ...settings, email: "user@example.com", hotkey: "rightOption", accessibilityTrusted: true } },
  // Agent mode's app switches, every app on.
  { name: "settings-agent-mode", page: "settings/index.html", size: settingsWindowSize, section: "Agent mode", state: { ...settings, email: "user@example.com", hotkey: "rightOption", accessibilityTrusted: true } },
  { name: "settings-acknowledgements", page: "settings/index.html", size: settingsWindowSize, section: "Acknowledgements", state: { ...settings, email: "user@example.com", hotkey: "rightOption", accessibilityTrusted: true } },
  { name: "settings-acknowledgements-dark", page: "settings/index.html", size: settingsWindowSize, dark: true, section: "Acknowledgements", state: { ...settings, email: "user@example.com", hotkey: "rightOption", accessibilityTrusted: true } },
  // No name for agent mode: the field is empty with the account's name as placeholder, and the section is marked.
  { name: "settings-agent-mode-no-name", page: "settings/index.html", size: settingsWindowSize, section: "Agent mode", state: { ...settings, email: "user@example.com", hotkey: "rightOption", accessibilityTrusted: true, userName: null } },
  // A picked headset that is not connected: dictation uses the system setting until it is back.
  { name: "settings-dictation", page: "settings/index.html", size: settingsWindowSize, section: "Dictation", state: { ...settings, email: "user@example.com", hotkey: "rightOption", accessibilityTrusted: true, microphone: { id: "AA-BB-CC-DD-EE-FF:input", name: "Office Headset" } } },
  // The dictation key's recorder (ADR-DESK-069): a key it lets be saved, one it refuses, a recorded key in the picker.
  { name: "settings-hotkey-recorder", page: "settings/index.html", size: settingsWindowSize, section: "Dictation", state: { ...settings, email: "user@example.com", hotkey: "rightOption", accessibilityTrusted: true, hotkeyRecorder: { phase: "key", name: "Shift+D", lines: ["You won’t be able to type “D” while Shift+D is your dictation key.", "Holding Shift with this key won’t start agent mode. Press Space while dictating to switch modes."], canSave: true } } },
  { name: "settings-hotkey-recorder-refused-dark", page: "settings/index.html", size: settingsWindowSize, dark: true, section: "Dictation", state: { ...settings, email: "user@example.com", hotkey: "rightOption", accessibilityTrusted: true, hotkeyRecorder: { phase: "key", name: "Command+Tab", lines: ["Command+Tab is a system shortcut, so it can’t be the dictation key."], canSave: false } } },
  { name: "settings-hotkey-recorded", page: "settings/index.html", size: settingsWindowSize, section: "Dictation", state: { ...settings, email: "user@example.com", hotkey: "macos:96:1", hotkeys: [...settings.hotkeys, { id: "macos:96:1", name: "Control+F5" }], accessibilityTrusted: true } },
  // VS Code's settings hide the caret: Permissions offers to fix them.
  // The dictionary: typed words and a learned one.
  { name: "settings-dictionary", page: "settings/index.html", size: settingsWindowSize, section: "Dictionary", state: { ...settings, email: "user@example.com", hotkey: "rightOption", accessibilityTrusted: true, dictionary: [{ word: "Xyvora", learned: false }, { word: "Kaelthorne Drake", learned: false }, { word: "TabMail", learned: true }] } },
  { name: "settings-privacy", page: "settings/index.html", size: settingsWindowSize, section: "Privacy", state: { ...settings, email: "user@example.com", hotkey: "rightOption", accessibilityTrusted: true, excludedApps: [{ bundleIdentifier: "org.example.bank", name: "Example Bank" }, { bundleIdentifier: "org.example.notes", name: "Example Notes" }], excludedSites: ["example.com", "bank.example.org"] } },
  { name: "settings-permissions-vscode", page: "settings/index.html", size: settingsWindowSize, section: "Permissions", state: { ...settings, email: "user@example.com", hotkey: "rightOption", accessibilityTrusted: true, vscodeFix: "needed" } },
  { name: "settings-general", page: "settings/index.html", size: settingsWindowSize, section: "General", state: { ...settings, email: "user@example.com", hotkey: "rightOption", accessibilityTrusted: true, debugAllowed: true } },
  // A settings file that couldn't be read at launch, said above the section.
  { name: "settings-file-problem", page: "settings/index.html", size: settingsWindowSize, section: "Dictation", state: { ...settings, email: "user@example.com", hotkey: "rightOption", accessibilityTrusted: true, fileProblems: ["settings", "knowledgeBase"] } },
  // Personalization, a tab each: the writing style's sections, the knowledge base and the history.
  { name: "settings-personalization", page: "settings/index.html", size: settingsWindowSize, section: "Personalization", state: { ...settings, email: "user@example.com", hotkey: "rightOption", accessibilityTrusted: true, personalization } },
  // The writing style tab whole, down to its last section, in a window tall enough to hold it.
  { name: "settings-personalization-whole", page: "settings/index.html", size: { width: settingsWindowSize.width, height: settingsWindowSize.height * 2 }, section: "Personalization", state: { ...settings, email: "user@example.com", hotkey: "rightOption", accessibilityTrusted: true, personalization } },
  { name: "settings-personalization-knowledge-base", page: "settings/index.html", size: settingsWindowSize, section: "Personalization", tab: "Knowledge base", state: { ...settings, email: "user@example.com", hotkey: "rightOption", accessibilityTrusted: true, personalization } },
  { name: "settings-personalization-history", page: "settings/index.html", size: settingsWindowSize, section: "Personalization", tab: "History", state: { ...settings, email: "user@example.com", hotkey: "rightOption", accessibilityTrusted: true, personalization } },
  // Reset asked as its question, under each text tab's caption; a History with nothing in it, which
  // Tab from its tab still reaches.
  { name: "settings-personalization-reset", page: "settings/index.html", size: settingsWindowSize, section: "Personalization", reset: true, state: { ...settings, email: "user@example.com", hotkey: "rightOption", accessibilityTrusted: true, personalization } },
  { name: "settings-personalization-knowledge-base-reset", page: "settings/index.html", size: settingsWindowSize, section: "Personalization", tab: "Knowledge base", reset: true, state: { ...settings, email: "user@example.com", hotkey: "rightOption", accessibilityTrusted: true, personalization } },
  { name: "settings-personalization-history-empty", page: "settings/index.html", size: settingsWindowSize, section: "Personalization", tab: "History", tabInto: true, state: { ...settings, email: "user@example.com", hotkey: "rightOption", accessibilityTrusted: true, personalization: { ...personalization, history: [] } } },
  { name: "settings-personalization-dark", page: "settings/index.html", size: settingsWindowSize, dark: true, section: "Personalization", state: { ...settings, email: "user@example.com", hotkey: "rightOption", accessibilityTrusted: true, personalization } },
  { name: "settings-personalization-forced-colors", page: "settings/index.html", size: settingsWindowSize, forcedColors: true, section: "Personalization", state: { ...settings, email: "user@example.com", hotkey: "rightOption", accessibilityTrusted: true, personalization } },
  // Memory: usage against the limit, the requests kept, the newest first; dark; nothing kept yet; a
  // search that found nothing; the helper not answering; a lower limit just applied.
  { name: "settings-memory", page: "settings/index.html", size: settingsWindowSize, section: "Memory", state: { ...settings, email: "user@example.com", hotkey: "rightOption", accessibilityTrusted: true, memory } },
  { name: "settings-memory-dark", page: "settings/index.html", size: settingsWindowSize, dark: true, section: "Memory", state: { ...settings, email: "user@example.com", hotkey: "rightOption", accessibilityTrusted: true, memory } },
  { name: "settings-memory-empty", page: "settings/index.html", size: settingsWindowSize, section: "Memory", state: { ...settings, email: "user@example.com", hotkey: "rightOption", accessibilityTrusted: true, memory: { ...memory, usage: { docs: 0, usedBytes: 0 }, entries: [] } } },
  { name: "settings-memory-search", page: "settings/index.html", size: settingsWindowSize, section: "Memory", state: { ...settings, email: "user@example.com", hotkey: "rightOption", accessibilityTrusted: true, memory: { ...memory, query: "friday review", entries: [memory.entries[0], memory.entries[2]] } } },
  { name: "settings-memory-search-dark", page: "settings/index.html", size: settingsWindowSize, dark: true, section: "Memory", state: { ...settings, email: "user@example.com", hotkey: "rightOption", accessibilityTrusted: true, memory: { ...memory, query: "friday review", entries: [memory.entries[0], memory.entries[2]] } } },
  { name: "settings-memory-search-forced-colors", page: "settings/index.html", size: settingsWindowSize, forcedColors: true, section: "Memory", state: { ...settings, email: "user@example.com", hotkey: "rightOption", accessibilityTrusted: true, memory: { ...memory, query: "friday review", entries: [memory.entries[0], memory.entries[2]] } } },
  { name: "settings-memory-no-results", page: "settings/index.html", size: settingsWindowSize, section: "Memory", state: { ...settings, email: "user@example.com", hotkey: "rightOption", accessibilityTrusted: true, memory: { ...memory, query: "invoice", entries: [] } } },
  { name: "settings-memory-search-failed", page: "settings/index.html", size: settingsWindowSize, section: "Memory", state: { ...settings, email: "user@example.com", hotkey: "rightOption", accessibilityTrusted: true, memory: { ...memory, query: "re: invoice", entries: [], searchFailed: "refused" } } },
  { name: "settings-memory-unavailable", page: "settings/index.html", size: settingsWindowSize, section: "Memory", state: { ...settings, email: "user@example.com", hotkey: "rightOption", accessibilityTrusted: true, memory: { ...memory, usage: null, unavailable: true, entries: [] } } },
  { name: "settings-memory-limit-lowered", page: "settings/index.html", size: settingsWindowSize, section: "Memory", state: { ...settings, email: "user@example.com", hotkey: "rightOption", accessibilityTrusted: true, memory: { ...memory, sizeLimit: 100 * 1_024 * 1_024, usage: { docs: 2, usedBytes: 92_000_000 }, entries: memory.entries.slice(0, 2), status: "Size limit set to 100 MB. Removed the oldest request." } } },
  // Remove Old's question (#247), the days in a field within its sentence.
  { name: "settings-memory-remove-old", page: "settings/index.html", size: settingsWindowSize, section: "Memory", press: "Remove Old…", state: { ...settings, email: "user@example.com", hotkey: "rightOption", accessibilityTrusted: true, memory: { ...memory, entries: memory.entries.slice(0, 1) } } },
  { name: "settings-memory-forced-colors", page: "settings/index.html", size: settingsWindowSize, forcedColors: true, section: "Memory", state: { ...settings, email: "user@example.com", hotkey: "rightOption", accessibilityTrusted: true, memory } },
  // As under a Windows contrast theme, on a section with switches, others needing attention.
  { name: "settings-forced-colors", page: "settings/index.html", size: settingsWindowSize, forcedColors: true, section: "Dictation", state: settings },
  { name: "welcome-features", page: "welcome/index.html", size: welcomeWindowSize, whole: "footer", state: { ...welcome, step: "screenReading", index: 4, categoryIndex: 3, isFirstStep: false, isLastStep: true, canAdvance: true, hasConsented: true, accessibilityTrusted: true } },
  { name: "welcome-consent", page: "welcome/index.html", size: welcomeWindowSize, whole: "footer", state: welcome },
  { name: "welcome-name", page: "welcome/index.html", size: welcomeWindowSize, whole: "footer", state: { ...welcome, step: "name", index: 1, categoryIndex: 1, isFirstStep: false, canAdvance: true, hasConsented: true } },
  { name: "welcome-accessibility", page: "welcome/index.html", size: welcomeWindowSize, whole: "footer", state: { ...welcome, step: "accessibility", index: 3, categoryIndex: 2, isFirstStep: false, canAdvance: true, hasConsented: true } },
  { name: "welcome-accessibility-vscode", page: "welcome/index.html", size: welcomeWindowSize, whole: "footer", state: { ...welcome, step: "accessibility", index: 3, categoryIndex: 2, isFirstStep: false, canAdvance: true, hasConsented: true, vscodeFix: "needed" } },
];
/** The overlay follows the system's light and dark (owner, 2026-10-09): these again, dark. */
const darkOverlayShots = new Set(["overlay-chat-question-confirmed", "overlay-chat-question-declined", "overlay-listening", "overlay-tip-switch", "overlay-not-pasted", "overlay-failed-long", "overlay-agent-apps-running", "overlay-chat-answer", "overlay-chat-confirmation", "overlay-chat-event-change", "overlay-chat-event-delete"]);
shots.push(...shots.filter((shot) => darkOverlayShots.has(shot.name)).map((shot) => ({ ...shot, name: `${shot.name}-dark`, dark: true })));

async function capture(shot: (typeof shots)[number]): Promise<void> {
  nativeTheme.themeSource = shot.dark ? "dark" : "light";
  const window = new BrowserWindow({
    ...shot.size,
    show: false,
    transparent: shot.transparent ?? false,
    frame: false,
    webPreferences: {
      sandbox: false,
      contextIsolation: false,
      preload: join(import.meta.dirname, "preload.cjs"),
      additionalArguments: [`--preview-state=${encodeURIComponent(JSON.stringify(shot.state))}`],
    },
  });
  // A page that logs an error (React's, for a state it can't render) is no preview of it.
  let errors = 0;
  window.webContents.on("console-message", (details) => {
    if (details.level === "error") errors += 1;
    process.stdout.write(`${shot.name}: console ${details.level}: ${details.message}\n`);
  });
  await window.loadFile(join(root, "dist/renderer", shot.page));
  if (shot.forcedColors) {
    window.webContents.debugger.attach();
    await window.webContents.debugger.sendCommand("Emulation.setEmulatedMedia", { features: [{ name: "forced-colors", value: "active" }] });
  }
  // The page renders after it loads: wait for the section's button, and fail rather than shoot the
  // first section under another's name.
  if (shot.section) {
    const shown = (await window.webContents.executeJavaScript(
      `new Promise((resolve) => { const started = Date.now(); const click = () => { const button = [...document.querySelectorAll("button.nav")].find((button) => button.textContent === ${JSON.stringify(shot.section)}); if (button) { button.click(); resolve(true); } else if (Date.now() - started > 5000) resolve(false); else setTimeout(click, 50); }; click(); })`,
    )) as boolean;
    if (!shown) throw new Error(`the page has no ${shot.section} section`);
  }
  if (shot.tab) {
    const chosen = (await window.webContents.executeJavaScript(`(() => { const tab = [...document.querySelectorAll('[role="tab"]')].find((tab) => tab.textContent === ${JSON.stringify(shot.tab)}); tab?.click(); return tab !== undefined; })()`)) as boolean;
    if (!chosen) throw new Error(`the section has no ${shot.tab} tab`);
  }
  if (shot.reset) {
    const asked = (await window.webContents.executeJavaScript(`(() => { const reset = [...document.querySelectorAll('[role="tabpanel"]:not([hidden]) .tab-intro button')].find((button) => button.textContent === "Reset…"); reset?.click(); return reset !== undefined; })()`)) as boolean;
    if (!asked) throw new Error("the tab has no Reset");
  }
  if (shot.press) {
    const pressed = (await window.webContents.executeJavaScript(`(() => { const button = [...document.querySelectorAll(".content button")].find((button) => button.textContent === ${JSON.stringify(shot.press)}); button?.click(); return button !== undefined; })()`)) as boolean;
    if (!pressed) throw new Error(`the section has no ${shot.press} button`);
  }
  // Past the appear animations.
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  const rendered = (await window.webContents.executeJavaScript(`(document.getElementById("root")?.childElementCount ?? 0) > 0`)) as boolean;
  const whole = shot.whole === undefined || ((await window.webContents.executeJavaScript(`(() => { const element = document.querySelector(${JSON.stringify(shot.whole)}); const box = element?.getBoundingClientRect(); if (box === undefined || box.top < 0 || box.bottom > innerHeight) return false; for (let above = element.parentElement; above !== null && above !== document.body; above = above.parentElement) { const clip = above.getBoundingClientRect(); if (getComputedStyle(above).overflowY !== "visible" && (box.top < clip.top || box.bottom > clip.bottom)) return false; } return true; })()`)) as boolean);
  if (errors > 0 || !rendered || !whole) throw new Error(`the page ${errors > 0 ? "logged errors" : !rendered ? "rendered nothing" : `cut off ${shot.whole}`}`);
  const intro = shot.section === "Personalization" ? ((await window.webContents.executeJavaScript(`(${introProblem})()`)) as string | null) : null;
  if (intro !== null) throw new Error(`the tab's caption is wrong: ${intro}`);
  if (shot.tabInto) {
    // A real Tab key, from the chosen tab, as Chromium moves focus.
    await window.webContents.executeJavaScript(`document.querySelector('[role="tab"][aria-selected="true"]').focus()`);
    if (!window.webContents.debugger.isAttached()) window.webContents.debugger.attach();
    for (const type of ["keyDown", "keyUp"]) await window.webContents.debugger.sendCommand("Input.dispatchKeyEvent", { type, key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
    const reached = (await window.webContents.executeJavaScript(`document.querySelector('[role="tabpanel"]:not([hidden])')?.contains(document.activeElement) ?? false`)) as boolean;
    if (!reached) throw new Error("Tab from the chosen tab doesn't reach its panel");
  }
  const noteProblem = shot.noteLines === undefined ? null : ((await window.webContents.executeJavaScript(`(${noteLayoutProblem})(${noteTextMaxLines}, ${JSON.stringify(shot.noteLines)})`)) as string | null);
  if (noteProblem !== null) throw new Error(`the not-pasted note is wrong: ${noteProblem}`);
  const phase = (shot.state as { phase?: { kind?: string }; isHearing?: boolean }).phase?.kind;
  if (shot.page.startsWith("overlay/") && phase !== undefined && pillHeightPhases.has(phase) && (shot.state as { isHearing?: boolean }).isHearing !== false) {
    const height = (await window.webContents.executeJavaScript(`document.querySelector(".pill:not(.note)")?.getBoundingClientRect().height ?? null`)) as number | null;
    if (height === null || Math.abs(height - pillHeight) > 0.01) throw new Error(`the ${phase} pill is ${height ?? "not shown"}, not ${pillHeight}, points tall`);
  }
  const image = await window.webContents.capturePage();
  writeFileSync(join(output, `${shot.name}.png`), image.toPNG());
  window.close();
}

app.dock?.hide();
void app.whenReady().then(async () => {
  mkdirSync(output, { recursive: true });
  for (const shot of shots) {
    await capture(shot).catch((error: unknown) => {
      process.stdout.write(`${shot.name}: ${String(error)}\n`);
      process.exitCode = 1;
    });
  }
  process.stdout.write(`${process.exitCode === 1 ? "Some previews failed; saved the others" : `Saved ${shots.length} previews`} to ${output}\n`);
  // With its status: `app.quit` ends Electron with 0 whatever `process.exitCode` says.
  app.exit(process.exitCode === 1 ? 1 : 0);
});
