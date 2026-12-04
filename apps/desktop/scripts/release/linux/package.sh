#!/usr/bin/env bash
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at https://mozilla.org/MPL/2.0/.

# The Linux release packages, the .deb and the AppImage, from this checkout (ADR-DESK-068).
# Run from the repository root, on a disposable runner of the target architecture:
#   TARGET_ARCH=x64|arm64 GITHUB_SHA=<the commit> VOICE_VERSION=<the tag's version> \
#     apps/desktop/scripts/release/linux/package.sh
# Neither package carries a signature, so these are the shipped bytes; each is verified, and the
# .deb installed and its installed files verified, before anything is handed on.
set -euo pipefail
case "$TARGET_ARCH" in x64|arm64) ;; *) exit 1;; esac
app="$PWD/apps/desktop"
checks="$app/scripts/release/linux"
# An explicit exit: bash before 4.1 (macOS's /bin/bash) does not stop on a failed [[ ]] under set -e.
[[ $(git -C "$PWD" rev-parse HEAD) == "$GITHUB_SHA" ]] || exit 1
# Electron's Linux ZIP can mark runtime files group/world-writable. Keep their bytes and
# executable bits, but remove those write permissions before either archive is produced.
# find's default no-follow traversal leaves symlink targets outside this runtime untouched.
find "$app/node_modules/electron/dist" \( -type f -o -type d \) -exec chmod go-w {} +
(cd "$app" && node node_modules/electron-builder/cli.js --linux deb AppImage "--$TARGET_ARCH" --publish never "--config.electronDist=$app/node_modules/electron/dist")
deb="$app/release/TabMail-Voice-$VOICE_VERSION-linux-$TARGET_ARCH.deb"
# electron-builder names a Debian package by Debian's architecture, amd64 for x64; the release keeps ours.
if [[ $TARGET_ARCH == x64 ]]; then mv "$app/release/TabMail-Voice-$VOICE_VERSION-linux-amd64.deb" "$deb"; fi
python3 "$checks/verify.py" "$deb" "$app" "$TARGET_ARCH"
# The AppImage, for users without an administrator (ADR-DESK-059), from the same build.
# electron-builder names it by the architecture's usual Linux name, x86_64 for x64; verify.py checks the name.
appimage_arch=$([[ $TARGET_ARCH == x64 ]] && echo x86_64 || echo arm64)
appimage="$app/release/TabMail-Voice-$VOICE_VERSION-linux-$appimage_arch.AppImage"
python3 "$checks/verify.py" --appimage "$appimage" "$app" "$TARGET_ARCH"
sudo apt-get install -y "$deb"
python3 "$checks/verify.py" "$deb" "$app" "$TARGET_ARCH" --installed
