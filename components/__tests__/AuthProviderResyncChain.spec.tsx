/**
 * A session sync must never start another sync. This uses the REAL sessionSync and a Firebase double that behaves
 * like the real SDK (@firebase/auth 1.12.0 getIdToken): a token that changed notifies onIdTokenChanged BEFORE
 * getIdToken resolves. The real SDK was checked in a real browser too (evidence: SIGNIN-LOOP-STANDALONE-RESULT.md).
 */
import { createElement } from "react";
import TestRenderer, { act } from "react-test-renderer";
import { FakeStorage } from "@/lib/client/__tests__/helpers/fakeStorage";

let tokenCallback: ((user: unknown) => Promise<void>) | undefined;
const mockSignOut = jest.fn(async () => undefined);
jest.mock("firebase/auth", () => ({
  onIdTokenChanged: (_auth: unknown, cb: (u: unknown) => Promise<void>) => {
    tokenCallback = cb;
    return () => undefined;
  },
  getIdTokenResult: async () => ({ claims: {} }),
  signOut: () => mockSignOut(),
}));
jest.mock("@/lib/firebase/client", () => ({ auth: {} }));
jest.mock("@/lib/utils/performance", () => ({ perf: { mark: () => undefined, measure: () => undefined, logMetrics: () => undefined } }));
jest.mock("@/lib/client/authSessionTelemetry", () => ({ logAuthSessionClientEvent: () => undefined }));
jest.mock("posthog-js", () => ({ __esModule: true, default: { reset: () => undefined } }));

import { AuthProvider, useAuth } from "@/components/AuthProvider";
import { ID_TOKEN_TIMEOUT_MS, SESSION_CLEAR_TIMEOUT_MS, SESSION_POST_TIMEOUT_MS } from "@/lib/client/sessionSync";

const REFRESH_MS = 1200;
const POST_MS = 100;
const never = () => new Promise<never>(() => undefined);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let currentUser: SdkUser | null;
class SdkUser {
  token = "t0";
  forced = 0;
  hangForced = false;
  constructor(readonly uid: string) {}
  async getIdToken(force = false): Promise<string> {
    if (!force) return this.token;
    this.forced += 1;
    calls.push("token");
    if (this.hangForced) return never();
    await sleep(REFRESH_MS);
    this.deliver(`t${this.forced}`);
    return this.token;
  }
  /** What the SDK does when the token changes, whoever refreshed it (this tab, or another one through persistence). */
  deliver(token: string) {
    this.token = token;
    if (currentUser === this) void tokenCallback!(this); // _notifyListenersIfCurrent: a replaced user is silent
  }
}

const g = globalThis as Record<string, unknown>;
const SAVED = { window: g.window, fetch: g.fetch };
type Answer = "ok" | "401" | "500" | "hang" | "hang-body" | "network" | "other-uid" | "malformed" | "slow";
/** What every POST gets, unless `plan` names an answer for that POST (in order). */
let server: Answer;
let plan: Answer[];
let posts: string[];
let aborted: number;
let deletes: number;
/** The browser's cookie: whose session the server would act on. */
let cookie: string | null;
let hangDelete: boolean;
/** DELETE answers with this error instead of clearing. */
let failDelete: "500" | "network" | null;
/** Forced token reads and requests, in order. */
let calls: string[];
let abortedDeletes: number;
let ctx: ReturnType<typeof useAuth>;
let renderer: TestRenderer.ReactTestRenderer;
function Probe() {
  ctx = useAuth();
  return null;
}
const reply = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  ({ ok: status < 300, status, headers: new Headers(headers), json: async () => body }) as unknown as Response;

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  posts = [];
  plan = [];
  aborted = 0;
  deletes = 0;
  hangDelete = false;
  failDelete = null;
  calls = [];
  cookie = null;
  abortedDeletes = 0;
  g.window = { localStorage: new FakeStorage(), sessionStorage: new FakeStorage() };
  g.fetch = async (_url: string, init: { method: string; body?: string; signal?: AbortSignal }) => {
    if (init.method === "DELETE") {
      deletes += 1;
      calls.push("DELETE");
      if (hangDelete)
        return new Promise<never>((_, reject) => {
          init.signal?.addEventListener("abort", () => {
            abortedDeletes += 1;
            reject(new Error("aborted"));
          });
        });
      await sleep(POST_MS / 2);
      if (failDelete === "network") throw new TypeError("Failed to fetch");
      if (failDelete === "500") return reply(500, {});
      cookie = null;
      return reply(200, { ok: true });
    }
    posts.push(JSON.parse(init.body!).idToken);
    calls.push("POST");
    const poster = currentUser!.uid;
    init.signal?.addEventListener("abort", () => (aborted += 1));
    const answer = plan.shift() ?? server;
    if (answer === "hang") return never();
    if (answer === "slow") await sleep(SESSION_POST_TIMEOUT_MS - 1000);
    await sleep(POST_MS);
    if (answer === "network") throw new TypeError("Failed to fetch");
    if (answer === "500") return reply(500, { error: "x" });
    if (answer === "other-uid") return reply(200, { authenticated: true, uid: "uid-b" });
    if (answer === "hang-body") cookie = poster; // the headers arrived
    if (answer === "hang-body") return { ...reply(200, {}), json: never } as unknown as Response;
    if (answer === "malformed") return reply(200, { nonsense: true });
    if (answer === "401") return reply(401, {});
    cookie = poster;
    return reply(200, { authenticated: true, uid: cookie });
  };
  act(() => {
    renderer = TestRenderer.create(createElement(AuthProvider, null, createElement(Probe)));
  });
});
afterEach(() => {
  act(() => renderer.unmount());
  jest.useRealTimers();
});
afterAll(() => {
  Object.assign(g, SAVED);
});

const run = (ms: number) => act(async () => { await jest.advanceTimersByTimeAsync(ms); });
/** An event from outside the component (sign-in, another tab). */
const emit = (u: SdkUser, token: string) =>
  act(async () => {
    currentUser = u;
    u.deliver(token);
  });
const HOUR = 3_600_000;

describe("a sync's own token refresh never starts another sync", () => {
  it("healthy sign-in with a slow refresh: ONE forced refresh, ONE POST, authenticated", async () => {
    server = "ok";
    const u = new SdkUser("uid-a");
    await emit(u, "signin");
    await run(60_000);
    expect(posts).toEqual(["t1"]);
    expect(u.forced).toBe(1);
    expect(ctx.syncState).toBe("authenticated");
  });

  it("another tab's token, delivered while idle, costs one UNFORCED sync — so two tabs cannot wake each other", async () => {
    server = "ok";
    const u = new SdkUser("uid-a");
    await emit(u, "signin");
    await run(3000);
    await emit(u, "other-tab");
    await run(60_000);
    expect(posts).toEqual(["t1", "other-tab"]);
    expect(u.forced).toBe(1);
  });

  it("a newer token that arrives while the POST is pending gets exactly one follow-up sync, after success", async () => {
    server = "ok";
    const u = new SdkUser("uid-a");
    await emit(u, "signin");
    await run(REFRESH_MS + POST_MS / 2); // t1 posted, answer pending
    await emit(u, "newer");
    await run(60_000);
    expect(posts).toEqual(["t1", "newer"]);
    expect(u.forced).toBe(1);
    expect(ctx.syncState).toBe("authenticated");
  });
});

describe("what must still start a sync", () => {
  it("a NEW User object for the same uid (a fresh sign-in) supersedes the pending sync and forces its own token", async () => {
    server = "ok";
    const first = new SdkUser("uid-a");
    await emit(first, "signin");
    await run(REFRESH_MS / 2);
    const second = new SdkUser("uid-a");
    await emit(second, "signin-again");
    await run(60_000);
    expect(second.forced).toBe(1);
    expect(ctx.user).toBe(second);
    expect(ctx.syncState).toBe("authenticated");
  });

  it("a refused token is retried once with a FORCED refresh, then fails closed: cleared and signed out", async () => {
    server = "ok";
    const u = new SdkUser("uid-a");
    await emit(u, "signin");
    await run(5000);
    server = "401";
    await emit(u, "natural");
    await run(60_000);
    expect(posts).toEqual(["t1", "natural", "t2"]);
    expect(mockSignOut).toHaveBeenCalledTimes(1);
    expect(deletes).toBe(1);
    expect(ctx.syncState).toBe("session_error");
  });

  it("sign-out during a pending sync wins, and the same object signing in again forces again", async () => {
    server = "ok";
    const u = new SdkUser("uid-a");
    await emit(u, "signin");
    await run(REFRESH_MS + POST_MS / 2);
    await act(async () => {
      currentUser = null;
      void tokenCallback!(null);
    });
    await run(5000);
    expect(ctx.syncState).toBe("signed_out");
    expect(ctx.user).toBeNull();
    await emit(u, "back");
    await run(5000);
    expect(u.forced).toBe(2);
    expect(ctx.syncState).toBe("authenticated");
  });
});

/** A signed-in tab: one confirmed session, counters reset. */
async function signedIn() {
  server = "ok";
  const u = new SdkUser("uid-a");
  await emit(u, "signin");
  await run(5000);
  expect(ctx.syncState).toBe("authenticated");
  posts = [];
  deletes = 0;
  return u;
}

describe("a sync that gets no answer", () => {
  it.each(["hang", "hang-body"] as const)("%s: aborted at the limit, then ONE follow-up signs the tab in; no sign-out", async (answer) => {
    server = "ok";
    plan = [answer];
    const u = new SdkUser("uid-a");
    await emit(u, "signin");
    await run(REFRESH_MS + SESSION_POST_TIMEOUT_MS - 500);
    expect([posts.length, aborted, ctx.syncState]).toEqual([1, 0, "syncing_session"]);
    await run(5000);
    expect(posts).toEqual(["t1", "t1"]);
    expect([aborted, u.forced, deletes, mockSignOut.mock.calls.length]).toEqual([1, 1, 1, 0]);
    expect(cookie).toBe("uid-a");
    expect(ctx.syncState).toBe("authenticated");
  });

  it("every POST hangs: two POSTs and no more; non-mutating but still signed in, and the next token change recovers", async () => {
    server = "hang";
    const u = new SdkUser("uid-a");
    await emit(u, "signin");
    await run(HOUR);
    expect(posts).toHaveLength(2);
    expect([ctx.syncState, ctx.canMutate, deletes, mockSignOut.mock.calls.length]).toEqual(["session_error", false, 2, 0]);
    expect(ctx.user).toBe(u);
    server = "ok";
    await emit(u, "hour1");
    await run(5000);
    expect(posts).toHaveLength(3);
    expect(ctx.syncState).toBe("authenticated");
  });

  it("a signed-in tab whose refresh never gets an answer ends non-mutating, not signed out", async () => {
    const u = await signedIn();
    server = "hang";
    await emit(u, "hour1");
    await run(SESSION_POST_TIMEOUT_MS + 1000);
    expect(ctx.syncState).toBe("authenticated"); // the follow-up is still pending
    await run(SESSION_POST_TIMEOUT_MS + 1000);
    expect(cookie).toBe("uid-a"); // its own, confirmed session
    expect(posts).toEqual(["hour1", "hour1"]);
    expect([ctx.syncState, ctx.canMutate, deletes, mockSignOut.mock.calls.length]).toEqual(["session_error", false, 0, 0]);
  });

  it("a slow but healthy answer just inside the limit is not cut off", async () => {
    server = "slow";
    const u = new SdkUser("uid-a");
    await emit(u, "signin");
    await run(REFRESH_MS + SESSION_POST_TIMEOUT_MS);
    expect([posts.length, aborted]).toEqual([1, 0]);
    expect(ctx.syncState).toBe("authenticated");
  });

  it("a token read that never settles is bounded too: the follow-up uses the token Firebase already holds, and nothing posts late", async () => {
    server = "ok";
    const u = new SdkUser("uid-a");
    u.hangForced = true;
    await emit(u, "signin");
    await run(ID_TOKEN_TIMEOUT_MS + 5000);
    expect(posts).toEqual(["signin"]);
    expect(ctx.syncState).toBe("authenticated");
  });

  it("the limits: more than twice firebase-admin's 25 s call limit, and longer than the Firebase SDK's own 60 s", () => {
    expect([SESSION_POST_TIMEOUT_MS, ID_TOKEN_TIMEOUT_MS]).toEqual([60_000, 75_000]);
  });
});

describe("a sync that fails after absorbing a newer token", () => {
  /** Old token posted; a newer one arrives while its answer is pending. */
  async function failWithNewerToken(first: Answer, then: Answer) {
    const u = await signedIn();
    server = then;
    plan = [first];
    await emit(u, "old");
    await run(POST_MS / 2);
    await emit(u, "fresh");
    await run(20_000);
    return u;
  }

  it.each(["500", "network"] as const)("%s: the newer token is synced; nothing is cleared and nobody is signed out", async (first) => {
    await failWithNewerToken(first, "ok");
    expect(posts).toEqual(["old", "fresh"]);
    expect([deletes, mockSignOut.mock.calls.length, ctx.syncState]).toEqual([0, 0, "authenticated"]);
  });

  it("exactly ONE follow-up: when it fails too, the cookie is cleared and Firebase is signed out", async () => {
    await failWithNewerToken("500", "500");
    expect(posts).toEqual(["old", "fresh"]);
    expect([deletes, mockSignOut.mock.calls.length, ctx.syncState]).toEqual([1, 1, "session_error"]);
  });

  it("a newer token during the follow-up does not buy a second one", async () => {
    const u = await signedIn();
    server = "500";
    await emit(u, "old");
    await run(POST_MS / 2);
    await emit(u, "fresh");
    await run(POST_MS);
    await emit(u, "fresher");
    await run(20_000);
    expect(posts).toEqual(["old", "fresh"]);
    expect(mockSignOut).toHaveBeenCalledTimes(1);
  });

  it("an answer for ANOTHER uid still fails closed at once, newer token or not", async () => {
    await failWithNewerToken("other-uid", "ok");
    expect(posts).toEqual(["old"]);
    expect([deletes, mockSignOut.mock.calls.length, ctx.syncState]).toEqual([1, 1, "session_error"]);
  });

  it("CONTROL: a 500 with no newer token fails closed after one POST, as before", async () => {
    const u = await signedIn();
    server = "500";
    await emit(u, "old");
    await run(20_000);
    expect(posts).toEqual(["old"]);
    expect([deletes, mockSignOut.mock.calls.length, ctx.syncState]).toEqual([1, 1, "session_error"]);
  });

  it("a cookie clear that never answers does not hold later tokens", async () => {
    const u = await signedIn();
    plan = ["500"];
    hangDelete = true;
    await emit(u, "old");
    await run(5000);
    await emit(u, "next");
    await run(5000);
    expect(posts).toEqual(["old", "next"]);
    expect(ctx.syncState).toBe("authenticated");
  });
});

describe("a timeout never leaves another account's cookie in use (standalone review R1, M-1)", () => {
  /** A's cookie is still there and B is now the user; every POST hangs. */
  async function switchToB() {
    cookie = "uid-old";
    server = "hang";
    const b = new SdkUser("uid-b");
    await emit(b, "signin");
    await run(REFRESH_MS + SESSION_POST_TIMEOUT_MS - 500);
    expect([cookie, ctx.syncState]).toEqual(["uid-old", "syncing_session"]);
    return b;
  }
  const FIRST_TIMEOUT = 1000;
  const SECOND_TIMEOUT = SESSION_POST_TIMEOUT_MS + 1000;

  it("the old cookie is gone right after the FIRST timeout, and still gone when the follow-up times out; signed in, non-mutating", async () => {
    const b = await switchToB();
    await run(FIRST_TIMEOUT);
    expect([cookie, ctx.syncState]).toEqual([null, "syncing_session"]);
    await run(SECOND_TIMEOUT);
    expect([cookie, ctx.syncState, ctx.canMutate, mockSignOut.mock.calls.length]).toEqual([null, "session_error", false, 0]);
    expect(ctx.user).toBe(b);
    server = "ok";
    await emit(b, "later");
    await run(5000);
    expect([cookie, ctx.syncState]).toEqual(["uid-b", "authenticated"]);
  });

  it("a first failure that kept the cookie (500, newer token), then a follow-up timeout: cleared before the follow-up (review R2, L-1)", async () => {
    cookie = "uid-old";
    server = "hang";
    plan = ["500"];
    const b = new SdkUser("uid-b");
    await emit(b, "signin");
    await run(REFRESH_MS + POST_MS / 2);
    await emit(b, "newer");
    await run(POST_MS);
    expect([posts, cookie]).toEqual([["t1", "newer"], null]);
    await run(SESSION_POST_TIMEOUT_MS + 1000);
    expect([cookie, ctx.syncState, mockSignOut.mock.calls.length]).toEqual([null, "session_error", 0]);
  });

  it("the clear never gets an answer either: given up after its limit, the tab non-mutating before that, then signed out", async () => {
    await switchToB();
    hangDelete = true;
    await run(1000 + SESSION_CLEAR_TIMEOUT_MS); // first clear given up, follow-up posted
    expect([posts.length, abortedDeletes, mockSignOut.mock.calls.length]).toEqual([2, 1, 0]);
    await run(SESSION_POST_TIMEOUT_MS);
    expect([ctx.syncState, ctx.canMutate, mockSignOut.mock.calls.length]).toEqual(["session_error", false, 0]);
    await run(SESSION_CLEAR_TIMEOUT_MS);
    expect([posts.length, abortedDeletes, mockSignOut.mock.calls.length]).toEqual([2, 2, 1]);
    await run(HOUR);
    expect(posts).toHaveLength(2);
  });

  it("a hung first clear does not stop a follow-up that succeeds", async () => {
    await switchToB();
    hangDelete = true;
    server = "ok";
    await run(1000 + SESSION_CLEAR_TIMEOUT_MS);
    expect([cookie, ctx.syncState, mockSignOut.mock.calls.length]).toEqual(["uid-b", "authenticated", 0]);
  });

  it("a newer token during the last clear is synced after it, so the new cookie survives", async () => {
    const b = await switchToB();
    await run(500 + POST_MS / 2 + SESSION_POST_TIMEOUT_MS + 10); // inside the last clear
    expect([ctx.syncState, deletes, posts.length]).toEqual(["session_error", 2, 2]);
    server = "ok";
    await emit(b, "during-clear");
    expect(posts).toHaveLength(2);
    await run(5000);
    expect(posts.slice(2)).toEqual(["during-clear"]);
    expect([cookie, ctx.syncState]).toEqual(["uid-b", "authenticated"]);
  });

  it.each(["first", "last"] as const)("another account signing in while the %s clear hangs takes over; it is not signed out", async (which) => {
    await switchToB();
    hangDelete = true;
    await run(1000 + (which === "last" ? SESSION_CLEAR_TIMEOUT_MS + SESSION_POST_TIMEOUT_MS : 0));
    server = "ok";
    const c = new SdkUser("uid-c");
    await emit(c, "signin-c");
    await run(HOUR);
    expect(ctx.user).toBe(c);
    expect([cookie, ctx.syncState, mockSignOut.mock.calls.length, posts.length]).toEqual(["uid-c", "authenticated", 0, which === "last" ? 3 : 2]);
  });

  it("a page reload of a signed-in user with one hung POST ends authenticated with its own cookie", async () => {
    cookie = "uid-a";
    server = "ok";
    plan = ["hang"];
    await emit(new SdkUser("uid-a"), "restored");
    await run(REFRESH_MS + SESSION_POST_TIMEOUT_MS + 1000);
    expect([cookie, ctx.syncState, mockSignOut.mock.calls.length]).toEqual(["uid-a", "authenticated", 0]);
  });

  it("malformed answer, newer token, hung clear (R1, m-1): the newer token is synced after the clear's limit", async () => {
    const u = await signedIn();
    plan = ["malformed"];
    hangDelete = true;
    await emit(u, "old");
    await run(POST_MS / 2);
    await emit(u, "fresh");
    await run(SESSION_CLEAR_TIMEOUT_MS + 5000);
    expect(posts).toEqual(["old", "fresh"]);
    expect([ctx.syncState, mockSignOut.mock.calls.length]).toEqual(["authenticated", 0]);
  });
});

describe("an account change clears the old cookie before anything else (standalone review R2)", () => {
  /** A signed in and confirmed, then B becomes the user in the same tab. */
  async function changeToB() {
    await signedIn();
    calls = [];
    const b = new SdkUser("uid-b");
    await emit(b, "signin-b");
    return b;
  }

  it("the cookie is gone before B's token read and first POST; then B is signed in with its own", async () => {
    await changeToB();
    expect([calls, cookie, ctx.syncState, ctx.canMutate]).toEqual([["DELETE"], "uid-a", "syncing_session", false]);
    await run(POST_MS);
    expect([calls, cookie]).toEqual([["DELETE", "token"], null]);
    await run(5000);
    expect([calls, cookie, ctx.syncState]).toEqual([["DELETE", "token", "POST"], "uid-b", "authenticated"]);
  });

  it("with every POST hanging A's cookie never comes back, and B stays non-mutating", async () => {
    server = "ok";
    const b = await changeToB();
    server = "hang";
    await run(POST_MS);
    for (let s = 0; s < 150; s++) {
      expect([cookie, ctx.canMutate]).toEqual([null, false]);
      await run(1000);
    }
    expect([ctx.syncState, ctx.user, posts.length]).toEqual(["session_error", b, 2]);
  });

  it.each(["hang", "500", "network"] as const)("the clear fails (%s): B is authenticated only once its POST has replaced the cookie", async (how) => {
    await signedIn();
    if (how === "hang") hangDelete = true;
    else failDelete = how;
    const b = new SdkUser("uid-b");
    await emit(b, "signin-b");
    const seen: unknown[] = [];
    for (let i = 0; i < 300; i++) {
      await run(50);
      if (ctx.canMutate) seen.push(cookie);
    }
    expect([...new Set(seen)]).toEqual(["uid-b"]);
    expect([posts.length, deletes, mockSignOut.mock.calls.length]).toEqual([1, 1, 0]);
  });

  it.each(["500", "network"] as const)("the clear fails and B's POST fails too (%s): signed out", async (answer) => {
    await signedIn();
    failDelete = "500";
    server = answer;
    await emit(new SdkUser("uid-b"), "signin-b");
    await run(HOUR);
    expect([ctx.syncState, posts.length, mockSignOut.mock.calls.length]).toEqual(["session_error", 1, 1]);
  });

  it("the clear hangs and every POST hangs: cleared again before the follow-up, then signed out", async () => {
    await signedIn();
    hangDelete = true;
    server = "hang";
    await emit(new SdkUser("uid-b"), "signin-b");
    await run(HOUR);
    expect([posts.length, deletes, ctx.canMutate, mockSignOut.mock.calls.length]).toEqual([2, 3, false, 1]);
  });

  it("A, then B, then A again: B's cookie is cleared although A was the last confirmed account (L-2)", async () => {
    await changeToB();
    plan = ["hang-body"];
    await run(5000);
    expect([cookie, ctx.syncState]).toEqual(["uid-b", "syncing_session"]);
    server = "hang";
    await emit(new SdkUser("uid-a"), "signin-a2");
    await run(POST_MS);
    expect([cookie, ctx.syncState]).toEqual([null, "syncing_session"]);
    await run(HOUR);
    expect([cookie, ctx.syncState]).toEqual([null, "session_error"]);
  });

  it("the same account signing in again during that change is still unconfirmed", async () => {
    await changeToB();
    plan = ["hang-body"];
    await run(5000);
    failDelete = "500";
    await emit(new SdkUser("uid-a"), "a2");
    await run(POST_MS); // this clear failed
    failDelete = null;
    server = "hang";
    await emit(new SdkUser("uid-a"), "a3");
    await run(POST_MS);
    expect([cookie, ctx.syncState]).toEqual([null, "syncing_session"]);
  });

  it("a third account during the clear shares that DELETE and ends with its own cookie", async () => {
    await changeToB();
    const c = new SdkUser("uid-c");
    await emit(c, "signin-c");
    await run(5000);
    expect([calls, cookie, ctx.syncState, ctx.user]).toEqual([["DELETE", "token", "POST"], "uid-c", "authenticated", c]);
  });

  it("a sign-out whose clear failed: the next sign-in clears first", async () => {
    await signedIn();
    failDelete = "500";
    await act(async () => {
      currentUser = null;
      void tokenCallback!(null);
    });
    await run(5000);
    expect([cookie, ctx.syncState]).toEqual(["uid-a", "signed_out"]);
    failDelete = null;
    calls = [];
    await emit(new SdkUser("uid-b"), "signin-b");
    await run(POST_MS);
    expect([calls, cookie]).toEqual([["DELETE", "token"], null]);
  });

  it("CONTROL: a page load and a same-account refresh cost no extra request", async () => {
    cookie = "uid-a";
    server = "ok";
    const u = new SdkUser("uid-a");
    await emit(u, "restored");
    await run(5000);
    expect(calls).toEqual(["token", "POST"]);
    await emit(u, "hour1");
    await run(5000);
    expect([calls, deletes, ctx.syncState]).toEqual([["token", "POST", "POST"], 0, "authenticated"]);
  });

  it("one confirmed clear is enough: the sync after it sends no second DELETE", async () => {
    const b = await changeToB();
    server = "hang";
    await run(HOUR);
    expect(ctx.syncState).toBe("session_error");
    calls = [];
    server = "ok";
    await emit(b, "later");
    await run(5000);
    expect([calls, ctx.syncState]).toEqual([["POST"], "authenticated"]);
  });

  it("a failed clear is forgotten once the POST has replaced the cookie: the next refresh sends no DELETE", async () => {
    await signedIn();
    failDelete = "500";
    const b = new SdkUser("uid-b");
    await emit(b, "signin-b");
    await run(5000);
    failDelete = null;
    calls = [];
    await emit(b, "hour1");
    await run(5000);
    expect([calls, ctx.syncState]).toEqual([["POST"], "authenticated"]);
  });

  it("a token during a last clear that cannot be confirmed does not keep B signed in", async () => {
    await signedIn();
    hangDelete = true;
    server = "hang";
    const b = new SdkUser("uid-b");
    await emit(b, "signin-b");
    await run(2 * SESSION_CLEAR_TIMEOUT_MS + REFRESH_MS + 2 * SESSION_POST_TIMEOUT_MS + 5000); // inside the last clear
    expect([ctx.syncState, deletes, posts.length]).toEqual(["session_error", 3, 2]);
    await emit(b, "during-clear");
    await run(SESSION_CLEAR_TIMEOUT_MS);
    expect([posts.length, mockSignOut.mock.calls.length]).toEqual([2, 1]);
  });

  it("unmounted during a hung follow-up: no request afterwards (L-6)", async () => {
    server = "hang";
    await emit(new SdkUser("uid-a"), "signin");
    await run(REFRESH_MS + SESSION_POST_TIMEOUT_MS + 5000);
    calls = [];
    act(() => renderer.unmount());
    await run(HOUR);
    expect(calls).toEqual([]);
    act(() => {
      renderer = TestRenderer.create(createElement(AuthProvider, null, createElement(Probe)));
    });
  });
});

describe("a token that arrives during a follow-up which then times out (review R2, L-3)", () => {
  it.each([["a sign-in", false], ["a confirmed session's refresh", true]] as const)("%s: it is synced at once, and signs the tab in", async (_n, confirmed) => {
    const u = confirmed ? await signedIn() : new SdkUser("uid-a");
    server = "hang";
    await emit(u, "first");
    await run(REFRESH_MS + SESSION_POST_TIMEOUT_MS + 5000);
    expect(posts).toHaveLength(2);
    await emit(u, "newest");
    server = "ok";
    expect(posts).toHaveLength(2);
    await run(SESSION_POST_TIMEOUT_MS + 5000);
    expect(posts.slice(2)).toEqual(["newest"]);
    expect([cookie, ctx.syncState, mockSignOut.mock.calls.length]).toEqual(["uid-a", "authenticated", 0]);
  });

  it("is bounded: with every POST hanging, one such token costs two more POSTs and then nothing", async () => {
    server = "hang";
    const u = new SdkUser("uid-a");
    await emit(u, "first");
    await run(REFRESH_MS + SESSION_POST_TIMEOUT_MS + 5000);
    await emit(u, "newest");
    await run(HOUR);
    expect(posts).toEqual(["t1", "t1", "newest", "newest"]);
    expect([ctx.syncState, u.forced, mockSignOut.mock.calls.length]).toEqual(["session_error", 1, 0]);
  });
});
