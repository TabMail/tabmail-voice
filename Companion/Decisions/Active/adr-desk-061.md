## ADR-DESK-061: Memory: agent-mode requests kept on this computer, searched by Thunderbird's helper

> **Amended (2026-11-08): the size limit's line says "Deleting older memory…".** When a size limit
> set in Settings › Memory leaves memory over it, the line now ends "Deleting older memory…" in place
> of "More are removed as new requests are kept." Since native-fts 0.12.3 (the amendment below) the
> helper goes on trimming while idle, so the rest goes without new requests, and the old line no
> longer said what happens. Test: `memory/page.test.ts` (the limit applied at once).

**Context:** Owner, 2026-10-17: port the agent's memory from Thunderbird (the reference) and iOS to
Voice, so agent mode can look back at earlier requests as Thunderbird's chat does with
`memory_search` and `memory_read`; Voice's own memory, not synced. Decisions (owner, 2026-10-17):
memory is per user of the computer, in the app's data folder, and is not cleared at sign-out or a
change of account; everything agent mode does is kept (Compose and Edit too: "most of the requests
for voice will be compose or edit"), plain dictation never; a size limit in Settings, 1 GB by
default (Thunderbird gets the same), the oldest exchanges removed first; and one codebase: Voice
does not copy Thunderbird's search helper (`tabmail-native-fts`) but builds it from its repository
at a pinned commit, telling it where its database, model and logs go, and never touching
Thunderbird's copy or its files.

**Decision:**
- **The helper.** `voice-memory` is `tabmail-native-fts` (its `fts_helper`), built by
  `scripts/memory-helper.mts` from `https://github.com/TabMail/tabmail-native-fts.git` at the one
  commit `native/memory/native-fts.json` pins: fetched clean into `native/memory/.build` each build,
  checked to be at that commit, built `--release --locked` (the helper's own Cargo.lock) with the
  Rust toolchain the app's core pins. Every platform's `build-native.mts` puts it in `dist/helpers`
  (on the universal Mac app both architectures joined by `lipo`), signed and notarized with the app.
  Voice keeps no copy of its source; a helper change is made and reviewed in its repository, and a
  move to it is a change of the pinned commit. That repository's ADR-NF-008 makes the helper take
  the caller's locations and a size limit.
- **Where it is kept.** `MemoryHelper` (`src/main/native/memoryHelper.ts`) starts `voice-memory` on
  first use, with `--log-level off`, and sends `init` with
  `profilePath <userData>/memory/database` and `modelDir <userData>/memory/models`; the helper makes
  those folders, the app makes none (a folder that can't be made fails `init`, and memory's requests
  fail without naming it). Once its model has loaded (`init` answers `hasEmbeddings`), it ends it
  after `memoryHelperIdleTimeout` unused (it holds a reader cache and the model); a helper whose model
  didn't load (offline at its first start) is kept until quit, so it doesn't try the download again
  at every start. It ends at quit either way. A helper that can't be spawned at all fails the
  request, as a failed start does. It speaks
  Thunderbird's native messaging (a 4-byte little-endian length, then JSON; replies by id), sends
  only `init` and the memory methods, never `hello` or the update requests (no self-move, no
  self-update: the app ships the build it runs), and registers no native-messaging host. Thunderbird's
  helper, its database, models and logs, and `~/.tabmail` are never named, so never touched (the
  helper's tests hash them before and after). The first start downloads the embedding model (about
  87 MB, from cdn.tabmail.ai, checked by its hash) into Voice's own model folder, before `init`
  answers, so memory's requests wait for that first download; if it fails, search is by keyword
  only, as on Thunderbird and iOS.
- **What the helper logs.** Nothing, in every build: `--log-level off` writes no log file anywhere
  and nothing to stderr. Its log would name what memory was asked (each search's query), and a
  helper outlives the debug switch and the account signed in, so a log level chosen when it starts
  would go on logging after either changed (*Amended 2026-10-18: it was `debug` while debug
  logging was on, decided at start*). Debugging memory loses the helper's own diagnostics; the app's
  debug log still has each request and its reply. What the helper still writes to stderr (a crash's
  message) goes to the debug log through `log.content` only. A helper's
  error reply can quote the query (SQLite's errors do), so it becomes a `MemoryError` whose
  `reason` goes to the model and whose logged description names only the request.
- **What is kept.** After each agent-mode request, one row shaped as Thunderbird's add-on writes it:
  `[USER]: <the request as transcribed>` then `[AGENT]: <the reply>`, or for a writing tool the text
  it wrote with where it went and the app (`Pasted at the cursor in <app>:`, `Replaced the selection
  in <app>:`), under session `voice_agent`, dated now. Never: plain dictation, the screen read, the
  selection being edited, tools' calls and results, audio. A request that delivered nothing keeps
  nothing. Keeping is best effort: nothing waits for it, and a failure is logged by type and
  request only.
  Agent mode needs consent and a sign-in, so nothing is kept without them.
- **The tools.** `memory_search` and `memory_read` run on this computer, in the agent loop with
  every request (Answer on or off: an Edit or a Compose may draw on an earlier one), with
  Thunderbird's argument handling and result text (`src/core/memory/tools.ts`); they only read, so
  they ask nothing, and the chat window says "Looking through past requests" while one runs. As
  Thunderbird's, a query the helper refuses (its full-text syntax can't take `re: invoice`, `50%`,
  `(x` or `x AND`) comes back as `memory search failed: <the helper's reason>`, so the model can
  rephrase it rather than repeat it; any other failure (no helper, a timeout) as `memory search
  failed`, naming nothing more; a read the helper refuses, `memory read failed: <reason>`. The
  backend's Voice loop carries their schemas and Thunderbird's memory rules; their results are
  model input like any tool's, under the backend's web-read guard. They replay the agent's own
  earlier replies and written text, so that guard gives a URL found in them no provenance (for every
  client): a link known only from memory is not opened. The backend change ships
  before, or with, the Voice loop's memory tools.
- **The size limit.** A Settings value (`memorySizeLimitChoices`: 100 MB to 5 GB; 1 GB by default),
  part of the key-down snapshot (ADR-DESK-017): each row is kept within the limit of its request's
  key-down, the helper removing the oldest exchanges first, measured as the pages its database uses.
  Choosing a smaller limit asks first, in place as Clear All does, whatever usage shows (it can be
  unread or out of date), then trims at once and says how many of the oldest went, and, if the
  helper ran out of time, that more go as new requests are kept. A larger limit applies at once. A
  limit the settings file can't keep is put back and nothing is trimmed ("That size limit couldn't be
  saved. Try again."), as an exclusion that can't be saved: a relaunch would bring back the saved
  one. Space freed is reused; the file keeps its size (no `VACUUM`, which could take unbounded time).
  Since 2026-10-28 (#294) the limit can be "Not set": while the settings file can't be read, after
  its factory reset, or at a launch that finds it removed by hand while memory is there, the user's
  limit is unknown, so nothing is kept or trimmed until they pick one
  (ADR-DESK-063).
- **Settings › Memory** (`src/core/memory/page.ts`, a port of Thunderbird's Chat History tab, in
  Voice's style): a usage bar, "Memory used: X of <limit>", the limit, the requests newest first (at
  most `memoryListLimit`), a search, Remove on each, Reload (reads memory again and says "Memory
  reloaded." once read), and Clear All with a confirmation. A Remove shows as removing until its own
  removal answers. It reads
  nothing, and starts no helper, until the helper first ran (the database exists; the helper makes
  it at its first start, when agent mode is first chosen). Usage and the list
  are read apart: a search the helper refuses empties only the list ("Couldn't search for …. Try
  other words."), with usage and Clear All still there, as Thunderbird's tab shows no results.
  Clear All is always available, and always asks memory to clear, whether or not its database
  exists or usage can be read: it is the way to start memory afresh, and a clear cut short (the
  database file deleted, its write-ahead log, which holds the latest exchanges, not) is finished by
  the next.
- **Clear All** deletes memory's database folder (`memory/database/tabmail_fts`), after ending the
  helper and waiting for it to exit (ended outright after
  `memoryHelperExitTimeout`); requests made meanwhile wait, and the next starts a helper on an empty
  database. Not the helper's `memoryClear`: it deletes the files while its own reader connection
  holds them open, which Windows refuses (SQLite opens them without `FILE_SHARE_DELETE`), and it
  still answers ok. Settings says "Memory cleared." only once that is done; otherwise it says it
  couldn't be cleared.
- **Consent.** The consent page says requests are kept on this computer and can be removed
  (ADR-DESK-010, amended); users who consented before are told once by the what's-new tip
  (ADR-DESK-049, amended).

**Consequences:**
- Agent mode's requests and results are now written to disk, on this computer only, in the user's
  app-data folder; they stay until removed, cleared or trimmed by the limit, across sign-out and
  account changes. Root ADR-004 is about email content; Voice's memory is the user's own requests,
  kept locally as Thunderbird's chat memory is.
- A user with Thunderbird and Voice has two helpers and two copies of the model (one extra download
  of about 87 MB).
- The vector index frees its space 1,024 exchanges at a time (measured in the helper's repository:
  about 7.8 MB with the text, 7.8% of the smallest limit and 0.73% of the default), so a trim can
  remove up to that many more of the oldest exchanges than the text alone would need (owner
  decision pending).
- The build fetches from GitHub; the pinned commit must be on `TabMail/tabmail-native-fts`'s main
  branch.
- Tests: see `TESTS.md` (memory rows). The helper itself is tested in its repository.

> **Amended (owner, 2026-10-19): a search with no query lists the most recent.** The owner: *"What
> have we discussed thing should basically trigger a memory search with the most recent, like, 10
> things"*, and of the refusal: *"That empty query is a bug. It should not reject it."* `memory_search`
> refused a call without a query ("missing query"), as Thunderbird's and iOS's tools did, though the
> helper lists the newest exchanges for an empty one (in the dates asked, if any). It now passes it
> on: no query (left out, blank or not a string) lists the most recent exchanges, newest first, a page
> (`memorySearchPageSize`) at a time like any search. The backend's schema at this app's protocol
> version (ADR-DESK-064) no longer requires a query and says when to leave it out. Tests:
> `memory/tools.test.ts` (no query lists the newest first, paged, in the dates asked), red-verified
> against the refusal.
>
> **A day is the user's local day.** `from_date` and `to_date` given as a day alone (`YYYY-MM-DD`, the
> form `time_delta` answers "yesterday" in) are the whole of that day where the user is: a start from
> its local midnight, an end through its last millisecond, the next day's start less one (the helper's
> bounds are inclusive and keep milliseconds), however long daylight saving makes the day (where it
> skips midnight the day starts at 01:00 and the next at 00:00). JavaScript reads a bare day as UTC midnight, which made "yesterday" as start and end
> an empty window, and shifted every day by the user's offset. A time without an offset is local too;
> one with an offset is read as written. As `Arguments.localEnd` reads a day for the calendar and files
> tools. Tests: `memory/tools.test.ts` (a day west of UTC, east of it and in UTC, red-verified).

> **Amended (owner, 2026-10-20): a listing is fetched a few exchanges at a time.** The no-query
> listing asked the helper for every page's worth at once (`memorySearchPageSize` times
> `memorySearchPrefetchPages`, up to 2,000 exchanges), each exchange in full, in one reply. Voice's
> pipe carries that, but Thunderbird's native messaging caps one reply at 1 MiB, and the owner: *"even
> if they support going over 1 megabyte, I feel like it's probably a good idea to still do
> pagination."* The listing still shows `memorySearchPageSize` exchanges a page, and now asks the helper
> for `memoryListFetchRows` (5) at a time, as its pages are asked for: each request the newest no newer
> than the last one listed (the helper's `to` includes it, to the millisecond), less those already
> listed at that millisecond (by `memId`: the helper orders by date alone, so exchanges of one
> millisecond can come in any order), and one more, to know whether more follow. Until all are listed a
> page says more follow and gives no `totalPages` or `totalItems`, as Thunderbird's tool does. A
> request that fails is the tool's error, and the next call goes on from where the listing got to. A
> listing still ends at 2,000 exchanges (the same cap as a search): a far `page_index` lists at most
> that, in about 400 requests, never the whole memory; older exchanges are reached with dates. A
> search with a query is unchanged (its results are cut by relevance). The agent loop runs one tool
> call at a time, so no two calls list the same search at once. Tests: `memory/tools.test.ts`
> (mutation-verified).

> **Amended (owner, 2026-10-22, #245): a search fetches its 100 best matches.** *"100 everywhere,
> round numbers are good."* `memory_search` asked the helper for `memorySearchPageSize` times
> `memorySearchPrefetchPages` results (2,000), capped at `memorySearchFetchMax` (10,000). Nobody reads
> that many, and a hybrid search of 4 x 2,000 nearest vectors ran into sqlite-vec's largest `k`
> (4,096), which made every memory search keyword-only until the helper capped it
> (tabmail-native-fts#25). One setting, `memorySearchMaxResults` (100), replaces the two, as
> Thunderbird's tool: a search asks for its 100 best matches in one request and serves pages of 20
> from them, and past them the agent refines its query rather than paging deeper. A listing (no query)
> ends at 100 exchanges too, in 20 requests at most. The helper's 512-result cap is a safety limit, not
> the target size. The same rule: Thunderbird #150 and iOS #264. Tests: `memory/tools.test.ts` (a
> search of 130 matches gives 100 in five pages of 20; the request's limit; a listing's far page),
> red-verified against the previous settings.

> **Amended (2026-10-19): the helper is native-fts 0.11.8, and no helper carries the home folder.**
> The pin moves to the 0.11.8 commit (`04b19a3`), whose dependencies the security audit passes. A
> Rust build keeps its dependencies' source paths in the binary, and on the builder's computer they
> start at its home folder, which names its user: 0.2.4's Mac helpers carry it from the Rust core
> (8 to 23 paths each), and in the Swift link's debug map, which names each object file by its path
> in the checkout. `scripts/home-folder.mts` gives the Rust builds `--remap-path-prefix=<home>=~`
> (after any `RUSTFLAGS` already set) and refuses a built helper that still holds the home folder;
> `buildMemoryHelper` and the Mac build's Rust core use both. The Mac build strips the debug map from
> the Swift helpers it ships (`strip -S`, observed to keep the linker's signature valid; the build's own
> copies keep it, beside their debug symbols) and checks every helper it copies, as the memory
> helper's own release build does. Windows and Linux release builds run on CI
> runners, whose home folder names no one; their memory helper gets the same flags and check. Tests:
> `native/memoryHelperBuild.test.ts` and `native/macosBuild.test.ts` (the flag, kept beside earlier
> flags; the Swift helpers shipped without their debug map, thin and universal; a helper holding the
> home folder refused), red-verified against the previous build scripts.


> **Amended (2026-10-24): the helper is native-fts 0.12.0.** The pin moves to the 0.12.0 release
> commit (`484bb78`). Since 0.11.8 the helper gives memory search: dated matches kept and a page
> listed without reading every entry (tabmail-native-fts#23), hybrid search at any limit (#25), an
> answer by keyword when the merge keeps nothing (#30), any query text searched as text (#36),
> memory reads and dated searches that stop scanning every entry (#34, #40, #45), both spellings of a
> word with an inner apostrophe (#44), a search sorted before its limit is taken (#46), a search that
> excludes a word answered by keyword (#52), and every keyword match of a word found in most entries
> (#53). The requests Voice sends and the replies it reads keep their shape (`init`,
> `memoryIndexBatch`, `memorySearch`, `memoryRead`, `memoryStats`, `memoryTrim`,
> `memoryRemoveBatch`). The schema version is unchanged, so nothing is indexed again; a memory
> database written before 0.12.0 gets its date index once, on the helper's next open (#45). Voice
> sends no `hello` and no `previewChars`, so the new capability flags and previews change nothing
> here. Checked with Voice's own requests against the built helper. (Since #247, Remove Old sends
> `previewChars`; see the amendment below.)

> **Amended (2026-11-01): the helper is native-fts 0.12.2.** The pin moves to the 0.12.2 release
> commit (`0b8f775`), through 0.12.1. A memory that can't be opened (a damaged page) is left closed
> instead of failing `init`, so the helper still starts and `memoryClear` can recover it
> (tabmail-native-fts#54). Space freed by a trim goes back to the disk while the helper is idle, and
> the memory's log is bounded; an existing memory is converted once, by an idle VACUUM (#56). A
> date-sorted search is exact however many entries match (#58). #57 changes only the email index,
> which Voice doesn't use. The requests Voice sends and the replies it reads keep their shape (`init`,
> `memoryIndexBatch`, `memorySearch`, `memoryRead`, `memoryStats`, `memoryTrim`,
> `memoryRemoveBatch`); `init`'s `memoryDocs` can now be null, and Voice doesn't read it. Voice sends
> no `sort`. The schema version is unchanged, so nothing is indexed again. Checked with Voice's own
> requests against the built helper.

> **Amended (2026-10-29, #246): Settings › Memory marks the search's words.** As Thunderbird's Chat
> History does, a search's words are marked in each listed request and reply, so it shows why an entry
> matched: each word of the search shown (split at white space) of at least `memoryHighlightMinLength` (2)
> characters, every occurrence, whatever its case, the text keeping its own case; where two words start
> at one place, the longer (Thunderbird marks the words in the search's order; `memoryHighlights` in
> `src/core/memory/page.ts`). The marks are text parts
> the page renders as `<mark>`, never markup made from the entry, so an entry's own `<`, `&` or `amp` is
> shown and matched as text (Thunderbird marks over escaped HTML, where a search for `amp` matches
> inside `&amp;`). The newest requests, listed without a search, have nothing marked. The mark is a
> wash of the accent (`searchMatch`, ADR-DESK-048) under text in its own color, faint enough that the
> text and the replies' caption gray keep small text's 4.5:1 on it in both themes, Mark and MarkText in
> forced colors; the request's 2-line and the reply's 3-line clamps stand. Tests: see `TESTS.md`
> (`memoryHighlights`, `renderer/settings` › `memory`, `renderer/settings/style.test.ts`).

> **Amended (2026-10-29, #247): Settings › Memory removes the requests older than a number of days.**
> As Thunderbird's Chat History's Delete Old does, "Remove Old…" beside Clear All asks, in place as
> Clear All asks, "Remove every request older than [days] days? This can't be undone.", the days a
> field taking whole numbers from 1 to `memoryRemoveOldDaysMax` (365), `memoryRemoveOldDaysDefault`
> (30) each time it opens; "Remove Old" is off while the field holds anything else, and the main
> process refuses any other `removeOldMemory` days. The cutoff is Thunderbird's: entries dated before
> now less the days (`to` one millisecond before it, the helper's bound being inclusive). The
> requests are listed by date, newest first (`memorySearch` with no words), `memoryRemoveOldFetchRows`
> (500) at a time with `previewChars` at `memoryRemoveOldPreviewChars` (1), so a page's reply never
> carries whole entries, and each page is removed (`memoryRemoveBatch`) before the next is listed.
> Thunderbird lists the next page from a cursor at the last date it listed; Voice needs none, because
> the page it removed is gone from the next listing. A page shorter than the fetch ends it; a full page
> of which nothing was removed ends it as a failure, so it never asks for the same page forever. It
> says "Removed N requests older than D days." or "No requests older than D days."; when it fails
> after removing some, "Removed N requests older than D days, then stopped. Try again.", and when
> before, "Requests older than D days couldn't be removed. Try again." Either way the usage and the
> list shown are read again. Thunderbird says "Delete" for its history; Voice's Memory says
> "Remove" throughout. Tests: see `TESTS.md` (`memory/page.test.ts` › removing the old requests,
> `renderer/settings` › `memory`, `shared/ipc`, `main/index`, `main/native/memoryHelper`).

> **Amended (2026-11-07, #393): a helper whose trim is unfinished is kept until quit.** Since
> tabmail-native-fts#12 (its ADR-NF-008, amendment of 2026-11-06 and follow-up of 2026-11-07), a
> `memoryTrim` that runs out of time answers `withinLimit: false` and the helper goes on trimming
> while idle, in its own process only: a helper started later does not resume it, and the helper
> stops that trim once its stdin closes. Ending the helper `memoryHelperIdleTimeout` after its last
> request dropped the rest, leaving memory above the limit the user chose until later exchanges were
> kept (measured: a 2.7 GB memory lowered to 100 MiB was left at 1.34 GB). Now `MemoryHelper` keeps
> the running helper on the path a helper without its model already takes, until the app quits,
> while its latest `memoryTrim` answered `withinLimit: false` or hasn't answered with its result (it
> may still be trimming after its request timed out). An error reply keeps it too, though the helper
> leaves nothing pending after a failed trim, so the helper and its model (about 100 to 145 MB on
> macOS) stay loaded until quit with nothing to finish; that is to self-heal within a bounded time,
> #405. Only the latest trim asked decides: when the user changes the limit twice in
> quick succession, the older trim's answer, arriving while the newer one is unanswered, does not let
> the helper end, as the helper's latest `memoryTrim` replaces an older one's limit. A later
> `memoryTrim` answering within its limit lets it end when unused again, as the helper ends its idle
> trim then. Quitting and Clear All still end it, and
> a helper started afterwards, or after one that died or couldn't be spawned, has no trim left. As
> the helper's own rule, only `memoryTrim` counts: a `memoryIndexBatch` trims within its own budget
> and leaves nothing pending. The cost is the model kept loaded until quit after a trim cut short. A
> narrower end (once `memoryStats` reads usage within the limit) would need polling, so it isn't
> done. The helper Voice pins does not trim while idle yet; until the pin moves past #12, the
> helper is only kept longer, and Settings' "more go as new requests are kept" stays true. Tests:
> see `TESTS.md` (`main/native/memoryHelper` › a trim cut short, with the fake helper's
> `--trim-step`). (Since the 0.12.3 amendment below, the helper Voice pins does trim while idle.)

> **Amended (2026-11-07): the helper is native-fts 0.12.3.** The pin moves to the 0.12.3 release
> commit (`31385ea`), from `bc5a27d` (the notices commit #377 pinned). A `memoryTrim` that runs out
> of time now goes on trimming while the helper is idle, one step at a time, so a request waits for
> at most one step (TabMail/tabmail-native-fts#72); only `memoryTrim` starts that idle trim, each step has
> the trim's own budget, and it stops at the next row once the helper's stdin closes, so a helper
> ended during an idle trim step exits at once rather than holding the database into its successor (TabMail/tabmail-native-fts#74); a request's own trim still runs to its budget, as before. So the
> kept-until-quit helper of #393 now finishes the trim, and memory reaches
> the limit the user chose without waiting for new requests; Settings' "More are removed as new
> requests are kept." stays true. `init` now refuses a `profilePath` that is missing, empty or
> relative instead of guessing a Thunderbird profile (TabMail/tabmail-native-fts#71); Voice always sends its absolute
> `<userData>/memory/database`, with `modelDir`, and reads only `hasEmbeddings` from the reply, so
> the reply's `tbProfile` and `addonDataDir` change nothing here. TabMail/tabmail-native-fts#66,
> #68 and #70 change the helper's self-update and notices, which Voice never asks for (it sends no
> `hello` and no update request); the notices file it ships still comes from the pinned checkout.
> The requests Voice sends and the replies it reads keep their shape (`init`, `memoryIndexBatch`,
> `memorySearch`, `memoryRead`, `memoryStats`, `memoryTrim`, `memoryRemoveBatch`), and the schema
> version is unchanged, so nothing is indexed again.

> **Amended (2026-11-07, #405): a failed trim no longer keeps the helper.** The #393 amendment kept
> the helper until quit after an error reply to its latest `memoryTrim` too, though the helper leaves
> nothing pending after a failed trim (it clears its pending limit before trimming), so the helper and
> its model (about 100 to 145 MB on macOS) stayed loaded with nothing to finish, for most of a day in a
> long session. Now an error reply (`MemoryError`) to the latest trim asked counts as nothing pending:
> the helper ends `memoryHelperIdleTimeout` after its last request as usual, and the next exchange
> kept with a limit trims again, within its own budget. The helper never refuses the limits Voice
> sends (it refuses only a limit that isn't a positive whole number), so an error reply means the
> trim failed: a storage error (a damaged memory among them), or the database still locked by a
> helper that is exiting. A memory that can't be opened isn't one: the helper trims the empty
> stand-in it keeps in its place, which answers within the limit. An older trim's
> error reply, arriving while a newer trim is unanswered, changes nothing, as with its result. A
> timeout or a reply of the wrong shape still keeps the helper (it may still be trimming). Tests: see
> `TESTS.md` (`main/native/memoryHelper` › a trim cut short, with the fake helper's `--error-on` and
> `--error-nth-on` failing a trim as the real helper does).

> **Amended (2026-11-23): the helper is native-fts 0.12.5.** The pin moves to the 0.12.5 release
> commit (`b916f9d`, tag v0.12.5), from the 0.12.3 one (`31385ea`). Between the two: an idle shard
> conversion, and the one-time VACUUM that converts a memory made before auto-vacuum, now stop once
> the helper's stdin closes (TabMail/tabmail-native-fts#79), as the idle trim already did: SQLite
> interrupts the step, its transaction rolls back with every row kept, and the helper exits at once
> instead of holding the write lock into the helper Voice starts next; the next start converts what
> was left. A request already sent is still answered in full. The bundled SQLite is 3.54.1, from
> 3.46, through rusqlite 0.41.1 (TabMail/tabmail-native-fts#80), and the url crate is 2.5.9
> (TabMail/tabmail-native-fts#81); neither changes what the helper answers.
> TabMail/tabmail-native-fts#77 changes only the install scripts, which Voice never runs (it builds
> the helper from the pinned source). The requests Voice sends and the replies it reads keep their
> shape (`init`, `memoryIndexBatch`, `memorySearch`, `memoryRead`, `memoryStats`, `memoryTrim`,
> `memoryRemoveBatch`), and the schema version is unchanged, so nothing is indexed again; the
> helper's own version (0.12.5) is read by nothing in Voice, which sends no `hello`.

**Amendment 2026-12-14: a hit is shown by its exchange's start, cut through the privacy filter.**
`memory_search` shows each hit as the first `memorySearchPreviewLength` of its exchange, cut through
the round's recorder so the filter reads the whole exchange and a value the cut runs through is sent
in no part; an exchange longer than the filter reads as a source (`excerptSourceMaximumUnits`) is
shown as withheld, with the filter's note. The helper's snippet is not sent: the pinned native-fts
gives no marks to align it with its exchange. This replaces Thunderbird's result text for a hit's
snippet until the pin moves to a native-fts that gives them. (Since the 0.12.6 amendment below, a hit
with a snippet shows it.)

**Amendment 2026-12-15: the helper is native-fts 0.12.6, and a hit shows its snippet, aligned.**
The pin moves to the 0.12.6 release commit (`b66c4af`, tag v0.12.6), from the 0.12.5 one
(`b916f9d`). It gives `memorySearch` a `marks: true` option (TabMail/tabmail-native-fts#92, its
ADR-NF-028): a snippet's matches are marked with U+0001 and U+0002, which the privacy filter
removes, in place of brackets. `memory_search` asks for them, and shows a hit that has a snippet
by that snippet, as Thunderbird's tool does: recorded on the round's recorder as an excerpt whose
source is the whole exchange (the search reply carries it whole), so the filter removes the marks,
finds the snippet in the exchange, moves each cut edge out of a value, its cue or a link, and
withholds it with the filter's note when it is not found there. A hit with no snippet (a listing,
or an empty snippet) still shows its exchange's start, and an exchange longer than the filter
reads is still withheld. Settings › Memory sends no `marks` and reads no snippet, so it is
unchanged. Between the two pins, a memory whose first setup stopped after `memory_meta` is
completed on open rather than failing every write (TabMail/tabmail-native-fts#84); the rest
(#86, the email index; #88 to #91, the helper's own release builds and notices; #93, dependencies;
#95, a test) changes nothing Voice asks for. The requests Voice sends and the replies it reads keep
their shape, `readSources` is not used (the reply already carries each exchange whole), and the
schema version is unchanged, so nothing is indexed again.

> **Amended (2026-12-18): `memory_read` takes its timestamp as text too.** A listing's millisecond timestamp is 13
> digits, and about one in ten passes the Luhn check, so the privacy filter hides it as a card number: the model sees a
> placeholder, and its call gets the digits back as a string. `memory_read` reads the timestamp with the same
> number-or-text helper as its other arguments, as iOS's `MemoryReadTool` does; the add-on takes the same change.

**Amendment 2026-12-19: rows keep what the agent did encoded, with its values; the helper keeps them.**
What the agent did is stored AI text, kept as the model wrote it, each hidden value as its keyed id,
never the delivered text with the values restored (ADR-DESK-066's keyed ids). The row's agent part is
the model's reply (the chain's answer before restore), or a writing tool's text argument as the model
wrote it (`RegisteredTool.writtenArgument`); a terminal tool that names no such argument keeps its
result as fresh text. The entries of the ids in it (`{kind, id, value}`) go on the row as
`privacyValues`. The user's request stays as transcribed, as Thunderbird's user turn does.
- The pin moves to native-fts `a78d49d` (main, after 0.12.6) for TabMail/tabmail-native-fts#97 (its
  ADR-NF-029: `memory_meta.privacyValues`, kept beside each row, returned on every read and search,
  a preview keeping only the entries whose id it shows) and #96 (ADR-NF-030: `memorySearch` takes
  `ids`, ORed into its keyword search). A row an older helper kept has no entries: its ids show as
  ids, visible, never a value.
- `memory_read` writes each row, and `memory_search` each preview, through the round's recorder with
  the row's entries, so its own ids are carried: the model reads the id and an answer naming it
  decodes. A listing's preview of a row with entries goes as an excerpt of the row (a cut carries no
  entries), as Thunderbird sends the helper's cut. `memory_read`'s answer, text, now goes as text, as
  Thunderbird's does, not as a JSON string.
- `memory_search` searches the restored query and, on a restored call, the ids its model-form query
  holds (the shared config's `modelFormArguments`), as Thunderbird's tool does: a row keeps a value as
  its id, or plain where the user said it.
- Settings › Memory shows each exchange decoded from its own entries (the entries stay in the main
  process), and a search also sends the ids its words stand under for the signed-in account's key
  (none signed out).
Tests: `memory/tools.test.ts` (a stored row), `memory/page.test.ts`, `memoryHelper.test.ts`,
`privacyFilter/storedText.test.ts`, `agent/privacy.test.ts`, `agent/privacyRoundTrip.test.ts` and
`dictation/controller.test.ts` (memory).
