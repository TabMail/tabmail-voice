#!/bin/bash
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at https://mozilla.org/MPL/2.0/.

# Whether two commits build byte-identical macOS release helpers: each commit's helpers are built
# for ARM64 in the same folder (a release build embeds source paths and line numbers), then the five
# helpers' sha256 are compared. Run it on a change that must leave release helpers as they are (the
# debug-only `BackgroundTestApp`). Prints one line a helper and exits 1 on any mismatch.
#
#   scripts/macos/compare-release-helpers.sh <base commit> [<commit>, default HEAD]
set -euo pipefail
base=${1:?usage: compare-release-helpers.sh <base commit> [<commit>]}
head=${2:-HEAD}
repo=$(git rev-parse --show-toplevel)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
helpers=(voice-field-reader voice-hotkey voice-macos voice-microphone voice-screen-reader)

build() {
  rm -rf "$work/src"
  mkdir "$work/src"
  git -C "$repo" archive "$1" apps/desktop/native | tar -x -C "$work/src"
  local native="$work/src/apps/desktop/native"
  (cd "$native/shared/rust" && cargo build --release --locked --target aarch64-apple-darwin -q)
  (cd "$native" && VOICE_RUST_TARGET=aarch64-apple-darwin swift build -c release --package-path macos --scratch-path macos/.build/arm64 -q)
  local bin
  bin=$(cd "$native" && VOICE_RUST_TARGET=aarch64-apple-darwin swift build -c release --package-path macos --scratch-path macos/.build/arm64 --show-bin-path)
  for helper in "${helpers[@]}"; do shasum -a 256 "$bin/$helper" | cut -d' ' -f1 > "$work/$2-$helper"; done
}

build "$base" base
build "$head" head
status=0
for helper in "${helpers[@]}"; do
  if cmp -s "$work/base-$helper" "$work/head-$helper"; then
    echo "match $helper $(cat "$work/head-$helper")"
  else
    echo "MISMATCH $helper $(cat "$work/base-$helper") $(cat "$work/head-$helper")"
    status=1
  fi
done
exit $status
