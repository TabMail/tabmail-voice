// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

// The real recorder (`record-tree.cpp`) over scenario windows (`record-tree-provider.cpp`): what it
// records of the window it is given, and every recording it refuses, before it reads what the window
// holds where it can, and with nothing written.
//   node record-tree.mjs <voice-record-tree-fixture>
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [fixture] = process.argv.slice(2);
if (!fixture) throw new Error("usage: node record-tree.mjs <voice-record-tree-fixture>");

// AT-SPI's numbers (atspi-constants.h).
const role = { desktop: 14, frame: 23, passwordText: 40, paragraph: 73, application: 75, entry: 79, documentFrame: 82, section: 85, link: 88, documentWeb: 95 };
const state = { active: 1, defunct: 6, editable: 7, focused: 12, showing: 25, visible: 30 };
const url = "http://127.0.0.1:8123/compose.html?size=short";
const other = "http://127.0.0.1:8123/codemirror.html?size=short";
const target = ["--bus", ":1.7", "--path", "/org/a11y/atspi/accessible/9", "--url", url];

// The window: an app whose other window has the same object path comes first on the desktop, under
// another bus. s2 is the window; s5 its page; s6 an editable paragraph with a link to s7, its child.
// s9 is the app's other window, never recorded: it gives nothing but its place.
function window() {
  return [
    { role: role.desktop, states: [], children: [3, 1], parent: null },
    { role: role.application, bus: ":1.7", name: "Browser", states: [], attributes: { toolkit: "Gecko" }, children: [2, 9], parent: 0, collection: false },
    { role: role.frame, path: "/org/a11y/atspi/accessible/9", name: "Page - Browser", states: [state.showing, state.visible], attributes: "fail",
      children: [5], parent: 1, collection: true, frame: [0, 0, 800, 600] },
    { role: role.application, bus: ":1.9", states: [], children: [4], parent: 0 },
    { role: role.frame, path: "/org/a11y/atspi/accessible/9", states: [], parent: 3 },
    { role: role.documentWeb, name: "Page", states: [state.showing, state.visible, state.focused], attributes: { tag: "body" }, children: [6, 8],
      parent: 2, collection: true, frame: "fail", document: { DocURL: url } },
    { role: role.paragraph, name: "", states: [state.editable, state.showing, state.visible], attributes: {}, children: [7], parent: 5, collection: false,
      frame: [10, 20, 300, 18],
      text: { text: "Aé go", caret: 2, selections: [[0, 1]], boxes: [[10, 20, 8, 18], "fail", [26, 20, 8, 18], [34, 20, 8, 18], [42, 20, 8, 18], "fail"] },
      links: [{ start: 3, end: 5, object: 7 }, { start: 0, end: 1, object: "fail" }] },
    { role: role.link, name: "go", states: [state.showing, state.visible], attributes: {}, children: [], parent: 6, collection: false, frame: [34, 20, 16, 18] },
    { role: role.section, name: "", states: [state.showing], attributes: {}, children: [], parent: 5, collection: false },
    { role: role.frame, path: "/org/a11y/atspi/accessible/12", states: [], parent: 1 },
  ];
}
// The same window with nothing it holds: no name, attributes, text, links, frames or interfaces but
// the page's address. Recording any of it ends the program (the provider gives no such answer).
function bare() {
  return window().map((node) => {
    const kept = { ...node };
    for (const key of ["name", "attributes", "text", "links", "frame", "collection"]) delete kept[key];
    return kept;
  });
}

const scratch = mkdtempSync(join(tmpdir(), "voice-record-tree-"));
let count = 0;
function record(nodes, args = target) {
  count += 1;
  const file = join(scratch, `${count}.json`);
  writeFileSync(file, JSON.stringify({ nodes }));
  const run = spawnSync(fixture, args, { encoding: "utf8", env: { ...process.env, VOICE_RECORD_SCENARIO: file }, timeout: 20_000 });
  return { status: run.status, signal: run.signal, stdout: run.stdout, stderr: run.stderr };
}
function refused(run, reason, what) {
  assert.equal(run.signal, null, `${what}: ended by ${run.signal} (it read what a refused window holds): ${run.stderr}`);
  assert.equal(run.status, 3, `${what}: exit ${run.status}: ${run.stderr}`);
  assert.match(run.stderr, new RegExp(`^refused: ${reason}$`, "m"), what);
  assert.equal(run.stdout, "", `${what}: wrote a recording`);
}
const cases = [];
const test = (name, body) => cases.push([name, body]);

test("records the window it is given: every element once, by first sight, with failed optional answers as null", () => {
  const run = record(window());
  assert.equal(run.status, 0, run.stderr);
  const lines = run.stdout.split("\n");
  assert.deepEqual(lines.slice(1), [""], "one line");
  assert.deepEqual(JSON.parse(lines[0]), { nodes: [
    { role: role.desktop, name: "main", states: [], attributes: {}, children: [1], collection: false, parent: null },
    { role: role.application, name: "Browser", states: [], attributes: { toolkit: "Gecko" }, children: [2], collection: false, parent: 0 },
    { role: role.frame, name: "Page - Browser", states: [state.showing, state.visible], attributes: null, children: [3], collection: true,
      frame: [0, 0, 800, 600], parent: 1 },
    { role: role.documentWeb, name: "Page", states: [state.focused, state.showing, state.visible], attributes: { tag: "body" }, children: [4, 5],
      collection: true, frame: null, document: { DocURL: url }, parent: 2 },
    { role: role.paragraph, name: "", states: [state.editable, state.showing, state.visible], attributes: {}, children: [6], collection: false,
      frame: [10, 20, 300, 18],
      text: { text: "Aé go", caret: 2, selections: [[0, 1]], boxes: [[10, 20, 8, 18], null, [26, 20, 8, 18], [34, 20, 8, 18], [42, 20, 8, 18], null] },
      links: [{ start: 3, end: 5, object: 6 }, { start: 0, end: 1, object: null }], parent: 3 },
    { role: role.section, name: "", states: [state.showing], attributes: {}, children: [], collection: false, parent: 3 },
    { role: role.link, name: "go", states: [state.showing, state.visible], attributes: {}, children: [], collection: false, frame: [34, 20, 16, 18], parent: 4 },
  ] });
});

test("refuses a window showing another page, one showing no page, or holding a password field, before reading what it holds", () => {
  const another = bare();
  another[5].document = { DocURL: other };
  refused(record(another), "the window shows another page", "another page");
  const hidden = bare();
  hidden[5].states = [state.visible];
  refused(record(hidden), "the window shows no page", "no page shown");
  const password = bare();
  password[8].role = role.passwordText;
  refused(record(password), "the window holds a password field", "a password field");
  // A document frame is a page too, as the helpers take one.
  const frame = bare();
  frame[8] = { ...frame[8], role: role.documentFrame, document: { DocURL: other } };
  refused(record(frame), "the window shows another page", "another page in a document frame");
  const addressless = bare();
  delete addressless[5].document;
  refused(record(addressless), "a page without its address", "a page without its address");
});

test("records a blank page that holds nothing (an empty address read, no children, no name), and refuses one that holds anything", () => {
  // Chromium keeps such a web document in its own window: every address value empty, no size.
  const withBlank = (blankPage) => {
    const nodes = window();
    nodes[2].children = [5, 10];
    nodes.push({ role: role.documentWeb, name: "", states: [state.showing, state.visible], attributes: {}, children: [], parent: 2,
      collection: false, frame: [16, 16, 0, 0], document: { URI: "", Title: "" }, ...blankPage });
    return nodes;
  };
  const run = record(withBlank({}));
  assert.equal(run.status, 0, run.stderr);
  const blank = JSON.parse(run.stdout).nodes.find((node) => node.role === role.documentWeb && node.frame?.[2] === 0);
  assert.deepEqual(blank, { role: role.documentWeb, name: "", states: [state.showing, state.visible], attributes: {}, children: [],
    collection: false, frame: [16, 16, 0, 0], document: { URI: "", Title: "" }, parent: 2 });
  refused(record(withBlank({ document: { URI: "", Title: "Mail" } })), "the window shows another page", "a blank address with a title");
  // A blank page over a child only it holds is refused before the child is read (bare: reading it ends the program).
  const overChild = bare();
  overChild[2].children = [5, 10];
  overChild.push({ role: role.documentWeb, states: [state.showing], children: [11], parent: 2, document: {} },
    { role: role.section, states: [state.showing], children: [], parent: 10 });
  refused(record(overChild), "the window shows another page", "an empty address read over a child");
  refused(record(withBlank({ children: { then: [[], [8]] } })), "the window shows another page", "a blank page that gains a child while it is recorded");
  refused(record(withBlank({ document: { then: [{ URI: "" }, "fail"] } })), "the window shows another page", "a blank page whose address read fails while it is recorded");
  refused(record(withBlank({ name: "Mail" })), "the window shows another page", "a blank page with a name");
  refused(record(withBlank({ document: { then: [{ URI: "" }, { URI: other }] } })), "the window shows another page", "a blank page that becomes another");
});

test("reads the page's address as the helpers do: DocURL, else URI", () => {
  const byURI = window();
  byURI[5].document = { URI: url };
  const run = record(byURI);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout).nodes[3].document, { URI: url });
  const both = bare();
  both[5].document = { DocURL: other, URI: url };
  refused(record(both), "the window shows another page", "DocURL another page, URI the test page");
});

test("refuses a field that becomes a password field, or a page that changes, while it is recorded", () => {
  const becomes = window();
  becomes[8] = { ...becomes[8], role: { then: [role.entry, role.passwordText] } };
  delete becomes[8].name;
  refused(record(becomes), "the window holds a password field", "a field becoming a password field");
  const changes = window();
  changes[5].document = { then: [{ DocURL: url }, { DocURL: other }] };
  refused(record(changes), "the window shows another page", "a page changing");
  const frameChanges = window();
  frameChanges[8] = { ...frameChanges[8], role: role.documentFrame, document: { then: [{ DocURL: url }, { DocURL: other }] } };
  refused(record(frameChanges), "the window shows another page", "a document frame's page changing");
});

test("refuses a window past the elements it records, before reading what it holds, or one growing past them while it is recorded", () => {
  const budget = 20_000;
  const crowded = bare();
  crowded[8].children = Array.from({ length: budget }, (_, index) => crowded.length + index);
  for (let index = 0; index < budget; ++index) crowded.push({ role: role.section, children: [], parent: 8 });
  refused(record(crowded), "too many elements to record", "a crowded window");
  // Checked with no children, recorded with them all: none of them is ever read.
  const grows = window();
  grows[8].children = { then: [[], Array.from({ length: budget }, (_, index) => grows.length + index)] };
  for (let index = 0; index < budget; ++index) grows.push({ parent: 8 });
  refused(record(grows), "too many elements to record", "a window growing while it is recorded");
});

test("refuses a text not as long as its character count, which would shift every offset the replay gives after it", () => {
  const counted = window();
  counted[6].text.count = 6;
  refused(record(counted), "the text is not as long as its character count", "a count past the text");
});

test("refuses the whole recording when the provider fails an answer it needs", () => {
  const failing = [
    ["role", (nodes) => { nodes[5].role = "fail"; }],
    ["parent", (nodes) => { nodes[2].parent = "fail"; }],
    ["child count", (nodes) => { nodes[5].children = "fail"; }],
    ["child", (nodes) => { nodes[5].children = [6, "fail"]; }],
    ["state set", (nodes) => { nodes[6].states = "fail"; }],
    ["document attributes", (nodes) => { nodes[5].document = "fail"; }],
    ["name", (nodes) => { nodes[2].name = "fail"; }],
    ["character count", (nodes) => { nodes[6].text.count = "fail"; }],
    ["text", (nodes) => { nodes[6].text.text = "fail"; nodes[6].text.count = 5; }],
    ["caret", (nodes) => { nodes[6].text.caret = "fail"; }],
    ["selection count", (nodes) => { nodes[6].text.selections = "fail"; }],
    ["selection", (nodes) => { nodes[6].text.selections = ["fail"]; }],
    ["link count", (nodes) => { nodes[6].links = "fail"; }],
    ["link", (nodes) => { nodes[6].links[0] = "fail"; }],
    ["link start", (nodes) => { nodes[6].links[0].start = "fail"; }],
    ["link end", (nodes) => { nodes[6].links[0].end = "fail"; }],
  ];
  for (const [what, change] of failing) {
    const nodes = window();
    change(nodes);
    refused(record(nodes), `${what} failed`, what);
  }
});

test("records only the window the helpers named: another bus or object path, a closed window or no app is refused", () => {
  refused(record(window(), ["--bus", ":1.8", "--path", "/org/a11y/atspi/accessible/9", "--url", url]), "the captured window is gone", "another bus");
  refused(record(window(), ["--bus", ":1.7", "--path", "/org/a11y/atspi/accessible/10", "--url", url]), "the captured window is gone", "another path");
  const closed = window();
  closed[2].states = [state.defunct];
  refused(record(closed), "the captured window is gone", "a closed window");
  const appless = window();
  appless[1].role = role.frame;
  refused(record(appless), "the window's app is gone", "no app");
});

test("refuses wrong arguments with exit 2 and reads nothing", () => {
  for (const args of [[], ["--bus", ":1.7", "--path", "/p"], [...target, "--url", url], ["--bus", ":1.7", "--path", "/p", "--uri", url], ["--bus", "", "--path", "/p", "--url", url]]) {
    const run = record([], args);
    assert.equal(run.status, 2, `${JSON.stringify(args)}: exit ${run.status}`);
    assert.equal(run.stdout, "");
  }
});

let failed = 0;
try {
  for (const [name, body] of cases) {
    try {
      body();
      process.stdout.write(`ok ${name}\n`);
    } catch (error) {
      failed += 1;
      process.stdout.write(`not ok ${name}\n  ${String(error?.message ?? error).split("\n").join("\n  ")}\n`);
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
