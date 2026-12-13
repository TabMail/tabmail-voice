# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at https://mozilla.org/MPL/2.0/.
import json
import subprocess
import sys
result = subprocess.run([sys.argv[1]], capture_output=True, text=True, timeout=5)
assert result.returncode == 0, result.stderr
lines = [json.loads(line) for line in result.stdout.splitlines()]
assert [line['action'] for line in lines if line['event'] == 'action'] == [
    'start', 'toggleMode', 'cancel', 'start', 'finish', 'start',
    'start', 'finish', 'startHandsFree', 'listenHandsFree', 'cancel', 'toggleMode', 'cancel',
    'startAgent', 'toggleMode', 'cancel', 'startAgentHandsFree', 'toggleMode', 'cancel',
    'closeChat',
    'start', 'finish', 'startAgent', 'finish'
], result.stdout
# Right Alt's hold, as the app reads it (ADR-DESK-069): one answer per request (asked, then asked
# again on each "ready"), and one when the Shell lets it go as AltGr. Held, given back as AltGr, held
# again once the Shell is ready; let go, which is not reported (only while Right Alt is wanted does
# its refusal reach the app); held again; held with the chat window open and twice more on "ready";
# refused as AltGr, refused with no word, and with no extension to ask.
held = [line for line in lines if line['event'] == 'hotkeyState']
assert all(line['hotkey'] == 'rightAlt' for line in held), result.stdout
assert [line['held'] for line in held] == [True, False, True, True, True, True, True, False, False, False], result.stdout
assert [line['reason'] for line in held if not line['held']] == ['altGr', 'altGr', 'taken', 'needsGnomeIntegration'], result.stdout
assert all('reason' not in line for line in held if line['held']), result.stdout
assert not [line for line in lines if line['event'] in ('hotkeyInstallationChanged', 'hotkeyUnavailable')], result.stdout
# Another window taking the focus, and a click elsewhere, reach the app once each, while the chat
# window is open: before its Escape closes it, and never before it opened or after it closed.
assert [line['event'] if line['event'] != 'action' else line['action'] for line in lines
        if line['event'] in ('chatFocusChanged', 'chatMouseDown') or line.get('action') == 'closeChat'] == ['chatFocusChanged', 'chatMouseDown', 'closeChat'], result.stdout
assert all(line == {'event': line['event']} for line in lines if line['event'] in ('chatFocusChanged', 'chatMouseDown')), result.stdout
print('GNOME recording ownership, ordered actions, chat Escape, focus changes and clicks, Right Alt, idle rejection and teardown passed')
