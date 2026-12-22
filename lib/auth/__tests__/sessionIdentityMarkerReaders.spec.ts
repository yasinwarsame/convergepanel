/**
 * P-1 — every module that reads the `__session` cookie to decide who the caller
 * is must also consult the identity marker. A new reader that forgets it would
 * accept a superseded account's cookie again.
 *
 * Two closed lists, compared by exact text, so any new way in fails until
 * someone has looked at it: files whose code names the cookie at all, and every
 * line that verifies a session cookie. A cookie name put together at run time
 * escapes the first list, but verifying the value is then noticed by the second.
 *
 * This finds oversights, not evasion: code that also builds the method name at
 * run time, or decodes the cookie without verifying it, is not noticed.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { isSessionSuperseded, sessionIdentityMarkerFor, SIGNED_OUT_MARKER } from "@/lib/auth/sessionIdentityMarker";

const ROOT = path.resolve(__dirname, "../../..");
const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "*.ts", "*.tsx", "*.js", "*.jsx", "*.mjs", "*.cjs", "*.mts", "*.cts"], { cwd: ROOT, encoding: "utf8" })
  .split("\n")
  .filter((f) => f && !/(^|\/)__tests__\//.test(f)); // by folder only: a production helper could be called x.test.ts

/** Source text of every string, template, identifier and regex token: comments never count, quoting never matters. */
function scan(text: string, fileName: string) {
  const src = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  let namesCookie = false;
  const verifies: string[] = [];
  const visit = (n: ts.Node) => {
    if ((ts.isStringLiteralLike(n) || ts.isTemplateHead(n) || ts.isTemplateMiddleOrTemplateTail(n) || ts.isRegularExpressionLiteral(n)) && /__session(?![\w-])/.test(n.text)) namesCookie = true;
    // Any mention outside an import or a declaration's own name: a call, an alias, a reference passed on.
    if (ts.isIdentifier(n) && /^verifySessionCookie(Value)?$/.test(n.text)) {
      const p = n.parent;
      const declares = (ts.isFunctionDeclaration(p) || ts.isMethodSignature(p)) && p.name === n;
      const plainImport = ts.isImportSpecifier(p) && !p.propertyName;
      if (!declares && !plainImport) {
        const whole = ts.isPropertyAccessExpression(p) ? p.parent : p;
        verifies.push(whole.getText(src).replace(/\s+/g, " "));
      }
    }
    if (ts.isElementAccessExpression(n) && /verifySessionCookie/.test(n.argumentExpression.getText(src))) verifies.push(n.getText(src));
    ts.forEachChild(n, visit);
  };
  visit(src);
  return { namesCookie, verifies };
}

const results = files
  .map((f) => ({ f, text: readFileSync(path.join(ROOT, f), "utf8") }))
  .filter(({ text }) => /session/i.test(text) && /__session|verifySessionCookie/.test(text))
  .map(({ f, text }) => ({ f, ...scan(text, f) }));

const NAMES_COOKIE = [
  "app/api/auth/session/route.ts", // writes and clears it; reads it through verifySessionCookie
  "lib/admin/privilegedAccess.ts",
  "lib/auth/resolveManagementIdentity.ts",
  "lib/auth/resolveServerComponentIdentity.ts",
  "lib/firebase/auth-helpers.ts",
  "middleware.ts", // presence only
];
const VERIFIES = {
  "app/api/auth/session/route.ts": ["verifySessionCookie(request)"],
  "lib/admin/privilegedAccess.ts": ["auth.verifySessionCookie(credential, false)"],
  "lib/auth/resolveManagementIdentity.ts": ["port.verifySessionCookie(value, true)"],
  "lib/auth/resolveRequestIdentity.ts": ["verifySessionCookie(request, bearerPresent)"],
  "lib/auth/resolveServerComponentIdentity.ts": ["verifySessionCookieValue(sessionCookie, identityMarker)"],
  "lib/firebase/auth-helpers.ts": [
    "adminAuth.verifySessionCookie(sessionCookie, true)",
    "verifySessionCookieValue(sessionCookie, request.cookies.get(SESSION_IDENTITY_COOKIE)?.value, idTokenAlsoRequired)",
    "adminAuth.verifySessionCookie(raw, true)",
  ],
};

it("the files that name __session, and the calls that verify one, are the reviewed ones", () => {
  expect(files.length).toBeGreaterThan(500);
  expect(results.filter((r) => r.namesCookie).map((r) => r.f).sort()).toEqual(NAMES_COOKIE);
  expect(Object.fromEntries(results.filter((r) => r.verifies.length).map((r) => [r.f, r.verifies]))).toEqual(VERIFIES);
});

it("every read of the cookie in those files is followed by a marker check", () => {
  const code = (f: string) => readFileSync(path.join(ROOT, f), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const count = (f: string, re: RegExp) => (code(f).match(re) ?? []).length;
  // verifyAdminToken: accepts ID tokens only (verifyIdToken), which a session cookie never is.
  const EXEMPT: Record<string, number> = { "lib/firebase/auth-helpers.ts": 1 };
  for (const f of NAMES_COOKIE.filter((n) => n.startsWith("lib/"))) {
    const reads = count(f, /get\(\s*(?:["'`]__session["'`]|SESSION_COOKIE)\s*\)/g);
    expect(reads).toBeGreaterThan(0);
    expect([f, count(f, /get\(SESSION_IDENTITY_COOKIE\)/g)]).toEqual([f, reads - (EXEMPT[f] ?? 0)]);
  }
});

it.each([
  ["double quotes", `cookies.get("__session")`],
  ["single quotes", `cookies.get('__session')`],
  ["a template", "cookies.get(`__session`)"],
  ["a line break", `cookies.get(\n  "__session"\n)`],
  ["a constant", `const NAME = "__session"; cookies.get(NAME)`],
  ["destructured get", `const { get } = cookies(); get("__session")`],
  ["getAll", `cookies.getAll().find((c) => c.name === "__session")`],
  ["the raw header", `/(?:^|; )__session=([^;]*)/.exec(req.headers.get("cookie"))`],
  ["the raw header, by prefix", `header.split("; ").find((c) => c.startsWith("__session="))`],
])("negative control: a new reader using %s is noticed", (_name, source) => {
  expect(scan(source, "new.ts").namesCookie).toBe(true);
});
it.each([
  [`adminAuth.verifySessionCookie(value)`],
  [`adminAuth["verifySessionCookie"](value)`],
  [`verifySessionCookieValue(value, undefined)`],
  [`const v = verifySessionCookieValue; v(x, undefined)`],
  [`import { verifySessionCookieValue as v } from "@/lib/firebase/auth-helpers"`],
  [`const { verifySessionCookie: v } = adminAuth`],
])("negative control: %s is noticed", (source) => {
  expect(scan(source, "new.ts").verifies).toHaveLength(1);
});
it("control: a comment is not a reader", () => {
  expect(scan(`// cookies.get("__session") and verifySessionCookie()\n/** __session */ export {};`, "new.ts")).toEqual({ namesCookie: false, verifies: [] });
});

it("refuses another account, any account after sign-out, and an absent marker unless an ID token must also verify", () => {
  expect(isSessionSuperseded(sessionIdentityMarkerFor("a"), "a")).toBe(false);
  expect(isSessionSuperseded(undefined, "a")).toBe(true);
  expect(isSessionSuperseded(undefined, "a", true)).toBe(false);
  for (const tokenToo of [false, true]) {
    expect(isSessionSuperseded(sessionIdentityMarkerFor("b"), "a", tokenToo)).toBe(true);
    expect(isSessionSuperseded(SIGNED_OUT_MARKER, "a", tokenToo)).toBe(true);
    expect(isSessionSuperseded("", "a", tokenToo)).toBe(true);
  }
});
