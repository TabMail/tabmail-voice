# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at https://mozilla.org/MPL/2.0/.
"""Verify a real Debian artifact against the built source, then its installed payload.

With --recheck (the release build's attest job, which builds nothing and runs nothing from the packages), only what
reading the files can show: the .deb's control fields, its two conffiles, no world-writable entry, and its keyring,
apt source, GNOME extension and icons byte-equal to the checkout's files (the helpers, which only a build makes, only
present and executable); the AppImage's name, static runtime and block map, never extracted."""
import argparse
import hashlib
import json
import re
from pathlib import Path
import subprocess
import tarfile
import tempfile
import zlib


SOURCES = 'etc/apt/sources.list.d/tabmail-voice.sources'
KEYRING = 'etc/apt/keyrings/tabmail-voice-archive-keyring.gpg'
# electron-builder names an AppImage by the architecture's usual Linux name, x86_64 for x64.
APPIMAGE_ARCHITECTURES = {'x64': 'x86_64', 'arm64': 'arm64'}
ELF_MACHINES = {'x64': 0x3E, 'arm64': 0xB7}
HELPERS = ['voice-hotkey', 'voice-linux', 'voice-files', 'voice-productivity']
EXTENSION = 'voice-caret@tabmail.ai'


def digest(data):
    return hashlib.sha256(data).hexdigest()


def verify(package, app, arch, installed=False, recheck=False):
    expected_arch = {'x64': 'amd64', 'arm64': 'arm64'}[arch]
    version = json.loads((app / 'package.json').read_text())['version']
    for field, expected in [('Package', 'tabmail-voice'), ('Architecture', expected_arch), ('Version', version)]:
        actual = subprocess.check_output(['dpkg-deb', '-f', str(package), field], text=True).strip()
        if actual != expected:
            raise ValueError(f'{field} mismatch: {actual!r}')
    extension = 'voice-caret@tabmail.ai'
    expected = {
        'opt/TabMail Voice/resources/app.asar': None,
        'opt/TabMail Voice/tabmail-voice': None,
        'usr/share/icons/hicolor/256x256/apps/tabmail-voice.png': app / 'resources/linux/icons/256x256.png',
        'opt/TabMail Voice/resources/icon.png': app / 'resources/icon.png',
        'usr/share/applications/ai.tabmail.voice.desktop': None,
        # Updates (ADR-DESK-058): apt's source for the repository, and the keys it checks the
        # repository's signature with.
        SOURCES: app / 'resources/linux/tabmail-voice.sources',
        KEYRING: app / 'resources/linux/tabmail-voice-archive-keyring.gpg',
    }
    for name in HELPERS:
        expected[f'opt/TabMail Voice/resources/helpers/{name}'] = None if recheck else app / 'dist/helpers' / name
    for name in ['extension.js', 'metadata.json']:
        source = app / 'native/linux/gnome' / extension / name
        for prefix in ['usr/share/gnome-shell/extensions', 'opt/TabMail Voice/resources/linux/gnome']:
            expected[f'{prefix}/{extension}/{name}'] = source
    found = {}
    proc = subprocess.Popen(['dpkg-deb', '--fsys-tarfile', str(package)], stdout=subprocess.PIPE)
    try:
        with tarfile.open(fileobj=proc.stdout, mode='r|') as archive:
            for member in archive:
                name = member.name.removeprefix('./')
                # Anything any user could rewrite, installed as root (apt's source or keyring, a
                # helper), would hand them root or the app.
                if member.mode & 0o002 and not member.issym():
                    raise ValueError(f'World-writable payload: {name}')
                if name not in expected:
                    continue
                if not member.isfile() or name in found:
                    raise ValueError(f'Nonregular or duplicate payload: {name}')
                stream = archive.extractfile(member)
                checksum = hashlib.sha256()
                parts = []
                while chunk := stream.read(1024 * 1024):
                    checksum.update(chunk)
                    if name.endswith(('metadata.json', '.desktop')):
                        parts.append(chunk)
                found[name] = checksum.hexdigest()
                source = expected[name]
                if source and digest(source.read_bytes()) != found[name]:
                    raise ValueError(f'Payload differs from build: {name}')
                if '/helpers/' in name and not member.mode & 0o111:
                    raise ValueError(f'Helper is not executable: {name}')
                if name.endswith('metadata.json') and json.loads(b''.join(parts))['uuid'] != extension:
                    raise ValueError('Wrong GNOME extension UUID')
                if name.endswith('.desktop'):
                    desktop = b''.join(parts).decode()
                    if '--ozone-platform=x11' not in desktop or 'Icon=tabmail-voice' not in desktop:
                        raise ValueError('Desktop identity or launch arguments missing')
    finally:
        proc.stdout.close()
        status = proc.wait()
    if status:
        raise ValueError('Cannot read Debian archive')
    missing = expected.keys() - found.keys()
    if missing:
        raise ValueError(f'Missing package files: {sorted(missing)}')
    # dpkg keeps a user's edit or removal of a conffile across upgrades, and the source and its keys
    # as conffiles share one lifetime: `apt remove` never leaves the source without its keys.
    conffiles = subprocess.run(['dpkg-deb', '--info', str(package), 'conffiles'], capture_output=True, text=True)
    # Exactly these two: fpm makes every file under /etc a conffile, and the package has no other.
    if conffiles.returncode != 0 or sorted(conffiles.stdout.splitlines()) != sorted([f'/{SOURCES}', f'/{KEYRING}']):
        raise ValueError('The apt source and keyring are not conffiles')
    if installed:
        for name, checksum in found.items():
            if digest((Path('/') / name).read_bytes()) != checksum:
                raise ValueError(f'Installed file differs from artifact: {name}')
    return found


def appimage_name(version, arch):
    return f'TabMail-Voice-{version}-linux-{APPIMAGE_ARCHITECTURES[arch]}.AppImage'


def check_runtime(appimage, arch):
    """The AppImage starts with the static runtime for `arch`: a 64-bit ELF for that machine with no
    interpreter. The older runtime is dynamic and needs a libz.so a stock Ubuntu doesn't have
    (ADR-DESK-059)."""
    with appimage.open('rb') as stream:
        header = stream.read(64)
        if header[:4] != b'\x7fELF' or header[4:6] != b'\x02\x01':
            raise ValueError('The AppImage runtime is not a 64-bit little-endian ELF')
        if int.from_bytes(header[18:20], 'little') != ELF_MACHINES[arch]:
            raise ValueError('AppImage architecture mismatch')
        offset, size, count = int.from_bytes(header[32:40], 'little'), int.from_bytes(header[54:56], 'little'), int.from_bytes(header[56:58], 'little')
        stream.seek(offset)
        table = stream.read(size * count)
    # PT_INTERP: a program header naming the dynamic loader.
    if len(table) != size * count or any(int.from_bytes(table[index * size:index * size + 4], 'little') == 3 for index in range(count)):
        raise ValueError('The AppImage runtime is not the static one')


def embedded_blockmap_size(appimage):
    """The size of the block map electron-builder appends to an AppImage (raw-deflated JSON, then its
    size in four big-endian bytes), which a differential update reads; the feed names it."""
    data = appimage.read_bytes()
    size = int.from_bytes(data[-4:], 'big')
    try:
        blockmap = json.loads(zlib.decompress(data[-4 - size:-4], -zlib.MAX_WBITS)) if 0 < size < len(data) - 4 else None
    except (zlib.error, ValueError):
        blockmap = None
    if not isinstance(blockmap, dict) or not blockmap.get('files'):
        raise ValueError('The AppImage has no embedded block map')
    return size


def check_appimage_payload(root, app, version):
    """The extracted AppImage holds what the package installs that the app reads itself, byte for
    byte the build's, and its own launcher entry."""
    expected = {
        'AppRun': None,
        'tabmail-voice': None,
        'resources/app.asar': None,
        'resources/icon.png': app / 'resources/icon.png',
        'resources/linux/icons/256x256.png': app / 'resources/linux/icons/256x256.png',
        # Its updates' signatures are checked with these keys (ADR-DESK-059).
        'resources/linux/tabmail-voice-archive-keyring.gpg': app / 'resources/linux/tabmail-voice-archive-keyring.gpg',
    }
    for name in HELPERS:
        expected[f'resources/helpers/{name}'] = app / 'dist/helpers' / name
    for name in ['extension.js', 'metadata.json']:
        expected[f'resources/linux/gnome/{EXTENSION}/{name}'] = app / 'native/linux/gnome' / EXTENSION / name
    found = {}
    for name, source in expected.items():
        path = root / name
        if path.is_symlink() or not path.is_file():
            raise ValueError(f'Missing AppImage file: {name}')
        found[name] = digest(path.read_bytes())
        if source and digest(source.read_bytes()) != found[name]:
            raise ValueError(f'AppImage file differs from build: {name}')
        if (name.startswith('resources/helpers/') or name in ['AppRun', 'tabmail-voice']) and not path.stat().st_mode & 0o111:
            raise ValueError(f'AppImage program is not executable: {name}')
    # electron-builder writes it from `linux.publish`; the app's updater reads the name of its download
    # folder there, and fails every download without it.
    name = 'resources/app-update.yml'
    path = root / name
    if path.is_symlink() or not path.is_file() or not re.search(r'^updaterCacheDirName: \S', path.read_text(), re.M):
        raise ValueError(f'AppImage lacks its update settings: {name}')
    found[name] = digest(path.read_bytes())
    desktop = (root / 'ai.tabmail.voice.desktop').read_text().splitlines()
    for line in ['Exec=AppRun --ozone-platform=x11 %U', 'Icon=tabmail-voice', f'X-AppImage-Version={version}']:
        if line not in desktop:
            raise ValueError(f'AppImage launcher entry lacks {line}')
    return found


def recheck_appimage(appimage, app, arch):
    """What reading the AppImage shows, for a job that must not run it: its name, its runtime and its block map."""
    version = json.loads((app / 'package.json').read_text())['version']
    if appimage.name != appimage_name(version, arch):
        raise ValueError(f'Unexpected AppImage name: {appimage.name}')
    check_runtime(appimage, arch)
    return embedded_blockmap_size(appimage)


def verify_appimage(appimage, app, arch):
    """Verify a real AppImage against the built source: its runtime, its block map, and what it
    holds, extracted by its own runtime (which needs no FUSE for that)."""
    version = json.loads((app / 'package.json').read_text())['version']
    if appimage.name != appimage_name(version, arch):
        raise ValueError(f'Unexpected AppImage name: {appimage.name}')
    check_runtime(appimage, arch)
    embedded_blockmap_size(appimage)
    with tempfile.TemporaryDirectory() as scratch:
        subprocess.run([str(appimage), '--appimage-extract'], cwd=scratch, check=True, stdout=subprocess.DEVNULL)
        return check_appimage_payload(Path(scratch) / 'squashfs-root', app, version)


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument('package', type=Path)
    parser.add_argument('app', type=Path)
    parser.add_argument('arch', choices=['x64', 'arm64'])
    parser.add_argument('--installed', action='store_true')
    parser.add_argument('--appimage', action='store_true', help='the package is the AppImage')
    parser.add_argument('--recheck', action='store_true', help='read the package only, against the checkout')
    args = parser.parse_args(argv)
    if args.recheck and args.installed:
        parser.error('--recheck reads the package only; it cannot check an installed payload')
    if args.recheck and args.appimage:
        print(json.dumps({'appImage': args.package.name, 'blockMapSize': recheck_appimage(args.package.resolve(), args.app.resolve(), args.arch)}, indent=2))
    elif args.recheck:
        print(json.dumps({'files': verify(args.package.resolve(), args.app.resolve(), args.arch, recheck=True), 'recheck': True}, indent=2))
    elif args.appimage:
        print(json.dumps({'files': verify_appimage(args.package.resolve(), args.app.resolve(), args.arch), 'appImage': args.package.name}, indent=2))
    else:
        payload = verify(args.package.resolve(), args.app.resolve(), args.arch, args.installed)
        print(json.dumps({'files': payload, 'installedPayloadVerified': args.installed}, indent=2))


if __name__ == '__main__':
    main()
