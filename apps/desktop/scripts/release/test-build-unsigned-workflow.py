#!/usr/bin/env python3
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at https://mozilla.org/MPL/2.0/.

"""The release build workflow (.github/workflows/build-unsigned.yml) runs in this public repository (ADR-DESK-068).

It may only start from a tag push, after the tag check and the app's own checks; may never see a secret, an
environment or a cache; uses only actions pinned to a full commit SHA; builds with an exact toolchain on exact runner
labels; builds electron-builder's real targets with signing, notarization and publishing off, and checks every app
before it is handed on; and keeps the jobs that build apart from the one that attests and publishes. The file is read
as text, as the workflow's own rules are about its text.

    python3 -I apps/desktop/scripts/release/test-build-unsigned-workflow.py
"""

import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[4]
WORKFLOW = ROOT / ".github" / "workflows" / "build-unsigned.yml"
PR_CHECKS = ROOT / ".github" / "workflows" / "pr-checks.yml"
PACKAGE_SH = ROOT / "apps" / "desktop" / "scripts" / "release" / "linux" / "package.sh"

MAC_APPS = {"arm64": "release/arm64/mac-arm64/TabMail Voice.app", "x64": "release/x64/mac/TabMail Voice.app",
            "universal": "release/universal/mac-universal/TabMail Voice.app"}
MAC_TARGETS = {"arm64": "--mac zip --arm64", "x64": "--mac zip --x64", "universal": "--mac dmg --universal"}
WINDOWS_APPS = {"x64": "win-unpacked", "arm64": "win-arm64-unpacked"}
LINUX_APPIMAGES = {"x64": "x86_64", "arm64": "arm64"}
BUILD_JOBS = ("build-macos", "build-windows-x64", "build-windows-arm64", "build-linux-x64", "build-linux-arm64")
RUNNER_LABELS = {
    "check-tag": "ubuntu-26.04",
    "checks": "macos-26",
    "build-macos": "macos-26",
    "build-windows-x64": "windows-2025",
    "build-windows-arm64": "windows-11-arm",
    "build-linux-x64": "ubuntu-26.04",
    "build-linux-arm64": "ubuntu-26.04-arm",
    "attest": "ubuntu-26.04",
}
# Each build job's outputs: one SHA-256 per file it hands on.
OUTPUTS = {
    "build-macos": ("arm64", "x64", "universal"),
    "build-windows-x64": ("sha256",),
    "build-windows-arm64": ("sha256",),
    "build-linux-x64": ("deb", "appimage"),
    "build-linux-arm64": ("deb", "appimage"),
}
# Each build job's one artifact, by its exact name, and the files in it ($version is the tag's version).
HANDED_ON = {
    "build-macos": ("voice-macos", ("voice-macos-arm64.zip", "voice-macos-x64.zip", "voice-macos-universal.zip")),
    "build-windows-x64": ("voice-windows-x64", ("voice-windows-x64.zip",)),
    "build-windows-arm64": ("voice-windows-arm64", ("voice-windows-arm64.zip",)),
    "build-linux-x64": ("voice-linux-x64", ("TabMail-Voice-$version-linux-x64.deb", "TabMail-Voice-$version-linux-x86_64.AppImage")),
    "build-linux-arm64": ("voice-linux-arm64", ("TabMail-Voice-$version-linux-arm64.deb", "TabMail-Voice-$version-linux-arm64.AppImage")),
}
ALLOWED_EXPRESSIONS = {"github.ref", "github.ref_name", "github.token", "runner.temp", "steps.attest.outputs.bundle-path"}
ALLOWED_EXPRESSIONS |= {f"steps.hash.outputs.{name}" for names in OUTPUTS.values() for name in names}
ALLOWED_EXPRESSIONS |= {f"needs.{job}.outputs.{name}" for job, names in OUTPUTS.items() for name in names}
EXPRESSION = re.compile(r"\$\{\{(.*?)\}\}", re.S)
# The only keys whose value may hold an expression: env names, `with:` inputs, job outputs and the concurrency group.
# A run script never may, in any YAML form, so the rule is checked line by line on the raw text, comment lines
# included: a `#` line inside a script is script text, and GitHub evaluates any expression in it.
EXPRESSION_KEYS = ("TAG", "GH_TOKEN", "BUNDLE", "MACOS_ARM64_SHA256", "MACOS_X64_SHA256", "MACOS_UNIVERSAL_SHA256",
                   "WINDOWS_X64_SHA256", "WINDOWS_ARM64_SHA256", "LINUX_X64_DEB_SHA256", "LINUX_X64_APPIMAGE_SHA256",
                   "LINUX_ARM64_DEB_SHA256", "LINUX_ARM64_APPIMAGE_SHA256", "sha256", "arm64", "x64", "universal", "deb",
                   "appimage", "path", "subject-path", "group")
EXPRESSION_LINE = re.compile(rf"\s*(- )?({'|'.join(re.escape(key) for key in EXPRESSION_KEYS)}): \S.*")
TOOLCHAIN = ('          [ "$(node -v)" = "$NODE_VERSION" ] || {\n'
             '            echo "::error::Node $NODE_VERSION is required"\n'
             '            exit 1\n'
             '          }')
RUST = ('          cd apps/desktop/native/shared/rust\n'
        '          rustup toolchain install --no-self-update\n'
        '          [ "$(rustc -V)" = "$RUSTC_VERSION" ] || {\n'
        '            echo "::error::$RUSTC_VERSION is required"\n'
        '            exit 1\n'
        '          }')
XCODE = ('          sudo xcode-select -s "$XCODE_APP"\n'
         '          [ "$(xcodebuild -version | head -n 1)" = "$XCODE_VERSION" ] || {\n'
         '            echo "::error::$XCODE_VERSION is required"\n'
         '            exit 1\n'
         '          }')
PYTHON = ('          [ "$(python -c \'import platform; print(platform.python_version())\')" = "$PYTHON_VERSION" ] || {\n'
          '            echo "::error::Python $PYTHON_VERSION is required"\n'
          '            exit 1\n'
          '          }')
DITTO = 'ditto -c -k --keepParent --norsrc --noextattr --noqtn --noacl "$app" "$RUNNER_TEMP/out/voice-macos-{arch}.zip"'


def lines(text):
    """The lines, trailing spaces removed, without the comment lines."""
    return [line.rstrip() for line in text.split("\n") if not line.strip().startswith("#")]


def misplaced_expressions(text):
    """Every raw line holding an expression that is not the value of an allowed key."""
    return [line for line in text.split("\n") if "${{" in line and not EXPRESSION_LINE.fullmatch(line)]


# YAML forms that would let an expression reach a run script without `${{` on the script's own line: an anchor or
# alias (an allowed value aliased into `run:`), a merge key, and a double-quoted escape (`"\\u0024{{ ... }}"`, which YAML
# decodes before GitHub evaluates it), and a double-quoted value whose line ends in an escaped line break, which YAML
# joins to the next line (`"echo $\` then `{{ ... }}"`). The workflow uses none of them, so each is refused anywhere in
# the raw text; its own trailing backslashes are all inside `run: |` blocks.
HIDING_FORMS = re.compile(r"""^\s*(- )?([^\s#'"][^:#]*:\s+)?[&*][^\s]|<<:|\\[uUx]|:\s+"(?:[^"\\]|\\.)*\\$""")
# Running a received file: an interpreter given one, or one run as a command. Received files are under
# $RUNNER_TEMP/in, then copied to $RUNNER_TEMP/out ($in and $out in the scripts), and the bundle is $BUNDLE.
# As an interpreter's argument the folder may be quoted on its own (`"$RUNNER_TEMP"/in/x`, the attest job's own style);
# at a line's start only the whole path is, since `"$RUNNER_TEMP"/out/*` starts gh release create's continuation line.
RECEIVED = r'"?\$(\{?RUNNER_TEMP\}?/(in|out)|\{?in\}?|\{?out\}?|\{?BUNDLE\}?)\b'
RECEIVED_ARGUMENT = r'"?\$(\{?RUNNER_TEMP\}?"?/(in|out)|\{?in\}?|\{?out\}?|\{?BUNDLE\}?)\b'
RUNS_RECEIVED = re.compile(rf"(^|[;&|(`]|\$\(|\s)(python3?|bash|sh|zsh|node|perl|ruby|pwsh|source|exec|env|\.)(\s+-\S+)*\s+{RECEIVED_ARGUMENT}"
                           rf"|^\s*{RECEIVED}", re.M)
# apt and dpkg in any form; dpkg-deb, which only reads, is the recheck's, inside verify.py.
APT_OR_DPKG = re.compile(r"\bapt(-get)?\b|\bdpkg\b(?!-deb)")


def hiding_forms(text):
    """Every raw line holding a YAML anchor, alias, merge key or escape."""
    return [line for line in text.split("\n") if HIDING_FORMS.search(line)]


def jobs(all_lines):
    """Each job's lines, keyed by its name."""
    start = all_lines.index("jobs:")
    result = {}
    name = None
    for line in all_lines[start + 1:]:
        match = re.fullmatch(r"  ([A-Za-z0-9_-]+):", line)
        if match:
            name = match.group(1)
            result[name] = []
        elif name is not None:
            result[name].append(line)
    return result


def steps(job_lines):
    """Each step's lines, in order."""
    result = []
    for line in job_lines:
        if line.startswith("      - "):
            result.append([line])
        elif result and (line.startswith("        ") or not line.strip()):
            result[-1].append(line)
    return result


def step_named(job_lines, name):
    found = [step for step in steps(job_lines) if step[0] == f"      - name: {name}"]
    if len(found) != 1:
        raise AssertionError(f"{len(found)} steps named {name!r}")
    return "\n".join(found[0])


def block(job_lines, key):
    start = job_lines.index(f"    {key}:")
    granted = []
    for line in job_lines[start + 1:]:
        if not line.startswith("      "):
            break
        granted.append(line.strip())
    return granted


def in_order(test, text, *parts):
    """Each part is in `text`, once, after the one before it."""
    at = -1
    for part in parts:
        test.assertEqual(text.count(part), 1, part)
        test.assertGreater(text.index(part), at, part)
        at = text.index(part)


class TestBuildUnsignedWorkflow(unittest.TestCase):
    def setUp(self):
        self.text = WORKFLOW.read_text(encoding="utf-8")
        self.lines = lines(self.text)
        self.body = "\n".join(self.lines)
        self.jobs = jobs(self.lines)
        self.job_text = {name: "\n".join(job) for name, job in self.jobs.items()}

    def test_it_starts_only_from_a_tag_push(self):
        start = self.lines.index("on:")
        trigger = []
        for line in self.lines[start + 1:]:
            if line and not line.startswith(" "):
                break
            if line.strip():
                trigger.append(line.strip())
        self.assertEqual(trigger, ["push:", "tags:", '- "v*"'])

    def test_it_names_no_secret_environment_or_cache(self):
        lowered = self.body.lower()
        self.assertNotIn("secrets", lowered)
        self.assertNotIn("inherit", lowered)
        self.assertNotIn("environment:", lowered)
        # The one mention of a cache is setup-node's, turned off.
        self.assertEqual(lowered.replace("package-manager-cache: false", "").count("cache"), 0)
        self.assertEqual(self.body.count("uses: actions/setup-node@"), self.body.count("package-manager-cache: false"))
        self.assertEqual(self.body.count("uses: actions/setup-node@"), 6)

    def test_it_grants_nothing_by_default(self):
        self.assertIn("permissions: {}", self.lines)

    def test_its_expressions_are_only_the_few_it_needs(self):
        found = {expression.strip() for expression in EXPRESSION.findall(self.text)}
        self.assertEqual(found, ALLOWED_EXPRESSIONS)

    def test_no_run_script_holds_an_expression(self):
        self.assertEqual(misplaced_expressions(self.text), [])
        self.assertEqual(sum("${{" in line for line in self.text.split("\n")), 44)

    def test_an_expression_in_any_form_of_run_script_is_found(self):
        cases = {
            "a block with a header comment": "        run: | # build\n          # ${{ toJSON(secrets) }}\n",
            "a `- run:` step": "      - run: echo ${{ needs.build-linux-x64.outputs.deb }}\n",
            "a kept-newline block": "        run: |+\n          echo ${{ github.ref_name }}\n",
            "an indented block": "        run: |2\n            echo ${{ github.ref_name }}\n",
            "a multi-line plain value": "        run: echo one\n          ${{ github.ref_name }}\n",
            "a multi-line quoted value": '        run: "echo one\n          ${{ github.ref_name }}"\n',
            "an allowed name in the middle of a line": "          echo TAG: ${{ github.ref_name }}\n",
        }
        for name, fixture in cases.items():
            with self.subTest(name):
                self.assertEqual(len(misplaced_expressions(fixture)), 1, fixture)
        for allowed in ("          TAG: ${{ github.ref_name }}", "      - path: ${{ runner.temp }}/in",
                        "  group: build-unsigned-${{ github.ref }}"):
            self.assertEqual(misplaced_expressions(allowed), [], allowed)

    def test_no_yaml_anchor_alias_or_escape_can_carry_an_expression_into_a_script(self):
        self.assertEqual(hiding_forms(self.text), [])
        cases = {
            "an anchor": "          TAG: &tag ${{ github.ref_name }}\n",
            "an alias": "        run: *tag\n",
            "an aliased list item": "      - *steps\n",
            "a merge key": "        env:\n          <<: [*env]\n",
            "a unicode escape": '        run: "echo \\u0024{{ github.ref_name }}"\n',
            "a long unicode escape": '        run: "echo \\U00000024{{ github.ref_name }}"\n',
            "a hex escape": '        run: "echo \\x24{{ github.ref_name }}"\n',
            "an escaped line break": '        run: "echo $\\\n          {{ github.ref_name }}"\n',
        }
        for name, fixture in cases.items():
            with self.subTest(name):
                self.assertEqual(len(hiding_forms(fixture)), 1, fixture)
        for allowed in ('          cp "$in/a" "$out/"', "          make && echo done 2>&1", '          ls "$RUNNER_TEMP"/out/*'):
            self.assertEqual(hiding_forms(allowed), [], allowed)

    def test_no_step_or_job_runs_on_a_condition_or_continues_on_error(self):
        for line in self.lines:
            self.assertIsNone(re.match(r"^\s*(- )?if\s*:", line), line)
        self.assertNotIn("continue-on-error", self.body)
        self.assertNotIn("strategy:", self.body)

    def test_the_jobs_are_the_tag_check_the_checks_the_builds_and_the_attest_job(self):
        self.assertEqual(set(self.jobs), set(RUNNER_LABELS))
        # Every job has its own permissions block, so no job hides inside the one above it.
        self.assertEqual(sum(line == "    permissions:" for line in self.lines), len(RUNNER_LABELS))

    def test_every_job_runs_on_its_exact_runner_label(self):
        for name, label in RUNNER_LABELS.items():
            self.assertIn(f"    runs-on: {label}", self.jobs[name], name)
        self.assertNotIn("-latest", self.body)

    def test_the_tag_check_and_the_apps_checks_run_before_every_build(self):
        self.assertIn('        run: python3 -I apps/desktop/scripts/release/check-release-tag.py "$TAG" origin/main', self.jobs["check-tag"])
        self.assertIn("    needs: check-tag", self.jobs["checks"])
        for name in BUILD_JOBS:
            self.assertIn("    needs: checks", self.jobs[name], name)
        self.assertIn(f"    needs: [{', '.join(BUILD_JOBS)}]", self.jobs["attest"])
        in_order(self, step_named(self.jobs["checks"], "Run the app's checks"), "npm test", "npm run typecheck", "npm run lint",
                 "./scripts/swift-errors.sh test -c release --no-parallel", "python3 scripts/macos/test-ownership.py")

    def test_the_moved_suites_run_in_the_checks_and_linux_jobs(self):
        suites = step_named(self.jobs["checks"], "Run the release checks' suites")
        for suite in ("python3 scripts/release/test-check-app.py", "python3 scripts/release/test-macos-architectures.py",
                      "python3 -I scripts/release/test-release-checks.py", "python3 -I scripts/release/test-pack-windows-app.py",
                      "python3 -I scripts/release/test-build-unsigned-workflow.py", "node scripts/release/test-verify-pdf.cjs"):
            self.assertIn(f"          {suite}\n", suites + "\n", suite)
        for name in ("build-linux-x64", "build-linux-arm64"):
            linux = step_named(self.jobs[name], "Run the Linux release checks' suites")
            in_order(self, linux, "python3 scripts/release/linux/test-verify.py", "python3 scripts/release/linux/test-package-permissions.py")
            # test-stage-runtime.cjs is the packaging test's stand-in builder, not a suite: run alone it has no inputs.
            self.assertNotIn("test-stage-runtime", linux)
            in_order(self, self.job_text[name], "Run the Linux release checks' suites", "Package, verify and install the packages")

    def test_the_jobs_before_attesting_may_only_read(self):
        for name in RUNNER_LABELS:
            if name != "attest":
                self.assertEqual(block(self.jobs[name], "permissions"), ["contents: read"], name)

    def test_the_attest_job_grants_only_what_publishing_needs(self):
        self.assertEqual(sorted(block(self.jobs["attest"], "permissions")), ["attestations: write", "contents: write", "id-token: write"])

    def test_every_building_job_checks_the_exact_toolchain(self):
        self.assertIn('  NODE_VERSION: "v24.22.1"', self.lines)
        self.assertRegex(self.body, r'\n  RUSTC_VERSION: "rustc \d+\.\d+\.\d+ \([0-9a-f]{9} \d{4}-\d{2}-\d{2}\)"\n')
        self.assertRegex(self.body, r'\n  XCODE_APP: "/Applications/Xcode_\d+\.\d+\.app"\n  XCODE_VERSION: "Xcode \d+\.\d+"\n')
        for name in ("checks", *BUILD_JOBS):
            toolchain = step_named(self.jobs[name], "Check the toolchain")
            self.assertIn(TOOLCHAIN, toolchain, name)
            self.assertIn(RUST, toolchain, name)
            self.assertEqual(XCODE in toolchain, name in ("checks", "build-macos"), name)
            self.assertIn("          node-version: 24.22.1", self.jobs[name], name)
            # The dependencies install from the lockfile only after the toolchain is checked.
            in_order(self, self.job_text[name], "Check the toolchain", "npx --yes npm@11.19.1 ci")
        self.assertEqual(self.body.count("npm install"), 0)

    def test_every_job_that_installs_the_dependencies_installs_electrons_runtime_next(self):
        # Electron 45 no longer downloads its runtime at npm ci, and several jobs read node_modules/electron/dist (the
        # packaging test, the macOS package's licences, the Linux packages' --config.electronDist). Listing the jobs
        # that read it missed the Linux ones, so every job that installs the dependencies installs the runtime too.
        installing = [name for name in self.job_text if "npx --yes npm@11.19.1 ci" in self.job_text[name]]
        self.assertEqual(len(installing), 6, installing)
        for name in installing:
            text = self.job_text[name]
            self.assertEqual(text.count("npx --yes npm@11.19.1 ci"), 1, name)
            self.assertEqual(text.count("node node_modules/electron/install.js"), 1, name)
            in_order(self, text, "npx --yes npm@11.19.1 ci\n", "node node_modules/electron/install.js\n")
            after = text.split("npx --yes npm@11.19.1 ci\n", 1)[1].lstrip()
            self.assertTrue(after.startswith("node node_modules/electron/install.js"), name)

    def test_pull_requests_run_the_checks_job_step_for_step_on_the_same_toolchain(self):
        # A Mac with newer tools can pass what the pinned ones fail (Xcode 26.5's SDK imports AVFAudio's converter input
        # block as @Sendable, Xcode 27's does not), so pull requests run this job as it is, on the same pins; a green run
        # there stands in for checks run locally on other tool versions. Only the checkout's name and the tag check
        # differ.
        pr_lines = lines(PR_CHECKS.read_text(encoding="utf-8"))
        theirs, ours = jobs(pr_lines)["release-checks"], self.jobs["checks"]
        self.assertEqual(ours[0], "    needs: check-tag")
        self.assertEqual(theirs[0], "    runs-on: macos-26")
        renamed = [line.replace("      - name: Check out the pull request", "      - name: Check out the tagged commit")
                   for line in theirs]
        self.assertEqual(renamed, ours[1:])
        self.assertGreater(len(steps(theirs)), 5)
        for name in ("NODE_VERSION", "RUSTC_VERSION", "XCODE_APP", "XCODE_VERSION"):
            pinned = [line for line in self.lines if line.startswith(f"  {name}: ")]
            self.assertEqual(len(pinned), 1, name)
            self.assertIn(pinned[0], pr_lines, name)

    def test_signing_notarization_and_publishing_are_off_in_every_build(self):
        self.assertIn('  CSC_IDENTITY_AUTO_DISCOVERY: "false"', self.lines)
        builds = re.findall(r"[^\n]*npm run dist[^\n]*", self.body)
        self.assertEqual(len(builds), 5)
        for build in builds:
            self.assertIn("--publish never", build)
            if "--mac" in build:
                self.assertIn("-c.mac.identity=null -c.mac.notarize=false", build)
        self.assertNotIn("electron-builder", self.body)
        package = PACKAGE_SH.read_text(encoding="utf-8")
        calls = re.findall(r"[^\n]*electron-builder/cli\.js[^\n]*", package)
        self.assertEqual(len(calls), 1)
        self.assertIn("--linux deb AppImage", calls[0])
        self.assertIn("--publish never", calls[0])

    def test_only_real_targets_are_built(self):
        package = PACKAGE_SH.read_text(encoding="utf-8")
        for text in (self.body, package):
            self.assertNotIn("--dir", text)
        windows = [build for build in re.findall(r"[^\n]*npm run dist[^\n]*", self.body) if "--win" in build]
        self.assertEqual(sorted(windows), sorted(f"        run: npm run dist -- --win nsis --{arch} --publish never" for arch in WINDOWS_APPS))

    def test_each_mac_app_is_built_with_its_architecture_checked_then_packed(self):
        mac = self.job_text["build-macos"]
        self.assertNotIn("npm run build", mac)
        for arch, app in MAC_APPS.items():
            with self.subTest(arch=arch):
                step = step_named(self.jobs["build-macos"], f"Build, check and pack the {arch} app")
                in_order(self, step,
                         f"VOICE_MAC_ARCH={arch} npm run dist -- {MAC_TARGETS[arch]} --publish never -c.directories.output=release/{arch} ",
                         f'app="{app}"',
                         f'python3 -I scripts/release/check-app.py macos "$app" {arch} "${{TAG#v}}"',
                         f'scripts/release/verify-pdf.cjs "$app/Contents/Resources"',
                         DITTO.format(arch=arch))
        self.assertEqual(mac.count("ditto "), 3)
        self.assertEqual(self.body.count("ditto "), 3)

    def test_each_windows_app_is_checked_then_packed_with_its_runtime(self):
        for arch, app in WINDOWS_APPS.items():
            with self.subTest(arch=arch):
                job = self.jobs[f"build-windows-{arch}"]
                in_order(self, "\n".join(job), "npm run dist", "Check and pack the app")
                step = step_named(job, "Check and pack the app")
                in_order(self, step,
                         f"python -I apps/desktop/scripts/release/check-app.py windows apps/desktop/release/{app} {arch}",
                         f'python -I apps/desktop/scripts/release/pack-windows-app.py apps/desktop/release {arch} apps/desktop/dist/runtime/vc_redist.exe "$RUNNER_TEMP/out/voice-windows-{arch}.zip"')
                self.assertIn(f"          architecture: {arch}", job)

    def test_each_windows_job_checks_and_packs_with_the_pinned_python(self):
        """pack-windows-app.py needs Python 3.12 or later (os.path.isjunction): a runner image's own python could be
        older, and the job would fail only after the tag is pushed, which costs a version."""
        found = re.search(r'\n  PYTHON_VERSION: "(3\.(\d+)\.\d+)"\n', self.body)
        self.assertIsNotNone(found)
        version, minor = found.group(1), int(found.group(2))
        self.assertGreaterEqual(minor, 12)
        self.assertEqual(self.body.count("uses: actions/setup-python@"), len(WINDOWS_APPS))
        for arch in WINDOWS_APPS:
            with self.subTest(arch=arch):
                name = f"build-windows-{arch}"
                setup = step_named(self.jobs[name], "Set up Python")
                self.assertIn("        uses: actions/setup-python@", setup)
                self.assertIn(f"          python-version: {version}", setup.split("\n"))
                self.assertIn(f"          architecture: {arch}", setup.split("\n"))
                self.assertIn(PYTHON, step_named(self.jobs[name], "Check the toolchain"))
                in_order(self, self.job_text[name], "- name: Set up Python", "- name: Check the toolchain", "- name: Check and pack the app")

    def test_each_linux_job_hands_on_the_packages_package_sh_verified(self):
        for arch, appimage in LINUX_APPIMAGES.items():
            with self.subTest(arch=arch):
                step = step_named(self.jobs[f"build-linux-{arch}"], "Package, verify and install the packages")
                in_order(self, step, f'export TARGET_ARCH={arch} VOICE_VERSION="${{TAG#v}}"', "bash apps/desktop/scripts/release/linux/package.sh",
                         f'cp "apps/desktop/release/TabMail-Voice-$VOICE_VERSION-linux-{arch}.deb" "apps/desktop/release/TabMail-Voice-$VOICE_VERSION-linux-{appimage}.AppImage" "$RUNNER_TEMP/out/"')
        package = PACKAGE_SH.read_text(encoding="utf-8")
        in_order(self, package, 'python3 "$checks/verify.py" "$deb" "$app" "$TARGET_ARCH"\n', 'python3 "$checks/verify.py" --appimage',
                 'sudo apt-get install -y "$deb"', 'python3 "$checks/verify.py" "$deb" "$app" "$TARGET_ARCH" --installed')

    def test_no_fpm_or_runtime_override_and_no_gem(self):
        package = PACKAGE_SH.read_text(encoding="utf-8")
        for text in (self.text, package):
            for name in ("USE_SYSTEM_FPM", "CUSTOM_FPM_PATH", "APPIMAGE_TOOLS_PATH", "gem install", "ruby"):
                self.assertNotIn(name, text)

    def test_each_build_job_hands_on_once_with_each_files_hash(self):
        for name, outputs in OUTPUTS.items():
            with self.subTest(job=name):
                job = self.jobs[name]
                self.assertEqual(block(job, "outputs"), [f"{output}: ${{{{ steps.hash.outputs.{output} }}}}" for output in outputs])
                text = "\n".join(job)
                self.assertEqual(text.count("uses: actions/upload-artifact@"), 1)
                artifact, files = HANDED_ON[name]
                self.assertIn(f"          name: {artifact}", job)
                self.assertIn("          path: ${{ runner.temp }}/out", job)
                self.assertIn("          retention-days: 1", job)
                self.assertIn("          if-no-files-found: error", job)
                hashing = step_named(job, "Hash")
                if name == "build-macos":
                    self.assertIn("for arch in arm64 x64 universal; do", hashing)
                    self.assertIn('"$arch=$(shasum -a 256 "$RUNNER_TEMP/out/voice-macos-$arch.zip"', hashing)
                else:
                    self.assertEqual(len(files), len(outputs))
                    for output, file in zip(outputs, files):
                        self.assertIn(f'echo "{output}=$(sha256sum < "$RUNNER_TEMP/out/{file}"', hashing)
                # The hash is the last step before the hand-on.
                names = [step[0] for step in steps(job)]
                self.assertEqual(names[-2:], ["      - name: Hash", names[-1]])

    def test_the_attest_job_builds_and_runs_nothing_it_received(self):
        text = self.job_text["attest"]
        for command in ("npm", "npx", "node ", "electron-builder", "cargo", "rustup", "package.sh", "dpkg -i", "apt-get",
                        "--appimage-extract", "ditto", "chmod"):
            self.assertNotIn(command, text)
        self.assertNotIn("setup-node", text)
        self.assertIsNone(APT_OR_DPKG.search(text))
        self.assertEqual(RUNS_RECEIVED.findall(text), [])

    def test_a_received_file_run_in_any_form_is_found(self):
        for line in ('          python3 "$RUNNER_TEMP/in/x.py"', '          bash -e "$in/x.sh"', "          sh $out/x",
                     '          node "${RUNNER_TEMP}/in/x.js"', '          . "$BUNDLE"', '          "$RUNNER_TEMP/in/TabMail.AppImage" --version',
                     '          "$in/x"', "          x=$(sh $in/x)", "          true && perl $in/x", "          env $in/x",
                     '          python3 "$RUNNER_TEMP"/in/x.py', '          bash "${RUNNER_TEMP}"/out/x.sh'):
            with self.subTest(line):
                self.assertIsNotNone(RUNS_RECEIVED.search(line), line)
        for line in ('          python3 -I "$checks/verify.py" --recheck "$RUNNER_TEMP/in/x.deb" apps/desktop x64',
                     '          cp "$in/x.zip" "$out/y.zip"', '          cp "$BUNDLE" "$RUNNER_TEMP/out/z.jsonl"',
                     '            "$RUNNER_TEMP"/out/*'):
            with self.subTest(line):
                self.assertIsNone(RUNS_RECEIVED.search(line), line)

    def test_apt_or_dpkg_in_any_form_is_found(self):
        for line in ("sudo apt install -y x", "apt-get update", 'sudo dpkg -i "$in/x.deb"', "dpkg --install x.deb"):
            with self.subTest(line):
                self.assertIsNotNone(APT_OR_DPKG.search(line), line)
        for line in ("dpkg-deb -f x.deb Package", "cd apps/desktop"):
            with self.subTest(line):
                self.assertIsNone(APT_OR_DPKG.search(line), line)

    def test_the_attest_job_receives_each_file_by_name_and_checks_it_before_attesting(self):
        attest_steps = steps(self.jobs["attest"])
        names = [step[0] for step in attest_steps]
        downloads = [step for step in attest_steps if any("actions/download-artifact@" in line for line in step)]
        received = [line.strip() for step in downloads for line in step if line.startswith("          name: ")]
        self.assertEqual(received, [f"name: {artifact}" for artifact, _ in HANDED_ON.values()])
        for step in downloads:
            self.assertIn("          path: ${{ runner.temp }}/in", step)
        check = names.index("      - name: Check the files are the ones the build jobs reported")
        recheck = names.index("      - name: Recheck the Linux packages against the tag's files")
        naming = names.index("      - name: Name the release files")
        attest = names.index("      - name: Attest the files and the notices")
        self.assertLess(max(names.index(step[0]) for step in downloads), check)
        self.assertLess(check, recheck)
        self.assertLess(recheck, naming)
        self.assertLess(naming, attest)
        check_text = "\n".join(attest_steps[check])
        expected = [file for _, files in HANDED_ON.values() for file in files]
        pairs = re.findall(r'^            "?([^" ]+)"? "\$([A-Z0-9_]+)"', check_text, re.M)
        self.assertEqual([name for name, _ in pairs], expected)
        self.assertIn('          python3 -I apps/desktop/scripts/release/check-release-artifacts.py "$RUNNER_TEMP/in" \\', check_text)
        sources = {env: re.search(rf"^          {env}: \$\{{\{{ (\S+) \}}\}}$", check_text, re.M).group(1) for _, env in pairs}
        self.assertEqual(sorted(sources.values()), sorted(f"needs.{job}.outputs.{output}" for job, outputs in OUTPUTS.items() for output in outputs))

    def test_the_attest_job_rechecks_both_linux_packages_without_running_them(self):
        recheck = step_named(self.jobs["attest"], "Recheck the Linux packages against the tag's files")
        for arch, appimage in LINUX_APPIMAGES.items():
            self.assertIn(f'python3 -I "$checks/verify.py" --recheck "$RUNNER_TEMP/in/TabMail-Voice-$version-linux-{arch}.deb" apps/desktop {arch}', recheck)
            self.assertIn(f'python3 -I "$checks/verify.py" --recheck --appimage "$RUNNER_TEMP/in/TabMail-Voice-$version-linux-{appimage}.AppImage" apps/desktop {arch}', recheck)
        self.assertEqual(recheck.count("verify.py"), 4)
        self.assertNotIn("--installed", recheck)

    def test_the_attestation_covers_exactly_the_named_release_files(self):
        self.assertIn("          subject-path: ${{ runner.temp }}/out/*", self.jobs["attest"])
        self.assertEqual(self.body.count("subject-path:"), 1)
        naming = step_named(self.jobs["attest"], "Name the release files")
        for arch in MAC_APPS:
            self.assertIn(f'cp "$in/voice-macos-{arch}.zip" "$out/TabMail-Voice-$version-macos-{arch}-unsigned.zip"', naming)
        for arch in WINDOWS_APPS:
            self.assertIn(f'cp "$in/voice-windows-{arch}.zip" "$out/TabMail-Voice-$version-windows-{arch}-unsigned.zip"', naming)
        # The Linux packages keep their shipped names: they are the shipped files.
        for arch, appimage in LINUX_APPIMAGES.items():
            self.assertIn(f'cp "$in/TabMail-Voice-$version-linux-{arch}.deb" "$out/"', naming)
            self.assertIn(f'cp "$in/TabMail-Voice-$version-linux-{appimage}.AppImage" "$out/"', naming)
        self.assertIn('cp THIRD_PARTY_LICENSES.md THIRD_PARTY_NOTICES.md "$out/"', naming)
        self.assertEqual(naming.count("cp "), 10)
        self.assertNotIn("latest", naming)
        self.assertNotIn(".yml", self.body.replace("build-unsigned.yml", ""))

    def test_the_release_is_a_pre_release_of_the_existing_tag(self):
        job = [line for line in self.jobs["attest"] if line.strip()]
        text = "\n".join(job)
        self.assertTrue(text.endswith(
            '          gh release create "$TAG" \\\n'
            '            --repo "$GITHUB_REPOSITORY" \\\n'
            '            --verify-tag \\\n'
            '            --prerelease \\\n'
            '            --title "$TAG" \\\n'
            '            --notes-file "$RUNNER_TEMP/notes.md" \\\n'
            '            "$RUNNER_TEMP"/out/*'), text[-600:])
        self.assertEqual(self.body.count("gh release create"), 1)
        self.assertNotIn("--latest", self.body)
        self.assertIn('cp "$BUNDLE" "$RUNNER_TEMP/out/TabMail-Voice-$version-unsigned.attestation.jsonl"', text)

    def test_every_action_is_pinned_to_a_full_commit(self):
        uses = [line.strip() for line in self.lines if re.match(r"^\s*(- )?uses:", line)]
        self.assertEqual(len(uses), 27)
        for line in uses:
            reference = line.split("@", 1)[1].split(" ", 1)[0] if "@" in line else ""
            self.assertRegex(reference, r"^[0-9a-f]{40}$", line)

    def test_the_tag_check_and_the_attest_job_check_out_the_whole_history(self):
        """The tag check asks whether the tag is on main, and the release notes read the log since the last
        release: both need every commit, not the shallow default."""
        for job in ("check-tag", "attest"):
            checkout = step_named(self.jobs[job], "Check out the tagged commit")
            self.assertIn("fetch-depth: 0", [line.strip() for line in checkout.split("\n")], job)
        self.assertEqual(self.body.count("fetch-depth:"), 2)

    def test_every_checkout_drops_its_credentials(self):
        stripped = [line.strip() for line in self.lines]
        checkouts = [i for i, line in enumerate(stripped) if "uses: actions/checkout@" in line]
        self.assertEqual(len(checkouts), len(RUNNER_LABELS))
        for index in checkouts:
            following = []
            for line in stripped[index + 1:]:
                if line.startswith("- "):
                    break
                following.append(line)
            self.assertIn("persist-credentials: false", following)


if __name__ == "__main__":
    unittest.main()
