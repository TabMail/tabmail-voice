// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

// Exercise the installed builder's real runtime staging, without building native binaries.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const modules = process.env.VOICE_BUILDER_MODULES;
const electronGet = require(path.join(modules, 'app-builder-lib/out/util/electronGet.js'));
const {createElectronFrameworkSupport} = require(path.join(modules, 'app-builder-lib/out/electron/ElectronFramework.js'));
const {Platform} = require(path.join(modules, 'app-builder-lib/out/index.js'));
const app = process.cwd();
const arch = process.env.TARGET_ARCH;
const prefix = '--config.electronDist=';
const selection = process.argv.find(value => value.startsWith(prefix));
const config = {electronVersion: '45.2.1', ...(selection ? {electronDist: selection.slice(prefix.length)} : {})};
// Only the download transport is replaced; extraction/copying is the real builder implementation.
electronGet.downloadElectronArtifactZip = async () => process.env.VOICE_FIXTURE_ZIP;
const packager = {config, platform: Platform.LINUX, projectDir: app, appInfo: {type: 'commonjs'},
  info: {getWorkspaceRoot: async () => app}, getElectronSrcDir: value => value,
  getElectronDestinationDir: value => value};
(async () => {
  const out = path.join(app, 'release', arch === 'x64' ? 'linux-unpacked' : 'linux-arm64-unpacked');
  const framework = await createElectronFrameworkSupport(config, packager);
  await framework.prepareApplicationStageDirectory({packager, appOutDir: out, platformName: 'linux', arch});
  const sourceRoot = path.join(app, 'node_modules/electron/dist');
  function entries(root, relative = '') {
    return fs.readdirSync(path.join(root, relative)).sort().flatMap(name => {
      const entry = path.join(relative, name);
      const metadata = fs.lstatSync(path.join(root, entry));
      return [entry, ...(metadata.isDirectory() ? entries(root, entry) : [])];
    });
  }
  assert.deepEqual(entries(out), entries(sourceRoot), 'Staged runtime must contain every source entry');
  function inspect(directory) {
    for (const name of fs.readdirSync(directory)) {
      const file = path.join(directory, name);
      const metadata = fs.lstatSync(file);
      if (metadata.isSymbolicLink()) {
        assert.equal(fs.readlinkSync(file), fs.readlinkSync(path.join(sourceRoot, path.relative(out, file))));
        continue;
      }
      assert.equal(metadata.mode & 0o022, 0, `Writable staged payload: ${name}`);
      if (metadata.isDirectory()) inspect(file);
      else {
        const relative = path.relative(out, file);
        const source = path.join(app, 'node_modules/electron/dist', relative);
        assert.deepEqual(fs.readFileSync(file), fs.readFileSync(source));
        assert.equal(metadata.mode & 0o777, fs.statSync(source).mode & 0o777);
      }
    }
  }
  inspect(out);
  const debArch = arch === 'x64' ? 'amd64' : arch;
  const imageArch = arch === 'x64' ? 'x86_64' : arch;
  fs.writeFileSync(path.join(app, `release/TabMail-Voice-1.2.3-linux-${debArch}.deb`), 'synthetic');
  fs.writeFileSync(path.join(app, `release/TabMail-Voice-1.2.3-linux-${imageArch}.AppImage`), 'synthetic');
})().catch(error => {process.stderr.write(`${error.stack ?? error}\n`); process.exitCode = 1;});
