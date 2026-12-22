/**
 * P-1 — every module that reads the `__session` cookie to decide who the caller
 * is must also consult the identity marker. A new reader that forgets it would
 * accept a superseded account's cookie again.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { isSessionSuperseded, sessionIdentityMarkerFor, SIGNED_OUT_MARKER } from "@/lib/auth/sessionIdentityMarker";

const ROOT = path.resolve(__dirname, "../../..");

const code = (f: string) => readFileSync(path.join(ROOT, f), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

/** Reads the cookie but grants nothing on it. */
const NO_AUTHORITY = ["middleware.ts"]; // presence check only

it("every reader of __session consults the marker", () => {
  const files = execFileSync("git", ["ls-files", "app", "lib", "middleware.ts"], { cwd: ROOT, encoding: "utf8" })
    .split("\n")
    .filter((f) => /\.tsx?$/.test(f) && !f.includes("__tests__"));
  const readers = files.filter((f) => /get\((?:"__session"|SESSION_COOKIE)\)/.test(code(f)));
  expect(readers.sort()).toEqual([
    "lib/admin/privilegedAccess.ts",
    "lib/auth/resolveManagementIdentity.ts",
    "lib/auth/resolveServerComponentIdentity.ts",
    "lib/firebase/auth-helpers.ts",
    ...NO_AUTHORITY,
  ]);
  // Counted per read, not per file: a second reader in a file that already has one must not hide behind it.
  const count = (f: string, re: RegExp) => (code(f).match(re) ?? []).length;
  const EXEMPT: Record<string, number> = {
    // verifyAdminToken: accepts ID tokens only (verifyIdToken), which a session cookie never is.
    "lib/firebase/auth-helpers.ts": 1,
  };
  for (const f of readers.filter((r) => !NO_AUTHORITY.includes(r))) {
    const sessionReads = count(f, /get\((?:"__session"|SESSION_COOKIE)\)/g);
    expect([f, count(f, /get\(SESSION_IDENTITY_COOKIE\)/g)]).toEqual([f, sessionReads - (EXEMPT[f] ?? 0)]);
  }
});

it("refuses another account and any account after sign-out; an absent marker decides nothing", () => {
  expect(isSessionSuperseded(sessionIdentityMarkerFor("a"), "a")).toBe(false);
  expect(isSessionSuperseded(sessionIdentityMarkerFor("b"), "a")).toBe(true);
  expect(isSessionSuperseded(SIGNED_OUT_MARKER, "a")).toBe(true);
  expect(isSessionSuperseded("", "a")).toBe(true);
  expect(isSessionSuperseded(undefined, "a")).toBe(false);
});
