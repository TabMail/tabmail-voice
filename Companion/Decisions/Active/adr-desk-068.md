## ADR-DESK-068: Releases are built from the tag in this repository, unsigned, checked and attested

**Context:** Until now no public record tied a shipped Voice file to a commit: the macOS apps were
built on a developer's Mac, and the Windows and Linux packages by build jobs that could build any ref
while holding the signing and upload credentials. A build needs none of them, and a file built from
an unrecorded ref cannot be checked against the source by anyone else.

**Decision:**
- A release is built from its `vX.Y.Z` tag by a workflow in this repository that holds no credential:
  read-only access, no secret, no environment, no cache, and electron-builder's real targets with
  signing, notarization and publishing off. Each built app or package is attested to this repository,
  the workflow and the tag's commit, and published as a pre-release of the tag. Signing and upload run
  later, apart from any build, on these attested files only.
- Before a built app is handed on, the build checks it with the scripts in
  `apps/desktop/scripts/release/`, which hold every check of a built app that does not depend on a
  signature:
  - `check-app.py`: on macOS, the helpers folder holds exactly the app's helpers (hidden files
    included), each and the main executable with exactly the app's architectures; exactly the two
    `@napi-rs/keyring-darwin-*` folders, each binary universal; every other Mach-O file with the app's
    architectures (`verify-macos-architectures.py`); `Info.plist`'s version is the tag's and
    `ElectronSquirrelPreventDowngrades` is true. On macOS and Windows, one check of
    `resources/app-update.yml` (which electron-builder writes only for a real target, and
    electron-updater reads before every download): the generic provider, exactly the feed URL
    (`macos` with no architecture, ADR-DESK-041; `windows-<arch>`, ADR-DESK-050), the download cache's
    folder, and on Windows exactly one publisher.
  - `verify-pdf.cjs`: the packaged PDF reader, run on the app's resources by the app's own Electron.
  - `linux/package.sh` builds the `.deb` and the AppImage from the checkout at the tag's commit, and
    `linux/verify.py` checks them against the build (the payload, the apt source and keys as
    conffiles, no world-writable file, the AppImage's static runtime and block map, its update
    settings) and the `.deb`'s installed files, stopping at the first failure. Neither package is
    signed, so these are the shipped bytes (ADR-DESK-058, ADR-DESK-059).
  Each has offline tests beside it (`test-*.py`, `test-*.cjs`), each refusal beside the built app
  passing; vitest does not run them (it includes only `test/`), the release's checks job does.
- The workflow is `.github/workflows/build-unsigned.yml`. A tag check (`check-release-tag.py`: vX.Y.Z,
  on main, `apps/desktop/package.json`'s version) and the app's own checks run before any build. Each
  platform builds in its own job with read-only access and hands on exactly its files with each one's
  SHA-256; the Mac apps are packed with `ditto`, the Windows app and its runtime installer with
  `pack-windows-app.py`. A last job, which builds nothing, checks it received exactly those files
  (`check-release-artifacts.py`), rechecks the Linux packages against the tag's files without
  installing or running them (`verify.py --recheck`), then attests and publishes. Its own rules (no
  expression in a run script, every action pinned to a full commit, exact runner labels and
  toolchain, no step condition) are tested by `test-build-unsigned-workflow.py`.

**Consequences:**
- Anyone can check that a shipped file was built from a given commit by this workflow.
- A check that needs the signature (the Developer ID, notarization, the hardened runtime, the
  installer's signature) runs where the signing does, after these.
- A failed release build is fixed by a new version; a tag is never moved.
