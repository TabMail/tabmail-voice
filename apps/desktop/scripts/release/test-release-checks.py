#!/usr/bin/env python3
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at https://mozilla.org/MPL/2.0/.

"""The release build's two gates (ADR-DESK-068): the tag check and the check of the files the attest job receives.

The tag check runs against a temporary git repository, so no bad tag is ever pushed to test it.
"""

import hashlib
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
TAG_CHECK = HERE / "check-release-tag.py"
ARTIFACT_CHECK = HERE / "check-release-artifacts.py"

GIT_ENV = {
    "GIT_AUTHOR_NAME": "Test",
    "GIT_AUTHOR_EMAIL": "test@example.com",
    "GIT_COMMITTER_NAME": "Test",
    "GIT_COMMITTER_EMAIL": "test@example.com",
    "GIT_CONFIG_GLOBAL": os.devnull,
    "GIT_CONFIG_NOSYSTEM": "1",
}


class TestCheckReleaseTag(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="tm-release-tag-")
        self.repo = Path(self.temp.name)
        self.git("init", "-q", "-b", "main")
        self.git("config", "commit.gpgsign", "false")
        self.git("config", "tag.gpgsign", "false")
        self.commit("0.12.6")

    def tearDown(self):
        self.temp.cleanup()

    def git(self, *args):
        env = {**os.environ, **GIT_ENV}
        return subprocess.run(["git", *args], cwd=self.repo, env=env, check=True,
                              capture_output=True, text=True).stdout

    def commit(self, version, package=None):
        (self.repo / "apps" / "desktop").mkdir(parents=True, exist_ok=True)
        text = package if package is not None else json.dumps({"name": "fixture", "version": version,
                                                               "dependencies": {"other": "9.9.9"}}, indent=2)
        (self.repo / "apps" / "desktop" / "package.json").write_text(text, encoding="utf-8")
        self.git("add", "-A")
        self.git("commit", "-q", "--allow-empty", "-m", f"version {version}")

    def check(self, tag, main_ref="main"):
        return subprocess.run([sys.executable, "-I", str(TAG_CHECK), tag, main_ref], cwd=self.repo,
                              capture_output=True, text=True)

    def test_a_matching_tag_on_main_passes(self):
        self.git("tag", "v0.12.6")
        result = self.check("v0.12.6")
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_a_tag_off_main_is_refused(self):
        self.git("checkout", "-q", "-b", "side")
        self.commit("0.12.6")
        self.git("tag", "v0.12.6")
        result = self.check("v0.12.6")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("is not on main", result.stderr)

    def test_a_package_version_mismatch_is_refused(self):
        self.commit("0.12.7")
        self.git("tag", "v0.12.6")
        result = self.check("v0.12.6")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("apps/desktop/package.json's version is 0.12.7", result.stderr)

    def test_a_dependency_version_is_not_read_as_the_package_version(self):
        self.commit("0.12.5", json.dumps({"dependencies": {"version": "0.12.6"}, "version": "0.12.5"}))
        self.git("tag", "v0.12.6")
        result = self.check("v0.12.6")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("version is 0.12.5", result.stderr)

    def test_a_package_file_without_a_version_or_not_an_object_is_refused(self):
        for text, reason in (("{}", "has no version"), ("[1]", "is not a JSON object"), ("{", "is not a JSON object")):
            self.commit("0.12.6", text)
            self.git("tag", "-f", "v0.12.6")
            result = self.check("v0.12.6")
            self.assertNotEqual(result.returncode, 0, text)
            self.assertIn(reason, result.stderr)

    def test_a_missing_package_file_is_refused(self):
        self.git("rm", "-q", "apps/desktop/package.json")
        self.git("commit", "-q", "-m", "no package file")
        self.git("tag", "v0.12.6")
        result = self.check("v0.12.6")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("is missing at the tagged commit", result.stderr)

    def test_the_files_are_read_at_the_tag_not_the_working_tree(self):
        self.git("tag", "v0.12.6")
        (self.repo / "apps" / "desktop" / "package.json").write_text('{"version": "9.9.9"}', encoding="utf-8")
        result = self.check("v0.12.6")
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_a_tag_that_is_not_a_release_version_is_refused(self):
        for tag in ("v0.12.6-rc1", "0.12.6", "v0.12", "release-0.12.6"):
            self.git("tag", tag)
            result = self.check(tag)
            self.assertNotEqual(result.returncode, 0, tag)
            self.assertIn("is not a release tag", result.stderr)

    def test_a_missing_tag_is_refused(self):
        result = self.check("v0.12.6")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("does not exist", result.stderr)


class TestCheckReleaseArtifacts(unittest.TestCase):
    NAMES = ("voice-macos-arm64.zip", "voice-windows-x64.zip", "TabMail-Voice-0.12.6-linux-x64.deb")

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="tm-release-artifacts-")
        self.folder = Path(self.temp.name)
        self.sums = {}
        for name in self.NAMES:
            data = f"binary {name}".encode()
            (self.folder / name).write_bytes(data)
            self.sums[name] = hashlib.sha256(data).hexdigest()

    def tearDown(self):
        self.temp.cleanup()

    def check(self, sums=None):
        sums = self.sums if sums is None else sums
        args = [sys.executable, "-I", str(ARTIFACT_CHECK), str(self.folder)]
        for name, digest in sums.items():
            args += [name, digest]
        return subprocess.run(args, capture_output=True, text=True)

    def test_the_three_handed_on_files_pass(self):
        result = self.check()
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_an_extra_file_is_refused(self):
        (self.folder / "voice-extra.zip").write_bytes(b"extra")
        result = self.check()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("unexpected files: voice-extra.zip", result.stderr)

    def test_a_file_in_a_subfolder_is_refused(self):
        (self.folder / "nested").mkdir()
        result = self.check()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("nested is not a plain file", result.stderr)

    def test_a_missing_file_is_refused(self):
        (self.folder / self.NAMES[1]).unlink()
        result = self.check()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(f"missing files: {self.NAMES[1]}", result.stderr)

    def test_a_changed_file_is_refused(self):
        (self.folder / self.NAMES[0]).write_bytes(b"replaced by another job")
        result = self.check()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(f"{self.NAMES[0]} has SHA-256", result.stderr)

    def test_a_reported_hash_that_is_not_64_lowercase_hex_is_refused(self):
        for bad in ("", "abc", self.sums[self.NAMES[2]].upper(), "$(true)" + "0" * 57):
            sums = dict(self.sums)
            sums[self.NAMES[2]] = bad
            result = self.check(sums)
            self.assertNotEqual(result.returncode, 0, bad)
            self.assertIn("not 64 lowercase hex characters", result.stderr)

    def run_args(self, pairs):
        args = [sys.executable, "-I", str(ARTIFACT_CHECK), str(self.folder)]
        for name, digest in pairs:
            args += [name, digest]
        return subprocess.run(args, capture_output=True, text=True)

    def test_a_file_named_twice_is_refused(self):
        pairs = list(self.sums.items()) + [(self.NAMES[0], self.sums[self.NAMES[0]])]
        result = self.run_args(pairs)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(f"{self.NAMES[0]} is named twice", result.stderr)

    def test_a_name_that_is_not_a_plain_file_name_is_refused(self):
        for bad in ("", ".", "..", "sub/voice.zip", "sub\\voice.zip", f"../{self.folder.name}/{self.NAMES[0]}"):
            pairs = list(self.sums.items()) + [(bad, "0" * 64)]
            result = self.run_args(pairs)
            self.assertNotEqual(result.returncode, 0, bad)
            self.assertIn("is not a plain file name", result.stderr, bad)

    def test_a_symlink_is_refused(self):
        target = self.folder / self.NAMES[0]
        moved = Path(self.temp.name).parent / f"{self.folder.name}-moved"
        target.rename(moved)
        try:
            target.symlink_to(moved)
            result = self.check()
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("is not a plain file", result.stderr)
        finally:
            target.unlink()
            moved.unlink()


if __name__ == "__main__":
    unittest.main()
