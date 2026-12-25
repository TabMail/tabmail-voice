## ADR-DESK-064: The app sends a protocol version, and shares Thunderbird's and iOS's prompts and tools

**Context:** Owner, 2026-10-19: Voice kept its own copies of prompts and tools that Thunderbird and
iOS have too, because the backend picks them by the client's version and this app's version line
(0.x) is not theirs (1.x). *"We could also introduce the protocol number pretty much similar to the
other platforms ... and that could allow us to use their platform as a shared one instead of having
an identical copy. We should do that ... because we already sent which tools are available and
that's programmatically disabled on the backend, it should be fine."* In 0.3.0 (owner's choice).

**Decision:**
- Every backend request carries `X-Client-Protocol: <config.clientProtocol>` (`requestHeaders`) beside
  `X-Client-Version`, the app's own version, which stays what users see and what reports carry. The
  backend picks this app's prompts and tools at the protocol version (backend ADR-017 amendment,
  "the protocol version"); a build without it (every one before 0.3.0) is read as before.
- `config.clientProtocol` is `1.9.3` from 0.3.0: the version on Thunderbird's and iOS's line whose
  common prompts and tools this app supports. The backend has, at it, the agent loop prompt with the
  memory tools and `change_setting`, the common `memory_search` that takes no query, and the common
  `memory_read`; this app's own tools (calendar, web, contacts, files, notes and the rest) keep their
  own schemas whatever the number.
- Raising it is a step taken with the backend: every common prompt and tool up to the new number
  then reaches the app, offered only as the backend's `allowed_tools` for Voice and this app's
  `available_tools` (`loopTools`) both list it, so a common tool the app does not run is never offered.

**Consequences:**
- A prompt or tool this app shares with Thunderbird and iOS is one file on the backend, not a copy.
- A backend change meant for a newer Voice is versioned at the protocol version that first has it,
  not at the app's version.
- Tests: `backend/completions.test.ts` and `backend/transcription.test.ts` (the header on every
  request, at 1.9.3).

**Amendment 2026-10-24 (owner): the protocol is 1.10.0 from 0.4.0.** Owner: *"the new search and all
with bugfixes will be 1.10"*, with every client's number aligned. `config.clientProtocol` is
`1.10.0`, the number Thunderbird (its add-on version) and iOS (`TABMAIL_PROTOCOL_VERSION`) report from
their 1.10.0 releases. The backend's new common file at 1.10.0 is `email_search`, which this app does
not list in `loopTools`, so it is never offered here; every prompt and tool this app uses resolves as
it did at 1.9.3. Tests: the same two, at 1.10.0.

**Amendment 2026-11-17: the protocol is 1.11.4.** Voice's own `calendar_event_edit` and
`calendar_event_create` texts changed contract (an end alone keeps the start; a change between all day
and timed is given whole as `make_all_day` or `make_timed`; an all-day create takes days only), so the backend carries them as
new Voice tool files at 1.11.4, the Thunderbird release whose wording they adapt, and
`config.clientProtocol` is `1.11.4`. Between 1.10.0 and 1.11.4 the only other file Voice resolves is the
common `email_search` at 1.10.2, which this app does not list in `loopTools`, so every other prompt and
tool it uses resolves as at 1.10.0. Builds on 1.10.0 keep the v0.2.5 texts they follow. The backend change
deploys before a Voice build that sends 1.11.4 is released. The backend is never rolled back below this once a 1.11.4 build ships. Tests: the same two, at 1.11.4.

**Amendment 2026-12-14: the protocol is 2.0.0.** The privacy filter's placeholders reach the backend from this
version on (ADR-DESK-008's amendment of the same day), and the backend explains them only to a client at 2.0.0 or
later (its `redacted_placeholders` instruction). No Voice prompt or tool file has a newer common file between 1.11.4
and 2.0.0, and Voice's own tool files still shadow the common ones they adapt, so every prompt and tool resolves as at
1.11.4. The backend's 2.0.0 instruction is on production before a Voice build that sends 2.0.0 is released. Tests:
the same two, at 2.0.0.

**Amendment 2026-12-25: the protocol is 2.0.2.** The app makes fewer calendar changes (ADR-DESK-060's amendment of the same
day), so `calendar_event_edit` and `calendar_event_delete` have new texts and take `which_ones`: the backend carries them as
new Voice tool files at 2.0.2, the number at which Thunderbird's and iOS's own texts say the same. Between 2.0.0 and 2.0.2
every other new file is in Thunderbird's or iOS's folder, so nothing else this app resolves changes (a backend test pins it). Builds on 2.0.0
keep the texts they follow. The backend change deploys before a Voice build that sends 2.0.2 is released, and is never rolled
back below it after. Tests: the same two, at 2.0.2.
