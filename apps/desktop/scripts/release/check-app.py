# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at https://mozilla.org/MPL/2.0/.
"""The checks a built app passes before a release hands it on (ADR-DESK-068), none of which depends on
a signature:

    python3 check-app.py macos <TabMail Voice.app> arm64|x64|universal <version>
    python3 check-app.py windows <win-unpacked folder> x64|arm64

Prints one line when the app passes, and stops with the first refusal otherwise."""
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
import plistlib
import re
import subprocess
import sys

spec = spec_from_file_location('architectures', Path(__file__).with_name('verify-macos-architectures.py'))
architectures = module_from_spec(spec)
spec.loader.exec_module(architectures)

# The app's macOS helpers: the Swift package's executables and the memory helper (ADR-DESK-044, ADR-DESK-061).
MAC_HELPERS = ['voice-field-reader', 'voice-hotkey', 'voice-macos', 'voice-memory', 'voice-microphone', 'voice-screen-reader']
# The keychain's binaries (the sign-in): every Mac app carries both loader folders, each binary universal,
# so Apple silicon never loads an Intel-only addon.
KEYRINGS = ['keyring-darwin-arm64', 'keyring-darwin-x64']
# Each app's Mach-O architectures, as lipo names them.
MACHO = {'arm64': {'arm64'}, 'x64': {'x86_64'}, 'universal': {'arm64', 'x86_64'}}
FEED = 'https://cdn.tabmail.ai/releases/voice'
# electron-updater checks a Windows update's signature only when app-update.yml names its publisher,
# and installs anything the feed offers otherwise (ADR-DESK-050).
PUBLISHER = 'Lisem AI LTD'


def lipo(path):
    return set(subprocess.run(['/usr/bin/lipo', '-archs', str(path)], capture_output=True, text=True, check=True).stdout.split())


def check_update_settings(path, url, publisher=None):
    """resources/app-update.yml, which electron-builder writes only when it builds a real target and
    electron-updater reads before every download: the generic provider, exactly this feed URL, the
    download cache's folder, and on Windows exactly one publisher, this one."""
    if path.is_symlink() or not path.is_file():
        raise ValueError(f'No update settings: {path.name}')
    text = path.read_text()
    for pattern, what in [(r'^provider: generic\r?$', 'the generic provider'),
                          (rf'^url: {re.escape(url)}\r?$', url),
                          (r'^updaterCacheDirName: \S', 'the download cache')]:
        if not re.search(pattern, text, re.M):
            raise ValueError(f'The update settings do not name {what}')
    if publisher is not None and (not re.search(rf'^publisherName:\r?\n  - {re.escape(publisher)}\r?$', text, re.M)
                                  or len(re.findall(r'^  - ', text, re.M)) != 1):
        raise ValueError(f'The update settings do not name exactly one publisher, {publisher}')


def check_macos(app, arch, version):
    required = MACHO[arch]
    resources = app / 'Contents/Resources'
    # Every file in the helpers folder, hidden ones too (a .DS_Store is a file the app would ship): exactly
    # the app's helpers, as one missing fails to spawn and an extra one would ship unchecked.
    helpers = resources / 'helpers'
    found = sorted(entry.name for entry in helpers.iterdir()) if helpers.is_dir() else []
    if found != MAC_HELPERS:
        raise ValueError(f"The app's helpers are {found}, not {MAC_HELPERS}")
    for name in MAC_HELPERS:
        helper = helpers / name
        if helper.is_symlink() or not helper.is_file() or lipo(helper) != required:
            raise ValueError(f'{name} is not {sorted(required)}')
    main = app / 'Contents/MacOS/TabMail Voice'
    if main.is_symlink() or not main.is_file() or lipo(main) != required:
        raise ValueError(f'The app is not {sorted(required)}')
    modules = resources / 'app.asar.unpacked/node_modules/@napi-rs'
    found = sorted(entry.name for entry in modules.iterdir() if entry.name.startswith('keyring-darwin-')) if modules.is_dir() else []
    if found != KEYRINGS:
        raise ValueError(f"The app's keychain binaries are {found}, not {KEYRINGS}")
    for name in KEYRINGS:
        binaries = sorted((modules / name).glob('*.node'))
        if not binaries:
            raise ValueError(f'{name} has no binary')
        for binary in binaries:
            if lipo(binary) != MACHO['universal']:
                raise ValueError(f'{name}/{binary.name} is not universal')
    # Every other Mach-O file in the app, the main executable included, with the app's architectures.
    architectures.verify(app, arch)
    with (app / 'Contents/Info.plist').open('rb') as stream:
        info = plistlib.load(stream)
    if info.get('CFBundleShortVersionString') != version:
        raise ValueError(f'The app is not version {version}')
    # Squirrel.Mac refuses an older version only when this is the boolean true (ADR-DESK-041).
    if info.get('ElectronSquirrelPreventDowngrades') is not True:
        raise ValueError('The app does not refuse downgrades (ElectronSquirrelPreventDowngrades)')
    # The app chooses its feed as it runs (macos-<the architecture it runs as>); electron-updater still
    # reads app-update.yml for its download cache's folder. Its URL names no architecture, as the
    # universal app's two halves carry the same file.
    check_update_settings(resources / 'app-update.yml', f'{FEED}/macos')


def check_windows(unpacked, arch):
    # The installed app updates from its own architecture's feed (ADR-DESK-050).
    check_update_settings(unpacked / 'resources/app-update.yml', f'{FEED}/windows-{arch}', PUBLISHER)


def main(argv):
    if len(argv) == 4 and argv[0] == 'macos' and argv[2] in MACHO and re.fullmatch(r'\d+\.\d+\.\d+', argv[3]):
        check_macos(Path(argv[1]), argv[2], argv[3])
    elif len(argv) == 3 and argv[0] == 'windows' and argv[2] in ['x64', 'arm64']:
        check_windows(Path(argv[1]), argv[2])
    else:
        raise SystemExit(__doc__)
    print(f'{argv[1]}: the {argv[0]} {argv[2]} app passes its checks')


if __name__ == '__main__':
    main(sys.argv[1:])
