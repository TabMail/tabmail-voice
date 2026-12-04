#!/usr/bin/env python3
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at https://mozilla.org/MPL/2.0/.

"""pack-windows-app.py against a stand-in unpacked app, without electron-builder."""

import os
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

SCRIPT = Path(__file__).resolve().with_name("pack-windows-app.py")


class PackTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp)
        self.release = self.tmp / "release"
        for arch, app in (("x64", "win-unpacked"), ("arm64", "win-arm64-unpacked")):
            resources = self.release / app / "resources"
            resources.mkdir(parents=True)
            (self.release / app / "TabMail Voice.exe").write_bytes(b"MZ app " + arch.encode())
            (resources / "app-update.yml").write_text("provider: generic\n")
            (resources / "elevate.exe").write_bytes(b"MZ elevate")
            (resources / "empty").mkdir()
        self.runtime = self.tmp / "dist" / "runtime" / "vc_redist.exe"
        self.runtime.parent.mkdir(parents=True)
        self.runtime.write_bytes(b"MZ redist")

    def pack(self, arch="x64", runtime=None, out=None):
        out = out or self.tmp / f"voice-windows-{arch}.zip"
        result = subprocess.run([sys.executable, "-I", str(SCRIPT), str(self.release), arch, str(runtime or self.runtime), str(out)],
                                capture_output=True, text=True, check=False, timeout=60)
        return result, out

    def refused(self, reason, **kwargs):
        result, out = self.pack(**kwargs)
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn(reason, result.stderr)
        return out

    def test_the_app_folder_and_the_runtime_installer_are_the_two_top_level_entries(self):
        result, out = self.pack()
        self.assertEqual(result.returncode, 0, result.stderr)
        with zipfile.ZipFile(out) as archive:
            names = archive.namelist()
            self.assertEqual(names, ["win-unpacked/", "win-unpacked/TabMail Voice.exe", "win-unpacked/resources/",
                                     "win-unpacked/resources/app-update.yml", "win-unpacked/resources/elevate.exe",
                                     "win-unpacked/resources/empty/", "runtime/vc_redist.exe"])
            self.assertEqual({name.split("/")[0] for name in names}, {"win-unpacked", "runtime"})
            self.assertEqual(archive.read("runtime/vc_redist.exe"), b"MZ redist")
            self.assertEqual(archive.read("win-unpacked/resources/elevate.exe"), b"MZ elevate")
            self.assertTrue(all(info.date_time == (1980, 1, 1, 0, 0, 0) and info.create_system == 0 for info in archive.infolist()))

    def test_arm64_packs_its_own_app_folder(self):
        result, out = self.pack("arm64")
        self.assertEqual(result.returncode, 0, result.stderr)
        with zipfile.ZipFile(out) as archive:
            self.assertEqual(archive.read("win-arm64-unpacked/TabMail Voice.exe"), b"MZ app arm64")
            self.assertNotIn("win-unpacked/", archive.namelist())

    def test_the_same_app_gives_the_same_zip(self):
        first, _ = self.pack(out=self.tmp / "one.zip")
        second, _ = self.pack(out=self.tmp / "two.zip")
        self.assertEqual((first.returncode, second.returncode), (0, 0))
        self.assertEqual((self.tmp / "one.zip").read_bytes(), (self.tmp / "two.zip").read_bytes())

    def test_a_missing_app_folder_or_runtime_installer_is_refused(self):
        shutil.rmtree(self.release / "win-arm64-unpacked")
        self.refused("is not a folder", arch="arm64")
        self.refused("is not a file", runtime=self.tmp / "dist" / "runtime" / "missing.exe")

    def test_a_runtime_installer_inside_the_app_folder_is_refused(self):
        inside = self.release / "win-unpacked" / "vc_redist.exe"
        inside.write_bytes(b"MZ redist")
        out = self.refused("is inside the app folder", runtime=inside)
        self.assertFalse(out.exists())

    @unittest.skipIf(os.name == "nt", "symbolic links need privileges on Windows")
    def test_a_link_in_the_app_is_refused(self):
        (self.release / "win-unpacked" / "resources" / "outside").symlink_to(self.tmp)
        out = self.refused("is not a file or folder")
        self.assertFalse(out.exists())

    @unittest.skipIf(os.name == "nt", "symbolic links need privileges on Windows")
    def test_a_linked_app_folder_or_runtime_installer_is_refused(self):
        (self.release / "elsewhere").mkdir()
        os.replace(self.release / "win-arm64-unpacked", self.release / "elsewhere" / "app")
        (self.release / "win-arm64-unpacked").symlink_to(self.release / "elsewhere" / "app")
        self.refused("is not a folder", arch="arm64")
        link = self.tmp / "linked-redist.exe"
        link.symlink_to(self.runtime)
        self.refused("is not a file", runtime=link)

    def test_an_existing_output_is_refused(self):
        existing = self.tmp / "existing.zip"
        existing.write_bytes(b"kept")
        self.refused("already exists", out=existing)
        self.assertEqual(existing.read_bytes(), b"kept")

    def test_a_python_that_cannot_see_junctions_is_refused(self):
        # The script run as itself, by a Python whose os.path has no isjunction (older than 3.12).
        older = ("import os.path, runpy, sys; del os.path.isjunction; sys.argv = sys.argv[1:]; "
                 "runpy.run_path(sys.argv[0], run_name='__main__')")
        out = self.tmp / "voice-windows-x64.zip"
        result = subprocess.run([sys.executable, "-I", "-c", older, str(SCRIPT), str(self.release), "x64", str(self.runtime), str(out)],
                                capture_output=True, text=True, check=False, timeout=60)
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn("cannot tell a junction from a folder", result.stderr)
        self.assertFalse(out.exists())

    def test_a_junction_in_the_app_is_refused(self):
        # A junction is a Windows-only kind; here os.path.isjunction says the fixture's empty folder is one.
        junction = ("import os.path, runpy, sys; os.path.isjunction = lambda path: os.path.basename(path) == 'empty'; "
                    "sys.argv = sys.argv[1:]; runpy.run_path(sys.argv[0], run_name='__main__')")
        out = self.tmp / "voice-windows-x64.zip"
        result = subprocess.run([sys.executable, "-I", "-c", junction, str(SCRIPT), str(self.release), "x64", str(self.runtime), str(out)],
                                capture_output=True, text=True, check=False, timeout=60)
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn("is not a file or folder", result.stderr)
        self.assertFalse(out.exists())

    @unittest.skipIf(os.name == "nt", "named pipes in the file system are POSIX only")
    def test_any_other_kind_of_entry_in_the_app_is_refused(self):
        os.mkfifo(self.release / "win-unpacked" / "resources" / "pipe")
        out = self.refused("is not a file or folder")
        self.assertFalse(out.exists())

    def test_other_arguments_are_refused(self):
        result = subprocess.run([sys.executable, "-I", str(SCRIPT), str(self.release), "ia32", str(self.runtime), str(self.tmp / "o.zip")],
                                capture_output=True, text=True, check=False)
        self.assertEqual(result.returncode, 1)
        self.assertIn("usage:", result.stderr)


if __name__ == "__main__":
    unittest.main()
