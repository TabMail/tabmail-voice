# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at https://mozilla.org/MPL/2.0/.
"""Real Mach-O fixtures prove the bundle-wide release architecture guard (check-app.py runs it;
test-check-app.py proves that whole command):
python3 scripts/release/test-macos-architectures.py"""
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from importlib.util import spec_from_file_location, module_from_spec

spec = spec_from_file_location('guard', Path(__file__).with_name('verify-macos-architectures.py'))
guard = module_from_spec(spec)
spec.loader.exec_module(guard)


class ArchitectureTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='voice-architecture-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        source = self.root / 'fixture.c'
        source.write_text('int synthetic_component(void) { return 7; }\n')
        self.binaries = {}
        for arch in ['arm64', 'x86_64']:
            binary = self.root / (arch + '.o')
            subprocess.run(['/usr/bin/clang', '-target', arch + '-apple-macos15.0', '-c', str(source), '-o', str(binary)], check=True)
            self.binaries[arch] = binary
        fat = self.root / 'universal.o'
        subprocess.run(['/usr/bin/lipo', '-create', *map(str, self.binaries.values()), '-output', str(fat)], check=True)
        self.binaries['universal'] = fat
        self.app = self.root / 'Synthetic.app'
        self.main = self.app / 'Contents/MacOS/TabMail Voice'
        self.main.parent.mkdir(parents=True)

    def component(self, relative, arch):
        path = self.app / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(self.binaries[arch], path)
        return path

    def test_valid_app_and_nested_native_component_for_each_target(self):
        for target, arch in [('arm64', 'arm64'), ('x64', 'x86_64'), ('universal', 'universal')]:
            with self.subTest(target=target):
                shutil.copyfile(self.binaries[arch], self.main)
                self.component('Contents/Resources/nested/addon.node', arch)
                (self.app / 'Contents/Resources/readme').write_text('nonbinary fixture')
                self.assertEqual(guard.verify(self.app, target), 2)

    def test_extra_intel_only_component_is_refused_in_native_apps(self):
        for target in ['arm64', 'universal']:
            with self.subTest(target=target):
                shutil.copyfile(self.binaries[target], self.main)
                self.component('Contents/Resources/unexpected/unused.node', 'x86_64')
                with self.assertRaisesRegex(ValueError, 'unused.node'):
                    guard.verify(self.app, target)

    def test_intel_target_refuses_arm_only_component(self):
        shutil.copyfile(self.binaries['x86_64'], self.main)
        self.component('Contents/Resources/extra.node', 'arm64')
        with self.assertRaises(ValueError):
            guard.verify(self.app, 'x64')

    def test_universal_target_requires_both_slices(self):
        shutil.copyfile(self.binaries['universal'], self.main)
        self.component('Contents/Resources/extra.node', 'arm64')
        with self.assertRaises(ValueError):
            guard.verify(self.app, 'universal')

    def test_absent_or_non_macho_main_is_refused(self):
        self.component('Contents/Resources/extra.node', 'universal')
        for content in [None, b'nonbinary']:
            if content is not None:
                self.main.write_bytes(content)
            with self.assertRaisesRegex(ValueError, 'main executable'):
                guard.verify(self.app, 'arm64')

    def test_malformed_macho_is_refused(self):
        shutil.copyfile(self.binaries['arm64'], self.main)
        path = self.component('Contents/Resources/extra.node', 'arm64')
        path.write_bytes(bytes.fromhex('cffaedfe') + b'broken')
        with self.assertRaises(subprocess.CalledProcessError):
            guard.verify(self.app, 'arm64')

    def test_framework_alias_is_not_counted_twice_or_followed_outside_bundle(self):
        shutil.copyfile(self.binaries['arm64'], self.main)
        binary = self.component('Contents/Frameworks/Synthetic.framework/Versions/A/Synthetic', 'arm64')
        (binary.parent.parent / 'Current').symlink_to('A', target_is_directory=True)
        (self.app / 'Contents/Resources').mkdir()
        (self.app / 'Contents/Resources/outside-link').symlink_to(self.binaries['x86_64'])
        self.assertEqual(guard.verify(self.app, 'arm64'), 2)


if __name__ == '__main__':
    unittest.main()
