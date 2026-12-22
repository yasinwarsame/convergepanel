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
    await tab.emit(user("A"));
    expect(await servedAs()).toEqual(AS("A"));
    mockState.revoked.add(mockJar.get("__session")!);
    expect(await servedAs()).toEqual(AS(null));
    await tab.emit(user("A"));
    mockState.expired.add(mockJar.get("__session")!);
    expect(await servedAs()).toEqual(AS(null));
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

  it("12. A's cookie with B as the user: API calls and server-rendered pages both refuse; a client without the marker is unchanged", async () => {
    const tab = openTab();
    await tab.emit(user("B"));
    mockJar.set("__session", "s#A#late");
    expect(await servedAs("t#B#1")).toEqual({ ...AS(null), withToken: null });
    mockJar.delete("cp_session_identity");
    expect(await servedAs("t#A#1")).toEqual({ ...AS("A"), withToken: "A" });
  });
});
