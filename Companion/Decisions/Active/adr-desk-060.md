## ADR-DESK-060: Calendar events are edited, deleted and shared, at parity with Thunderbird and iOS

**Context:** Owner, 2026-10-17 (issue #117): the calendar tools as Thunderbird's and iOS's are, and
"we need to be able to edit calendar entries, not just add people": repeating events, invitations,
the organizer, busy or free, the calendar an event goes in, `calendar_event_edit` (one occurrence or
the series, and occurrences left out), `calendar_event_delete`, `calendar_event_read`, and
`calendar_read` with pages, ids, attendees and recurrence; every create, edit and delete confirmed.
EventKit reads an event's attendees but has no public way to write them. Tried on the owner's Mac
before choosing: AppleScript (Calendar's `attendee` elements are read-only; making one fails), an
`.ics` file opened in Calendar (it asks which calendar, imports, and sends nothing), CalDAV to each
server directly (a second sign-in per account, which EventKit already has), and the methods Calendar
itself invites with, which EventKit keeps to itself. The owner chose the last, checked at run time.

**Decision:**
- **Inviting through Calendar's own methods** (`Invitations.swift`): an attendee made by
  `+[EKAttendee attendeeWithName:emailAddress:]`, added by `-[EKCalendarItem addAttendee:]`, removed by
  `-[EKCalendarItem removeAttendee:]`, and, on an event's first invitation,
  `addOrganizerAndSelfAttendeeForNewInvitation` (the organizer and the user, as Calendar adds them).
  Each is looked up when used (`class_getClassMethod`/`class_getInstanceMethod`), never linked, so a
  macOS without one refuses (`invitationsUnavailable`) instead of crashing; the refusal before the card
  uses what the store found when it was made. Once the event is saved,
  its calendar's server emails the invitations, updates and cancellations, as it does for Calendar's
  own; the helper sends nothing. Inviting needs a calendar a server shares (CalDAV, which Google and
  iCloud are, or Exchange; `calendarNoInvitations` otherwise). Measured: Google sends the invitation
  and its updates; an Exchange event saves with its attendee and keeps later edits.
- **The wire.** `calendarEvent {id, occurrence}`, `calendars`, `calendarEdit` and `calendarDelete {id}`
  beside `calendarEvents` and `calendarAdd`; `calendarAdd` also takes `calendarId`, `availability`,
  `recurrence` (null for none) and `attendees`. An event crosses with its `id`
  (`eventIdentifier`), `occurrence` (the occurrence's original start, ms), `calendarId`,
  `availability` (`busy`/`free`), `attendees` (`{email, name, status}`), `organizer`, `recurrence`
  (`{frequency, interval, count, until, days: [{weekday, week}], monthDays, months, positions,
  yearWeeks, yearDays}`, what one `EKRecurrenceRule` says, read in full: "the last weekday" is Monday
  to Friday at position -1, and a rule read without its positions would say more occurrences than it
  has; the model's own rules take no positions or year fields, and anything else Calendar would drop
  or misread is refused in core; a count past the largest safe integer is refused there, and the
  helper refuses a rule with any field it can't read rather than reading it as absent, which for a
  count would repeat for ever),
  `isDetached` and `isInvitation` (attendees, and an organizer who isn't the user). People are removed
  by their addresses only, those the user confirmed: a "remove everyone" would take in someone added
  while the user is asked. `calendarEdit`'s
  `recurrence` absent keeps the rule and null clears it. Calendars come with whether each is the
  default, and only those whose events can change.
- **Finding an occurrence.** `event(withIdentifier:)` returns a series' first occurrence, so an
  occurrence of a repeating event is found by its id and `occurrence` among the events of its calendar
  within `HelperConfig.eventOccurrenceSearchSpan` (31 days) of it, matched within
  `eventOccurrenceTolerance` (two hours, 2026-10-18; it was an hour): the app gives and takes an
  occurrence by its local time, which in the hours a clock turned back repeats reads as the earlier of
  two instants, as far before the later as the clock turned back, two hours at most (Antarctica/Troll);
  and a series' occurrences are nearly a day or more apart. An occurrence changed on its own (detached) has an id of its
  own (`<series>/RID=<seconds>`), which names it alone, so it is returned by that id however far it
  moved (Apple documents its `occurrenceDate` as its original start; the live test read its moved
  start, and the lookup depends on neither). A single event is found only at its own start: an
  occurrence named while it still repeated names nothing once it stopped.
- **Scope.** `edit_scope` `this_only` (the default with `recurrence_id`) saves with `.thisEvent`;
  `this_and_following` with `.futureEvents` from that occurrence (EventKit splits the series); `all`
  (the default without) edits the series from its first occurrence with `.futureEvents`, any new
  times moved by as much as the target occurrence's. A recurrence change always saves `.futureEvents`.
  Moving the series moves every occurrence by as many calendar days as the target moves, to its new
  time of day, never by a number of seconds: across a daylight-saving change that would land an hour
  off, or an all-day series on the day before. The occurrence named itself takes the start and end
  confirmed as they are (rebuilt from a time of day, one in the hour a fall-back change repeats would
  be the earlier of its two), and a timed series moved from a later occurrence keeps the length
  confirmed, an all-day one its days (2026-10-18). A series whose rule names its days (`BYDAY`,
  `BYMONTHDAY`, `BYMONTH`, `BYSETPOS`, `BYWEEKNO`, `BYYEARDAY`) moved to another day is refused unless
  the edit gives the rule it moves to, which the user then confirms: the start would no longer be one
  of the rule's days, which RFC 5545 leaves undefined. The day is counted in the event's own zone
  (the helper sends `timeZone`, null for a floating event, counted in the Mac's), where EventKit counts
  the rule's days and the helper moves the series: a move within the Mac's day can cross one there. A detached occurrence carries its series' rule
  in EventKit, yet is changed alone, by its id with or without `recurrence_id`: the app sends it as
  `this_only`, and the helper saves it with `.thisEvent` whatever scope arrives (as delete does), since
  `.futureEvents` would save it over every later occurrence. It takes only `this_only` changes.
  `exdates_add` removes the occurrences named before the rest of the edit, once the edit is checked
  (the event editable, invitations possible) and every one of them found as an occurrence of the
  series: a refusal removes none. It is refused with new times for the series (`all`,
  `this_and_following`): the move would bring the deleted occurrences straight back (RFC 5545 excludes
  only start times the moved rule still makes), so the model moves the series first, reads it, and
  deletes the occurrences at their new times. Each removal commits at once (`.thisEvent`, `commit: true`), so none
  is left pending in the helper's long-lived `EKEventStore` for a later save to commit. A save that
  fails after them leaves them removed; the model is told to check the calendar before trying again.
  `calendar_event_delete` removes a whole series (`.futureEvents` from its first) or, for a detached
  occurrence, that one; the question and the result say "every occurrence" only for a series.
- **The confirmation says what changes**: each field, who is invited or uninvited ("emailed the
  change"), the occurrences deleted, and for a series moved in time, "Every occurrence moves by
  as much, and any deleted from the series come back": measured on Google, moving a series' time
  restores the occurrences left out of it, as Google's own Calendar warns. Deleting an event the user
  was invited to says it only leaves the user's calendar; one the user organized, that attendees are
  emailed a cancellation. Changing an event the user was invited to is refused (`notOrganizer`).
- **Asked first, whatever fails.** A create, edit or delete whose question can't be made (its
  arguments, a read of the event or the calendars failing, the helper restarting) throws from
  `confirmation`, and the controller tells the model why and runs nothing: a question that comes
  back empty would run the write unasked. Edit and delete run the change the question was made from
  and never plan it again: `confirmation` keeps it for the arguments it was asked with (as
  `PDFReadTool` does), and `run` takes it once, so an event changed in Calendar while the user is
  asked gets the times and loses only the people the user was shown. A run with no question kept for
  its arguments, or a request canceled before it writes, writes nothing; the helper still refuses an
  event that is gone, read-only or not the user's when it saves. (Amended 2026-10-18: edit and delete
  read the event again when they ran, so a duration changed meanwhile moved the end past the one
  confirmed, and a person named but absent when asked was removed once added.)
- **Without an editor** (Windows, which has no event store; Linux has one from 2026-10-27, amendment
  below), the read, edit and delete
  tools aren't offered, and a create with `calendar_id`, `transparency` free, `attendees` or
  `recurrence` is refused (busy, the default, goes ahead: 2026-10-18). `calendar_read` pages at `config.calendarReadPageSize` and lists the calendars on page 1.
  The backend's schemas for this are `v0.2.5` (its ADR-017 amendment): an older app is never offered
  them.

**Consequences:**
- The invitation methods are Apple's private API: a macOS update can remove or change them. The check
  at run time turns removal into a refusal the model reports; a changed signature would not be
  caught, so each macOS release is checked by hand (TESTS.md).
- Measured on Google: renaming a series renames its detached occurrences, which keep their times;
  deleting a series deletes them; a series split with `this_and_following` survives a later move of
  the original.

**Amendment 2026-10-18: the question draws the event, and an invitation is refused before it.**
Owner: "Some of the contents are not really that apparent in the calendar entries. The iOS ones look
more apparent though … a little bit of a more polished confirmation dialogue. Don't be too much"; of
five candidates on a page, "Date tile looks awesome".
- A calendar question's `confirmation` returns its words and an `EventQuestion` (`core/agent/chat.ts`):
  the action, a caption naming the occurrences ("Change this occurrence", "Delete every
  occurrence"), the page of the event's day (month, day, weekday), its title and time with the new
  ones that strike them out, and a line per other thing it says, each with an icon and a tone (added
  in the accent, removed struck out, a note of who is emailed in the secondary color). The chat
  window (`AgentChat.confirmationEvent`) draws the card in place of the words: a small calendar page
  beside the title and time, the lines under them, and a button that says what confirming does
  ("Add", "Save", "Delete"), red for a delete with the page greyed and its month red. A person shows
  with their address, so the user sees who is emailed.
- The words still say all of it, and are what the model reads when the user answers aloud
  (`connectorToolAnsweredAloud`); every other tool's question stays words alone. The card's dates
  are English and Gregorian (`en-US`), the only language and calendar the app supports, so the page's
  month, its day and the year check count one calendar; a time on another day than the page names
  its days. A deletion's card does not restate a stored rule: Calendar can hold rules a summary
  would misread (the last weekday of the month read as every weekday), and its caption already says
  every occurrence goes.
  The page has no year, so a day outside this year is always named with its year (the time, an
  all-day event's days, an occurrence dropped), as Apple's Calendar does: a wrong year from the model
  is seen before the user confirms by click. The confirm button's colour comes from its class alone
  (brand blue, `destructive` red), so nothing inline can override it.
- Changing an event the user was invited to is refused when the question is prepared, from the
  event the edit reads anyway, so the user is never asked to confirm a change that can't be made
  (it was refused by the helper only after Save). The helper's refusal stays.
- People and screen readers (owner, 2026-10-18, chosen from a page of candidates: "the new
  recommendation looks good … and the screen reader fix as well"). The people a question invites,
  and those it removes, are each one list under one icon and a small "Invite" or "Remove" label,
  each person written "name <address>" in one color: the address is who is emailed, so it is never
  fainter than a name the model chose. The grouping is the renderer's (consecutive person lines of
  one tone); the card's data is unchanged. A screen reader hears what the strike-out, the accent and
  the icons show: the page as "Thu, Oct 22", "Title changes from … to …", "Invited: …",
  "Removed: …", a line's field where its icon names it ("New location: …", "Removed occurrence:
  …"), and "New: …" on any other new line (a new repetition), with removed text in `<del>` and a
  new title or time in `<ins>`; nothing changes on screen.

**Amendment 2026-10-27: Linux edits events through Evolution Data Server (voice #230).**
Owner: "linux now can be implemented safely … all we need is integrating properly". Windows stays
without an editor (voice #229: its app calendar is invisible to the user and has no invitations).
- `voice-productivity` answers `calendarEvent`, `calendars`, `calendarEdit` and `calendarDelete`
  with the Mac helper's parameters and replies, and `calendarAdd` takes the same extended fields
  (calendar, availability, recurrence, attendees). `NativeEventStore` has its `editor` only where it
  is built editable (Linux); the tools are the Mac's, unchanged.
- A refusal is a reply `{"refused": kind}` with the Mac's kinds (`noSuchEvent`, `noSuchCalendar`,
  `calendarReadOnly`, `noDefaultCalendar`, `notOrganizer`, `calendarNoInvitations`), which the app
  turns into `EventStoreError`; any other failure is a helper error, as before. Linux adds
  `unsupportedRecurrence`: a series repeating by a rule the app can't be told (by the hour or finer,
  by time of day, by RDATE alone, or a key libical doesn't know) reads with no rule, so the app would
  confirm a change to one event and EDS would change every occurrence. Such a series is changed and
  deleted in the user's calendar app; an occurrence of it changed on its own is still edited alone.
  A series the app reads only in part is refused for changes too (deleting it is allowed): dates
  added by RDATE or removed by EXRULE, which a change would leave behind, and a series with an
  occurrence another app changed with all after it (a RANGE recurrence id). A split ("this and
  following" from a later occurrence) is refused the same way, before anything is written, while an
  occurrence at or after it was changed on its own and isn't dropped in the same change: EDS doesn't
  carry it into the new series (its local backend deletes it, its server backends leave it to the old
  series past its new end), where EventKit keeps it. From the series' own start, and for `all`, the
  whole series changes and keeps such an occurrence, as before.
- An event's id is its source's uid and the component's uid, `|`-separated (each with `%` and `|`
  escaped), plus the recurrence id of a detached occurrence. An occurrence is found as on the Mac:
  within `eventOccurrenceToleranceMs` of the start asked, searched over
  `eventOccurrenceSearchSpanMs`, through the same expansion `calendarEvents` reads, so a detached or
  RANGE-moved occurrence is the one shown.
- `thisOnly` stores a detached occurrence (the master's copy with its rules removed, under the
  occurrence's recurrence id); `thisAndFollowing` is EDS's THIS_AND_FUTURE, which ends the series and
  starts a new one under a new uid; on the first occurrence, and for `all`, the whole series changes.
  The first occurrence is EDS's own (`e_cal_util_is_first_instance`, which skips excluded dates but
  looks only within a day of the series' start), asked with the split's recurrence id as the backend
  parses it off the wire, so the helper and EDS agree on it: a split from the first occurrence left
  after an excluded start a day before, or from a floating series' first occurrence, changes the whole
  series; one further from the start is a split, as EDS makes it. The split's recurrence id is written in the
  series' zone with its TZID: EDS's server backends start the new series there as it is, without the
  conversion its local backend makes. A series with a floating start is read in the user's zone, as
  EDS reads it, so moving it keeps its local time of day.
  The split is made with the series as it is, and the change then goes to the new series (the one
  starting there that wasn't before) as an `all` change: EDS counts a split's COUNT from the series it
  ends and puts back a start that still falls on one of its occurrences, so a split carrying the
  change stored a new counted rule shortened or unbounded and a start moved back by whole repeats not
  at all. A series moved with `all` keeps its days apart and its length; an event made to repeat is
  written in the local zone with its TZID, so its wall time holds across daylight saving, and a
  series another app stored in UTC stays in UTC when its rule changes. A series with an end made all
  day, or timed, has only its UNTIL rewritten, as a date or a time to match (RFC 5545 3.3.10); a rule
  written anew keeps the stored week start (WKST), which the app doesn't read and which weekly rules
  every other week and week numbers count from.
- Invitations need a calendar whose backend sends them (`save-schedules`) and knows the user's own
  address; otherwise adding or removing people is refused as `calendarNoInvitations` (a local
  calendar): removing someone tells them, as adding does. An event is an invitation when it has attendees and an organizer other than the user;
  changing one is refused (`notOrganizer`), deleting it is not.
- A read of calendars, memos or tasks that a change interrupts is made again from the start, up to
  `calendarReadAttempts` times: EDS can tell a new view of a change saved just before it (a write of
  Voice's own included), and a read is still never a mix of versions; a removal counts as a change.
  Writes are never repeated. An attendee's DECLINED reads `declined`, as on the Mac.
- A repeating event's times are stored in the local zone with its TZID set explicitly: libical 3.0
  labels a time converted to a zone as UTC, which stored 09:00 in Toronto as 09:00 UTC.
- Measured in the Ubuntu VM on EDS's local calendars, in UTC and in a daylight-saving zone
  (`tests/productivity.py`); a server-backed calendar (Google) by hand (TESTS.md).

**Amendment 2026-11-17: an end alone keeps the start; all day and timed need both times (voice #422, #423).**
An edit's new end alone changes only when the event ends, and the start stays, as Google Calendar does;
a new start alone keeps the length. A change between all day and timed is one argument with both its fields
required, `make_all_day {first_day, last_day}` (dates, the last day included) or
`make_timed {start_iso, end_iso}` (dates and times); the edit takes no `all_day`, and `start_iso` and
`end_iso` alone are of the kind the event is. Any other way of asking is refused before the question,
naming the fields it needs. A model A/B showed a boolean with a sentence saying "both times" was sent
without them; a shape that can't be half-given replaces the sentence. Thunderbird and iOS keep
`all_day` with both times, which they refuse without. An empty `recurrence` leaves an event that happens
once unchanged, and a rule of one occurrence is refused for it as no repeat; on a series, count 1 ends it
after that occurrence, and the question says the later ones are deleted. The
default event duration no longer applies to edits (ADR-DESK-062). The tool texts that say so are the
backend's Voice files at protocol 1.11.4 (ADR-DESK-064).

**Amendment 2026-11-17: "this and following" at an occurrence changed on its own cuts where it is shown now (voice #429).**
Decided 2026-11-12 for every TabMail calendar client, the same rule as iOS: a "this and following" change named at
an occurrence moved on its own changes that occurrence and every one shown after it, and leaves every one shown
before it untouched. The cut is the occurrence's current start (or the next date of the rule on or after it); an
occurrence changed on its own goes with the part it is shown in, and occurrences deleted between its original
slot and the cut stay deleted. Moved past the series' last occurrence, no new series is made: only that
occurrence is edited, and a change of the repeat there is refused. The series rule (a new start resets the
changed occurrences of the new part) applies as for any split. This replaces the cut at the original slot that
Google Calendar makes from its web page: one rule for every calendar was chosen over matching Google there.
Until a platform's helper can make that split, the refusal before the question stays on that platform, as
today; it is lifted per platform as each lands (macOS after measuring what EventKit's `.futureEvents` does
with an occurrence changed on its own; Linux after the split carries changed occurrences, voice #430).
Decided 2026-11-17, the same rule for deleting: "delete this and following" named at an occurrence moved on its
own deletes only that occurrence and every one shown after it; nothing shown before it is deleted or changed. This
holds on iOS, Thunderbird and Voice alike.

**Amendment 2026-12-25: a write the calendar would refuse is refused before the question (voice #424, #440, in #454).**
The user confirmed a card and only then heard that the calendar is read-only, can't send invitations, or can't make the
change. Now the app asks the helper first, with the write's own request:
- `calendarAdd`, `calendarEdit` and `calendarDelete` take `check: true`: the helper runs every check of the write, up to
  where writing would begin, and answers `{}` or the refusal the write would get. It writes nothing. A `check` that isn't
  true or false is refused, never taken for the write.
- `confirmation` makes that call (`EventEditor.checkAdd`, `checkEdit`, `checkDelete`) with the arguments the write will
  get, and asks the user only when it isn't refused. The write keeps its checks: the calendar can change while the
  question is open.
- A new event's calendar is checked before it is looked up in `calendars`, which lists only those that can be written to:
  a read-only one named by its id is said to be read-only, not to be unknown.
- No rule is written twice, and a check added to a write comes before the question by itself. A list of refusals sent
  with each event was considered and not chosen: it repeats every rule in a second place, and can't cover a refusal that
  depends on the change (a split past an occurrence changed on its own, an occurrence to delete that isn't there).
- Still refused after the question: an invitation EventKit turns down while the event is being filled, which is known
  only by doing it, and whatever changed or failed since the check.
- Windows has no editor, so its adds aren't checked.

**Amendment 2026-12-25: the assistant makes fewer calendar changes, the same as on iOS and in Thunderbird (voice #454).**
Changes to repeating events were the source of most calendar bugs, and people make them in a calendar app. The assistant adds
events, a new series included; changes or deletes a single event, one occurrence, or every occurrence; and deletes dates from
a series. Replaced: `edit_scope`, and every sentence above that says the assistant splits a series or sets how one repeats.
- **`which_ones`** (`one`, `from_a_date_on`, `every_one`, `not_said`) with `recurrence_id`, in the edit and the deletion
  alike (`calendarSeries.ts`). An event that happens once ignores it. An occurrence changed on its own is changed and deleted
  alone, by its own id; `every_one` there is refused, saying to name one at the series' usual time.
- **Every occurrence is asked about first**, by the app and not by the model's judgement: refused with the question "Just
  this one, or all of them, past ones too?" until the chat window holds, after that refusal, a reply of the model with a
  question mark and then a new request of the user. The answer is for that series and that action only, and is used up by the
  card; within the request that shows the card it stays good, because a card can be answered aloud ("yes, but at 4") and the
  tool is then called again. It is kept in memory with the chat window and goes with it. The card says "past ones too".
- **Refused before the card**, each with the sentence to tell the user and nothing written: from one date on (from the first
  occurrence on is every one, and is asked about), any `recurrence` in an edit, and a time that puts a whole series on another
  day, counted in the series' own zone. The refusal of "from one date on" sends the user to their calendar app, whose own
  question offers it; Thunderbird's says to end the series and add another, because Thunderbird itself can't.
- **Dates are deleted in a call of their own** (`exdates_add` alone), so their card never hides another change: they are
  named one by one, so nothing is asked, and the card lists them and says the rest stays. The deletion tool with one
  occurrence does the same, through the helper's `exclude`.
- No tool takes a time zone, so none can be ignored; one added later has to say what it does to a series.
- The helpers can still split a series and write a rule to an existing event. Nothing asks them to; they lose it in a change
  of its own.
- Texts: the backend's Voice files at protocol 2.0.2 (ADR-DESK-064).
