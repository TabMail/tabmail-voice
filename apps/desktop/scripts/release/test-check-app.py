# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at https://mozilla.org/MPL/2.0/.
"""Each refusal of the release's app checks beside the built app passing, on fixture apps with real
Mach-O binaries (macOS: clang and lipo): python3 scripts/release/test-check-app.py"""
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
import plistlib
import re
import shutil
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).with_name('check-app.py')
spec = spec_from_file_location('check_app', SCRIPT)
check = module_from_spec(spec)
spec.loader.exec_module(check)

FEED = 'https://cdn.tabmail.ai/releases/voice'
# What electron-builder writes from electron-builder.json's `publish` (the Windows one names the publisher).
MAC_SETTINGS = f'provider: generic\nurl: {FEED}/macos\nuseMultipleRangeRequest: false\nupdaterCacheDirName: tabmail-voice-updater\n'


def windows_settings(arch, publisher='publisherName:\n  - Lisem AI LTD\n'):
    return f'provider: generic\nurl: {FEED}/windows-{arch}\nuseMultipleRangeRequest: false\n{publisher}updaterCacheDirName: tabmail-voice-updater\n'


class MacTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='voice-check-app-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        source = self.root / 'fixture.c'
        source.write_text('int synthetic_component(void) { return 7; }\n')
        self.binaries = {}
        for arch in ['arm64', 'x86_64']:
            binary = self.root / (arch + '.o')
            subprocess.run(['/usr/bin/clang', '-target', arch + '-apple-macos15.0', '-c', str(source), '-o', str(binary)], check=True)
            self.binaries[arch] = binary
        universal = self.root / 'universal.o'
        subprocess.run(['/usr/bin/lipo', '-create', *map(str, self.binaries.values()), '-output', str(universal)], check=True)
        self.binaries['universal'] = universal
        self.app = self.root / 'TabMail Voice.app'

    def component(self, relative, arch):
        path = self.app / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(self.binaries[arch], path)
        return path

    def build(self, target):
        """The app as electron-builder builds it for `target`: its main executable, the helpers and every
        other Mach-O file with the app's architectures, both keychain folders universal, Info.plist and
        the update settings."""
        if self.app.exists():
            shutil.rmtree(self.app)
        native = {'arm64': 'arm64', 'x64': 'x86_64', 'universal': 'universal'}[target]
        self.component('Contents/MacOS/TabMail Voice', native)
        for helper in check.MAC_HELPERS:
            self.component('Contents/Resources/helpers/' + helper, native)
        self.component('Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework', native)
        for folder in check.KEYRINGS:
            self.component(f'Contents/Resources/app.asar.unpacked/node_modules/@napi-rs/{folder}/keyring.node', 'universal')
        (self.app / 'Contents/Resources/app.asar.unpacked/node_modules/@napi-rs/canvas-free').mkdir()
        self.info = {'CFBundleShortVersionString': '1.2.3', 'ElectronSquirrelPreventDowngrades': True}
        self.write_info()
        (self.app / 'Contents/Resources/app-update.yml').write_text(MAC_SETTINGS)

    def write_info(self):
        with (self.app / 'Contents/Info.plist').open('wb') as stream:
            plistlib.dump(self.info, stream)

    def check(self, target, version='1.2.3'):
        check.check_macos(self.app, target, version)

    def test_the_built_app_passes_for_each_target(self):
        for target in ['arm64', 'x64', 'universal']:
            with self.subTest(target=target):
                self.build(target)
                self.check(target)

    def test_the_update_settings(self):
        settings = self.app / 'Contents/Resources/app-update.yml'
        cases = [
            # A `--dir` build: electron-builder writes no update settings.
            ('No update settings', lambda: settings.unlink()),
            ('No update settings', lambda: (settings.unlink(), settings.symlink_to(self.root / 'fixture.c'))),
            (f'{FEED}/macos', lambda: settings.write_text(MAC_SETTINGS.replace('/macos\n', '/macos-arm64\n'))),
            (f'{FEED}/macos', lambda: settings.write_text(MAC_SETTINGS.replace('cdn.tabmail.ai', 'cdn.example.com'))),
            ('the generic provider', lambda: settings.write_text(MAC_SETTINGS.replace('provider: generic', 'provider: github'))),
            ('the download cache', lambda: settings.write_text(MAC_SETTINGS.replace('updaterCacheDirName: tabmail-voice-updater\n', ''))),
        ]
        for error, change in cases:
            with self.subTest(error=error):
                self.build('arm64')
                change()
                with self.assertRaisesRegex(ValueError, error):
                    self.check('arm64')

    def test_the_version_and_downgrades(self):
        cases = [
            ('not version 1.2.3', lambda info: info.update(CFBundleShortVersionString='1.2.4')),
            ('not version 1.2.3', lambda info: info.pop('CFBundleShortVersionString')),
            ('refuse downgrades', lambda info: info.update(ElectronSquirrelPreventDowngrades=False)),
            ('refuse downgrades', lambda info: info.update(ElectronSquirrelPreventDowngrades='true')),
            ('refuse downgrades', lambda info: info.pop('ElectronSquirrelPreventDowngrades')),
        ]
        for error, change in cases:
            with self.subTest(error=error):
                self.build('arm64')
                change(self.info)
                self.write_info()
                with self.assertRaisesRegex(ValueError, error):
                    self.check('arm64')

    def test_the_helpers_are_exactly_the_apps(self):
        helpers = self.app / 'Contents/Resources/helpers'
        cases = [
            ('helpers are', lambda: self.component('Contents/Resources/helpers/voice-extra', 'arm64')),
            ('helpers are', lambda: (helpers / 'voice-memory').unlink()),
            # A hidden file is a file the app would ship.
            ('helpers are', lambda: (helpers / '.DS_Store').write_bytes(b'synthetic')),
            ('helpers are', lambda: shutil.rmtree(helpers)),
            ('voice-hotkey is not', lambda: self.component('Contents/Resources/helpers/voice-hotkey', 'x86_64')),
            # More than the app's architectures is refused too: each helper is built for this app.
            ('voice-hotkey is not', lambda: self.component('Contents/Resources/helpers/voice-hotkey', 'universal')),
            ('voice-hotkey is not', lambda: ((helpers / 'voice-hotkey').unlink(), (helpers / 'voice-hotkey').mkdir())),
            # A link to another helper is refused, though the file it names has the right architectures.
            ('voice-hotkey is not', lambda: ((helpers / 'voice-hotkey').unlink(), (helpers / 'voice-hotkey').symlink_to('voice-macos'))),
        ]
        for error, change in cases:
            with self.subTest(error=error):
                self.build('arm64')
                change()
                with self.assertRaisesRegex(ValueError, error):
                    self.check('arm64')

    def test_the_main_executable_has_exactly_the_apps_architectures(self):
        for target, other in [('arm64', 'universal'), ('x64', 'arm64'), ('universal', 'arm64')]:
            with self.subTest(target=target):
                self.build(target)
                self.component('Contents/MacOS/TabMail Voice', other)
                with self.assertRaisesRegex(ValueError, 'The app is not'):
                    self.check(target)

    def test_both_keychain_folders_each_universal(self):
        modules = self.app / 'Contents/Resources/app.asar.unpacked/node_modules/@napi-rs'
        cases = [
            ('keychain binaries are', lambda: shutil.rmtree(modules / 'keyring-darwin-x64')),
            ('keychain binaries are', lambda: self.component('Contents/Resources/app.asar.unpacked/node_modules/@napi-rs/keyring-darwin-universal/keyring.node', 'universal')),
            ('keyring-darwin-arm64 has no binary', lambda: (modules / 'keyring-darwin-arm64/keyring.node').unlink()),
            ('keyring-darwin-x64/keyring.node is not universal', lambda: self.component('Contents/Resources/app.asar.unpacked/node_modules/@napi-rs/keyring-darwin-x64/keyring.node', 'x86_64')),
            ('keyring-darwin-arm64/extra.node is not universal', lambda: self.component('Contents/Resources/app.asar.unpacked/node_modules/@napi-rs/keyring-darwin-arm64/extra.node', 'arm64')),
        ]
        for error, change in cases:
            with self.subTest(error=error):
                self.build('arm64')
                change()
                with self.assertRaisesRegex(ValueError, error):
                    self.check('arm64')

    def test_every_other_macho_file_has_the_apps_architectures(self):
        for target, other in [('arm64', 'x86_64'), ('x64', 'arm64'), ('universal', 'arm64')]:
            with self.subTest(target=target):
                self.build(target)
                self.component('Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework', other)
                with self.assertRaisesRegex(ValueError, 'Electron Framework lacks'):
                    self.check(target)

    def test_the_command_checks_everything_before_it_passes(self):
        """The command a release runs: the built app passes with its one line, and an unexpected
        component of another architecture anywhere in the app stops it, named, with no pass line."""
        for target, other in [('arm64', 'x86_64'), ('x64', 'arm64'), ('universal', 'x86_64')]:
            with self.subTest(target=target):
                self.build(target)
                command = [sys.executable, '-I', str(SCRIPT), 'macos', str(self.app), target, '1.2.3']
                good = subprocess.run(command, capture_output=True, text=True)
                self.assertEqual(good.returncode, 0, good.stdout + good.stderr)
                self.assertIn('passes its checks', good.stdout)
                self.component('Contents/Resources/unexpected.node', other)
                bad = subprocess.run(command, capture_output=True, text=True)
                self.assertNotEqual(bad.returncode, 0)
                self.assertIn('unexpected.node', bad.stderr)
                self.assertNotIn('passes its checks', bad.stdout)

    def test_the_command_refuses_other_arguments(self):
        self.build('arm64')
        for arguments in [['macos', str(self.app), 'arm64'], ['macos', str(self.app), 'arm64', 'v1.2.3'],
                          ['macos', str(self.app), 'arm64', '1.2.3-beta'], ['macos', str(self.app), 'x86_64', '1.2.3'],
                          ['linux', str(self.app), 'x64'], ['windows', str(self.app), 'universal'],
                          ['windows', str(self.app), 'x64', 'extra']]:
            with self.subTest(arguments=arguments):
                result = subprocess.run([sys.executable, '-I', str(SCRIPT), *arguments], capture_output=True, text=True)
                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn('passes its checks', result.stdout)
                # Refused by the argument check itself, not by a check of the app.
                self.assertIn('check-app.py macos <TabMail Voice.app>', result.stderr)

    def test_the_helpers_are_the_ones_the_build_makes(self):
        desktop = SCRIPT.parents[2]
        built = (desktop / 'scripts/macos/build-native.mts').read_text(encoding='utf-8')
        listed = re.search(r'^const helpers = \[([^\]]*)\];$', built, re.M)
        self.assertIsNotNone(listed)
        names = re.findall(r'"([^"]+)"', listed.group(1))
        self.assertIn('`voice-memory`', (desktop / 'scripts/memory-helper.mts').read_text(encoding='utf-8'))
        self.assertEqual(check.MAC_HELPERS, sorted([*names, 'voice-memory']))


class WindowsTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='voice-check-app-')
        self.addCleanup(self.temp.cleanup)
        self.unpacked = Path(self.temp.name) / 'win-unpacked'
        (self.unpacked / 'resources').mkdir(parents=True)
        self.settings = self.unpacked / 'resources/app-update.yml'

    def test_the_built_app_passes_for_each_architecture(self):
        for arch in ['x64', 'arm64']:
            for newline in ['\n', '\r\n']:
                with self.subTest(arch=arch, newline=repr(newline)):
                    self.settings.write_text(windows_settings(arch).replace('\n', newline), newline='')
                    check.check_windows(self.unpacked, arch)

    def test_the_update_settings(self):
        cases = [
            ('No update settings', None),
            (f'{FEED}/windows-x64', windows_settings('arm64')),
            ('the generic provider', windows_settings('x64').replace('provider: generic', 'provider: github')),
            ('the download cache', windows_settings('x64').replace('updaterCacheDirName: tabmail-voice-updater\n', '')),
            ('exactly one publisher', windows_settings('x64', '')),
            ('exactly one publisher', windows_settings('x64', 'publisherName:\n  - Lisem AI LTD\n  - Other Synthetic Publisher\n')),
            ('exactly one publisher', windows_settings('x64', 'publisherName:\n  - Other Synthetic Publisher\n  - Lisem AI LTD\n')),
            ('exactly one publisher', windows_settings('x64', 'publisherName:\n  - Other Synthetic Publisher\n')),
        ]
        for error, text in cases:
            with self.subTest(error=error, text=text):
                self.settings.unlink(missing_ok=True)
                if text is not None:
                    self.settings.write_text(text)
                with self.assertRaisesRegex(ValueError, error):
                    check.check_windows(self.unpacked, 'x64')

    def test_the_command(self):
        self.settings.write_text(windows_settings('arm64'))
        command = [sys.executable, '-I', str(SCRIPT), 'windows', str(self.unpacked)]
        good = subprocess.run([*command, 'arm64'], capture_output=True, text=True)
        self.assertEqual(good.returncode, 0, good.stdout + good.stderr)
        self.assertIn('passes its checks', good.stdout)
        bad = subprocess.run([*command, 'x64'], capture_output=True, text=True)
        self.assertNotEqual(bad.returncode, 0)
        self.assertIn(f'{FEED}/windows-x64', bad.stderr)
        self.assertNotIn('passes its checks', bad.stdout)


if __name__ == '__main__':
    unittest.main()
