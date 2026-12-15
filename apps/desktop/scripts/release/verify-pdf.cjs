// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

// The packaged PDF reader, checked before a release is handed on (ADR-DESK-068). Run with the
// app's own Electron executable, not Node:
// electron verify-pdf.cjs <the packaged app's resources directory> <result.json>
// Loads only the packaged PDF modules; does not start the app or sign in.
// Pull-request checks run the same cases on a build that is not packaged:
// electron verify-pdf.cjs --unpackaged <apps/desktop, built> <its helpers' folder> <result.json>
// There is no package then, so its file list (checkPayload) is not checked.
const { app, utilityProcess } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

// Electron retains platform switches in argv on Linux; the positional
// arguments follow the script and all launcher switches.
const unpackaged = process.argv.includes('--unpackaged');
const positional = process.argv.slice(unpackaged ? -3 : -2);
// The app forks its PDF worker by the real path; macOS's temporary folder is under a symlink
// (/var is /private/var). Unpackaged, the first argument is the app folder itself.
const resources = fs.realpathSync(path.resolve(positional[0]));
const evidence = path.resolve(positional.at(-1));
const archive = unpackaged ? resources : path.join(resources, 'app.asar');
const helpers = unpackaged ? path.resolve(positional[1]) : path.join(resources, 'helpers');
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-package-pdf-'));
if (process.platform === 'darwin') app.setActivationPolicy('prohibited');
app.setPath('userData', path.join(temporary, 'profile'));
const children = new Set();
// How the last PDF worker ended, and what each recent worker did and when (its spawn, process, reply,
// whoever killed it, its exit): said when a case fails.
let lastExit = null;
const started = Date.now();
const workers = [];
const fork = utilityProcess.fork.bind(utilityProcess);
utilityProcess.fork = (module, ...args) => {
  assert.equal(module, path.join(archive, 'dist/node/main/documents/pdfWorker.js'));
  const child = fork(module, ...args);
  const events = [];
  const note = event => events.push(`${Date.now() - started}ms ${event}`);
  workers.push(events);
  note('fork');
  children.add(child);
  child.once('spawn', () => note(`spawn pid ${child.pid}`));
  child.on('message', () => note('reply'));
  const kill = child.kill.bind(child);
  child.kill = () => {
    note(`kill from ${new Error().stack.split('\n').slice(2, 4).map(line => line.trim()).join(' < ')}`);
    return kill();
  };
  child.once('exit', code => { note(`exit ${code}`); children.delete(child); lastExit = code; });
  return child;
};

const cjkFont = '<< /Type /Font /Subtype /Type0 /BaseFont /SyntheticMincho /Encoding /UniJIS-UCS2-H /DescendantFonts [<< /Type /Font /Subtype /CIDFontType0 /BaseFont /SyntheticMincho /CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 2 >> /FontDescriptor << /Type /FontDescriptor /FontName /SyntheticMincho /Flags 6 /FontBBox [0 -141 1000 859] /ItalicAngle 0 /Ascent 859 /Descent -141 /CapHeight 709 /StemV 69 >> >>] >>';
function fixture(streams) {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${streams.length} /Kids [${streams.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  for (const stream of streams) {
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F1 3 0 R /F2 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >> /F3 ${cjkFont} >> >> /Contents ${objects.length + 2} 0 R >>`,
      `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
  }
  let text = '%PDF-1.4\n';
  const offsets = [];
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(text));
    text += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = Buffer.byteLength(text);
  return text + `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(offset => String(offset).padStart(10, '0') + ' 00000 n \n').join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}

let helper;
// The whole smoke's limit. Each case starts PDF workers of its own, about 1.2 s each on a hosted x64
// runner: the cases took past 30 s there, and the limit killing the worker then running read as that
// case failing.
const timeout = setTimeout(() => finish(new Error('Packaged PDF smoke timed out')), 180000);
let finished = false;
function finish(error) {
  // Once: the case that was running when the limit came fails after it, and must not replace its error.
  if (finished) return;
  finished = true;
  clearTimeout(timeout);
  for (const child of children) child.kill();
  helper?.stop();
  let failed = Boolean(error);
  try {
    fs.writeFileSync(evidence, JSON.stringify({ ok: !error, platform: process.platform,
      archivedWorker: !error, bundledRedactor: !error, ...(error ? { error: String(error) } : {}) }, null, 2) + '\n');
  } catch (writeError) {
    failed = true;
    process.stderr.write(`Cannot write PDF smoke evidence: ${writeError}\n`);
  } finally {
    try { fs.rmSync(temporary, { recursive: true, force: true }); }
    finally { app.exit(failed ? 1 : 0); }
  }
}
// The package carries only the PDF.js files the reader loads, and none of its optional canvas addon.
function checkPayload() {
  const list = directory => fs.readdirSync(directory).sort();
  const modules = path.join(archive, 'node_modules');
  const unpacked = path.join(resources, 'app.asar.unpacked', 'node_modules', '@napi-rs');
  for (const directory of [path.join(modules, '@napi-rs'), unpacked].filter(directory => fs.existsSync(directory)))
    assert.deepEqual(list(directory).filter(name => name.startsWith('canvas')), [], 'PDF.js canvas addon packaged');
  assert.deepEqual(list(path.join(modules, 'pdfjs-dist')), ['LICENSE', 'cmaps', 'legacy', 'package.json']);
  assert.deepEqual(list(path.join(modules, 'pdfjs-dist', 'legacy')), ['build']);
  assert.deepEqual(list(path.join(modules, 'pdfjs-dist', 'legacy', 'build')), ['pdf.mjs', 'pdf.worker.mjs']);
  assert.ok(list(path.join(modules, 'pdfjs-dist', 'cmaps')).includes('UniJIS-UCS2-H.bcmap'), 'PDF.js CMaps missing');
}

app.whenReady().then(async () => {
  if (!unpackaged) checkPayload();
  const load = name => require(path.join(archive, 'dist/node/main', name));
  const { parsePDF } = load('documents/pdfProcess.js');
  const { LocalPDFReader } = load('documents/pdfReader.js');
  const { NativeTextRedactor } = load('native/textRedactor.js');
  const { HelperClient } = load('native/helperClient.js');
  const executable = { darwin: 'voice-macos', win32: 'voice-windows.exe', linux: 'voice-linux' }[process.platform];
  assert.ok(executable, 'Unsupported smoke platform');
  helper = new HelperClient({ name: 'package-pdf', executable: path.join(helpers, executable) });
  helper.start();
  const reader = new LocalPDFReader(temporary, parsePDF, new NativeTextRedactor(helper));
  const signal = new AbortController().signal;
  const plain = text => `BT /F1 12 Tf 30 700 Td (${text}) Tj ET`;
  const lines = list => `BT /F1 8 Tf 9 TL 20 790 Td ${list.map(line => `(${line}) Tj T*`).join(' ')} ET`;
  // A made-up key body longer than the redactor's context: 75 lines of 64 base64 characters.
  const keyBody = crypto.randomBytes(3600).toString('base64').match(/.{1,64}/g);
  const cases = [
    { name: 'intact', streams: [plain('Visible. token=syntheticPrivate123')], preserve: 'Visible.', absent: 'syntheticPrivate123', marker: true },
    { name: 'font-word', streams: ['BT /F1 12 Tf 30 700 Td (in) Tj /F2 12 Tf (voice) Tj ET'], exact: 'invoice' },
    { name: 'font-token', streams: ['BT /F1 12 Tf 30 700 Td (Visible. sk-) Tj /F2 12 Tf (SyntheticFixture1234) Tj ET'], preserve: 'Visible.', absent: 'SyntheticFixture1234', marker: true },
    { name: 'whole-pages', streams: [plain('token='), plain('syntheticPrivate123. Visible.')], preserve: 'Visible.', absent: 'syntheticPrivate123', marker: true },
    // A secret crossing the edge of the pages read is recognized whole, and none of it is returned.
    { name: 'later-page', streams: [plain('token='), plain('syntheticPrivate123. Visible.')], start: 2, preserve: 'Visible.', absent: 'syntheticPrivate123', marker: true },
    // Pages are whole: a later page past the text limit is not returned at all; the call stops before it and names it.
    { name: 'budget-stop', streams: [`BT /F1 0.001 Tf 30 700 Td (Visible. ${'x'.repeat(60000)}) Tj ET`, `BT /F2 0.001 Tf 30 700 Td (Private123 ${'y'.repeat(65536)}) Tj ET`], preserve: 'Visible.', absent: 'Private123', nextPage: 2, notice: 'Stopped at the per-call text limit; continue with start_page 2.' },
    // The call's first page past the text limit is withheld whole and counts as read.
    { name: 'budget-withheld', streams: [`BT /F1 0.001 Tf 30 700 Td (Visible. ${'x'.repeat(70000)}) Tj ET`], exact: '', notice: 'Page 1 is longer than one call can return, so its text is not included; it counts as read.' },
    // A private key longer than that context, its header on the page before: read from the page
    // after, its body is still recognized and none of the key is returned. The match starts in the
    // context, so its placeholder goes where the page read starts.
    { name: 'long-key', streams: [lines(['Appendix: server key', '-----BEGIN RSA PRIVATE KEY-----', ...keyBody.slice(0, 70)]), lines([...keyBody.slice(70), '-----END RSA PRIVATE KEY-----', 'End of appendix.'])], start: 2, exact: '[redacted]\nEnd of appendix.', absent: [...keyBody.slice(70), 'PRIVATE KEY'] },
    // The same key with a page number or a footer under its first page: the body after it, through
    // the end line, still goes.
    { name: 'long-key-page-number', streams: [lines(['Appendix: server key', '-----BEGIN RSA PRIVATE KEY-----', ...keyBody.slice(0, 70), '1']), lines([...keyBody.slice(70), '-----END RSA PRIVATE KEY-----', 'End of appendix.'])], start: 2, preserve: 'End of appendix.', absent: [...keyBody.slice(70), 'PRIVATE KEY'] },
    { name: 'long-key-footer', streams: [lines(['Appendix: server key', '-----BEGIN RSA PRIVATE KEY-----', ...keyBody.slice(0, 70), 'Page 1 of 2']), lines([...keyBody.slice(70), '-----END RSA PRIVATE KEY-----', 'End of appendix.'])], start: 2, preserve: 'End of appendix.', absent: [...keyBody.slice(70), 'PRIVATE KEY'] },
    // A key across three pages, each with a footer, a running header or neither: whichever pages
    // are read, with the pages around them as context, no run of a key line is returned.
    ...['footer', 'header', 'none'].flatMap(layout => [[1, 3], [1, 2], [2, 2], [2, 3], [3, 3]].map(([first, last]) => ({
      name: `three-page-key-${layout}-${first}-${last}`,
      streams: [
        ['Appendix: server key', '-----BEGIN RSA PRIVATE KEY-----', ...keyBody.slice(0, 25)],
        keyBody.slice(25, 50),
        [...keyBody.slice(50), '-----END RSA PRIVATE KEY-----', 'End of appendix.'],
      ].map((page, index) => lines({ footer: [...page, `Page ${index + 1} of 3.`], header: [`Server key, page ${index + 1} of 3`, ...page], none: page }[layout])),
      start: first,
      count: last - first + 1,
      absent: keyBody.map(line => line.slice(0, 40)),
      nextPage: last < 3 ? last + 1 : undefined,
    }))),
    // A range with pages after it names the next one, so the agent can read on.
    { name: 'pages-left', streams: [plain('First page.'), plain('Second page.'), plain('Third page.')], count: 1, exact: 'First page.', nextPage: 2 },
    // A font naming a predefined CJK encoding is read through the bundled CMaps.
    { name: 'cjk-cmap', streams: [`BT /F3 12 Tf 30 700 Td <${Buffer.from('会議は金曜日です', 'utf16le').swap16().toString('hex')}> Tj ET`], exact: '会議は金曜日です' },
  ];
  // Explicit synthetic-file authorization: production consent UI is tested separately.
  for (const item of cases) {
    try { await check(item); }
    catch (error) { throw new Error(`${item.name} (last PDF worker exit ${lastExit}; workers: ${workers.slice(-3).map(events => events.join(', ')).join(' | ')}): ${error}`, { cause: error }); }
  }
  async function check(item) {
    const file = path.join(temporary, item.name + '.pdf');
    fs.writeFileSync(file, fixture(item.streams));
    const prepared = await reader.prepare(file, signal);
    const result = JSON.parse(await prepared.read({ startPage: item.start ?? 1, pageCount: item.count ?? 10 }, signal));
    assert.equal(result.total_pages, item.streams.length, item.name);
    if (item.exact !== undefined) assert.equal(result.document_text, item.exact, item.name);
    if (item.preserve) assert.ok(result.document_text.includes(item.preserve), item.name + ': benign text missing');
    for (const text of [item.absent ?? []].flat()) assert.ok(!result.document_text.includes(text), item.name + ': private or ambiguous text escaped');
    if (item.marker) assert.ok(result.document_text.includes('[redacted]'), item.name + ': no redaction');
    if (item.notice) assert.equal(result.notice, item.notice, item.name);
    assert.equal(result.next_page, item.nextPage ?? null, item.name);
  }
  for (let attempt = 0; children.size && attempt < 100; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(children.size, 0, 'PDF worker did not exit');
}).then(() => finish(), finish);
