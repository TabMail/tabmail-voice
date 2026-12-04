#!/usr/bin/env python3
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at https://mozilla.org/MPL/2.0/.

"""Refuse a release tag the unsigned release build must not build (ADR-DESK-068).

Usage: check-release-tag.py <tag> <main-ref>

The tag must be vX.Y.Z (Squirrel.Mac refuses any other version, ADR-DESK-041), its commit must be on
<main-ref> (the workflow passes origin/main), and at that commit apps/desktop/package.json's version must be
X.Y.Z. Run it from the repository; it reads the file at the tag's commit, not the working tree.
"""

import json
import re
import subprocess
import sys

TAG_PATTERN = re.compile(r"v(\d+\.\d+\.\d+)")
PACKAGE = "apps/desktop/package.json"


def fail(message):
    print(f"check-release-tag: {message}", file=sys.stderr)
    sys.exit(1)


def git(*args):
    result = subprocess.run(["git", *args], capture_output=True, text=True)
    return result.returncode, result.stdout


def package_version(commit):
    code, text = git("show", f"{commit}:{PACKAGE}")
    if code != 0:
        fail(f"{PACKAGE} is missing at the tagged commit")
    try:
        version = json.loads(text).get("version")
    except (ValueError, AttributeError):
        fail(f"{PACKAGE} is not a JSON object")
    if not isinstance(version, str):
        fail(f"{PACKAGE} has no version")
    return version


def main(argv):
    if len(argv) != 3:
        fail("usage: check-release-tag.py <tag> <main-ref>")
    tag, main_ref = argv[1], argv[2]
    match = TAG_PATTERN.fullmatch(tag)
    if not match:
        fail(f"'{tag}' is not a release tag (vX.Y.Z)")
    version = match.group(1)

    code, out = git("rev-parse", "--verify", "--quiet", f"refs/tags/{tag}^{{commit}}")
    if code != 0:
        fail(f"tag {tag} does not exist")
    commit = out.strip()
    code, _ = git("merge-base", "--is-ancestor", commit, main_ref)
    if code != 0:
        fail(f"the commit of {tag} is not on {main_ref}")

    found = package_version(commit)
    if found != version:
        fail(f"{PACKAGE}'s version is {found}, not {version}")
    print(f"check-release-tag: {tag} is on {main_ref} and names version {version}")


if __name__ == "__main__":
    main(sys.argv)
