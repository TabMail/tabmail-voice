// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { describe, expect, test, vi } from "vitest";
import { AccountModel, AuthClient, AuthError, type TabMailSession } from "../../../src/core/backend/account.js";
import { liveTransport, TransportError } from "../../../src/core/backend/http.js";
import * as config from "../../../src/core/config.js";
import { configureLog, type LogLevel } from "../../../src/core/log.js";
import { redirectServers } from "../../support/redirectServers.js";
import { deferred, Fixtures, InMemorySessionStore, StubTransport } from "../../support/stubs.js";

function client(stub: StubTransport, key = "pk"): AuthClient {
  return new AuthClient(stub.transport, () => ({ baseURL: "https://auth.example.com", publishableKey: key, siteURL: "https://site.example.com" }));
}

/** Lets a request that nothing waits for finish. */
function settled(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function authError(promise: Promise<unknown>): Promise<AuthError | undefined> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AuthError) return error;
    throw error;
  }
  return undefined;
}

describe("AuthClient", () => {
  /** A refresh goes to the project named for the session's own email (ADR-DESK-018, dev environment), with that
   * project's key. */
  test("a refresh goes to the project named for the session's email, with that project's key", async () => {
    const stub = new StubTransport();
    stub.enqueue(200, Fixtures.sessionJSON({ access: "a2", refresh: "r2" }));
    stub.enqueue(200, Fixtures.sessionJSON({ access: "a3", refresh: "r3", userID: "other" }));
    const asked: string[] = [];
    const projects = new AuthClient(stub.transport, (email) => {
      asked.push(email);
      return email === Fixtures.email
        ? { baseURL: "https://dev-project.example.com", publishableKey: "dev-key", siteURL: "https://dev-site.example.com" }
        : { baseURL: "https://auth.example.com", publishableKey: "pk", siteURL: "https://site.example.com" };
    });

    await projects.refresh(Fixtures.session());
    await projects.refresh({ ...Fixtures.session({ userID: "other" }), userEmail: "other@example.com" });

    expect(asked).toEqual([Fixtures.email, "other@example.com"]);
    expect(stub.requests.map((request) => request.url)).toEqual([
      "https://dev-project.example.com/auth/v1/token?grant_type=refresh_token",
      "https://auth.example.com/auth/v1/token?grant_type=refresh_token",
    ]);
    expect(stub.requests.map((request) => [request.headers.apikey, request.headers.Authorization])).toEqual([
      ["dev-key", "Bearer dev-key"],
      ["pk", "Bearer pk"],
    ]);
  });

  test("without a project chooser a refresh goes to production's sign-in project", async () => {
    const stub = new StubTransport();
    stub.enqueue(200, Fixtures.sessionJSON({ access: "a2", refresh: "r2" }));
    await new AuthClient(stub.transport).refresh(Fixtures.session());
    expect(stub.requests[0]?.url).toBe(`${config.productionAuth.baseURL}/auth/v1/token?grant_type=refresh_token`);
    expect(stub.requests[0]?.headers.apikey).toBe(config.productionAuth.publishableKey);
  });

  test("refresh rejects a session for a different user", async () => {
    const stub = new StubTransport();
    stub.enqueue(200, Fixtures.sessionJSON({ access: "a2", refresh: "r2", userID: "someone-else" }));
    expect((await authError(client(stub).refresh(Fixtures.session())))?.kind).toBe("refreshRejected");
  });
});

describe("AccountModel", () => {
  test("adopt saves the session, then signs in with it, and tells the account's observers", () => {
    const store = new InMemorySessionStore(Fixtures.session({ access: "old" }));
    const account = new AccountModel(client(new StubTransport()), store);
    let changes = 0;
    let accountChanges = 0;
    account.observe(() => (changes += 1));
    account.onAccountChange = () => (accountChanges += 1);
    const adopted = { ...Fixtures.session({ access: "adopted" }), userID: "another-user" };
    account.adopt(adopted);
    expect(account.session).toEqual(adopted);
    expect(store.load()).toEqual(adopted);
    expect(changes).toBe(1);
    expect(accountChanges).toBe(1);
  });

  test("adopt with a store that refuses throws and keeps the account as it was", () => {
    class RefusingStore extends InMemorySessionStore {
      override save(): void {
        throw new Error("denied");
      }
    }
    const previous = Fixtures.session({ access: "old" });
    const account = new AccountModel(client(new StubTransport()), new RefusingStore(previous));
    expect(() => account.adopt(Fixtures.session({ access: "adopted" }))).toThrow("denied");
    expect(account.session).toEqual(previous);
  });

  /** A failed read is not "nothing saved": the saved sign-in is read again when the user next needs it. */
  describe("a saved sign-in whose first read failed", () => {
    const saved = Fixtures.session({ access: "saved" });

    function unread(session: TabMailSession | null = saved) {
      const store = new InMemorySessionStore(session);
      store.refusesLoad = true;
      const account = new AccountModel(client(new StubTransport()), store);
      const heard = { changes: 0, accountChanges: 0 };
      account.observe(() => (heard.changes += 1));
      account.onAccountChange = () => (heard.accountChanges += 1);
      return { store, account, heard };
    }

    test("is signed in with once a later read succeeds, and not read again after", async () => {
      const { store, account, heard } = unread();
      expect(account.isSignedIn).toBe(false);

      // Still refused: signed out, nothing said, and the saved sign-in untouched.
      account.readSavedAgain();
      expect([account.isSignedIn, heard, store.loads]).toEqual([false, { changes: 0, accountChanges: 0 }, 2]);

      store.refusesLoad = false;
      account.readSavedAgain();
      expect(account.session).toEqual(saved);
      expect(await account.validToken()).toBe("saved");
      expect(heard).toEqual({ changes: 1, accountChanges: 1 });

      account.readSavedAgain();
      expect([store.loads, heard]).toEqual([3, { changes: 1, accountChanges: 1 }]);
    });

    test("a later read that finds nothing means signed out, and is the last", () => {
      const { store, account } = unread(null);
      store.refusesLoad = false;
      account.readSavedAgain();
      account.readSavedAgain();
      expect([account.isSignedIn, store.loads]).toEqual([false, 2]);
    });

    test("a sign-in meanwhile stands: the saved one is not read over it", () => {
      const { store, account } = unread();
      const adopted = Fixtures.session({ access: "adopted" });
      account.adopt(adopted);
      store.refusesLoad = false;
      account.readSavedAgain();
      expect([account.session, store.loads]).toEqual([adopted, 1]);
    });

    test("a sign-in the store refused to keep leaves the saved one to be read", () => {
      const { store, account } = unread();
      store.save = () => {
        throw new Error("locked");
      };
      expect(() => account.adopt(Fixtures.session({ access: "adopted" }))).toThrow("locked");
      store.refusesLoad = false;
      account.readSavedAgain();
      expect(account.session).toEqual(saved);
    });
  });

  test("a first read that finds nothing means signed out, and is the only one", () => {
    const store = new InMemorySessionStore();
    const account = new AccountModel(client(new StubTransport()), store);
    account.readSavedAgain();
    expect([account.isSignedIn, store.loads]).toEqual([false, 1]);
  });

  /** The sign-out holds although the store kept the sign-in: it is not read back before the next launch. */
  test("a sign-out the store refuses is not undone by a later read", () => {
    const store = new InMemorySessionStore(Fixtures.session());
    const account = new AccountModel(client(new StubTransport()), store);
    store.clear = () => {
      throw new Error("denied");
    };
    expect(() => account.signOut()).toThrow("denied");
    account.readSavedAgain();
    expect(account.isSignedIn).toBe(false);
  });

  test("a fresh token is used without refreshing", async () => {
    const stub = new StubTransport();
    const account = new AccountModel(client(stub), new InMemorySessionStore(Fixtures.session({ access: "fresh" })));
    expect(await account.validToken()).toBe("fresh");
    expect(stub.requests).toHaveLength(0);
  });

  test("an expiring token is refreshed and persisted", async () => {
    const stub = new StubTransport();
    stub.enqueue(200, Fixtures.sessionJSON({ access: "new", refresh: "refresh-2" }));
    const store = new InMemorySessionStore(Fixtures.session({ access: "old", expiresIn: config.tokenRefreshLeewaySeconds - 1 }));
    const account = new AccountModel(client(stub), store);

    expect(await account.validToken()).toBe("new");
    expect(store.load()?.refreshToken).toBe("refresh-2");
    expect(stub.body(0).refresh_token).toBe("refresh-1");
  });

  /** A refresh is a round trip a dictation can wait on: debug mode times it, and never logs a token. */
  test("a refresh is timed in the debug log, with no token", async () => {
    const stub = new StubTransport();
    stub.enqueue(200, Fixtures.sessionJSON({ access: "new-access", refresh: "refresh-2" }));
    stub.enqueue(500, { error: "unavailable" });
    const file: [LogLevel, string][] = [];
    configureLog({ isDebugBuild: true, sinks: { file: (level, text) => file.push([level, text]), error: () => {} } });
    try {
      const account = new AccountModel(client(stub), new InMemorySessionStore(Fixtures.session({ access: "old-access", expiresIn: 0 })));
      expect(await account.validToken()).toBe("new-access");
      expect((await authError(account.validToken(true)))?.kind).toBe("failed");
    } finally {
      configureLog({ isDebugBuild: false, sinks: { error: () => {} } });
    }
    const debug = file.filter(([level]) => level === "debug").map(([, text]) => text);
    expect(debug.filter((line) => line.startsWith("AccountModel: token refresh"))).toEqual([
      expect.stringMatching(/^AccountModel: token refreshed in \d+ms$/),
      expect.stringMatching(/^AccountModel: token refresh failed \(.+\) after \d+ms$/),
    ]);
    for (const secret of ["old-access", "new-access", "refresh-1", "refresh-2"]) expect(file.some(([, text]) => text.includes(secret))).toBe(false);
  });

  /** Refresh tokens are single-use: concurrent callers must share one refresh. */
  test("concurrent callers share one refresh", async () => {
    const stub = new StubTransport();
    stub.enqueue(200, Fixtures.sessionJSON({ access: "new", refresh: "refresh-2" }));
    stub.enqueue(200, Fixtures.sessionJSON({ access: "newer", refresh: "refresh-3" }));
    const release = deferred<void>();
    stub.gate = () => release.promise;
    const account = new AccountModel(client(stub), new InMemorySessionStore(Fixtures.session({ expiresIn: 0 })));

    const first = account.validToken();
    const second = account.validToken();
    release.resolve();

    expect(await Promise.all([first, second])).toEqual(["new", "new"]);
    expect(stub.requests).toHaveLength(1);
  });

  test("a rejected refresh signs out", async () => {
    const stub = new StubTransport();
    stub.enqueue(400, { error_code: "refresh_token_not_found" });
    const store = new InMemorySessionStore(Fixtures.session({ expiresIn: 0 }));
    const account = new AccountModel(client(stub), store);

    expect((await authError(account.validToken()))?.kind).toBe("refreshRejected");
    expect(account.isSignedIn).toBe(false);
    expect(store.load()).toBeNull();
  });

  test.each([
    ["400 without an error_code", 400, { msg: "synthetic" }],
    ["400 with an error_code that is not text", 400, { error_code: 400 }],
    ["400 with a body that is not an object", 400, null],
    ["400 with a page that is not JSON", 400, "<html>synthetic</html>"],
    ["401 about the public key", 401, { message: "Invalid API key" }],
    ["401 with an error_code", 401, { error_code: "no_authorization" }],
    ["403", 403, { error_code: "synthetic" }],
    ["408", 408, {}],
    ["409", 409, { error_code: "conflict" }],
    ["429", 429, { error_code: "over_request_rate_limit" }],
    ["500", 500, { error_code: "unexpected_failure" }],
  ])("a refresh answered %s keeps the session, and the next refresh uses it", async (_, status, body) => {
    const stub = new StubTransport();
    stub.enqueue(status, body);
    stub.enqueue(200, Fixtures.sessionJSON({ access: "new", refresh: "refresh-2" }));
    const session = Fixtures.session({ expiresIn: 0 });
    const store = new InMemorySessionStore(session);
    const account = new AccountModel(client(stub), store);

    expect((await authError(account.validToken()))?.kind).toBe("failed");
    expect(account.session).toEqual(session);
    expect(store.load()).toEqual(session);
    expect(await account.validToken()).toBe("new");
  });

  test("signing out during a refresh does not resurrect the session", async () => {
    const stub = new StubTransport();
    stub.enqueue(200, Fixtures.sessionJSON({ access: "new", refresh: "refresh-2" }));
    const release = deferred<void>();
    stub.gate = () => release.promise;
    const store = new InMemorySessionStore(Fixtures.session({ expiresIn: 0 }));
    const account = new AccountModel(client(stub), store);

    const token = account.validToken();
    account.signOut();
    release.resolve();

    expect(await token).toBeNull();
    expect(account.isSignedIn).toBe(false);
    expect(store.load()).toBeNull();
  });

  /** A refresh started before a sign-out must not hand its token to a caller after it: the next
   * caller refreshes the new account's own session. */
  test("a sign-out drops the refresh in flight for later callers", async () => {
    const stub = new StubTransport();
    stub.enqueue(200, Fixtures.sessionJSON({ access: "old-account", refresh: "refresh-2" }));
    const release = deferred<void>();
    stub.gate = () => release.promise;
    const account = new AccountModel(client(stub), new InMemorySessionStore(Fixtures.session({ expiresIn: 0 })));

    const before = account.validToken();
    account.signOut();

    expect(await account.validToken()).toBeNull();
    release.resolve();
    expect(await before).toBeNull();
  });

  /** A refresh answers for the session it was started for. Signed out and signed in afresh while it
   * ran, its answer (a rejection, or a new token even for the same user) leaves the new session, as
   * kept and as stored, alone. */
  test.each([
    ["a rejected refresh, another account signed in", 400, "user-2"],
    ["a refreshed token, the same user signed in again", 200, Fixtures.userID],
  ])("a refresh outlived by a new sign-in leaves it alone: %s", async (_, refreshStatus, newUser) => {
    const refreshing = deferred<void>();
    const release = deferred<void>();
    const stub = new StubTransport();
    stub.gate = async (request) => {
      if (!request.url.includes("grant_type=refresh_token")) return;
      refreshing.resolve();
      await release.promise;
    };
    stub.enqueue(refreshStatus, refreshStatus === 200 ? Fixtures.sessionJSON({ access: "old-refreshed", refresh: "old-refresh-2" }) : { error_code: "refresh_token_not_found" });
    const store = new InMemorySessionStore(Fixtures.session({ expiresIn: 0 }));
    const account = new AccountModel(client(stub), store);

    const old = account.validToken();
    await refreshing.promise;
    account.signOut();
    account.adopt({ ...Fixtures.session({ access: "new-sign-in", refresh: "new-refresh", userID: newUser }) });
    const signedIn = store.load();
    expect(signedIn?.accessToken).toBe("new-sign-in");
    release.resolve();

    expect(await old).toBeNull();
    expect(account.session).toEqual(signedIn);
    expect(store.load()).toEqual(signedIn);
    expect(await account.validToken()).toBe("new-sign-in");
  });

  /** Every caller sharing a refresh gets what its first caller got: none gets the old account's
   * token after a sign-out. */
  test("callers sharing a refresh get no token after a sign-out", async () => {
    const stub = new StubTransport();
    stub.enqueue(200, Fixtures.sessionJSON({ access: "old-account", refresh: "refresh-2" }));
    const release = deferred<void>();
    stub.gate = () => release.promise;
    const store = new InMemorySessionStore(Fixtures.session({ expiresIn: 0 }));
    const account = new AccountModel(client(stub), store);

    const first = account.validToken();
    const second = account.validToken();
    account.signOut();
    release.resolve();

    expect(await Promise.all([first, second])).toEqual([null, null]);
    // The callers' one, and the sign-out's own to end the session.
    expect(stub.requests).toHaveLength(2);
    expect(store.load()).toBeNull();
  });

  /** A store that refuses to delete the saved sign-in: signing out still signs out, and says so. */
  class KeepingStore extends InMemorySessionStore {
    override clear(): void {
      throw new Error("denied");
    }
  }

  /** Signed out during a refresh, with the saved sign-in kept by the store: signed out all the same,
   * and the next caller starts no refresh of it. */
  test("a sign-out that keeps the saved sign-in during a refresh signs out, and no caller refreshes it", async () => {
    const stub = new StubTransport();
    stub.enqueue(200, Fixtures.sessionJSON({ access: "refreshed", refresh: "refresh-2" }));
    const release = deferred<void>();
    stub.gate = () => release.promise;
    const account = new AccountModel(client(stub), new KeepingStore(Fixtures.session({ expiresIn: 0 })));

    const before = account.validToken();
    expect(() => account.signOut()).toThrow("denied");
    expect(account.isSignedIn).toBe(false);
    // The first caller's, and the sign-out's own to end the session.
    expect(stub.requests).toHaveLength(2);
    expect(await account.validToken()).toBeNull();
    release.resolve();

    expect(await before).toBeNull();
    expect(stub.requests).toHaveLength(2);
  });

  describe("a sign-out ends the session at the sign-in service", () => {
    /** The account of a client whose project changes with `project.name`, as a debug mode switch changes it. */
    function signedIn(stub: StubTransport, session: TabMailSession, Store = InMemorySessionStore) {
      const project = { name: "one" };
      const auth = new AuthClient(stub.transport, () => ({
        baseURL: `https://${project.name}.example.com`, publishableKey: `key-${project.name}`, siteURL: "https://site.example.com",
      }));
      const store = new Store(session);
      return { project, store, account: new AccountModel(auth, store) };
    }
    const sent = (stub: StubTransport) => stub.requests.map((request) => [request.method, request.url, request.headers.apikey, request.headers.Authorization]);
    const logout = (bearer: string) => ["POST", "https://one.example.com/auth/v1/logout?scope=local", "key-one", `Bearer ${bearer}`];

    test("this session only, at the project that issued it, signed out before the service answers", async () => {
      const stub = new StubTransport();
      const answer = deferred<void>();
      stub.gate = () => answer.promise;
      stub.enqueue(204, "");
      const { account, store, project } = signedIn(stub, Fixtures.session({ access: "current" }));

      account.signOut();
      project.name = "two";

      expect(account.isSignedIn).toBe(false);
      expect(store.load()).toBeNull();
      expect(sent(stub)).toEqual([logout("current")]);
      answer.resolve();
      await settled();
      expect(stub.requests).toHaveLength(1);
    });

    test("a token that expires soon is refreshed first, at the same project, and nothing is saved", async () => {
      const stub = new StubTransport();
      stub.enqueue(200, Fixtures.sessionJSON({ access: "renewed", refresh: "refresh-2" }));
      stub.enqueue(204, "");
      const { account, store, project } = signedIn(stub, Fixtures.session({ expiresIn: config.tokenRefreshLeewaySeconds - 1 }));

      account.signOut();
      project.name = "two";
      await settled();

      expect(sent(stub)).toEqual([
        ["POST", "https://one.example.com/auth/v1/token?grant_type=refresh_token", "key-one", "Bearer key-one"],
        logout("renewed"),
      ]);
      expect(account.isSignedIn).toBe(false);
      expect(store.load()).toBeNull();
    });

    test("a refused refresh asks for nothing more", async () => {
      const stub = new StubTransport();
      stub.enqueue(400, { error_code: "refresh_token_not_found" });
      stub.enqueue(204, "");
      const { account, store } = signedIn(stub, Fixtures.session({ expiresIn: 0 }));

      account.signOut();
      await settled();

      expect(stub.requests.map((request) => request.url)).toEqual(["https://one.example.com/auth/v1/token?grant_type=refresh_token"]);
      expect(account.isSignedIn).toBe(false);
      expect(store.load()).toBeNull();
    });

    test("also when the store keeps the saved sign-in", async () => {
      const stub = new StubTransport();
      stub.enqueue(204, "");
      const { account } = signedIn(stub, Fixtures.session({ access: "current" }), KeepingStore);

      expect(() => account.signOut()).toThrow("denied");
      await settled();

      expect(sent(stub)).toEqual([logout("current")]);
    });

    test.each([["no connection", undefined], ["a failed answer", 500]])("%s leaves the account signed out", async (_, status) => {
      const stub = new StubTransport();
      if (status !== undefined) stub.enqueue(status, {});
      const { account, store } = signedIn(stub, Fixtures.session({ access: "current" }));
      const file: string[] = [];
      configureLog({ isDebugBuild: true, sinks: { file: (_, text) => file.push(text), error: () => {} } });
      try {
        account.signOut();
        await settled();
      } finally {
        configureLog({ isDebugBuild: false, sinks: { error: () => {} } });
      }

      expect(sent(stub)).toEqual([logout("current")]);
      expect(account.isSignedIn).toBe(false);
      expect(store.load()).toBeNull();
      expect(file.some((line) => line.includes("session not ended at the sign-in service"))).toBe(true);
    });

    test("signed out already, nothing is sent", async () => {
      const stub = new StubTransport();
      const { account } = signedIn(stub, Fixtures.session());
      stub.enqueue(204, "");
      account.signOut();
      account.signOut();
      await settled();

      expect(stub.requests).toHaveLength(1);
    });
  });

  /** A rejected refresh token signs out and says so as a rejection, even when the store keeps the
   * saved sign-in. */
  test("a rejected refresh signs out even when the store keeps the saved sign-in", async () => {
    const stub = new StubTransport();
    stub.enqueue(400, { error_code: "refresh_token_not_found" });
    const account = new AccountModel(client(stub), new KeepingStore(Fixtures.session({ expiresIn: 0 })));

    expect((await authError(account.validToken()))?.kind).toBe("refreshRejected");
    expect(account.isSignedIn).toBe(false);
    expect(await account.validToken()).toBeNull();
    expect(stub.requests).toHaveLength(1);
  });

  /** An old account's refresh settling while the new account's forced refresh is still out leaves that
   * refresh shared: a caller after it gets the same answer from the one request. */
  test("an old refresh settling leaves the new account's shared refresh alone", async () => {
    const old = deferred<TabMailSession>();
    const fresh = deferred<TabMailSession>();
    const sent: string[] = [];
    const newSignIn = Fixtures.session({ access: "access-b", refresh: "refresh-b", userID: "user-2" });
    const auth = {
      refresh: (session: TabMailSession) => {
        sent.push(session.refreshToken);
        return session.userID === "user-2" ? fresh.promise : old.promise;
      },
    } as unknown as AuthClient;
    const store = new InMemorySessionStore(Fixtures.session({ expiresIn: 0 }));
    const account = new AccountModel(auth, store);

    const first = account.validToken();
    account.signOut();
    account.adopt(newSignIn);
    const second = account.validToken(true);
    old.resolve(Fixtures.session({ access: "obsolete", refresh: "obsolete-r" }));
    expect(await first).toBeNull();
    const third = account.validToken(true);
    const refreshed = Fixtures.session({ access: "access-b2", refresh: "refresh-b2", userID: "user-2" });
    fresh.resolve(refreshed);

    expect(await Promise.all([second, third])).toEqual(["access-b2", "access-b2"]);
    expect(sent).toEqual([Fixtures.session().refreshToken, "refresh-b"]);
    expect(account.session).toEqual(refreshed);
    expect(store.load()).toEqual(refreshed);
  });

  /** A refreshed session the store refuses is not used: every caller sharing the refresh fails, and
   * the account and the saved session stay as they were. */
  test("a refresh the store refuses to save fails every caller and keeps the old session", async () => {
    const previous = Fixtures.session({ expiresIn: 0 });
    class RefusingStore extends InMemorySessionStore {
      override save(): void {
        throw new Error("denied");
      }
    }
    const store = new RefusingStore(previous);
    let requests = 0;
    const auth = {
      refresh: async () => {
        requests += 1;
        return Fixtures.session({ access: "rotated", refresh: "rotated-r" });
      },
    } as unknown as AuthClient;
    const account = new AccountModel(auth, store);

    const outcomes = await Promise.allSettled([account.validToken(), account.validToken()]);

    expect(requests).toBe(1);
    expect(outcomes.map((outcome) => outcome.status)).toEqual(["rejected", "rejected"]);
    expect(account.session).toBe(previous);
    expect(store.load()).toBe(previous);
  });

  test("signed out has no token", async () => {
    const account = new AccountModel(client(new StubTransport()), new InMemorySessionStore());
    expect(await account.validToken()).toBeNull();
  });

  test("observers hear of a sign-in and a sign-out", () => {
    const account = new AccountModel(client(new StubTransport()), new InMemorySessionStore());
    let changes = 0;
    account.observe(() => {
      changes += 1;
    });

    account.adopt(Fixtures.session({ access: "a", refresh: "r" }));
    account.signOut();

    expect(changes).toBe(2);
  });
});

/** The token refresh, whose body carries the refresh token, against a sign-in server answering with a
 * redirect that keeps the method and body (307, 308), over the real transport on the loopback
 * interface: the refresh token reaches no other address, the refresh fails as a network error, and
 * the sign-in is kept (a redirect never signs out). The next refresh, once the server answers it,
 * goes to the same server and keeps its new token. */
describe("a token refresh answered with a redirect", () => {
  test.each([307, 308])("%i: the refresh token goes nowhere else, the sign-in is kept, and the next refresh works", async (status) => {
    // The redirect carries a valid session too: a refresh that read it would take a token from it.
    const refreshed = JSON.stringify(Fixtures.sessionJSON({ access: "access-2", refresh: "refresh-2" }));
    const servers = await redirectServers(status, { body: refreshed, redirects: 1 });
    try {
      const session = Fixtures.session({ expiresIn: 0 });
      const before = structuredClone(session);
      const store = new InMemorySessionStore(session);
      const clear = vi.spyOn(store, "clear");
      const account = new AccountModel(new AuthClient(liveTransport, () => ({ baseURL: servers.firstOrigin, publishableKey: "publishable-key", siteURL: "https://site.example.com" })), store);
      const refreshRequest = ["POST", "/auth/v1/token?grant_type=refresh_token", { refresh_token: session.refreshToken }];

      const failure = await account.validToken().then(() => null, (error: unknown) => (error instanceof TransportError ? error.reason : error));

      expect(failure).toBe("network");
      expect(servers.asked.map((r) => [r.method, r.url, JSON.parse(r.body)])).toEqual([refreshRequest]);
      expect(servers.reached).toEqual([]);
      expect(account.session).toBe(session);
      expect(store.load()).toEqual(before);

      expect(await account.validToken()).toBe("access-2");

      expect(servers.asked.map((r) => [r.method, r.url, JSON.parse(r.body)])).toEqual([refreshRequest, refreshRequest]);
      expect(servers.reached).toEqual([]);
      expect([account.session?.accessToken, store.load()?.accessToken, store.load()?.refreshToken]).toEqual(["access-2", "access-2", "refresh-2"]);
      expect(clear).not.toHaveBeenCalled();
    } finally {
      await servers.close();
    }
  });
});

/** Debug mode's servers and sign-in project are the dev environment's own (ADR-DESK-018, dev environment):
 * pinned by value, so a constant pointing back at production, or at the retired dev names, goes red. */
describe("the dev environment's addresses", () => {
  test("debug mode signs in at the dev project, with its own publishable key", () => {
    expect(config.developmentAuth.baseURL).toBe("https://oyvjfhhkhsbgqwsgtrzd.supabase.co");
    expect(config.developmentAuth.baseURL).not.toBe(config.productionAuth.baseURL);
    expect(config.developmentAuth.publishableKey).toMatch(/^sb_publishable_/);
    expect(config.developmentAuth.publishableKey).not.toBe(config.productionAuth.publishableKey);
    // The website a debug-mode sign-in opens (ADR-DESK-070): the dev project's own, never production's.
    expect(config.developmentAuth.siteURL).toBe("https://tabmail.dev");
    expect(config.productionAuth).toEqual({ baseURL: "https://auth.tabmail.ai", publishableKey: expect.stringMatching(/^sb_publishable_/), siteURL: "https://tabmail.ai" });
  });

  test("debug mode's backend and Device Sync relay are on the dev domain", () => {
    expect(config.developmentBackendURL).toBe("https://api.tabmail.dev");
    expect(config.deviceSyncDevelopmentURL).toBe("wss://sync.tabmail.dev/ws");
  });
});
