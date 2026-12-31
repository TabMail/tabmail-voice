# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at https://mozilla.org/MPL/2.0/.
"""Isolate activated services as well as D-Bus names from the real desktop."""
import os
import shutil
import subprocess
import sys
import tempfile

# Set this before dbus-run-session starts: its activation environment, not just
# the fixture's environment, determines where AT-SPI creates its bus socket.
runtime = tempfile.mkdtemp(prefix='voice-test-runtime-')
env = dict(os.environ, XDG_RUNTIME_DIR=runtime, GIO_USE_VFS='local')
env.pop('AT_SPI_BUS_ADDRESS', None)
try:
    sys.exit(subprocess.call(sys.argv[1:], env=env))
finally:
    # A service the session activated (the document portal's mount) can still be
    # going away here; what it leaves must not change the test's own result.
    shutil.rmtree(runtime, ignore_errors=True)
