## ADR-DESK-070: Sign in through the website in the user's browser, with the session handed back encrypted

**Status:** Accepted (2026-12-17). PR 1 adds the handoff (`src/main/browserSignIn.ts`, `AccountModel.adopt`); PR 2
wires it to Settings and removes the emailed-code form.

**Context:** The app signed in with an emailed code only (`AuthClient.sendCode` and `verify`). The Thunderbird add-on
signs in through the website (`tabmail.ai/signin.html?client=thunderbird`), which also offers Apple, Google and
Microsoft. The owner asked for the same sign-in, like other desktop apps (2026-12-17): sign in in the browser, then
return to the app; no code form in the app. Signing in inside an Electron window instead is not possible for Google:
its OAuth policy forbids sending a sign-in "to an embedded user-agent under the developer's control"
(https://developers.google.com/identity/protocols/oauth2/policies) and answers it with `disallowed_useragent`, and
RFC 8252 says native apps "MUST use an external user-agent" (section 5). Thunderbird's own window is a full Gecko
browser, not a webview inside another app, so it is unaffected.

**Decision:**
- One sign-in at a time (`BrowserSignIn`). Starting one snapshots the project the caller names (PR 2: the dev project
  when the stored debug switch is on, else production), makes a one-time P-256 key pair, and opens a listener on the
  literal `127.0.0.1`, port 0, for `config.browserSignInTimeout` (15 min) at most. RFC 8252 section 7.3 allows any
  loopback port, and section 8.3 recommends the IP literal over `localhost`.
- The user's browser opens `<project site>/signin.html?client=voice&port=<port>&key=<public key>`. The website signs
  in with its own PKCE client, sends the account through consent when needed, encrypts the session to the key, and
  navigates to `http://127.0.0.1:<port>/callback?c=<envelope>` (website ADR-SITE-003).
- The envelope: ECDH P-256 with the page's own one-time key, HKDF-SHA256 (empty salt, info
  `tabmail-voice-signin-v1`) to an AES-256-GCM key, the app's public key as additional data; `c` is base64url of
  page key (65) || IV (12) || ciphertext || tag (16). `test/fixtures/voice-signin-vector.json`, made by the website's
  `js/voice-signin.js`, is checked in both repositories.
- The listener answers only `GET /callback` whose `c` opens under the key. Anything else gets 404 and the sign-in
  keeps waiting, so a stray or forged request can neither end it nor be adopted. The address is never logged
  (ADR-DESK-015).
- An opened envelope is checked as `sessionFromWire` checks a stored session, then held to the project: the project
  the session's own email uses now (`isDebugMode(email)`) must be the snapshotted one, so a token never reaches the
  other project's servers (ADR-DESK-018). Then `AccountModel.adopt` saves it (the OS credential store) and signs in.
  These run without yielding, and only then is the browser answered: `303` to `<site>/auth/voice-done`, or
  `?failed=1` when refused or not saved.
- Every end (signed in, refused, not saved, the browser not opening, the time limit, cancel, a new sign-in) closes
  the listener and drops the key.

**Consequences:**
- The listener is the app's only listening socket, open only while a sign-in waits, on loopback only.
- The browser keeps no copy of the session (the website's client lives in that tab's sessionStorage and is cleared
  before the handoff) and its history holds only ciphertext nothing can open once the key is dropped.
- Anyone who saw the opening address could send the app an envelope for their own account: the exposure a `state`
  value would have too. It is accepted only on the project the sign-in started at.
- The handoff needs the browser to allow a top-level navigation from an https page to `http://127.0.0.1`, which
  Chrome's Local Network Access does not gate today.
- Amends ADR-DESK-018's dev-environment amendment: the sign-in's project is the snapshot at start (the stored switch,
  as no account is signed in yet), checked against the session's email at the end; the refresh keeps asking by the
  session's email.
- Signing out (2026-12-22) also ends this session at the sign-in service (`AuthClient.endSession`,
  `logout?scope=local`): the session is Voice's own, so the browser and other devices stay signed in. The app signs
  out first and nothing waits for the request; an expired token is refreshed first, at the project read once at the
  start; a failure is only logged and the session stays until it expires. A refused refresh sends nothing.
