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
import { ID_TOKEN_TIMEOUT_MS, SESSION_POST_TIMEOUT_MS } from "@/lib/client/sessionSync";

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
type Answer = "ok" | "401" | "500" | "hang" | "hang-body" | "network" | "other-uid" | "slow";
/** What every POST gets, unless `plan` names an answer for that POST (in order). */
let server: Answer;
let plan: Answer[];
let posts: string[];
let aborted: number;
let deletes: number;
let hangDelete: boolean;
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
  g.window = { localStorage: new FakeStorage(), sessionStorage: new FakeStorage() };
  g.fetch = async (_url: string, init: { method: string; body?: string; signal?: AbortSignal }) => {
    if (init.method === "DELETE") {
      deletes += 1;
      if (hangDelete) return never();
      return reply(200, { ok: true });
    }
    posts.push(JSON.parse(init.body!).idToken);
    init.signal?.addEventListener("abort", () => (aborted += 1));
    const answer = plan.shift() ?? server;
    if (answer === "hang") return never();
    if (answer === "slow") await sleep(SESSION_POST_TIMEOUT_MS - 1000);
    await sleep(POST_MS);
    if (answer === "network") throw new TypeError("Failed to fetch");
    if (answer === "500") return reply(500, { error: "x" });
    if (answer === "other-uid") return reply(200, { authenticated: true, uid: "uid-b" });
    if (answer === "hang-body") return { ...reply(200, {}), json: never } as unknown as Response;
    if (answer === "401") return reply(401, {});
    return reply(200, { authenticated: true, uid: "uid-a" });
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
      await tokenCallback!(null);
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
  it.each(["hang", "hang-body"] as const)("%s: aborted at the limit, then ONE follow-up signs the tab in; no sign-out, nothing cleared", async (answer) => {
    server = "ok";
    plan = [answer];
    const u = new SdkUser("uid-a");
    await emit(u, "signin");
    await run(REFRESH_MS + SESSION_POST_TIMEOUT_MS - 500);
    expect([posts.length, aborted, ctx.syncState]).toEqual([1, 0, "syncing_session"]);
    await run(5000);
    expect(posts).toEqual(["t1", "t1"]);
    expect([aborted, u.forced, deletes, mockSignOut.mock.calls.length]).toEqual([1, 1, 0, 0]);
    expect(ctx.syncState).toBe("authenticated");
  });

  it("every POST hangs: two POSTs and no more; non-mutating but still signed in, and the next token change recovers", async () => {
    server = "hang";
    const u = new SdkUser("uid-a");
    await emit(u, "signin");
    await run(HOUR);
    expect(posts).toHaveLength(2);
    expect([ctx.syncState, ctx.canMutate, deletes, mockSignOut.mock.calls.length]).toEqual(["session_error", false, 0, 0]);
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
