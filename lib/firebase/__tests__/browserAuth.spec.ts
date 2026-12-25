/**
 * The browser's Firebase Auth starts without the library's pop-up and redirect
 * helper, and otherwise as `getAuth()` does. Runs the INSTALLED browser library;
 * the doubles are the network, the page's script element and the web storages.
 * There is no IndexedDB here, so the library uses its next storages.
 */

const BROWSER_BUILD = "../../../node_modules/@firebase/auth/dist/browser-cjs/index.js";
const UA = {
  safari: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.4 Safari/605.1.15",
  iphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.4 Mobile/15E148 Safari/604.1",
  android: "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Mobile Safari/537.36",
  chrome: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36",
  firefox: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:150.0) Gecko/20100101 Firefox/150.0",
};
type Browser = keyof typeof UA;

/** The library's own registration of Auth, for every page of the test. */
const opened: Array<{ isInitialized: () => boolean; getImmediate: () => { authStateReady: () => Promise<void> } }> = [];
/** Every script the page asked for: host and path. */
let scripts: string[];
let storages: Record<"localStorage" | "sessionStorage", Map<string, string>>;

const webStorage = (items: Map<string, string>) => ({
  getItem: (k: string) => items.get(k) ?? null,
  setItem: (k: string, v: string) => void items.set(k, v),
  removeItem: (k: string) => void items.delete(k),
});
/** The page asks for the script; it cannot be loaded, as when it is blocked. */
const page = {
  cookie: "",
  createElement: () => {
    const el: Record<string, unknown> = { setAttribute: (name: string, value: string) => void (el[name] = value) };
    return el;
  },
  getElementsByTagName: () => [
    {
      appendChild: (el: { src: string; onerror: (e: unknown) => void }) => {
        const url = new URL(el.src);
        scripts.push(url.host + url.pathname);
        setImmediate(() => el.onerror(new Error("blocked")));
      },
    },
  ],
};
const token = `h.${Buffer.from(JSON.stringify({ sub: "A", user_id: "A", auth_time: 1, iat: 0, exp: 4_000_000_000 })).toString("base64url")}.s`;
async function network(url: string): Promise<Response> {
  const body = /accounts:lookup/.test(url) ? { users: [{ localId: "A", email: "a@example.test", lastLoginAt: "1", createdAt: "1" }] } : { idToken: token, refreshToken: "r", expiresIn: "3600", localId: "A" };
  return new Response(JSON.stringify(body), { status: 200 });
}

const NAMES = ["window", "self", "navigator", "document", "fetch", "localStorage", "sessionStorage"];
const original = NAMES.map((n) => [n, Object.getOwnPropertyDescriptor(globalThis, n)] as const);
const define = (n: string, value: unknown) => Object.defineProperty(globalThis, n, { value, configurable: true, writable: true });
const realInterval = global.setInterval;
function openPage(browser: Browser) {
  const win = { localStorage: webStorage(storages.localStorage), sessionStorage: webStorage(storages.sessionStorage), location: { href: "http://localhost/", origin: "http://localhost", protocol: "http:" }, addEventListener: () => undefined, removeEventListener: () => undefined, fetch: network };
  for (const [n, value] of Object.entries({ window: win, self: win, navigator: { userAgent: UA[browser], onLine: true }, document: page, fetch: network, localStorage: win.localStorage, sessionStorage: win.sessionStorage })) define(n, value);
  (global as { setInterval: unknown }).setInterval = () => 0;
}
beforeEach(() => {
  scripts = [];
  storages = { localStorage: new Map(), sessionStorage: new Map() };
});
afterEach(async () => {
  // The library starts in the background and must not outlive the test's page.
  for (const auth of opened.splice(0)) if (auth.isInitialized()) await auth.getImmediate().authStateReady();
  global.setInterval = realInterval;
  for (const [n, d] of original) d ? Object.defineProperty(globalThis, n, d) : delete (globalThis as Record<string, unknown>)[n];
  jest.dontMock("firebase/auth");
});

/** A page of its own copy of the library, with `start` as its way to create Auth. */
function load<T>(start: (m: { fb: any; app: any; createBrowserAuth: (app: any) => any }) => T) {
  let loaded!: { fb: any; app: any; result: T };
  jest.isolateModules(() => {
    jest.doMock("firebase/auth", () => require(BROWSER_BUILD));
    const fb = require("firebase/auth");
    const { initializeApp, setLogLevel } = require("firebase/app");
    setLogLevel("silent"); // its heartbeat store wants IndexedDB
    const app = initializeApp({ apiKey: "demo", authDomain: "demo.example.test", projectId: "demo" });
    opened.push(app.container.getProvider("auth"));
    const { createBrowserAuth } = require("../browserAuth");
    loaded = { fb, app, result: start({ fb, app, createBrowserAuth }) };
  });
  return loaded;
}
const ours = (m: { app: any; createBrowserAuth: (app: any) => any }) => m.createBrowserAuth(m.app);
const library = (m: { app: any; fb: any }) => m.fb.getAuth(m.app);
const optionsOf = (app: any) => app.container.getProvider("auth").getOptions();

describe.each(Object.keys(UA) as Browser[])("a page load in %s", (browser) => {
  beforeEach(() => openPage(browser));

  it("asks for nothing at Google, and still finds out that nobody is signed in", async () => {
    const { result: auth } = load(ours);
    await auth.authStateReady();
    expect([auth.currentUser, scripts]).toEqual([null, []]);
  });

  it("control: getAuth() asks for the script where it expects pop-ups to need it", async () => {
    const { result: auth } = load(library);
    await auth.authStateReady();
    expect(scripts).toEqual(["safari", "iphone", "android"].includes(browser) ? ["apis.google.com/js/api.js"] : []);
  });
});

it("the app's own client module asks for nothing either, with or without a usable configuration", async () => {
  const KEYS = Object.entries({ API_KEY: "demo", AUTH_DOMAIN: "demo.example.test", PROJECT_ID: "demo", STORAGE_BUCKET: "demo.example.test", MESSAGING_SENDER_ID: "1", APP_ID: "1:1:web:1" }).map(([k, v]) => [`NEXT_PUBLIC_FIREBASE_${k}`, v] as const);
  const before = { ...process.env };
  const quiet = jest.spyOn(console, "error").mockImplementation(() => undefined);
  openPage("safari");
  try {
    for (const usable of [true, false]) {
      KEYS.forEach(([k, v]) => (usable ? (process.env[k] = v) : delete process.env[k]));
      let auth: any;
      jest.isolateModules(() => {
        jest.doMock("firebase/auth", () => require(BROWSER_BUILD));
        jest.doMock("firebase/firestore", () => ({ getFirestore: () => ({}) }));
        require("firebase/app").setLogLevel("silent");
        auth = require("../client").auth;
      });
      expect(auth.app.options.projectId === "demo").toBe(usable);
      await auth.authStateReady();
      expect(scripts).toEqual([]);
    }
  } finally {
    process.env = before;
    quiet.mockRestore();
    jest.dontMock("firebase/firestore");
  }
});

it("apart from the helper, the options are those of the installed getAuth(): the same storages in the same order", () => {
  openPage("chrome");
  const mine = load(ours);
  const stock = load(library);
  // A class built on one of the library's storages counts as that storage.
  const names = (m: { fb: any; app: any }) => optionsOf(m.app).persistence.map((p: { prototype: unknown }) => ["indexedDBLocalPersistence", "browserLocalPersistence", "browserSessionPersistence"].find((n) => m.fb[n] === p || p.prototype instanceof m.fb[n]));
  expect(names(mine)).toEqual(["indexedDBLocalPersistence", "browserLocalPersistence", "browserSessionPersistence"]);
  expect(names(stock)).toEqual(names(mine));
  expect(Object.keys(optionsOf(stock.app)).sort()).toEqual(["persistence", "popupRedirectResolver"]);
  expect(Object.keys(optionsOf(mine.app))).toEqual(["persistence"]);
});

describe.each([
  ["saved before this change, opened after it", library, ours],
  ["saved after this change, opened before it", ours, library],
])("an account %s", (_name, first, second) => {
  it.each(["localStorage", "sessionStorage"] as const)("is found in %s", async (where) => {
    openPage("safari");
    const one = load(first);
    await one.fb.signInWithEmailAndPassword(one.result, "a@example.test", "synthetic");
    const saved = [...storages.localStorage].filter(([k]) => k.includes(":authUser:"));
    expect(saved).toHaveLength(1);
    storages.localStorage.clear();
    saved.forEach(([k, v]) => storages[where].set(k, v));
    const two = load(second);
    await two.result.authStateReady();
    expect(two.result.currentUser?.uid).toBe("A");
    await two.fb.signOut(two.result);
    expect([...storages.localStorage.keys(), ...storages.sessionStorage.keys()].filter((k) => k.includes(":authUser:"))).toEqual([]);
  });
});

describe("a second call for the same app", () => {
  beforeEach(() => openPage("chrome"));

  it("hot reload gives the same instance", () => {
    const { result } = load((m) => [ours(m), ours(m)]);
    expect(result[1]).toBe(result[0]);
  });

  it("an instance that getAuth() created is used as it is", () => {
    const { result } = load((m) => [library(m), ours(m)]);
    expect(result[1]).toBe(result[0]);
  });

  it("any other error is reported, and getAuth() is not tried instead", () => {
    load(({ app, createBrowserAuth }) => {
      const failure = new Error("synthetic");
      const initialize = jest.spyOn(app.container.getProvider("auth"), "initialize").mockImplementationOnce(() => {
        throw failure;
      });
      expect(() => createBrowserAuth(app)).toThrow(failure);
      expect(initialize).toHaveBeenCalledTimes(1);
    });
  });
});

it("on the server it is getAuth(), which has no storages there", () => {
  jest.isolateModules(() => {
    const fb = { getAuth: jest.fn(() => "server"), initializeAuth: jest.fn() };
    jest.doMock("firebase/auth", () => fb);
    const app = {};
    expect(require("../browserAuth").createBrowserAuth(app)).toBe("server");
    expect([fb.getAuth.mock.calls, fb.initializeAuth.mock.calls]).toEqual([[[app]], []]);
  });
});
