#!/usr/bin/env python3
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at https://mozilla.org/MPL/2.0/.

"""The Windows app a release hands on, as one zip (ADR-DESK-068):

    python -I pack-windows-app.py <release folder> x64|arm64 <vc_redist.exe> <out.zip>

The zip holds exactly two top-level entries: the unpacked app electron-builder wrote (`win-unpacked/`, or
`win-arm64-unpacked/` for arm64), with every file and folder under it from a sorted walk, and the Visual C++
runtime installer the app's installer carries (ADR-DESK-057) as `runtime/vc_redist.exe`. Names use `/`, every
entry has the same fixed time, and only files and folders are written: a link or any other kind of entry in the
app stops it, as does a runtime installer inside the app folder or an output that already exists. The signing
run lists the zip with the same layout rule before it unpacks it.
"""

import os
import stat
import sys
import zipfile
from pathlib import Path

APPS = {"x64": "win-unpacked", "arm64": "win-arm64-unpacked"}
RUNTIME = "runtime/vc_redist.exe"
# One fixed time for every entry, so the same app gives the same zip.
TIME = (1980, 1, 1, 0, 0, 0)
DIRECTORY = 0x10


def fail(message):
    print(f"pack-windows-app: {message}", file=sys.stderr)
    sys.exit(1)


def kind(path):
    """'file' or 'dir' for a plain file or folder (never through a link or junction), otherwise None."""
    mode = os.lstat(path).st_mode
    if stat.S_ISLNK(mode) or os.path.isjunction(path):
        return None
    if stat.S_ISREG(mode):
        return "file"
    if stat.S_ISDIR(mode):
        return "dir"
    return None


def entries(app):
    """(archive name, path) for the app folder and everything under it, sorted by name."""
    found = [(f"{app.name}/", app)]
    for root, folders, files in os.walk(app):
        folders.sort()
        for name in sorted(folders + files):
            path = Path(root, name)
            what = kind(path)
            if what is None:
                fail(f"{path} is not a file or folder")
            relative = path.relative_to(app.parent).as_posix()
            found.append((f"{relative}/" if what == "dir" else relative, path))
    return sorted(found, key=lambda item: item[0])


def write(archive, name, path):
    info = zipfile.ZipInfo(name, date_time=TIME)
    info.create_system = 0
    if name.endswith("/"):
        info.external_attr = DIRECTORY
        archive.writestr(info, b"")
        return
    info.compress_type = zipfile.ZIP_DEFLATED
    with open(path, "rb") as source, archive.open(info, "w") as target:
        while chunk := source.read(1 << 20):
            target.write(chunk)


def main(argv):
    if len(argv) != 5 or argv[2] not in APPS:
        fail("usage: pack-windows-app.py <release folder> x64|arm64 <vc_redist.exe> <out.zip>")
    # Python 3.12 added the junction check; an older one could not tell a junction from a folder.
    if not hasattr(os.path, "isjunction"):
        fail("this Python cannot tell a junction from a folder; run it with Python 3.12 or later")
    app = Path(argv[1]).absolute() / APPS[argv[2]]
    runtime, out = Path(argv[3]).absolute(), Path(argv[4]).absolute()
    if not os.path.lexists(app) or kind(app) != "dir":
        fail(f"{app} is not a folder")
    if not os.path.lexists(runtime) or kind(runtime) != "file":
        fail(f"{runtime} is not a file")
    if app in runtime.parents:
        fail(f"the runtime installer {runtime} is inside the app folder")
    if os.path.lexists(out):
        fail(f"{out} already exists")
    listed = entries(app)
    with zipfile.ZipFile(out, "x") as archive:
        for name, path in listed:
            write(archive, name, path)
        write(archive, RUNTIME, runtime)
    print(f"pack-windows-app: {out.name} holds {APPS[argv[2]]}/ ({len(listed)} entries) and {RUNTIME}")


if __name__ == "__main__":
    main(sys.argv)
