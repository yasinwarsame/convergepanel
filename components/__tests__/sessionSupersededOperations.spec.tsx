/**
 * P-1 — a session operation that a newer sign-in or sign-out has overtaken can
 * neither act for an account nor bring it back. Owner's acceptance list 1–12.
 *
 * Real code: AuthProvider, sessionSync, the /api/auth/session handlers,
 * resolveRequestIdentity and resolveServerComponentIdentity. Doubles: Firebase
 * client and Admin, and one browser cookie jar shared by several tabs. Each tab
 * loads its own copy of the client modules, because tabs share cookies but not
 * memory. The jar does what Chromium was observed to do: a Set-Cookie counts
 * when the answer arrives, unless the page cancelled the request before that.
 */

import { NextRequest } from "next/server";

type Uid = "A" | "B";
type User = { uid: Uid; getIdToken: (force?: boolean) => Promise<string> };
type Jar = Map<string, string>;

const mockJar: Jar = new Map();
const mockState = { outage: false, revoked: new Set<string>(), expired: new Set<string>(), minted: 0 };
let mockLoadingTab: { emit?: (u: User | null) => Promise<void>; signOuts: number } = { signOuts: 0 };

const fail = (code: string) => Object.assign(new Error(code), { code });
jest.mock("@/lib/firebase/admin", () => ({
  FIREBASE_PROJECT_ID: "demo",
  adminDb: null,
  getInitializedFirebaseProjectId: () => "demo",
  adminAuth: {
    verifyIdToken: async (t: string) => ({ uid: t.split("#")[1] }),
    createSessionCookie: async (t: string) => {
      if (mockState.outage) throw fail("app/network-error");
      return `s#${t.split("#")[1]}#${++mockState.minted}`;
    },
    verifySessionCookie: async (c: string) => {
      if (mockState.revoked.has(c)) throw fail("auth/session-cookie-revoked");
      if (mockState.expired.has(c)) throw fail("auth/session-cookie-expired");
      return { uid: c.split("#")[1] };
    },
  },
}));
jest.mock("@/lib/logger", () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() } }));
jest.mock("@/lib/authTelemetry", () => ({ logAuthSessionEvent: jest.fn() }));
jest.mock("@/lib/client/authSessionTelemetry", () => ({ logAuthSessionClientEvent: jest.fn() }));
jest.mock("@/lib/firebase/client", () => ({ auth: {} }));
jest.mock("@/lib/utils/performance", () => ({ perf: { mark: jest.fn(), measure: jest.fn(), logMetrics: jest.fn() } }));
jest.mock("@/lib/client/localPrivateData", () => ({ clearLocalPrivateDataOnSignOut: jest.fn(), clearOtherAccountsLocalData: jest.fn() }));
jest.mock("posthog-js", () => ({ __esModule: true, default: { reset: jest.fn() } }));
jest.mock("next/headers", () => ({ cookies: () => ({ get: (n: string) => (mockJar.has(n) ? { value: mockJar.get(n) } : undefined) }) }));
jest.mock("firebase/auth", () => {
  const tab = mockLoadingTab;
  return {
    onIdTokenChanged: (_a: unknown, cb: (u: User | null) => Promise<void>) => ((tab.emit = cb), () => undefined),
    getIdTokenResult: async () => ({ claims: {} }),
    signOut: async () => {
      tab.signOuts++;
      void tab.emit!(null);
    },
  };
});

import * as route from "@/app/api/auth/session/route";
import { resolveRequestIdentity } from "@/lib/auth/resolveRequestIdentity";
import { resolveServerComponentIdentity } from "@/lib/auth/resolveServerComponentIdentity";
import { SESSION_IDENTITY_COOKIE as MARKER, SIGNED_OUT_MARKER, sessionIdentityMarkerFor } from "@/lib/auth/sessionIdentityMarker";

const URL_ = "http://localhost/api/auth/session";
const cookieHeader = () => [...mockJar].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("; ");
const request = (init: { method?: string; body?: string; token?: string } = {}) =>
  new NextRequest(URL_, { method: init.method, body: init.body, headers: { ...(mockJar.size ? { Cookie: cookieHeader() } : {}), ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}) } });

type Held = { method: string; who?: string; signal?: AbortSignal; deliver: () => Promise<void> };
let held: Held[] = [];
let hold: (method: string, who?: string) => boolean = () => false;
let sent: string[] = [];
/** A request the browser cannot cancel in time: a busy or frozen tab. */
let cancelReachesNetwork = true;

const flush = async () => {
  for (let i = 0; i < 40; i++) await new Promise((r) => setImmediate(r));
};
async function browserFetch(_url: string, init: { method: string; body?: string; signal?: AbortSignal }): Promise<Response> {
  const who = init.body ? JSON.parse(init.body).idToken.split("#")[1] : undefined;
  sent.push(init.method + (who ?? ""));
  // The server does all its work whatever the page does afterwards.
  const res = await (route as unknown as Record<string, (r: NextRequest) => Promise<Response>>)[init.method](request({ method: init.method, body: init.body }));
  return new Promise<Response>((resolve, reject) => {
    const cancelled = () => init.signal?.aborted === true;
    init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    if (cancelled()) reject(new DOMException("aborted", "AbortError"));
    const deliver = async () => {
      if (cancelled() && cancelReachesNetwork) return;
      for (const c of res.headers.getSetCookie()) {
        const [, k, v] = /^([^=]+)=([^;]*)/.exec(c)!;
        if (/Max-Age=0/i.test(c)) mockJar.delete(k);
        else mockJar.set(k, decodeURIComponent(v));
      }
      resolve(res);
      await flush();
    };
    if (hold(init.method, who)) held.push({ method: init.method, who, signal: init.signal, deliver });
    else void deliver();
  });
}

interface Tab {
  emit: (u: User | null) => Promise<void>;
  clear: () => Promise<boolean>;
  state: () => string;
  signOuts: () => number;
}
function openTab(): Tab {
  const tab: typeof mockLoadingTab = { signOuts: 0 };
  let state = "";
  let clear!: () => Promise<boolean>;
  jest.isolateModules(() => {
    mockLoadingTab = tab;
    const React = require("react");
    const { create, act } = require("react-test-renderer");
    const { AuthProvider, useAuth } = require("@/components/AuthProvider");
    clear = require("@/lib/client/sessionSync").clearServerSession;
    const Probe = () => ((state = useAuth().syncState), null);
    act(() => void create(React.createElement(AuthProvider, null, React.createElement(Probe))));
  });
  return { emit: async (u) => (void tab.emit!(u), flush()), clear, state: () => state, signOuts: () => tab.signOuts };
}
let tokens = 0;
const user = (uid: Uid): User => ({ uid, getIdToken: async () => `t#${uid}#${++tokens}` });

/** Who the server acts for: API call on the cookie alone, API call with a token, server-rendered page. */
async function servedAs(token?: string) {
  const id = async (t?: string) => {
    const r = await resolveRequestIdentity(request({ token: t }));
    return r.status === "authenticated" ? r.uid : null;
  };
  return { cookieOnly: await id(), page: (await resolveServerComponentIdentity())?.uid ?? null, ...(token ? { withToken: await id(token) } : {}) };
}
const jarOwner = () => mockJar.get("__session")?.split("#")[1];
const AS = (uid: Uid | null) => ({ cookieOnly: uid, page: uid });

const saved = { fetch: global.fetch, window: (global as any).window, document: (global as any).document };
beforeEach(() => {
  jest.spyOn(console, "error").mockImplementation(() => undefined);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  mockJar.clear();
  Object.assign(mockState, { outage: false, revoked: new Set(), expired: new Set() });
  held = [];
  sent = [];
  hold = () => false;
  cancelReachesNetwork = true;
  (global as any).fetch = browserFetch;
  (global as any).window = { location: { protocol: "http:" } };
  (global as any).document = {
    get cookie() {
      return [...mockJar].filter(([k]) => k !== "__session").map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("; ");
    },
    set cookie(c: string) {
      const [, k, v] = /^([^=]+)=([^;]*)/.exec(c)!;
      mockJar.set(k, decodeURIComponent(v));
    },
  };
});
afterEach(() => {
  jest.restoreAllMocks();
  Object.assign(global as any, saved);
});

describe("P-1: superseded session operations", () => {
  it("1. A's session request completes after B signs in: B's session stays", async () => {
    const tab = openTab();
    hold = (_m, who) => who === "A";
    await tab.emit(user("A"));
    await tab.emit(user("B"));
    expect(tab.state()).toBe("authenticated");
    await held[0].deliver();
    expect(jarOwner()).toBe("B");
    expect(await servedAs()).toEqual(AS("B"));
    expect(tab.state()).toBe("authenticated");
  });

  it("2. a session request completes after logout: no session, no cookie", async () => {
    const tab = openTab();
    hold = (_m, who) => who === "A";
    await tab.emit(user("A"));
    await tab.clear();
    await held[0].deliver();
    expect(jarOwner()).toBeUndefined();
    expect(await servedAs()).toEqual(AS(null));
    await tab.emit(null);
    expect(tab.state()).toBe("signed_out");
    expect(tab.signOuts()).toBe(0); // discarded, not treated as a failed sign-in
  });

  it("2b. logout while the token is still being read: the request is never sent", async () => {
    const tab = openTab();
    let give!: (t: string) => void;
    await tab.emit({ uid: "A", getIdToken: () => new Promise((r) => (give = r)) });
    await tab.clear();
    give("t#A#late");
    await flush();
    expect(sent).toEqual(["DELETE"]);
    expect(await servedAs()).toEqual(AS(null));
  });

  it("3. several requests complete out of order, a late sign-out included: the newest wins", async () => {
    const tab = openTab();
    hold = (m, who) => who === "A" || m === "DELETE";
    // Two sign-ins of A: separate Firebase User objects, so no sync is ever shared between them.
    await tab.emit(user("A"));
    await tab.emit(user("A"));
    await tab.emit(null);
    await tab.emit(user("B"));
    expect(held.map((h) => h.method + (h.who ?? ""))).toEqual(["POSTA", "POSTA", "DELETE", "DELETE"]);
    for (const h of [...held].reverse()) await h.deliver();
    expect(jarOwner()).toBe("B");
    expect(await servedAs()).toEqual(AS("B"));
    expect(tab.state()).toBe("authenticated");
  });

  it("3b. two unanswered sign-outs: neither removes the session of the next sign-in", async () => {
    const tab = openTab();
    await tab.emit(user("A"));
    hold = (m) => m === "DELETE";
    void tab.clear();
    void tab.clear();
    await flush();
    expect(held.map((h) => h.method)).toEqual(["DELETE", "DELETE"]);
    await tab.emit(user("B"));
    for (const h of held) await h.deliver();
    expect(jarOwner()).toBe("B");
    expect(await servedAs()).toEqual(AS("B"));
  });

  it("4. rapid A to B to A: the last A wins whatever lands afterwards", async () => {
    const tab = openTab();
    let first = true;
    hold = (_m, who) => who === "B" || (who === "A" && first && !(first = false));
    await tab.emit(user("A"));
    await tab.emit(user("B"));
    await tab.emit(user("A"));
    expect(held).toHaveLength(2);
    for (const h of held) await h.deliver();
    expect(jarOwner()).toBe("A");
    expect(await servedAs()).toEqual(AS("A"));
    expect(tab.state()).toBe("authenticated");
  });

  it("5. account switch across tabs: a tab that has not noticed cannot act as A, start A again, or end B's session", async () => {
    const [one, two] = [openTab(), openTab()];
    const a = user("A");
    await one.emit(a);
    await two.emit(a);
    hold = (_m, who) => who === "A";
    await two.emit(a); // refresh, held
    await one.emit(user("B"));
    await held[0].deliver(); // tab two has not been told: nothing cancelled it
    expect(jarOwner()).toBe("A");
    expect(await servedAs("t#B#1")).toEqual({ ...AS(null), withToken: null });
    // Tab two's next refresh of A must not take the browser back.
    hold = () => false;
    sent = [];
    await two.emit(a);
    expect(sent).toEqual([]);
    // Tab two hears "signed out" late, then B.
    await one.emit(user("B"));
    sent = [];
    await two.emit(null);
    expect(sent).toEqual([]);
    expect(await servedAs()).toEqual(AS("B"));
    await two.emit(user("B"));
    expect([one.state(), two.state(), jarOwner()]).toEqual(["authenticated", "authenticated", "B"]);
  });

  it("5b. a late failure of A's request in another tab does not end B's session or sign B out", async () => {
    const [one, two] = [openTab(), openTab()];
    const a = user("A");
    await one.emit(a);
    await two.emit(a);
    hold = (_m, who) => who === "A";
    mockState.outage = true;
    await two.emit(a);
    mockState.outage = false;
    await one.emit(user("B"));
    sent = [];
    await held[0].deliver();
    expect(sent).toEqual([]);
    expect(two.signOuts()).toBe(0);
    expect(await servedAs()).toEqual(AS("B"));
  });

  it("6. logout across tabs: the other tab's late answer or refresh does not restore A", async () => {
    const [one, two] = [openTab(), openTab()];
    const a = user("A");
    await one.emit(a);
    await two.emit(a);
    hold = (_m, who) => who === "A";
    await two.emit(a);
    await one.clear();
    await one.emit(null);
    await held[0].deliver();
    expect(await servedAs()).toEqual(AS(null));
    hold = () => false;
    sent = [];
    await two.emit(a);
    expect(sent).toEqual([]);
    await two.emit(null);
    expect(jarOwner()).toBeUndefined();
    expect([one.state(), two.state()]).toEqual(["signed_out", "signed_out"]);
  });

  it("7. the server finishes, and the cookie still arrives, after the client cancelled: it authorizes nothing", async () => {
    const tab = openTab();
    cancelReachesNetwork = false;
    hold = (_m, who) => who === "A";
    await tab.emit(user("A"));
    await tab.clear();
    expect(held[0].signal?.aborted).toBe(true);
    await held[0].deliver();
    expect(jarOwner()).toBe("A"); // the case cancellation cannot prevent
    expect(await servedAs("t#A#1")).toEqual({ ...AS(null), withToken: null });
  });

  it("8. a request that hung and is answered long after the user signed in again as B", async () => {
    const tab = openTab();
    cancelReachesNetwork = false;
    hold = (_m, who) => who === "A";
    await tab.emit(user("A"));
    await tab.clear();
    await tab.emit(null);
    await tab.emit(user("B"));
    expect(await servedAs()).toEqual(AS("B"));
    await held[0].deliver();
    expect(await servedAs("t#B#1")).toEqual({ ...AS(null), withToken: null }); // refused, never served as A
    await tab.emit(user("B"));
    expect(await servedAs()).toEqual(AS("B"));
  });

  it("9. a temporary infrastructure failure during a switch leaves nobody signed in, least of all A", async () => {
    const tab = openTab();
    await tab.emit(user("A"));
    mockState.outage = true;
    hold = (m) => m === "DELETE";
    await tab.emit(user("B")); // the clearing DELETE, if one is needed, stays unanswered
    expect(await servedAs()).toEqual(AS(null));
    hold = () => false;
    for (const h of held) await h.deliver();
    await flush();
    expect(tab.state()).not.toBe("authenticated");
    expect(await servedAs()).toEqual(AS(null));
  });

  it("10. expired and revoked sessions stay refused, whatever the marker says", async () => {
    const tab = openTab();
    for (const list of [mockState.revoked, mockState.expired]) {
      await tab.emit(user("A"));
      expect(await servedAs()).toEqual(AS("A"));
      list.add(mockJar.get("__session")!);
      for (const marker of [sessionIdentityMarkerFor("A"), sessionIdentityMarkerFor("B"), SIGNED_OUT_MARKER, undefined]) {
        if (marker === undefined) mockJar.delete(MARKER);
        else mockJar.set(MARKER, marker);
        expect(await servedAs("t#A#1")).toEqual({ ...AS(null), withToken: null });
      }
    }
  });

  it("11. normal sign-in, refresh, second tab, logout and sign-in again", async () => {
    const [one, two] = [openTab(), openTab()];
    const a = user("A");
    await one.emit(a);
    const first = mockJar.get("__session");
    await one.emit(a);
    expect(mockJar.get("__session")).not.toBe(first);
    await two.emit(a);
    expect(await servedAs("t#A#1")).toEqual({ ...AS("A"), withToken: "A" });
    await one.clear();
    await one.emit(null);
    await two.emit(null);
    expect(await servedAs()).toEqual(AS(null));
    await one.emit(user("A"));
    expect(await servedAs()).toEqual(AS("A"));
    expect(sent.filter((s) => s === "POSTA")).toHaveLength(4);
  });

  it("11b. a refresh that starts the next sync of the same account does not starve the first one", async () => {
    const tab = openTab();
    const give: ((t: string) => void)[] = [];
    const a: User = { uid: "A", getIdToken: () => new Promise((r) => give.push(r)) };
    await tab.emit(a);
    await tab.emit(a); // the sign-in loop on main: the first sync's own token refresh
    give[0]("t#A#1");
    await flush();
    expect(sent).toContain("POSTA");
    expect(await servedAs()).toEqual(AS("A"));
    await tab.clear();
    give.slice(1).forEach((g) => g("t#A#2"));
    await flush();
    expect(await servedAs()).toEqual(AS(null)); // a logout still cancels every one of them
    expect(jarOwner()).toBeUndefined();
  });

  it("12. A's cookie with B as the user: API calls and server-rendered pages both refuse", async () => {
    const tab = openTab();
    await tab.emit(user("B"));
    mockJar.set("__session", "s#A#late");
    expect(await servedAs("t#B#1")).toEqual({ ...AS(null), withToken: null });
  });
});

describe("P-1: a tab in which nobody was signed in", () => {
  it("22. its first word from Firebase, arriving late, does not stop the tab that has just signed in", async () => {
    const other = openTab();
    const tab = openTab();
    await tab.emit(user("A"));
    await other.emit(null);
    expect(await servedAs()).toEqual(AS(null));
    await tab.emit(user("A"));
    expect(tab.state()).toBe("authenticated");
    expect(await servedAs()).toEqual(AS("A"));
  });

  it("22a. signing in while that first clean-up is unanswered: the new session stands", async () => {
    const tab = openTab();
    hold = (m) => m === "DELETE" && held.length === 0;
    await tab.emit(null);
    await tab.emit(user("A")); // cancels the clean-up, which then counts as failed
    await held[0].deliver();
    expect(tab.state()).toBe("authenticated");
    expect(await servedAs()).toEqual(AS("A"));
  });

  it("22b. a leftover cookie is still removed, and refused if it cannot be", async () => {
    for (const reachable of [true, false]) {
      mockJar.set("__session", "s#A#leftover").set(MARKER, sessionIdentityMarkerFor("A"));
      if (!reachable) (global as any).fetch = async () => Promise.reject(new TypeError("offline"));
      await openTab().emit(null);
      expect([reachable, jarOwner(), await servedAs()]).toEqual([reachable, reachable ? undefined : "A", AS(null)]);
    }
  });
});

describe("P-1: a session without the marker", () => {
  it("12b. the marker is written so that a browser stores it, and outlives the session cookie", async () => {
    const written: string[] = [];
    Object.defineProperty((global as any).document, "cookie", { get: () => "", set: (c: string) => written.push(c) });
    await openTab().emit(user("A"));
    expect(new Set(written)).toEqual(new Set([`${MARKER}=1A; Path=/; Max-Age=518400; SameSite=Lax; Secure`])); // __Host-: Secure, Path=/, no Domain
    const session = (await route.POST(request({ method: "POST", body: JSON.stringify({ idToken: "t#A#1" }) }))).headers.getSetCookie()[0];
    expect(Number(/Max-Age=(\d+)/i.exec(session)![1])).toBeLessThan(518400);
  });

  it("13. a leftover cookie authorizes nothing alone, whether the marker was never written or was removed", async () => {
    mockJar.set("__session", "s#A#leftover"); // e.g. a tab on an older client signed out, then its sign-in answer arrived
    expect(await servedAs()).toEqual(AS(null));
    mockJar.clear();
    const tab = openTab();
    await tab.emit(user("A"));
    mockJar.delete(MARKER);
    expect(await servedAs()).toEqual(AS(null));
  });

  it("14. a tab on an older client, which sends cookie and token, keeps working; the token decides", async () => {
    mockJar.set("__session", "s#A#1");
    expect(await servedAs("t#A#1")).toEqual({ ...AS(null), withToken: "A" });
    expect(await servedAs("t#B#1")).toEqual({ ...AS(null), withToken: null });
    mockJar.set(MARKER, SIGNED_OUT_MARKER); // a marker that disagrees still outranks the token
    expect(await servedAs("t#A#1")).toEqual({ ...AS(null), withToken: null });
  });

  const reload = jest.fn();
  const at = (pathname: string) => ((global as any).window = { location: { pathname, href: `https://app.test${pathname}`, reload } });
  beforeEach(() => reload.mockClear());

  it("15. a workspace page opened with a session from before the marker reloads once, then never", async () => {
    at("/workspace/projects");
    mockJar.set("__session", "s#A#1");
    const tab = openTab();
    expect(await servedAs()).toEqual(AS(null));
    await tab.emit(user("A"));
    expect(await servedAs()).toEqual(AS("A"));
    await tab.emit(user("A"));
    expect(reload).toHaveBeenCalledTimes(1);
    await openTab().emit(user("A")); // the reloaded page
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("15a. no reload once the user has moved to another workspace page: it may hold typed text", async () => {
    at("/workspace/projects");
    const tab = openTab();
    at("/workspace/claims/new");
    await tab.emit(user("A"));
    expect(await servedAs()).toEqual(AS("A"));
    at("/workspace/projects");
    await tab.emit(user("A"));
    expect(reload).not.toHaveBeenCalled();
  });

  it("15b. no reload outside the workspace, without a successful sync, or when the marker cannot be stored", async () => {
    at("/workspaces-guide");
    await openTab().emit(user("A"));
    // Loaded elsewhere, then moved into the workspace by a link while the sync ran.
    at("/");
    mockJar.clear();
    const moving = openTab();
    at("/workspace");
    await moving.emit(user("A"));
    at("/workspace");
    mockJar.clear();
    mockState.outage = true;
    await openTab().emit(user("A"));
    mockState.outage = false;
    mockJar.clear();
    Object.defineProperty((global as any).document, "cookie", { get: () => "", set: () => undefined });
    await openTab().emit(user("A"));
    await openTab().emit(user("A"));
    expect(sent.filter((x) => x === "POSTA")).toHaveLength(5);
    expect(reload).not.toHaveBeenCalled();
  });
});

describe("P-1 with the session timeouts: clean-up is not a sign-out", () => {
  const realSetTimeout = global.setTimeout;
  const wait = (ms: number) => new Promise((r) => realSetTimeout(r, ms));
  /** 60 s becomes 600 ms: two session timeouts pass in about 1.3 s. */
  beforeEach(() => {
    (global as any).setTimeout = (f: () => void, ms = 0, ...a: unknown[]) => realSetTimeout(f, ms >= 10_000 ? ms / 100 : ms, ...a);
  });
  afterEach(() => {
    global.setTimeout = realSetTimeout;
  });

  it("16. a second tab of the same account gives up: the first tab still renews the session", async () => {
    const one = openTab();
    const a = user("A");
    await one.emit(a);
    const two = openTab();
    hold = (m) => m === "POST";
    await two.emit(user("A"));
    await wait(1500);
    expect(two.state()).toBe("session_error");
    expect(jarOwner()).toBeUndefined();
    hold = () => false;
    await one.emit(a);
    expect(one.state()).toBe("authenticated");
    expect(await servedAs()).toEqual(AS("A"));
  });

  it("17. a refresh is refused by the server while a newer token arrives: the newer one is used", async () => {
    const tab = openTab();
    const a = user("A");
    await tab.emit(a);
    mockState.outage = true;
    hold = (m) => m === "DELETE";
    await tab.emit(a);
    mockState.outage = false;
    await tab.emit(a);
    for (const h of held) await h.deliver();
    expect(tab.state()).toBe("authenticated");
    expect(await servedAs()).toEqual(AS("A"));
  });

  it("18. an unreadable answer while a newer token was absorbed: the newer one is used", async () => {
    const tab = openTab();
    let n = 0;
    const a: User = { uid: "A", getIdToken: async () => `t#A#v${n}` };
    await tab.emit(a);
    let broken = true;
    (global as any).fetch = async (u: string, init: any) => {
      const res = await browserFetch(u, init);
      if (init.method !== "POST" || !broken) return res;
      broken = false;
      n++;
      void tab.emit(a);
      return { ok: true, status: 200, json: async () => Promise.reject(new Error("cut off")) };
    };
    n++;
    await tab.emit(a);
    await flush();
    expect(broken).toBe(false);
    expect(tab.state()).toBe("authenticated");
    expect(await servedAs()).toEqual(AS("A"));
  });

  it.each([
    ["older one fails late", 0],
    ["newer one fails first", 1],
  ])("19. two sign-ins of one account, the %s: the tab settles and nothing hangs", async (_name, failing) => {
    const tab = openTab();
    hold = (m) => m === "POST";
    for (const i of [0, 1]) {
      mockState.outage = i === failing;
      await tab.emit(user("A"));
    }
    mockState.outage = false;
    sent = [];
    await held[failing].deliver();
    await flush();
    // Only the newer of the two may clean up: the older one's DELETE could remove the newer one's cookie.
    expect(sent.filter((x) => x === "DELETE").length > 0).toBe(failing === 1);
    await held[1 - failing].deliver();
    await flush();
    expect(tab.state()).toBe(failing === 0 ? "authenticated" : "signed_out");
    expect(await servedAs()).toEqual(AS(failing === 0 ? "A" : null));
  });

  it("20. a tab that slept while another switched to B: its timer neither clears B's cookie nor brings A back", async () => {
    const one = openTab();
    await one.emit(user("A"));
    const two = openTab();
    let first = true;
    hold = (m, who) => m === "POST" && who === "A" && first && !(first = false);
    await two.emit(user("A"));
    await one.emit(user("B"));
    sent = [];
    await wait(1500); // tab two has still not heard of B
    expect(sent).toEqual([]);
    expect(await servedAs()).toEqual(AS("B"));
    expect(two.state()).not.toBe("authenticated");
    await two.emit(user("B"));
    expect([one.state(), two.state(), jarOwner()]).toEqual(["authenticated", "authenticated", "B"]);
  });

  it("20a. B signs in while the sleeping tab's follow-up is already open: its timeout does not clear B's cookie", async () => {
    const one = openTab();
    await one.emit(user("A"));
    const two = openTab();
    hold = (m, who) => m === "POST" && who === "A";
    await two.emit(user("A"));
    await wait(700); // the first attempt timed out, the follow-up is open
    expect(sent.filter((x) => x === "POSTA")).toHaveLength(3);
    await one.emit(user("B"));
    sent = [];
    await wait(900);
    expect(sent).toEqual([]);
    expect(await servedAs()).toEqual(AS("B"));
  });

  it("20b. the same when the other tab signed out: the follow-up stops, and nobody is signed in", async () => {
    const one = openTab();
    await one.emit(user("A"));
    const two = openTab();
    hold = (m) => m === "POST";
    await two.emit(user("A"));
    await one.clear();
    sent = [];
    await wait(1500);
    expect(sent).toEqual([]);
    expect(await servedAs()).toEqual(AS(null));
  });

  it.each([
    ["B signs in", async (one: Tab): Promise<void> => one.emit(user("B")), "B"],
    ["the user signs out", async (one: Tab): Promise<void> => void (await one.clear(), await one.emit(null)), null],
  ] as const)("20c. %s in another tab while the follow-up's cookie clear is open, answered or given up: A does not come back", async (_name, change, now) => {
    for (const answered of [true, false]) {
      mockJar.clear();
      held = [];
      hold = () => false;
      const one = openTab();
      await one.emit(user("A"));
      const two = openTab();
      let clears = 0;
      hold = (m, who) => (m === "POST" ? who === "A" : clears++ === 0);
      await two.emit(user("A"));
      await wait(650); // the first attempt timed out, the follow-up's DELETE is open
      expect(held.map((h) => h.method + (h.who ?? ""))).toEqual(["POSTA", "DELETE"]);
      await change(one);
      hold = () => false;
      sent = [];
      if (answered) await held[1].deliver();
      await wait(200);
      expect(sent).toEqual([]);
      // A late DELETE can take B's cookie with it; that signs nobody in.
      expect(await servedAs()).toEqual(AS(answered ? null : now));
      if (now) {
        await two.emit(user(now));
        expect([two.state(), jarOwner()]).toEqual(["authenticated", now]);
      }
    }
  });

  it("20e. a tab whose follow-up stopped is not stuck: its next word from Firebase starts a sync", async () => {
    const one = openTab();
    await one.emit(user("A"));
    const two = openTab();
    const a = user("A");
    hold = (m) => m === "POST";
    await two.emit(a);
    await one.clear();
    await wait(650);
    hold = () => false;
    await two.emit(a);
    expect(two.state()).toBe("authenticated");
    expect(await servedAs()).toEqual(AS("A"));
  });

  it("20d. the same for a sync that starts by itself for a token that arrived meanwhile", async () => {
    // After a successful sync, and after two timeouts: both start another sync without word from Firebase.
    for (const timesOut of [false, true]) {
      mockJar.clear();
      held = [];
      hold = () => false;
      const one = openTab();
      const two = openTab();
      let n = 0;
      let release: (() => void) | null = null;
      let block = false;
      const a: User = { uid: "A", getIdToken: async (): Promise<string> => { if (block) await new Promise<void>((r) => { release = r; }); return `t#A#v${n}`; } };
      hold = (m) => m === "POST";
      await two.emit(a);
      if (timesOut) await wait(650);
      n++;
      await two.emit(a); // absorbed
      if (timesOut) { block = true; await wait(700); }
      else { block = true; hold = () => false; await held[0].deliver(); }
      expect(release).not.toBeNull(); // it now looks whether a newer token arrived
      hold = () => false;
      block = false;
      await one.emit(user("B"));
      sent = [];
      release!();
      await flush();
      expect([timesOut, sent.filter((x) => x === "POSTA"), await servedAs()]).toEqual([timesOut, [], AS("B")]);
    }
  });

  it("21. switching to B while the clean-up of A's cookie gets no answer: A is refused meanwhile", async () => {
    const tab = openTab();
    await tab.emit(user("A"));
    hold = (m) => m === "DELETE";
    await tab.emit(user("B"));
    expect(jarOwner()).toBe("A");
    expect(await servedAs()).toEqual(AS(null));
    await wait(200); // the clear gives up, the sync goes on
    expect(await servedAs()).toEqual(AS("B"));
  });
});
