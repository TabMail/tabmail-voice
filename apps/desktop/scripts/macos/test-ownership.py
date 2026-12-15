#!/usr/bin/env python3
"""Verify real Swift wrappers release their Rust allocations after success/refusal."""
import pathlib
import platform
import subprocess
import sys
import tempfile

root = pathlib.Path(__file__).resolve().parents[2]
native = root / "native/macos"
if "--skip-build" not in sys.argv:
    subprocess.run([str(root / "scripts/swift-errors.sh"), "build"], check=True)
binary_dir = pathlib.Path(subprocess.check_output(
    ["swift", "build", "--package-path", str(native), "--show-bin-path"], text=True).strip())
# Where the build leaves the modules and objects depends on the toolchain's default build system: Swift Build
# (Xcode 27) puts each module and one merged object per target in the bin folder; the native build system (Xcode 26.5,
# the release build's) puts the modules in Modules/ and a target's objects in <target>.build/. Read whichever is there.
modules = binary_dir / "Modules" if (binary_dir / "Modules").is_dir() else binary_dir


def objects(target):
    merged = binary_dir / f"{target}.o"
    if merged.is_file():
        return [str(merged)]
    found = sorted(str(path) for path in (binary_dir / f"{target}.build").glob("*.o"))
    if not found:
        raise SystemExit(f"No object files for {target} under {binary_dir}")
    return found


architecture = {"arm64": "aarch64", "x86_64": "x86_64"}[platform.machine()]
rust = root / f"native/shared/rust/target/{architecture}-apple-darwin/release"
with tempfile.TemporaryDirectory(prefix="voice-ownership-") as directory:
    executable = pathlib.Path(directory) / "ownership"
    subprocess.run([
        "xcrun", "swiftc", "-I", str(modules), "-I", str(native / "Sources/CVoiceCore"),
        str(root / "scripts/macos/fixtures/ownership.swift"),
        *objects("VoiceMacOSKit"), *objects("VoiceHelperSupport"),
        "-L", str(rust), "-ltabmail_voice_core", "-o", str(executable),
    ], check=True, timeout=120)
    result = subprocess.run([
        "/usr/bin/leaks", "--noContent", "--atExit", "--", str(executable),
    ], capture_output=True, text=True, timeout=60)
    output = result.stdout + result.stderr
    print(output)
    if (result.returncode != 0 or "NATIVE_OWNERSHIP_PASS 128" not in output
            or "0 leaks for 0 total leaked bytes" not in output):
        raise SystemExit("Native scoped allocation ownership failed")
