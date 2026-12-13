# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at https://mozilla.org/MPL/2.0/.
import json
import subprocess
import sys

result = subprocess.run([sys.argv[1]], capture_output=True, text=True, timeout=10)
assert result.returncode == 0, result.stderr
messages = [json.loads(line) for line in result.stdout.splitlines()]
actions = [message["action"] for message in messages if message.get("event") == "action"]
assert actions == ["start", "finish", "start", "cancel", "startAgent", "finish", "start", "finish", "startHandsFree", "listenHandsFree", "toggleMode", "cancel", "closeChat", "start", "cancel"], actions
# F8's hold, as the app reads it (ADR-DESK-069): an answer for every request and every change, each
# about F8, a refusal always saying why. Last: held once allowed, let go when the session closed,
# not held while set up again, held again.
held = [message for message in messages if message.get("event") == "hotkeyState"]
assert all(message["hotkey"] == "F8" for message in held), held
assert all(message == {"event": "hotkeyState", "hotkey": "F8", "held": False, "canRecord": False, "reason": "needsShortcutPermission"} for message in held if not message["held"]), held
assert all(message == {"event": "hotkeyState", "hotkey": "F8", "held": True, "canRecord": False} for message in held if message["held"]), held
assert [message["held"] for message in held][-4:] == [True, False, False, True], held
assert [message["held"] for message in held].count(True) == 2, held
# Every requestHotkey reply (marked "replied" where it lands) comes right after the hotkeyState event
# carrying the same answer: the app reads the event, so it must be there first.
replies = [index for index, message in enumerate(messages) if message.get("event") == "replied"]
assert len(replies) == 9, replies
for index in replies:
    before = messages[index - 1]
    assert before.get("event") == "hotkeyState" and before["held"] == messages[index]["held"], messages[index - 2:index + 1]
# Disabled for Right Alt: the dictation is cancelled, and nothing more is said of F8.
assert messages[-1] == {"event": "action", "action": "cancel"}, messages[-1]
assert not [message for message in messages if message.get("event") == "hotkeyInstallationChanged"], messages
print("Ordered shortcut actions and active-recording revocation cancellation passed")
