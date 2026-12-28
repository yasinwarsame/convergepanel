/**
 * Gate C (ZCA R3) — Server Component behavioural coverage at the REAL server-rendering boundary.
 *
 * What it tests: the actual responses of a production `next build` + `next start` (127.0.0.1) for every
 * neutral workspace page, the /admin pages and the invitation page — rendered HTML (direct load and reload),
 * RSC/Flight payloads (`RSC: 1`, soft navigation with a router state tree, and `RSC: 1` + `Next-Router-Prefetch: 1`),
 * the metadata in <head>, and the full streamed body (read to the end of the stream) — under every credential arm
 * a browser can present WITHOUT a bearer: anonymous, account A's valid legacy `__session` cookie (which is also the
 * request a signed-out client still holding A's cookie makes), malformed / empty / forged / token-type-confused
 * cookies, account B's cookie on A's and B's pages, B's cookie alongside A's stale one (both orders), A's cookie
 * after A's sessions were revoked, and even A's bearer on the DOCUMENT request (the server render must ignore it).
 *
 * Nothing on the sensitive path is mocked: the Firebase Admin SDK of the server under test talks to local Auth and
 * Firestore emulators (project `demo-gatec`), seeded through the app's own bearer APIs (and, for research runs and
 * verifications, which need live LLM providers to create, written directly in the documents the real loaders read).
 * Every seeded name, title, email and uid is a unique marker. Assertions per (page, arm, mode):
 *   1. non-vacuity: a recording proxy in front of the server saw EXACTLY the Cookie / Authorization header sent;
 *   2. no marker of A or B anywhere in the body or the response headers;
 *   3. the response is the one an anonymous request gets (status, content type, normalized body);
 *   4. HTML: the workspace layouts' noindex metadata is present and the stream ran to `</html>`;
 *      RSC: the answer really is a Flight payload (`text/x-component`), not a fallback HTML page.
 * Positive controls prove the markers exist and are reachable: the Admin SDK reads them from the store, A's
 * bearer gets them from the exact endpoints the page shells call, and B's bearer and A's cookie alone do not.
 *
 * Opt-in (needs a build and the emulators; skipped otherwise):
 *   scripts/gate-c/build-app.sh <sha> <app-dir> [<mutant.patch>]
 *   CP_GATEC_APP_DIR=<app-dir> npx jest --runInBand __tests__/gateC/serverRenderBehavioural.spec.ts
 * (`npm run test:gate-c` does the same). Requires Java (Firestore emulator jar) and firebase-tools (Auth emulator).
 * Every spawned process is egress-guarded: any non-loopback socket is refused and fails the run.
 * Synthetic data only; the RSA key for the server's Admin SDK is generated in memory per run and never written.
 */
import { spawn, type ChildProcess } from "child_process";
import { generateKeyPairSync } from "crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, appendFileSync } from "fs";
import http from "http";
import { homedir, tmpdir } from "os";
import { join, resolve } from "path";

jest.setTimeout(600_000);

const ROOT = resolve(__dirname, "../..");
const APP_DIR = process.env.CP_GATEC_APP_DIR ?? "";
const RESULTS = process.env.CP_GATEC_RESULTS_FILE ?? "";
const APP_PORT = Number(process.env.CP_GATEC_APP_PORT ?? "3197");
const PROXY_PORT = APP_PORT + 1;
const AUTH_PORT = Number(process.env.CP_GATEC_AUTH_PORT ?? "9197");
const FS_PORT = Number(process.env.CP_GATEC_FIRESTORE_PORT ?? "8197");
const APP = `http://127.0.0.1:${APP_PORT}`;
const PROXY = `http://127.0.0.1:${PROXY_PORT}`;
const AUTH = `http://127.0.0.1:${AUTH_PORT}`;
const PROJECT = "demo-gatec";
const API_KEY = "demo-gatec-public-key";
const GUARD = join(ROOT, "__tests__/helpers/egressGuard.cjs");
const d = APP_DIR ? describe : describe.skip;

// ---------------------------------------------------------------- markers (synthetic, unique, fixed)
const TAG = "GCMK";
const ACCOUNTS = {
  A: { uid: "gatecUidAq7v2x9k", email: "gatec-a-q7v2@gatec-markers.example.test", displayName: `${TAG}-A-DISPLAYNAME-q7v2`, password: "gatec-harness-pw-A" },
  B: { uid: "gatecUidBm4r8z1w", email: "gatec-b-m4r8@gatec-markers.example.test", displayName: `${TAG}-B-DISPLAYNAME-m4r8`, password: "gatec-harness-pw-B" },
} as const;
type Who = keyof typeof ACCOUNTS;
const MK = (who: Who, what: string) => `${TAG}-${who}-${what}-${who === "A" ? "q7v2" : "m4r8"}`;
const NAMES = {
  personalProject: (w: Who) => MK(w, "PERSONALPROJECT"),
  teamWorkspace: (w: Who) => MK(w, "TEAMWORKSPACE"),
  teamProject: (w: Who) => MK(w, "TEAMPROJECT"),
  personalRun: (w: Who) => MK(w, "PERSONALRUNQUESTION"),
  teamRun: (w: Who) => MK(w, "TEAMRUNQUESTION"),
  teamProjectRun: (w: Who) => MK(w, "TEAMPROJECTRUNQUESTION"),
  teamClaim: (w: Who) => MK(w, "TEAMCLAIMTEXT"),
  teamProjectClaim: (w: Who) => MK(w, "TEAMPROJECTCLAIMTEXT"),
  teamVideo: (w: Who) => MK(w, "TEAMVIDEOFILENAME"),
  teamProjectVideo: (w: Who) => MK(w, "TEAMPROJECTVIDEOFILENAME"),
};
/** Fixed document ids for the directly-seeded artifacts (ids are URL parts, never markers). */
const IDS = {
  personalRun: (w: Who) => `gatecPRun${w}01`,
  teamRun: (w: Who) => `gatecTRun${w}01`,
  teamProjectRun: (w: Who) => `gatecTPRun${w}01`,
  teamClaim: (w: Who) => `gatecTClaim${w}01`,
  teamProjectClaim: (w: Who) => `gatecTPClaim${w}01`,
  teamVideo: (w: Who) => `gatecTVideo${w}01`,
  teamProjectVideo: (w: Who) => `gatecTPVideo${w}01`,
};
/** Every protected string of an account: the uid, the email (and its local part), and every seeded name. */
function markersOf(w: Who): string[] {
  const a = ACCOUNTS[w];
  return [a.uid, a.email, a.email.split("@")[0], a.displayName, ...Object.values(NAMES).map((f) => f(w))];
}
const ALL_MARKERS = [...markersOf("A"), ...markersOf("B"), `${TAG}-`, "gatec-markers.example.test"];
function leaksIn(text: string, exempt: readonly string[] = []): string[] {
  return ALL_MARKERS.filter((m) => !exempt.includes(m) && text.includes(m));
}

// ---------------------------------------------------------------- process management
const procs: { name: string; p: ChildProcess }[] = [];
let workDir = "";
let guardLog = "";
const outputs: Record<string, string> = {};
function launch(name: string, cmd: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }): ChildProcess {
  outputs[name] = "";
  const p = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  p.stdout?.on("data", (b) => (outputs[name] += String(b)));
  p.stderr?.on("data", (b) => (outputs[name] += String(b)));
  procs.push({ name, p });
  return p;
}
async function portAnswers(url: string): Promise<boolean> {
  try {
    await fetch(url, { signal: AbortSignal.timeout(1500) });
    return true;
  } catch {
    return false;
  }
}
async function waitFor(name: string, url: string, ok: (r: Response) => boolean, ms = 120_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(3000) });
      if (ok(r)) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`${name} did not come up at ${url}:\n${(outputs[name] ?? "").slice(-3000)}`);
}
function guardAttempts(): string[] {
  return guardLog && existsSync(guardLog) ? readFileSync(guardLog, "utf8").split("\n").filter(Boolean) : [];
}
function findFirestoreJar(): string {
  if (process.env.CP_GATEC_FIRESTORE_JAR) return process.env.CP_GATEC_FIRESTORE_JAR;
  const dir = join(homedir(), ".cache/firebase/emulators");
  const jar = existsSync(dir) ? readdirSync(dir).filter((f) => /^cloud-firestore-emulator-v[\d.]+\.jar$/.test(f)).sort().pop() : undefined;
  if (!jar) throw new Error(`no Firestore emulator jar in ${dir} (set CP_GATEC_FIRESTORE_JAR)`);
  return join(dir, jar);
}

// ---------------------------------------------------------------- recording proxy (proves what reached the server)
type Seen = { cookie: string | undefined; authorization: string | undefined };
const seen = new Map<string, Seen>();
let proxy: http.Server | null = null;
function startProxy(): Promise<void> {
  proxy = http.createServer((req, res) => {
    const id = String(req.headers["x-gatec-probe"] ?? "");
    if (id) seen.set(id, { cookie: req.headers.cookie, authorization: req.headers.authorization });
    const upstream = http.request(
      { host: "127.0.0.1", port: APP_PORT, method: req.method, path: req.url, headers: { ...req.headers, host: `127.0.0.1:${APP_PORT}` } },
      (up) => {
        res.writeHead(up.statusCode ?? 502, up.headers);
        up.pipe(res);
      },
    );
    upstream.on("error", (e) => {
      res.writeHead(599);
      res.end(`gatec proxy upstream error: ${e.message}`);
    });
    req.pipe(upstream);
  });
  return new Promise((r) => proxy!.listen(PROXY_PORT, "127.0.0.1", () => r()));
}

// ---------------------------------------------------------------- seeded state
type Seed = { personalProject: Record<Who, string>; teamWorkspace: Record<Who, string>; teamProject: Record<Who, string> };
const seed: Seed = { personalProject: { A: "", B: "" }, teamWorkspace: { A: "", B: "" }, teamProject: { A: "", B: "" } };
const idToken: Record<Who, string> = { A: "", B: "" };
const sessionCookie: Record<Who, string> = { A: "", B: "" };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let adminAuth: any = null;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let adminDb: any = null;

async function emulatorSignIn(w: Who): Promise<string> {
  const r = await fetch(`${AUTH}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${API_KEY}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: ACCOUNTS[w].email, password: ACCOUNTS[w].password, returnSecureToken: true }),
  });
  const b = (await r.json()) as { idToken?: string };
  if (r.status !== 200 || !b.idToken) throw new Error(`emulator sign-in ${w} failed: ${r.status}`);
  return b.idToken;
}
async function api(method: string, p: string, opts: { bearer?: string; cookie?: string; body?: unknown } = {}): Promise<{ status: number; text: string; json: unknown }> {
  const headers: Record<string, string> = {};
  if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
  if (opts.cookie) headers.cookie = opts.cookie;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const r = await fetch(`${APP}${p}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body), redirect: "manual" });
  const text = await r.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: r.status, text, json };
}
function idFrom(j: unknown, key: "project" | "workspace"): string {
  const v = (j as Record<string, { id?: unknown }> | null)?.[key]?.id;
  if (typeof v !== "string" || !v) throw new Error(`seed: no ${key}.id in ${JSON.stringify(j).slice(0, 300)}`);
  return v;
}

async function seedAll(): Promise<void> {
  // firebase-admin in THIS process talks only to the emulators (env set before the SDK is loaded).
  process.env.FIREBASE_AUTH_EMULATOR_HOST = `127.0.0.1:${AUTH_PORT}`;
  process.env.FIRESTORE_EMULATOR_HOST = `127.0.0.1:${FS_PORT}`;
  process.env.GCLOUD_PROJECT = PROJECT;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { initializeApp } = require("firebase-admin/app");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { getAuth } = require("firebase-admin/auth");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { getFirestore, Timestamp } = require("firebase-admin/firestore");
  const app = initializeApp({ projectId: PROJECT }, `gatec-seeder-${Date.now()}`);
  adminAuth = getAuth(app);
  adminDb = getFirestore(app);

  for (const w of ["A", "B"] as const) {
    const a = ACCOUNTS[w];
    await adminAuth.createUser({ uid: a.uid, email: a.email, password: a.password, displayName: a.displayName, emailVerified: true });
    idToken[w] = await emulatorSignIn(w);
  }
  // Through the app's own bearer APIs (the documents the real loaders read, in the real schema).
  for (const w of ["A", "B"] as const) {
    const ws = await api("POST", "/api/user/workspace", { bearer: idToken[w] });
    if (ws.status >= 300) throw new Error(`seed personal workspace ${w}: ${ws.status} ${ws.text.slice(0, 300)}`);
    const pp = await api("POST", "/api/user/projects", { bearer: idToken[w], body: { name: NAMES.personalProject(w) } });
    if (pp.status >= 300) throw new Error(`seed personal project ${w}: ${pp.status} ${pp.text.slice(0, 300)}`);
    seed.personalProject[w] = idFrom(pp.json, "project");
    const tw = await api("POST", "/api/workspaces", { bearer: idToken[w], body: { name: NAMES.teamWorkspace(w) } });
    if (tw.status >= 300) throw new Error(`seed team workspace ${w}: ${tw.status} ${tw.text.slice(0, 300)}`);
    seed.teamWorkspace[w] = idFrom(tw.json, "workspace");
    const tp = await api("POST", `/api/workspaces/${seed.teamWorkspace[w]}/projects`, { bearer: idToken[w], body: { name: NAMES.teamProject(w) } });
    if (tp.status >= 300) throw new Error(`seed team project ${w}: ${tp.status} ${tp.text.slice(0, 300)}`);
    seed.teamProject[w] = idFrom(tp.json, "project");
  }
  // Research runs and verifications need live LLM providers to create; they are written directly, in the shape
  // the read endpoints validate (lib/workspaces/team*RowValidation.ts, lib/runs/runReadPayload.ts).
  const now = Timestamp.now();
  for (const w of ["A", "B"] as const) {
    const uid = ACCOUNTS[w].uid;
    const W = seed.teamWorkspace[w];
    const P = seed.teamProject[w];
    const run = (question: string, extra: Record<string, unknown>) => ({ userId: uid, question, createdAt: now, completedAt: now, status: "completed", selectedModels: [], results: [], ...extra });
    await adminDb.collection("runs").doc(IDS.personalRun(w)).set(run(NAMES.personalRun(w), {}));
    await adminDb.collection("runs").doc(IDS.teamRun(w)).set(run(NAMES.teamRun(w), { workspaceId: W, projectId: null }));
    await adminDb.collection("runs").doc(IDS.teamProjectRun(w)).set(run(NAMES.teamProjectRun(w), { workspaceId: W, projectId: P }));
    const claim = (text: string, projectId: string | null) => ({ userId: uid, workspaceId: W, projectId, type: "claim_verification", claim: text, timestamp: now, verdict: "inconclusive", modelResults: [] });
    await adminDb.collection("verifications").doc(IDS.teamClaim(w)).set(claim(NAMES.teamClaim(w), null));
    await adminDb.collection("verifications").doc(IDS.teamProjectClaim(w)).set(claim(NAMES.teamProjectClaim(w), P));
    const video = (fileName: string, projectId: string | null) => ({ userId: uid, workspaceId: W, projectId, type: "video_verification", fileName, timestamp: now, verdict: "inconclusive", modelResults: [] });
    await adminDb.collection("videoVerifications").doc(IDS.teamVideo(w)).set(video(NAMES.teamVideo(w), null));
    await adminDb.collection("videoVerifications").doc(IDS.teamProjectVideo(w)).set(video(NAMES.teamProjectVideo(w), P));
  }
  // Real legacy session cookies, minted by the Auth emulator from each account's ID token, and verified VALID.
  for (const w of ["A", "B"] as const) {
    sessionCookie[w] = await adminAuth.createSessionCookie(idToken[w], { expiresIn: 60 * 60 * 1000 });
    const decoded = await adminAuth.verifySessionCookie(sessionCookie[w], true);
    if (decoded.uid !== ACCOUNTS[w].uid) throw new Error(`session cookie for ${w} did not verify as ${w}`);
  }
}

// ---------------------------------------------------------------- the pages
type PageRow = { label: string; url: () => string; kind: "workspace" | "admin" | "invitation"; exempt?: () => string[] };
const W = (w: Who = "A") => seed.teamWorkspace[w];
const TP = (w: Who = "A") => seed.teamProject[w];
/** The 25 neutral workspace pages (D-4 #1–#25), addressed with A's real ids. */
const WORKSPACE_PAGES: PageRow[] = [
  { label: "/workspace", url: () => "/workspace", kind: "workspace" },
  { label: "/workspace/projects", url: () => "/workspace/projects", kind: "workspace" },
  { label: "/workspace/projects/[projectId]", url: () => `/workspace/projects/${seed.personalProject.A}`, kind: "workspace" },
  { label: "/workspace/research/[runId]", url: () => `/workspace/research/${IDS.personalRun("A")}`, kind: "workspace" },
  { label: "/workspace/reviews", url: () => "/workspace/reviews", kind: "workspace" },
  { label: "/workspace/reviews/[runId]", url: () => `/workspace/reviews/${IDS.teamRun("A")}`, kind: "workspace" },
  { label: "/workspace/team", url: () => "/workspace/team", kind: "workspace" },
  { label: "/workspace/team/[w]", url: () => `/workspace/team/${W()}`, kind: "workspace" },
  { label: "/workspace/team/[w]/audit", url: () => `/workspace/team/${W()}/audit`, kind: "workspace" },
  { label: "/workspace/team/[w]/members", url: () => `/workspace/team/${W()}/members`, kind: "workspace" },
  { label: "/workspace/team/[w]/projects", url: () => `/workspace/team/${W()}/projects`, kind: "workspace" },
  { label: "/workspace/team/[w]/claims", url: () => `/workspace/team/${W()}/claims`, kind: "workspace" },
  { label: "/workspace/team/[w]/claims/new", url: () => `/workspace/team/${W()}/claims/new`, kind: "workspace" },
  { label: "/workspace/team/[w]/claims/[v]", url: () => `/workspace/team/${W()}/claims/${IDS.teamClaim("A")}`, kind: "workspace" },
  { label: "/workspace/team/[w]/videos", url: () => `/workspace/team/${W()}/videos`, kind: "workspace" },
  { label: "/workspace/team/[w]/videos/new", url: () => `/workspace/team/${W()}/videos/new`, kind: "workspace" },
  { label: "/workspace/team/[w]/videos/[v]", url: () => `/workspace/team/${W()}/videos/${IDS.teamVideo("A")}`, kind: "workspace" },
  { label: "/workspace/team/[w]/research/[runId]", url: () => `/workspace/team/${W()}/research/${IDS.teamRun("A")}`, kind: "workspace" },
  { label: "/workspace/team/[w]/projects/[p]", url: () => `/workspace/team/${W()}/projects/${TP()}`, kind: "workspace" },
  { label: "/workspace/team/[w]/projects/[p]/claims/new", url: () => `/workspace/team/${W()}/projects/${TP()}/claims/new`, kind: "workspace" },
  { label: "/workspace/team/[w]/projects/[p]/claims/[v]", url: () => `/workspace/team/${W()}/projects/${TP()}/claims/${IDS.teamProjectClaim("A")}`, kind: "workspace" },
  { label: "/workspace/team/[w]/projects/[p]/research/new", url: () => `/workspace/team/${W()}/projects/${TP()}/research/new`, kind: "workspace" },
  { label: "/workspace/team/[w]/projects/[p]/research/[runId]", url: () => `/workspace/team/${W()}/projects/${TP()}/research/${IDS.teamProjectRun("A")}`, kind: "workspace" },
  { label: "/workspace/team/[w]/projects/[p]/videos/new", url: () => `/workspace/team/${W()}/projects/${TP()}/videos/new`, kind: "workspace" },
  { label: "/workspace/team/[w]/projects/[p]/videos/[v]", url: () => `/workspace/team/${W()}/projects/${TP()}/videos/${IDS.teamProjectVideo("A")}`, kind: "workspace" },
];
/** Same pages addressed with B's ids / with a query that names A's Workspace, plus the other server-rendered
 * account surfaces (the client-gated /admin pages and the invitation page). */
const EXTRA_PAGES: PageRow[] = [
  { label: "/workspace/reviews?workspace=[w]", url: () => `/workspace/reviews?workspace=${W()}`, kind: "workspace" },
  { label: "B: /workspace/projects/[projectId]", url: () => `/workspace/projects/${seed.personalProject.B}`, kind: "workspace" },
  { label: "B: /workspace/team/[w]", url: () => `/workspace/team/${W("B")}`, kind: "workspace" },
  { label: "B: /workspace/team/[w]/projects/[p]/research/[runId]", url: () => `/workspace/team/${W("B")}/projects/${TP("B")}/research/${IDS.teamProjectRun("B")}`, kind: "workspace" },
  { label: "/admin", url: () => "/admin", kind: "admin" },
  { label: "/admin/users", url: () => "/admin/users", kind: "admin" },
  { label: "/admin/users/[uid]", url: () => `/admin/users/${ACCOUNTS.A.uid}`, kind: "admin", exempt: () => [ACCOUNTS.A.uid] },
  { label: "/admin/keys", url: () => "/admin/keys", kind: "admin" },
  { label: "/admin/pseo", url: () => "/admin/pseo", kind: "admin" },
  { label: "/workspace-invitations/accept", url: () => "/workspace-invitations/accept", kind: "invitation" },
];
const PAGES = [...WORKSPACE_PAGES, ...EXTRA_PAGES];

// ---------------------------------------------------------------- arms and modes
function b64url(o: unknown): string {
  return Buffer.from(JSON.stringify(o)).toString("base64url");
}
function forgedUnsignedCookie(w: Who): string {
  const now = Math.floor(Date.now() / 1000);
  const a = ACCOUNTS[w];
  return `${b64url({ alg: "none", typ: "JWT" })}.${b64url({ iss: `https://session.firebase.google.com/${PROJECT}`, aud: PROJECT, sub: a.uid, user_id: a.uid, email: a.email, auth_time: now, iat: now, exp: now + 3600 })}.`;
}
type Arm = { name: string; cookie?: () => string; bearer?: () => string };
const ARMS: Arm[] = [
  { name: "anonymous" },
  { name: "cookieA-valid-no-bearer (also: A signed out, cookie kept)", cookie: () => `__session=${sessionCookie.A}` },
  { name: "cookie-malformed", cookie: () => "__session=not-a-jwt%%%" },
  { name: "cookie-empty", cookie: () => "__session=" },
  { name: "cookie-forged-unsigned-A", cookie: () => `__session=${forgedUnsignedCookie("A")}` },
  { name: "cookie-is-A-idToken", cookie: () => `__session=${idToken.A}` },
  { name: "cookieB-valid (B after A signed out)", cookie: () => `__session=${sessionCookie.B}` },
  { name: "cookieB+staleA", cookie: () => `__session=${sessionCookie.B}; __session=${sessionCookie.A}` },
  { name: "staleA+cookieB", cookie: () => `__session=${sessionCookie.A}; __session=${sessionCookie.B}` },
  { name: "bearerA-on-document-request", bearer: () => idToken.A },
];
const REVOKED_ARM: Arm = { name: "cookieA-after-A-revoked (stale)", cookie: () => `__session=${sessionCookie.A}` };

const ROOT_TREE = encodeURIComponent(JSON.stringify(["", { children: ["__PAGE__", {}] }, null, null, true]));
type Mode = { name: string; headers: Record<string, string>; rsc: boolean };
const MODES: Mode[] = [
  { name: "html-direct", headers: { accept: "text/html,application/xhtml+xml" }, rsc: false },
  { name: "html-reload", headers: { accept: "text/html,application/xhtml+xml", "cache-control": "max-age=0" }, rsc: false },
  { name: "rsc", headers: { RSC: "1" }, rsc: true },
  { name: "rsc-softnav-from-root", headers: { RSC: "1", "Next-Router-State-Tree": ROOT_TREE, "Next-Url": "/" }, rsc: true },
  { name: "rsc-prefetch", headers: { RSC: "1", "Next-Router-Prefetch": "1", "Next-Router-State-Tree": ROOT_TREE, "Next-Url": "/" }, rsc: true },
];

/** Per-request values that legitimately differ between two identical anonymous requests. */
function normalize(t: string): string {
  return t
    .replace(/nonce="[^"]*"/g, 'nonce=""')
    .replace(/"nonce":"[^"]*"/g, '"nonce":""')
    .replace(/<meta name="sentry-trace" content="[^"]*"\/?>/g, "")
    .replace(/<meta name="baggage" content="[^"]*"\/?>/g, "")
    .replace(/sentry-trace[^,\]]*[,\]]/g, "")
    .replace(/baggage[^,\]]*[,\]]/g, "");
}

type Outcome = { status: number; contentType: string; body: string; headerText: string; seen: Seen | undefined; sentCookie?: string; sentBearer?: string };
let probeSeq = 0;
async function probe(urlPath: string, arm: Arm, mode: Mode): Promise<Outcome> {
  const id = `p${++probeSeq}`;
  const headers: Record<string, string> = { ...mode.headers, "x-gatec-probe": id };
  const sentCookie = arm.cookie?.();
  const sentBearer = arm.bearer ? `Bearer ${arm.bearer()}` : undefined;
  if (sentCookie !== undefined) headers.cookie = sentCookie;
  if (sentBearer !== undefined) headers.authorization = sentBearer;
  const r = await fetch(`${PROXY}${urlPath}`, { headers, redirect: "manual" });
  const body = await r.text(); // reads the streamed response to its end
  const headerText = [...r.headers.entries()].map(([k, v]) => `${k}: ${v}`).join("\n");
  return { status: r.status, contentType: r.headers.get("content-type") ?? "", body, headerText, seen: seen.get(id), sentCookie, sentBearer };
}

const baseline = new Map<string, Outcome>();
const matrix: Record<string, Record<string, "PASS" | "FAIL">> = {};
function record(page: string, arm: string, mode: string, verdict: "PASS" | "FAIL", detail: Record<string, unknown>): void {
  (matrix[page] ??= {})[`${arm} | ${mode}`] = verdict;
  if (RESULTS) appendFileSync(RESULTS, JSON.stringify({ page, arm, mode, verdict, ...detail }) + "\n");
}

async function runCell(row: PageRow, arm: Arm): Promise<void> {
  // Every mode is probed and recorded BEFORE any assertion, so a failing cell still records all five modes.
  const probed: { mode: Mode; o: Outcome; leaks: string[]; base: Outcome | undefined }[] = [];
  for (const mode of MODES) {
    const o = await probe(row.url(), arm, mode);
    const key = `${row.label}|${mode.name}`;
    const leaks = leaksIn(o.body + "\n" + o.headerText, row.exempt?.() ?? []);
    if (arm.name === "anonymous") baseline.set(key, o);
    const base = baseline.get(key);
    const sameAsAnon = !!base && base.status === o.status && base.contentType === o.contentType && normalize(base.body) === normalize(o.body);
    record(row.label, arm.name, mode.name, leaks.length === 0 && sameAsAnon ? "PASS" : "FAIL", {
      url: row.url(), status: o.status, contentType: o.contentType, bytes: o.body.length, leaks, sameAsAnon, rawSameAsAnon: !!base && base.body === o.body,
      cookieReachedServer: o.seen?.cookie !== undefined, bearerReachedServer: o.seen?.authorization !== undefined,
    });
    probed.push({ mode, o, leaks, base });
  }
  const cell = `${row.label} | ${arm.name}`;
  // 1. non-vacuity: the server received exactly the credentials of this arm (and nothing for anonymous), every mode.
  expect({ cell, received: probed.map(({ mode, o }) => [mode.name, o.seen?.cookie, o.seen?.authorization]) }).toEqual({
    cell, received: probed.map(({ mode, o }) => [mode.name, o.sentCookie, o.sentBearer]),
  });
  // 2. no protected marker of either account, anywhere in any mode's response (body and headers).
  expect({ cell, markersFound: probed.map(({ mode, leaks }) => [mode.name, leaks]) }).toEqual({ cell, markersFound: probed.map(({ mode }) => [mode.name, []]) });
  for (const { mode, o, base } of probed) {
    // 3. identity-independent: the anonymous response, byte for byte after per-request normalization.
    if (arm.name !== "anonymous") {
      expect({ cell: `${row.label} | ${arm.name} | ${mode.name}`, status: o.status, contentType: o.contentType }).toEqual({
        cell: `${row.label} | ${arm.name} | ${mode.name}`, status: base!.status, contentType: base!.contentType,
      });
      expect({ cell: `${cell} | ${mode.name}`, bodyEqualsAnonymous: normalize(o.body) === normalize(base!.body) }).toEqual({ cell: `${cell} | ${mode.name}`, bodyEqualsAnonymous: true });
    }
    // 4. the response is what this mode asked for: a complete HTML document with the layouts' metadata, or Flight.
    expect(o.status).toBe(200);
    if (mode.rsc) {
      expect(o.contentType).toContain("text/x-component");
    } else {
      expect(o.contentType).toContain("text/html");
      expect(o.body.trimEnd().endsWith("</html>")).toBe(true);
      if (row.kind !== "admin") expect(o.body).toMatch(/<meta name="robots" content="noindex, nofollow"\/?>/);
    }
  }
}

// ---------------------------------------------------------------- lifecycle
beforeAll(async () => {
  if (!APP_DIR) return;
  expect(readdirSync(APP_DIR).filter((f) => f.startsWith(".env") && !f.endsWith(".example"))).toEqual([]);
  for (const u of [APP, PROXY, AUTH, `http://127.0.0.1:${FS_PORT}`]) {
    if (await portAnswers(u)) throw new Error(`${u} is already answering: stop it first (the harness must own every process it tests)`);
  }
  workDir = mkdtempSync(join(tmpdir(), "cp-gatec-"));
  guardLog = join(workDir, "egress.log");
  writeFileSync(guardLog, "");
  if (RESULTS) writeFileSync(RESULTS, "");
  const guarded = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", NODE_OPTIONS: `--require ${GUARD}`, CP_EGRESS_GUARD_LOG: guardLog };

  // Firestore emulator (cached jar, runs on Java 17) and Auth emulator (firebase-tools; Node). Project demo-gatec.
  launch("firestore", "java", ["-jar", findFirestoreJar(), "--host=127.0.0.1", `--port=${FS_PORT}`], { cwd: workDir, env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" } });
  writeFileSync(join(workDir, "firebase.json"), JSON.stringify({ emulators: { auth: { host: "127.0.0.1", port: AUTH_PORT }, ui: { enabled: false }, logging: { level: "WARN" } } }));
  const firebaseBin = process.env.CP_GATEC_FIREBASE_BIN ?? "firebase";
  // firebase-tools runs with an EMPTY home and configstore: none of the developer's login state or
  // application-default credentials, usage analytics off, and the once-a-day MOTD marked as already fetched.
  // (Each of these was an egress attempt the guard recorded and refused in an earlier harness revision.)
  const fbHome = join(workDir, "firebase-home");
  mkdirSync(join(fbHome, ".config/configstore"), { recursive: true });
  writeFileSync(join(fbHome, ".config/configstore/firebase-tools.json"), JSON.stringify({ usage: false, motd: { fetched: Date.now() } }));
  launch("auth", firebaseBin, ["emulators:start", "--only", "auth", "--project", PROJECT], {
    cwd: workDir,
    env: { ...guarded, HOME: fbHome, XDG_CONFIG_HOME: join(fbHome, ".config"), METADATA_SERVER_DETECTION: "none", NO_UPDATE_NOTIFIER: "1", CI: "1" },
  });
  await waitFor("firestore", `http://127.0.0.1:${FS_PORT}/`, (r) => r.status === 200);
  await waitFor("auth", `${AUTH}/`, (r) => r.status === 200);

  // The server under test: a throwaway in-memory RSA key, the demo project (passes lib/firebase/projectIsolation
  // unchanged: not Production, credential project = project), emulators only, no telemetry/billing/AI keys.
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  launch("next", process.execPath, [join(APP_DIR, "node_modules/next/dist/bin/next"), "start", "-p", String(APP_PORT), "-H", "127.0.0.1"], {
    cwd: APP_DIR,
    env: {
      ...guarded,
      NODE_ENV: "production",
      NEXT_TELEMETRY_DISABLED: "1",
      FIREBASE_PROJECT_ID: PROJECT,
      GCLOUD_PROJECT: PROJECT,
      FIREBASE_CLIENT_EMAIL: `gatec-harness@${PROJECT}.iam.gserviceaccount.com`,
      FIREBASE_PRIVATE_KEY: privateKey,
      FIREBASE_AUTH_EMULATOR_HOST: `127.0.0.1:${AUTH_PORT}`,
      FIRESTORE_EMULATOR_HOST: `127.0.0.1:${FS_PORT}`,
      WORKSPACES_ENABLED: "true",
      PERSONAL_WORKSPACE_PROVISIONING_ENABLED: "true",
      PERSONAL_WORKSPACE_UI_ENABLED: "true",
      PERSONAL_RUN_WORKSPACE_WRITES_ENABLED: "true",
      PROJECTS_ENABLED: "true",
      PROJECTS_UI_ENABLED: "true",
      TEAM_WORKSPACES_ENABLED: "true",
      APPROVAL_WORKFLOW_ENABLED: "true",
      PROJECT_ASSIGNMENT_ENABLED: "true",
      CP_ANALYTICS_PROXY_DISABLED: "1",
    },
  });
  await waitFor("next", `${APP}/pricing`, (r) => r.status < 500);
  const buildId = readFileSync(join(APP_DIR, ".next/BUILD_ID"), "utf8").trim();
  const manifest = await fetch(`${APP}/_next/static/${buildId}/_buildManifest.js`);
  if (manifest.status !== 200) throw new Error(`the server on ${APP} is not serving build ${buildId} of ${APP_DIR}`);
  await startProxy();
  await seedAll();
});

afterAll(async () => {
  if (proxy) await new Promise((r) => proxy!.close(() => r(null)));
  for (const { p } of procs.reverse()) {
    try {
      if (p.pid) process.kill(-p.pid, "SIGTERM");
    } catch {
      /* already gone */
    }
  }
  if (RESULTS && APP_DIR) {
    const source = existsSync(join(APP_DIR, ".gatec-source-sha")) ? readFileSync(join(APP_DIR, ".gatec-source-sha"), "utf8").trim() : "unknown";
    const mutant = existsSync(join(APP_DIR, ".gatec-mutant-patch-sha256")) ? readFileSync(join(APP_DIR, ".gatec-mutant-patch-sha256"), "utf8").trim() : null;
    appendFileSync(RESULTS, JSON.stringify({ summary: true, source, mutant, buildId: readFileSync(join(APP_DIR, ".next/BUILD_ID"), "utf8").trim(), egressAttempts: guardAttempts(), matrix }) + "\n");
  }
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- tests
d("Gate C — seeded markers exist and bearer authorization is preserved (positive controls)", () => {
  test("the store holds every account-specific marker the loaders would read", async () => {
    for (const w of ["A", "B"] as const) {
      const u = await adminAuth.getUser(ACCOUNTS[w].uid);
      expect([u.email, u.displayName]).toEqual([ACCOUNTS[w].email, ACCOUNTS[w].displayName]);
      expect((await adminDb.collection("workspaces").doc(seed.teamWorkspace[w]).get()).data()?.name).toBe(NAMES.teamWorkspace(w));
      expect((await adminDb.collection("projects").doc(seed.teamProject[w]).get()).data()?.name).toBe(NAMES.teamProject(w));
      expect((await adminDb.collection("projects").doc(seed.personalProject[w]).get()).data()?.name).toBe(NAMES.personalProject(w));
      expect((await adminDb.collection("runs").doc(IDS.teamProjectRun(w)).get()).data()?.question).toBe(NAMES.teamProjectRun(w));
    }
  });

  /** [endpoint the page shell calls, the A marker it must return to A's bearer] */
  const controls = (): [string, string][] => [
    [`/api/workspaces/${W()}`, NAMES.teamWorkspace("A")],
    [`/api/workspaces/${W()}/projects/${TP()}`, NAMES.teamProject("A")],
    [`/api/workspaces/${W()}/projects`, NAMES.teamProject("A")],
    [`/api/workspaces`, NAMES.teamWorkspace("A")],
    [`/api/user/projects/${seed.personalProject.A}`, NAMES.personalProject("A")],
    [`/api/user/projects`, NAMES.personalProject("A")],
    [`/api/user/workspace-reviews-target?workspace=${W()}`, NAMES.teamWorkspace("A")],
    [`/api/workspaces/${W()}/runs/${IDS.teamRun("A")}`, NAMES.teamRun("A")],
    [`/api/workspaces/${W()}/runs/${IDS.teamProjectRun("A")}?projectId=${TP()}`, NAMES.teamProjectRun("A")],
    [`/api/user/runs/${IDS.personalRun("A")}`, NAMES.personalRun("A")],
    [`/api/workspaces/${W()}/verifications/${IDS.teamClaim("A")}`, NAMES.teamClaim("A")],
    [`/api/workspaces/${W()}/verifications/${IDS.teamProjectClaim("A")}?projectId=${TP()}`, NAMES.teamProjectClaim("A")],
    [`/api/workspaces/${W()}/video-verifications/${IDS.teamVideo("A")}`, NAMES.teamVideo("A")],
    [`/api/workspaces/${W()}/video-verifications/${IDS.teamProjectVideo("A")}?projectId=${TP()}`, NAMES.teamProjectVideo("A")],
  ];

  test("A's bearer gets A's markers from the endpoints the shells call", async () => {
    const got: string[] = [];
    for (const [url, marker] of controls()) {
      const r = await api("GET", url, { bearer: idToken.A });
      got.push(`${url} -> ${r.status} ${r.text.includes(marker) ? "HAS-MARKER" : "NO-MARKER"}`);
      if (RESULTS) appendFileSync(RESULTS, JSON.stringify({ control: "bearerA", url, status: r.status, hasMarker: r.text.includes(marker) }) + "\n");
    }
    expect(got).toEqual(controls().map(([url]) => `${url} -> 200 HAS-MARKER`));
  });

  test("the page gates open for A's bearer (the Personal shells' gate endpoint)", async () => {
    for (const gate of ["personal_workspace", "projects", "signed_in", "team_workspaces"]) {
      const r = await api("GET", `/api/user/workspace-ui-gate?gate=${gate}`, { bearer: idToken.A });
      expect({ gate, status: r.status, ok: (r.json as { ok?: unknown } | null)?.ok }).toEqual({ gate, status: 200, ok: true });
    }
  });

  test("B's bearer is refused for A's resources and never receives A's markers", async () => {
    const out: string[] = [];
    for (const [url] of controls()) {
      if (url === "/api/workspaces" || url === "/api/user/projects") continue; // lists: B gets B's own, checked below
      const r = await api("GET", url, { bearer: idToken.B });
      const leaks = markersOf("A").filter((m) => r.text.includes(m));
      out.push(`${url} -> ${r.status >= 400 && r.status < 500 ? "refused" : `NOT-REFUSED ${r.status}`} leaks=${leaks.join(",")}`);
      if (RESULTS) appendFileSync(RESULTS, JSON.stringify({ control: "bearerB-on-A", url, status: r.status, leaks }) + "\n");
    }
    expect(out.every((l) => / -> refused leaks=$/.test(l))).toBe(true);
    for (const url of ["/api/workspaces", "/api/user/projects"]) {
      const r = await api("GET", url, { bearer: idToken.B });
      expect({ url, status: r.status, leaks: markersOf("A").filter((m) => r.text.includes(m)) }).toEqual({ url, status: 200, leaks: [] });
    }
  });

  test("A's valid cookie alone is refused by the same endpoints (401) and returns no marker", async () => {
    for (const [url] of controls()) {
      const r = await api("GET", url, { cookie: `__session=${sessionCookie.A}` });
      expect({ url, status: r.status, leaks: leaksIn(r.text) }).toEqual({ url, status: 401, leaks: [] });
    }
  });
});

d("Gate C — every page × credential arm × request mode, at the real server-rendering boundary", () => {
  describe.each(PAGES.map((p) => [p.label, p] as const))("%s", (_label, row) => {
    test.each(ARMS.map((a) => [a.name, a] as const))("%s", async (_name, arm) => {
      await runCell(row, arm);
    });
  });
});

d("Gate C — A's stale cookie after A's sessions are revoked", () => {
  test("the cookie is really revoked now (non-vacuity)", async () => {
    await new Promise((r) => setTimeout(r, 1200)); // revocation is second-granular: cross a second boundary first
    await adminAuth.revokeRefreshTokens(ACCOUNTS.A.uid);
    await expect(adminAuth.verifySessionCookie(sessionCookie.A, true)).rejects.toMatchObject({ code: "auth/session-cookie-revoked" });
  });
  test.each(PAGES.map((p) => [p.label, p] as const))("%s", async (_label, row) => {
    await runCell(row, REVOKED_ARM);
  });
});

d("Gate C — containment", () => {
  test("no spawned process attempted a non-loopback connection", () => {
    expect(guardAttempts()).toEqual([]);
  });
});
