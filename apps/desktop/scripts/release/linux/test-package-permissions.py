# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at https://mozilla.org/MPL/2.0/.
"""Exercise the packaging entry point against extracted runtime permission fixtures, and its stops."""
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
import zipfile


PACKAGE = Path(__file__).with_name('package.sh')


class PackagePermissionTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='voice-package-permissions-')
        self.addCleanup(self.temp.cleanup)
        # Resolved: package.sh sees the real path ($PWD), which on macOS is under /private.
        self.root = Path(self.temp.name).resolve()
        self.app = self.root / 'apps/desktop'
        self.runtime = self.app / 'node_modules/electron/dist'
        self.runtime.mkdir(parents=True)
        self.bin = self.root / 'bin'
        self.bin.mkdir()
        self.stub('git', '#!/bin/sh\nprintf test-source\n')
        # Each verification and the install, recorded in order; the verification whose arguments
        # hold VOICE_TEST_FAIL fails.
        self.calls = self.root / 'calls'
        self.stub('python3', '#!/bin/sh\nprintf "python3 %s\\n" "$*" >> "$VOICE_TEST_CALLS"\n'
                  'case " $* " in *" $VOICE_TEST_FAIL "*) exit 1;; esac\n')
        self.stub('sudo', '#!/bin/sh\nprintf "sudo %s\\n" "$*" >> "$VOICE_TEST_CALLS"\n')
        self.stub('node', f'#!{sys.executable}\n' + '''import os, pathlib, stat, sys
app = pathlib.Path.cwd()
runtime = app / 'node_modules/electron/dist'
if '--config.electronDist=' + str(runtime) not in sys.argv:
    sys.exit(88)
if runtime.is_symlink() or not runtime.is_dir():
    sys.exit(87)
for path in [runtime, *runtime.rglob('*')]:
    if not path.is_symlink() and stat.S_IMODE(path.stat().st_mode) & 0o022:
        print('Writable runtime reached archive builder:', path.name, file=sys.stderr)
        sys.exit(86)
release = app / 'release'
release.mkdir(exist_ok=True)
arch = os.environ['TARGET_ARCH']
deb_arch = 'amd64' if arch == 'x64' else arch
(release / f'TabMail-Voice-1.2.3-linux-{deb_arch}.deb').write_bytes(b'synthetic archive')
image_arch = 'x86_64' if arch == 'x64' else arch
(release / f'TabMail-Voice-1.2.3-linux-{image_arch}.AppImage').write_bytes(b'synthetic image')
''')

    def stub(self, name, text):
        path = self.bin / name
        path.write_text(text)
        path.chmod(0o755)

    def run_package(self, arch='arm64', sha='test-source', fail='no-such-argument'):
        modules = os.environ.get('VOICE_BUILDER_MODULES')
        if modules:
            node = os.environ.get('VOICE_TEST_NODE') or shutil.which('node')
            if not node:
                raise RuntimeError('Real staging requires node on PATH or VOICE_TEST_NODE')
            helper = PACKAGE.with_name('test-stage-runtime.cjs')
            self.stub('node', f'#!/bin/sh\nexec "{node}" "{helper}" "$@"\n')
            archive = self.root / 'runtime.zip'
            with zipfile.ZipFile(archive, 'w') as fixture:
                for name, mode in [('resources.pak', 0o666), ('electron', 0o777)]:
                    item = zipfile.ZipInfo(name)
                    item.create_system = 3
                    item.external_attr = (0o100000 | mode) << 16
                    fixture.writestr(item, b'fallback archive fixture')
        return subprocess.run(['/bin/bash', str(PACKAGE)], cwd=self.root,
                              env={'PATH': f'{self.bin}:/usr/bin:/bin',
                                   'TARGET_ARCH': arch, 'GITHUB_SHA': sha,
                                   'VOICE_VERSION': '1.2.3', 'VOICE_TEST_CALLS': str(self.calls),
                                   'VOICE_TEST_FAIL': fail,
                                   **({'VOICE_BUILDER_MODULES': modules, 'VOICE_FIXTURE_ZIP': str(archive)} if modules else {})}, capture_output=True, text=True)

    def test_writable_archive_entries_are_safe_before_either_builder_runs(self):
        directory = self.runtime / 'locales'
        directory.mkdir()
        data = directory / 'en-US.pak'
        data.write_bytes(b'synthetic locale bytes')
        executable = self.runtime / 'electron'
        executable.write_bytes(b'synthetic executable bytes')
        for arch in ['arm64', 'x64']:
            with self.subTest(arch=arch):
                self.runtime.chmod(0o777)
                directory.chmod(0o777)
                data.chmod(0o666)
                executable.chmod(0o777)
                result = self.run_package(arch)
                self.assertEqual(result.returncode, 0, result.stderr)
                for path in [self.runtime, directory, data, executable]:
                    self.assertEqual(stat.S_IMODE(path.stat().st_mode) & 0o022, 0)
                self.assertEqual(data.read_bytes(), b'synthetic locale bytes')
                self.assertEqual(executable.read_bytes(), b'synthetic executable bytes')
                self.assertEqual(stat.S_IMODE(data.stat().st_mode), 0o644)
                self.assertEqual(stat.S_IMODE(executable.stat().st_mode), 0o755)

    def test_read_only_and_executable_owner_permissions_are_preserved(self):
        data = self.runtime / 'resources.pak'
        data.write_bytes(b'data')
        data.chmod(0o444)
        executable = self.runtime / 'electron'
        executable.write_bytes(b'executable')
        executable.chmod(0o555)
        result = self.run_package()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(stat.S_IMODE(data.stat().st_mode), 0o444)
        self.assertEqual(stat.S_IMODE(executable.stat().st_mode), 0o555)

    def test_links_do_not_change_files_or_directories_outside_runtime(self):
        outside = self.root / 'outside'
        outside.mkdir()
        outside.chmod(0o777)
        data = outside / 'data'
        data.write_bytes(b'outside bytes')
        data.chmod(0o666)
        (self.runtime / 'linked-file').symlink_to(data)
        (self.runtime / 'linked-directory').symlink_to(outside, target_is_directory=True)
        result = self.run_package()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(stat.S_IMODE(outside.stat().st_mode), 0o777)
        self.assertEqual(stat.S_IMODE(data.stat().st_mode), 0o666)
        self.assertEqual(data.read_bytes(), b'outside bytes')

    def test_missing_runtime_fails_without_producing_archives(self):
        shutil.rmtree(self.runtime)
        result = self.run_package()
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse((self.app / 'release').exists())

    def test_another_commit_is_refused_before_anything_is_built(self):
        result = self.run_package(sha='another-commit')
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse((self.app / 'release').exists())
        self.assertFalse(self.calls.exists())

    def test_each_verification_stops_the_packaging(self):
        """The .deb, then the AppImage, then the installed files: each verification that fails stops
        the script there, so nothing after it runs and nothing is handed on."""
        checks = str(self.app / 'scripts/release/linux/verify.py')
        deb = str(self.app / 'release/TabMail-Voice-1.2.3-linux-arm64.deb')
        appimage = str(self.app / 'release/TabMail-Voice-1.2.3-linux-arm64.AppImage')
        steps = [f'python3 {checks} {deb} {self.app} arm64',
                 f'python3 {checks} --appimage {appimage} {self.app} arm64',
                 f'sudo apt-get install -y {deb}',
                 f'python3 {checks} {deb} {self.app} arm64 --installed']
        result = self.run_package()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.calls.read_text().splitlines(), steps)
        for fail, ran in [(deb, 1), ('--appimage', 2), ('--installed', 4)]:
            with self.subTest(fail=fail):
                self.calls.unlink()
                result = self.run_package(fail=fail)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(self.calls.read_text().splitlines(), steps[:ran])


if __name__ == '__main__':
    unittest.main()
