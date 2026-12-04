# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at https://mozilla.org/MPL/2.0/.
"""The Linux packages' checks (verify.py) against real Debian archives and AppImage fixtures, offline:
python3 scripts/release/linux/test-verify.py"""
import contextlib
import gzip
import io
from unittest.mock import patch
import runpy
import verify as verifier
import shutil
import json
import sys
from pathlib import Path
import subprocess
import tempfile
import unittest
import zlib
from verify import verify


def deflate(data):
    compressor = zlib.compressobj(wbits=-zlib.MAX_WBITS)
    return compressor.compress(data) + compressor.flush()


def synthetic_appimage(path, body=b'runtime and squashfs'):
    """An AppImage as the checks read it: its body, then the raw-deflated block map electron-builder
    appends and that map's size in four big-endian bytes."""
    blockmap = deflate(json.dumps({'version': '2', 'files': [{'name': 'file', 'offset': 0, 'checksums': ['c2hh'], 'sizes': [len(body)]}]}).encode())
    path.write_bytes(body + blockmap + len(blockmap).to_bytes(4, 'big'))
    path.chmod(0o755)
    return len(blockmap)


class ReleaseTests(unittest.TestCase):
    # The apt keyring the synthetic package carries.
    keyring = b'synthetic keyring'

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.app = self.root / 'app'
        self.payload = self.root / 'payload'
        self.app.mkdir()
        (self.app / 'package.json').write_text('{"version":"1.2.3"}')
        self.package = self.root / 'TabMail-Voice-1.2.3-linux-arm64.deb'
        (self.payload / 'DEBIAN').mkdir(parents=True)
        (self.payload / 'DEBIAN/control').write_text('Package: tabmail-voice\nVersion: 1.2.3\nArchitecture: arm64\nMaintainer: Synthetic <test@example.invalid>\nDescription: Synthetic package\n')
        files = {'opt/TabMail Voice/resources/app.asar': (None, b'asar'),
                 'opt/TabMail Voice/tabmail-voice': (None, b'program'),
                 'opt/TabMail Voice/resources/icon.png': ('resources/icon.png', b'icon'),
                 'usr/share/icons/hicolor/256x256/apps/tabmail-voice.png': ('resources/linux/icons/256x256.png', b'icon'),
                 'usr/share/applications/ai.tabmail.voice.desktop': (None, b'Icon=tabmail-voice\nExec=tabmail-voice --ozone-platform=x11\n'),
                 verifier.SOURCES: ('resources/linux/tabmail-voice.sources', b'Types: deb\n'),
                 verifier.KEYRING: ('resources/linux/tabmail-voice-archive-keyring.gpg', self.keyring)}
        for name in ['voice-hotkey', 'voice-linux', 'voice-files', 'voice-productivity']:
            files[f'opt/TabMail Voice/resources/helpers/{name}'] = (f'dist/helpers/{name}', b'helper')
        for name, content in [('extension.js', b'extension'), ('metadata.json', b'{"uuid":"voice-caret@tabmail.ai"}')]:
            for prefix in ['usr/share/gnome-shell/extensions', 'opt/TabMail Voice/resources/linux/gnome']:
                files[f'{prefix}/voice-caret@tabmail.ai/{name}'] = (f'native/linux/gnome/voice-caret@tabmail.ai/{name}', content)
        for name, (source, content) in files.items():
            path = self.payload / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(content)
            path.chmod(0o755)
            if source:
                path = self.app / source
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(content)
        (self.payload / 'DEBIAN/conffiles').write_text(f'/{verifier.SOURCES}\n/{verifier.KEYRING}\n')

    def build(self):
        subprocess.run(['dpkg-deb', '--build', '--root-owner-group', str(self.payload), str(self.package)], check=True, stdout=subprocess.DEVNULL)

    def test_complete_installer(self):
        self.build()
        self.assertEqual(len(verify(self.package, self.app, 'arm64')), 15)

    def test_missing_system_extension(self):
        (self.payload / 'usr/share/gnome-shell/extensions/voice-caret@tabmail.ai/extension.js').unlink()
        self.build()
        with self.assertRaisesRegex(ValueError, 'Missing package files'):
            verify(self.package, self.app, 'arm64')

    def test_stale_extension(self):
        (self.payload / 'usr/share/gnome-shell/extensions/voice-caret@tabmail.ai/extension.js').write_text('stale')
        self.build()
        with self.assertRaisesRegex(ValueError, 'differs from build'):
            verify(self.package, self.app, 'arm64')

    def test_apt_source_and_keyring(self):
        source = self.payload / verifier.SOURCES
        keyring = self.payload / verifier.KEYRING
        conffiles = self.payload / 'DEBIAN/conffiles'
        other = self.payload / 'etc/other.conf'
        def another_conffile():
            other.write_text('other')
            conffiles.write_text('/etc/other.conf\n')
        def remove(path):
            # dpkg-deb refuses to build a package whose conffile is missing, so it goes from the list too.
            path.unlink()
            conffiles.write_text(''.join(f'/{name}\n' for name in [verifier.SOURCES, verifier.KEYRING] if (self.payload / name).exists()))
        cases = [
            ('Missing package files', lambda: remove(source)),
            ('Missing package files', lambda: remove(keyring)),
            ('differs from build', lambda: source.write_text('Types: deb\nURIs: http://example.invalid\n')),
            ('differs from build', lambda: keyring.write_bytes(b'another keyring')),
            ('not conffiles', lambda: conffiles.unlink()),
            ('not conffiles', another_conffile),
            ('not conffiles', lambda: conffiles.write_text(f'/{verifier.SOURCES}\n')),
            ('not conffiles', lambda: conffiles.write_text(f'/{verifier.KEYRING}\n')),
            ('not conffiles', lambda: (another_conffile(), conffiles.write_text(f'/{verifier.SOURCES}\n/{verifier.KEYRING}\n/etc/other.conf\n'))),
        ]
        for index, (error, change) in enumerate(cases):
            with self.subTest(case=index, error=error):
                source.write_bytes(b'Types: deb\n')
                keyring.write_bytes(self.keyring)
                conffiles.write_text(f'/{verifier.SOURCES}\n/{verifier.KEYRING}\n')
                other.unlink(missing_ok=True)
                change()
                self.build()
                with self.assertRaisesRegex(ValueError, error):
                    verify(self.package, self.app, 'arm64')

    def test_the_recheck_needs_no_build(self):
        """The attest job's recheck: the tag's checkout has no dist/, so the helpers are only present and
        executable; everything else the checkout holds is compared byte for byte."""
        self.build()
        shutil.rmtree(self.app / 'dist')
        with self.assertRaises(FileNotFoundError):
            verify(self.package, self.app, 'arm64')
        self.assertEqual(len(verify(self.package, self.app, 'arm64', recheck=True)), 15)

    def test_the_recheck_refuses_another_keyring_source_or_extension(self):
        cases = [(verifier.KEYRING, self.keyring + b' and an extra key'), (verifier.SOURCES, b'Types: deb\nURIs: http://example.invalid\n'),
                 ('usr/share/gnome-shell/extensions/voice-caret@tabmail.ai/extension.js', b'stale'),
                 ('usr/share/icons/hicolor/256x256/apps/tabmail-voice.png', b'another icon')]
        for name, content in cases:
            with self.subTest(name=name):
                path = self.payload / name
                original = path.read_bytes()
                path.write_bytes(content)
                self.build()
                with self.assertRaisesRegex(ValueError, 'differs from build'):
                    verify(self.package, self.app, 'arm64', recheck=True)
                path.write_bytes(original)

    def test_the_recheck_still_refuses_a_helper_that_is_writable_or_not_executable(self):
        helper = self.payload / 'opt/TabMail Voice/resources/helpers/voice-linux'
        for mode, error in [(0o777, 'World-writable payload'), (0o644, 'Helper is not executable')]:
            with self.subTest(error=error):
                helper.chmod(mode)
                self.build()
                with self.assertRaisesRegex(ValueError, error):
                    verify(self.package, self.app, 'arm64', recheck=True)
        helper.chmod(0o755)

    def test_a_desktop_entry_without_its_launch_argument_or_icon_is_refused(self):
        desktop = self.payload / 'usr/share/applications/ai.tabmail.voice.desktop'
        for content in [b'Icon=tabmail-voice\nExec=tabmail-voice\n', b'Exec=tabmail-voice --ozone-platform=x11\n']:
            desktop.write_bytes(content)
            self.build()
            for recheck in [False, True]:
                with self.subTest(content=content, recheck=recheck):
                    with self.assertRaisesRegex(ValueError, 'Desktop identity or launch arguments missing'):
                        verify(self.package, self.app, 'arm64', recheck=recheck)

    def test_a_wrong_extension_uuid_is_refused_even_when_the_checkout_has_it_too(self):
        """The UUID is checked on its own: the package's metadata.json equals the checkout's, both wrong."""
        wrong = b'{"uuid":"another@example.invalid"}'
        (self.app / 'native/linux/gnome/voice-caret@tabmail.ai/metadata.json').write_bytes(wrong)
        for prefix in ['usr/share/gnome-shell/extensions', 'opt/TabMail Voice/resources/linux/gnome']:
            (self.payload / prefix / 'voice-caret@tabmail.ai/metadata.json').write_bytes(wrong)
        self.build()
        for recheck in [False, True]:
            with self.subTest(recheck=recheck):
                with self.assertRaisesRegex(ValueError, 'Wrong GNOME extension UUID'):
                    verify(self.package, self.app, 'arm64', recheck=recheck)

    def test_world_writable_files_are_refused(self):
        for name in [verifier.SOURCES, verifier.KEYRING, 'opt/TabMail Voice/resources/helpers/voice-linux']:
            with self.subTest(name=name):
                path = self.payload / name
                path.chmod(0o666)
                self.build()
                with self.assertRaisesRegex(ValueError, 'World-writable payload'):
                    verify(self.package, self.app, 'arm64')
                path.chmod(0o755)

    def test_wrong_architecture(self):
        self.build()
        with self.assertRaisesRegex(ValueError, 'Architecture mismatch'):
            verify(self.package, self.app, 'x64')

    def installed_payload(self, arch="arm64"):
        original_path = Path
        def rooted(*args):
            return self.payload if args == ('/',) else original_path(*args)
        with patch.object(verifier, 'Path', rooted):
            return verify(self.package, self.app, arch, installed=True)

    def test_installed_payload_matches_or_refuses(self):
        self.build()
        expected = verify(self.package, self.app, 'arm64')
        self.assertEqual(self.installed_payload(), expected)
        target = self.payload / 'opt/TabMail Voice/resources/helpers/voice-linux'
        target.write_bytes(b'stale installed helper')
        with self.assertRaisesRegex(ValueError, 'Installed file differs'):
            self.installed_payload()
        target.unlink()
        with self.assertRaises(FileNotFoundError):
            self.installed_payload()


def elf(machine, interpreter):
    """A 64-bit little-endian ELF header and program header table, with a PT_INTERP entry or not."""
    entries = [1, 3] if interpreter else [1, 6]
    header = bytearray(64)
    header[:6] = b'\x7fELF\x02\x01'
    header[18:20] = machine.to_bytes(2, 'little')
    header[32:40] = (64).to_bytes(8, 'little')
    header[54:56] = (56).to_bytes(2, 'little')
    header[56:58] = len(entries).to_bytes(2, 'little')
    return bytes(header) + b''.join(kind.to_bytes(4, 'little') + bytes(52) for kind in entries)


# What electron-builder writes in the AppImage from `linux.publish`.
UPDATE_SETTINGS = 'provider: generic\nurl: https://cdn.tabmail.ai/releases/voice/linux-arm64\nuseMultipleRangeRequest: false\nupdaterCacheDirName: tabmail-voice-updater\n'


class AppImageTests(unittest.TestCase):
    """The AppImage's checks before it is published (ADR-DESK-059)."""
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.app = self.root / 'app'
        self.extracted = self.root / 'squashfs-root'
        files = {'resources/icon.png': b'icon', 'resources/linux/icons/256x256.png': b'icon 256',
                 'resources/linux/tabmail-voice-archive-keyring.gpg': b'keyring'}
        for name in verifier.HELPERS:
            files[f'resources/helpers/{name}'] = b'helper'
        for name in ['extension.js', 'metadata.json']:
            files[f'resources/linux/gnome/voice-caret@tabmail.ai/{name}'] = name.encode()
        for name, content in files.items():
            source = self.app / name.replace('resources/helpers/', 'dist/helpers/').replace('resources/linux/gnome/', 'native/linux/gnome/')
            for path in [source, self.extracted / name]:
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(content)
                path.chmod(0o755)
        for name in ['AppRun', 'tabmail-voice', 'resources/app.asar']:
            (self.extracted / name).write_bytes(b'program')
            (self.extracted / name).chmod(0o755)
        (self.extracted / 'ai.tabmail.voice.desktop').write_text('[Desktop Entry]\nExec=AppRun --ozone-platform=x11 %U\nIcon=tabmail-voice\nX-AppImage-Version=1.2.3\n')
        (self.extracted / 'resources/app-update.yml').write_text(UPDATE_SETTINGS)

    def test_the_runtime_is_static_and_for_this_architecture(self):
        path = self.root / 'runtime'
        for arch, machine in [('x64', 0x3E), ('arm64', 0xB7)]:
            path.write_bytes(elf(machine, False))
            verifier.check_runtime(path, arch)
        cases = [(elf(0xB7, True), 'arm64', 'not the static one'), (elf(0x3E, False), 'arm64', 'architecture mismatch'),
                 (b'#!/bin/sh\n' + bytes(64), 'arm64', 'not a 64-bit'), (elf(0xB7, False)[:80], 'arm64', 'not the static one')]
        for data, arch, error in cases:
            with self.subTest(error=error):
                path.write_bytes(data)
                with self.assertRaisesRegex(ValueError, error):
                    verifier.check_runtime(path, arch)

    def test_the_block_map_is_embedded(self):
        path = self.root / 'TabMail.AppImage'
        size = synthetic_appimage(path)
        self.assertEqual(verifier.embedded_blockmap_size(path), size)
        gzipped = gzip.compress(b'{"files": [1]}')
        for data in [b'body' + (1000).to_bytes(4, 'big'), b'body' + deflate(b'not json') + len(deflate(b'not json')).to_bytes(4, 'big'),
                     b'body' + deflate(b'{"files": []}') + len(deflate(b'{"files": []}')).to_bytes(4, 'big'),
                     b'body' + gzipped + len(gzipped).to_bytes(4, 'big'), b'abc']:
            with self.subTest(data=data):
                path.write_bytes(data)
                with self.assertRaisesRegex(ValueError, 'no embedded block map'):
                    verifier.embedded_blockmap_size(path)

    def test_the_payload_is_the_build(self):
        self.assertEqual(len(verifier.check_appimage_payload(self.extracted, self.app, '1.2.3')), 13)
        helper = self.extracted / 'resources/helpers/voice-linux'
        keyring = self.extracted / 'resources/linux/tabmail-voice-archive-keyring.gpg'
        desktop = self.extracted / 'ai.tabmail.voice.desktop'
        settings = self.extracted / 'resources/app-update.yml'
        cases = [
            ('lacks its update settings', lambda: settings.unlink()),
            ('lacks its update settings', lambda: settings.write_text(UPDATE_SETTINGS.replace('updaterCacheDirName: tabmail-voice-updater\n', ''))),
            ('differs from build', lambda: keyring.write_bytes(b'another keyring')),
            ('Missing AppImage file', lambda: keyring.unlink()),
            ('Missing AppImage file', lambda: (keyring.unlink(), keyring.symlink_to(self.app / 'resources/linux/tabmail-voice-archive-keyring.gpg'))),
            ('not executable: resources/helpers/voice-linux', lambda: helper.chmod(0o644)),
            ('not executable: AppRun', lambda: (self.extracted / 'AppRun').chmod(0o644)),
            ('not executable: tabmail-voice', lambda: (self.extracted / 'tabmail-voice').chmod(0o644)),
            ('lacks Exec=AppRun --ozone-platform=x11 %U', lambda: desktop.write_text(desktop.read_text().replace(' --ozone-platform=x11', ''))),
            ('lacks X-AppImage-Version=1.2.3', lambda: desktop.write_text(desktop.read_text().replace('1.2.3', '1.2.2'))),
            ('lacks Icon=tabmail-voice', lambda: desktop.write_text(desktop.read_text().replace('Icon=tabmail-voice', 'Icon=another-app'))),
            ('lacks Icon=tabmail-voice', lambda: desktop.write_text(desktop.read_text().replace('Icon=tabmail-voice\n', ''))),
        ]
        for error, change in cases:
            with self.subTest(error=error):
                keyring.unlink(missing_ok=True)
                keyring.write_bytes(b'keyring')
                settings.write_text(UPDATE_SETTINGS)
                for program in [helper, self.extracted / 'AppRun', self.extracted / 'tabmail-voice']:
                    program.chmod(0o755)
                desktop.write_text('[Desktop Entry]\nExec=AppRun --ozone-platform=x11 %U\nIcon=tabmail-voice\nX-AppImage-Version=1.2.3\n')
                change()
                with self.assertRaisesRegex(ValueError, error):
                    verifier.check_appimage_payload(self.extracted, self.app, '1.2.3')

    def appimage(self, version='1.2.3', arch='arm64'):
        """A correctly named AppImage of the static runtime with its block map, and an extraction by
        its runtime that unpacks the payload in `self.extracted`; records each extraction's command
        and folder."""
        (self.app / 'package.json').write_text(json.dumps({'version': version}))
        path = self.root / verifier.appimage_name(version, arch)
        synthetic_appimage(path, elf(0xB7, False) + b'squashfs')
        self.extractions = []

        def extract(command, cwd, check, stdout):
            self.extractions.append((command, cwd))
            shutil.copytree(self.extracted, Path(cwd) / 'squashfs-root', symlinks=True)
            return subprocess.CompletedProcess(command, 0)
        return path, extract

    def test_a_real_appimage_is_verified_whole(self):
        path, extract = self.appimage()
        with patch('subprocess.run', extract):
            files = verifier.verify_appimage(path, self.app, 'arm64')
        self.assertEqual(files, verifier.check_appimage_payload(self.extracted, self.app, '1.2.3'))
        self.assertEqual(len(files), 13)
        [(command, folder)] = self.extractions
        # Extracted by its own runtime, in a folder of its own that is gone afterwards.
        self.assertEqual(command, [str(path), '--appimage-extract'])
        self.assertFalse(Path(folder).exists())

    def test_the_command_line_reports_the_appimage(self):
        path, extract = self.appimage()
        output = io.StringIO()
        with patch('subprocess.run', extract), patch.object(sys, 'argv', ['verify.py', '--appimage', str(path), str(self.app), 'arm64']), contextlib.redirect_stdout(output):
            runpy.run_path(str(Path(verifier.__file__)), run_name='__main__')
        report = json.loads(output.getvalue())
        self.assertEqual(report, {'files': verifier.check_appimage_payload(self.extracted, self.app, '1.2.3'), 'appImage': path.name})

    def test_the_command_line_verifies_a_package_or_its_installed_files(self):
        """Without `--appimage` it verifies the .deb, and with `--installed` its installed files too,
        and says which it did."""
        calls = []

        def verify(package, app, arch, installed=False):
            calls.append((package, app, arch, installed))
            return {'opt/TabMail Voice/tabmail-voice': 'sha256'}
        package = self.root / 'TabMail-Voice-1.2.3-linux-arm64.deb'
        for flags, installed in [([], False), (['--installed'], True)]:
            with self.subTest(installed=installed):
                calls.clear()
                output = io.StringIO()
                with patch.object(verifier, 'verify', verify), contextlib.redirect_stdout(output):
                    verifier.main([str(package), str(self.app), 'arm64', *flags])
                self.assertEqual(json.loads(output.getvalue()), {'files': {'opt/TabMail Voice/tabmail-voice': 'sha256'}, 'installedPayloadVerified': installed})
                self.assertEqual(calls, [(package.resolve(), self.app.resolve(), 'arm64', installed)])

    def test_the_recheck_reads_the_appimage_and_never_runs_it(self):
        def refuse(*args, **kwargs):
            raise AssertionError('the recheck ran a command')
        path, _ = self.appimage()
        with patch('subprocess.run', refuse), patch('subprocess.Popen', refuse):
            size = verifier.recheck_appimage(path, self.app, 'arm64')
            self.assertEqual(size, verifier.embedded_blockmap_size(path))
            cases = [
                ('Unexpected AppImage name', lambda path: path.rename(path.with_name('TabMail-Voice-1.2.4-linux-arm64.AppImage'))),
                ('not the static one', lambda path: path.write_bytes(elf(0xB7, True) + path.read_bytes()[len(elf(0xB7, False)):])),
                ('architecture mismatch', lambda path: path.write_bytes(elf(0x3E, False) + path.read_bytes()[len(elf(0xB7, False)):])),
                ('no embedded block map', lambda path: path.write_bytes(elf(0xB7, False) + b'squashfs')),
            ]
            for error, change in cases:
                with self.subTest(error=error):
                    path, _ = self.appimage()
                    renamed = change(path)
                    path = renamed if isinstance(renamed, Path) else path
                    with self.assertRaisesRegex(ValueError, error):
                        verifier.recheck_appimage(path, self.app, 'arm64')

    def test_the_command_line_rechecks_without_installing_or_extracting(self):
        calls = []

        def verify(package, app, arch, installed=False, recheck=False):
            calls.append((package, app, arch, installed, recheck))
            return {'opt/TabMail Voice/tabmail-voice': 'sha256'}
        package = self.root / 'TabMail-Voice-1.2.3-linux-arm64.deb'
        output = io.StringIO()
        with patch.object(verifier, 'verify', verify), contextlib.redirect_stdout(output):
            verifier.main(['--recheck', str(package), str(self.app), 'arm64'])
        self.assertEqual(json.loads(output.getvalue()), {'files': {'opt/TabMail Voice/tabmail-voice': 'sha256'}, 'recheck': True})
        self.assertEqual(calls, [(package.resolve(), self.app.resolve(), 'arm64', False, True)])
        path, _ = self.appimage()
        output = io.StringIO()
        with patch('subprocess.run', None), contextlib.redirect_stdout(output):
            verifier.main(['--recheck', '--appimage', str(path), str(self.app), 'arm64'])
        self.assertEqual(json.loads(output.getvalue()), {'appImage': path.name, 'blockMapSize': verifier.embedded_blockmap_size(path)})
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            verifier.main(['--recheck', '--installed', str(package), str(self.app), 'arm64'])

    def test_a_wrong_appimage_is_refused_whole(self):
        def failed(command, **kwargs):
            raise subprocess.CalledProcessError(1, command)
        keyring = self.extracted / 'resources/linux/tabmail-voice-archive-keyring.gpg'
        settings = self.extracted / 'resources/app-update.yml'
        # (error, a change to the AppImage or its payload, whether it is extracted at all)
        cases = [
            ('differs from build', lambda path: keyring.write_bytes(b'another keyring'), True),
            ('lacks its update settings', lambda path: settings.unlink(), True),
            ('returned non-zero exit status 1', None, True),
            ('not the static one', lambda path: path.write_bytes(elf(0xB7, True) + path.read_bytes()[len(elf(0xB7, False)):]), False),
            ('no embedded block map', lambda path: path.write_bytes(elf(0xB7, False) + b'squashfs'), False),
        ]
        for error, change, extracted in cases:
            with self.subTest(error=error):
                keyring.write_bytes(b'keyring')
                settings.write_text(UPDATE_SETTINGS)
                path, extract = self.appimage()
                if change:
                    change(path)
                with patch('subprocess.run', extract if change else failed), self.assertRaisesRegex(Exception, error):
                    verifier.verify_appimage(path, self.app, 'arm64')
                self.assertEqual(len(self.extractions), 1 if extracted and change else 0)

    def test_the_name_is_checked_first(self):
        (self.app / 'package.json').write_text('{"version":"1.2.3"}')
        path = self.root / 'TabMail-Voice-1.2.3-linux-x64.AppImage'
        synthetic_appimage(path)
        with self.assertRaisesRegex(ValueError, 'Unexpected AppImage name'):
            verifier.verify_appimage(path, self.app, 'x64')
        self.assertEqual(verifier.appimage_name('1.2.3', 'x64'), 'TabMail-Voice-1.2.3-linux-x86_64.AppImage')


if __name__ == '__main__':
    unittest.main()
