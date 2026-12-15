// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

// Offline tests of the packaged PDF smoke's failure paths: node scripts/release/test-verify-pdf.cjs
// The real smoke (verify-pdf.cjs) runs against a stand-in Electron and stand-in PDF modules, one
// scenario per child process. Its cases run for real on every packaged Mac app at release, and on
// every pull request on a build that is not packaged (pr-checks.yml).
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');

const smoke = path.join(__dirname, 'verify-pdf.cjs');

function writeFile(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

// The app's modules the smoke loads, in <folder>: the archive of a package, or the app folder of a
// build that is not packaged.
function appFiles(folder) {
  const main = path.join(folder, 'dist', 'node', 'main');
  writeFile(path.join(main, 'documents', 'pdfProcess.js'), 'exports.parsePDF = () => {};\n');
  writeFile(path.join(main, 'documents', 'pdfReader.js'), `const { utilityProcess } = require('electron');
const path = require('node:path');
exports.LocalPDFReader = class {
  async prepare() {
    const child = utilityProcess.fork(path.join(__dirname, 'pdfWorker.js'));
    return { read: () => globalThis.pdfSmokeScenario.read(child) };
  }
};
`);
  writeFile(path.join(main, 'native', 'textRedactor.js'), 'exports.NativeTextRedactor = class {};\n');
  writeFile(path.join(main, 'native', 'helperClient.js'), `exports.HelperClient = class {
  constructor({ executable }) { globalThis.pdfSmokeScenario.executable = executable; }
  start() { globalThis.pdfSmokeScenario.helperStarts++; }
  stop() { globalThis.pdfSmokeScenario.helperStops++; }
};
`);
}

// An installed resources directory holding only what the smoke loads and checks, or with a PDF.js
// folder the package must leave out.
function resources(root, extraFolder) {
  const archive = path.join(root, 'resources', 'app.asar');
  appFiles(archive);
  const pdfjs = path.join(archive, 'node_modules', 'pdfjs-dist');
  for (const file of ['LICENSE', 'package.json', 'cmaps/UniJIS-UCS2-H.bcmap', 'legacy/build/pdf.mjs', 'legacy/build/pdf.worker.mjs'])
    writeFile(path.join(pdfjs, file), '\n');
  if (extraFolder) writeFile(path.join(pdfjs, 'web', 'pdf_viewer.mjs'), '\n');
  return path.join(root, 'resources');
}

// A build that is not packaged: the app folder and the folder its helpers were built in. It has
// no PDF.js files (the stand-in reader loads none), so a check of the package's file list fails.
function unpackagedBuild(root) {
  const folder = path.join(root, 'desktop');
  appFiles(folder);
  fs.mkdirSync(path.join(root, 'helpers-built'));
  return [folder, path.join(root, 'helpers-built')];
}

// In a scenario's own process: run the smoke, then report what it did.
function runScenario(name, root) {
  const realSetTimeout = setTimeout;
  const scenario = globalThis.pdfSmokeScenario = { exits: [], kills: 0, helperStarts: 0, helperStops: 0, reads: 0 };
  // The smoke's limit is its one long timer: held here, and fired when the scenario says.
  let limit = null;
  globalThis.setTimeout = (callback, delay, ...args) => {
    if (delay >= 1000) return (limit = { callback, cleared: false });
    return realSetTimeout(callback, delay, ...args);
  };
  const realClearTimeout = clearTimeout;
  globalThis.clearTimeout = handle => (handle === limit ? (limit.cleared = true) : realClearTimeout(handle));
  scenario.read = {
    // The read is still running at the limit; the worker the limit kills then ends it.
    timeout: child => new Promise((_, reject) => {
      child.once('exit', () => reject(new Error('Synthetic worker stopped')));
      realSetTimeout(() => { if (!limit.cleared) limit.callback(); });
    }),
    'case-failure': () => Promise.reject(new Error('Synthetic read failure')),
    // The package's file list is checked before any case: never read.
    payload: () => { scenario.reads++; return Promise.reject(new Error('Synthetic read')); },
    // Every case reads to its end, and its worker exits.
    healthy: readToEnd,
    unpackaged: readToEnd,
    'write-failure': readToEnd,
  }[name];
  function readToEnd(child) {
    scenario.reads++;
    setImmediate(() => child.emit('exit', 0));
    return Promise.resolve(JSON.stringify({ document_text: '' }));
  }
  // The stand-in reader cannot give each case its text: where every case passes, the smoke's own
  // checks of what was read pass too.
  const passingAssert = new Proxy(() => {}, { get: () => () => {} });
  const app = {
    whenReady: () => Promise.resolve(),
    setActivationPolicy() {},
    setPath() {},
    exit(code) {
      scenario.exits.push(code);
      if (scenario.exits.length === 1) realSetTimeout(report, 200);
    },
  };
  const utilityProcess = {
    fork() {
      const child = new EventEmitter();
      child.pid = 4242;
      child.kill = () => { scenario.kills++; setImmediate(() => child.emit('exit', 0)); return true; };
      setImmediate(() => child.emit('spawn'));
      return child;
    },
  };
  const load = Module._load;
  Module._load = function (request, ...rest) {
    if (request === 'electron') return { app, utilityProcess };
    if (request === 'node:assert/strict' && scenario.read === readToEnd) return passingAssert;
    return load.call(this, request, ...rest);
  };
  const evidence = name === 'write-failure' ? path.join(root, 'missing', 'evidence.json') : path.join(root, 'evidence.json');
  const folders = name === 'unpackaged' ? ['--unpackaged', ...unpackagedBuild(root)] : [resources(root, name === 'payload')];
  process.argv = [process.argv[0], smoke, ...folders, evidence];
  function report() {
    const written = fs.existsSync(evidence) ? JSON.parse(fs.readFileSync(evidence, 'utf8')) : null;
    const temporary = fs.readdirSync(path.join(root, 'tmp')).filter(entry => entry.startsWith('voice-package-pdf-'));
    process.stdout.write(JSON.stringify({ ...scenario, read: undefined, evidence: written, temporary }));
    process.exit(0);
  }
  require(smoke);
}

function scenario(name) {
  // Real path: the stand-in reader names its worker by its own (resolved) directory.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'voice-pdf-smoke-test-')));
  try {
    fs.mkdirSync(path.join(root, 'tmp'));
    const result = spawnSync(process.execPath, [__filename, name, root], {
      encoding: 'utf8',
      env: { ...process.env, TMPDIR: path.join(root, 'tmp'), TMP: path.join(root, 'tmp'), TEMP: path.join(root, 'tmp') },
    });
    assert.equal(result.status, 0, `${name} scenario did not report: ${result.stderr}`);
    return JSON.parse(result.stdout);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv.length === 4) {
  runScenario(process.argv[2], process.argv[3]);
} else {
  // At the limit: the error is the limit's, though the killed worker then fails the case it was
  // reading; the smoke fails once, and stops its worker and helper and removes its files.
  const timeout = scenario('timeout');
  assert.deepEqual(timeout.exits, [1], 'the smoke fails, once');
  assert.equal(timeout.evidence?.ok, false);
  assert.match(timeout.evidence.error, /Packaged PDF smoke timed out/, 'the limit is the error reported');
  assert.equal(timeout.kills, 1, 'the running worker is stopped');
  assert.deepEqual([timeout.helperStarts, timeout.helperStops], [1, 1], 'the helper is stopped, once');
  assert.deepEqual(timeout.temporary, [], 'the smoke removes its files');

  // A case that fails names itself, and fails the smoke.
  const failure = scenario('case-failure');
  assert.deepEqual(failure.exits, [1]);
  assert.equal(failure.evidence?.ok, false);
  assert.match(failure.evidence.error, /intact \(.*Synthetic read failure/);
  assert.deepEqual(failure.temporary, []);

  // A package carrying a PDF.js file the reader does not load fails before any case is read, and
  // still removes its files.
  const payload = scenario('payload');
  assert.deepEqual(payload.exits, [1]);
  assert.equal(payload.evidence?.ok, false);
  assert.match(payload.evidence.error, /'web'/, 'the extra PDF.js folder is named');
  assert.equal(payload.reads, 0);
  assert.deepEqual([payload.helperStarts, payload.helperStops], [0, 0]);
  assert.deepEqual(payload.temporary, []);

  // Every case read: the smoke passes, and says so in its evidence.
  const healthy = scenario('healthy');
  assert.deepEqual(healthy.exits, [0]);
  assert.equal(healthy.evidence?.ok, true);
  assert.ok(healthy.reads > 1, 'every case is read');
  assert.deepEqual([healthy.helperStarts, healthy.helperStops], [1, 1]);
  assert.deepEqual(healthy.temporary, []);
  const executable = { darwin: 'voice-macos', win32: 'voice-windows.exe', linux: 'voice-linux' }[process.platform];
  assert.ok(healthy.executable.endsWith(path.join('resources', 'helpers', executable)), 'the packaged helper');

  // A build that is not packaged (pull-request checks): every case read, with the helper from the
  // folder it was built in; the package's file list is not checked, as there is no package.
  const unpackaged = scenario('unpackaged');
  assert.deepEqual(unpackaged.exits, [0], unpackaged.evidence?.error);
  assert.equal(unpackaged.evidence?.ok, true);
  assert.equal(unpackaged.reads, healthy.reads, 'every case is read');
  assert.ok(unpackaged.executable.endsWith(path.join('helpers-built', executable)), 'the built helper');
  assert.deepEqual([unpackaged.helperStarts, unpackaged.helperStops], [1, 1]);
  assert.deepEqual(unpackaged.temporary, []);

  // Evidence that cannot be written fails the smoke, though every case read; it still stops its
  // helper and removes its files.
  const unwritten = scenario('write-failure');
  assert.deepEqual(unwritten.exits, [1]);
  assert.equal(unwritten.evidence, null);
  assert.equal(unwritten.reads, healthy.reads, 'every case is read');
  assert.deepEqual([unwritten.helperStarts, unwritten.helperStops], [1, 1]);
  assert.deepEqual(unwritten.temporary, []);

  process.stdout.write('PDF_SMOKE_TEST_PASS 6 scenarios\n');
}
