# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at https://mozilla.org/MPL/2.0/.
"""Require every Mach-O in the actual app bundle to support its advertised architectures (ADR-DESK-068)."""
from pathlib import Path
import subprocess
import sys

MACHO_MAGICS = {bytes.fromhex(value) for value in ['feedface', 'cefaedfe', 'feedfacf', 'cffaedfe', 'cafebabe', 'bebafeca', 'cafebabf', 'bfbafeca']}


def verify(app, arch):
    required = {'arm64': {'arm64'}, 'x64': {'x86_64'}, 'universal': {'arm64', 'x86_64'}}[arch]
    main = app / 'Contents/MacOS/TabMail Voice'
    found = []
    for path in sorted(app.rglob('*')):
        if path.is_symlink() or not path.is_file():
            continue
        with path.open('rb') as stream:
            magic = stream.read(4)
        if magic not in MACHO_MAGICS:
            continue
        result = subprocess.run(['/usr/bin/lipo', '-archs', str(path)], capture_output=True, text=True, check=True)
        if not required.issubset(result.stdout.split()):
            raise ValueError(f'{path.relative_to(app)} lacks {sorted(required)}: {result.stdout.strip()}')
        found.append(path)
    if main not in found:
        raise ValueError('The main executable was not verified as Mach-O')
    return len(found)


if __name__ == '__main__':
    count = verify(Path(sys.argv[1]), sys.argv[2])
    print(f'All {count} Mach-O components support {sys.argv[2]}')
