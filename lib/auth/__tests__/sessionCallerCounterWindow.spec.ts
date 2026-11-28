/**
 * D-Z7 Gate A — guards on the REAL counter configuration and its surroundings (no config mock here).
 *
 *  - the configured window is well-formed and at most 7 days;
 *  - when activated, the removal deadline is at most 14 days after the window ends;
 *  - SCHEDULED REMOVAL: this test FAILS once the current date passes the removal deadline while the counter code
 *    still exists. The fix is the removal commit (delete the module, its config, these specs, and the route wrap),
 *    never moving the deadline without a new owner decision.
 *  - access: firestore.rules has no rule that matches the counter collection, and keeps the catch-all deny;
 *  - containment: only the counter module references the collection; the route wraps exactly its three handlers.
 */

import { readFileSync, readdirSync, statSync } from "fs";
import { join } from "path";
import {
  SESSION_CALLER_COUNTER_ANALYSIS_MS,
  SESSION_CALLER_COUNTER_COLLECTION,
  SESSION_CALLER_COUNTER_MAX_WINDOW_MS,
  SESSION_CALLER_COUNTER_REMOVAL_GRACE_MS,
  SESSION_CALLER_COUNTER_REMOVE_BY_UTC,
  SESSION_CALLER_COUNTER_WINDOW,
  SESSION_CALLER_COUNTER_WRITE_TIMEOUT_MS,
} from "@/lib/auth/sessionCallerCounterConfig";

const ROOT = join(__dirname, "..", "..", "..");
const ISO_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const DAY = 24 * 60 * 60 * 1000;

const start = Date.parse(SESSION_CALLER_COUNTER_WINDOW.startUtc);
const end = Date.parse(SESSION_CALLER_COUNTER_WINDOW.endUtc);
const removeBy = Date.parse(SESSION_CALLER_COUNTER_REMOVE_BY_UTC);
const isInertDefault = start === 0 && end === 0;

describe("counter window configuration", () => {
  it("dates are exact UTC ISO strings", () => {
    expect(SESSION_CALLER_COUNTER_WINDOW.startUtc).toMatch(ISO_Z);
    expect(SESSION_CALLER_COUNTER_WINDOW.endUtc).toMatch(ISO_Z);
    expect(SESSION_CALLER_COUNTER_REMOVE_BY_UTC).toMatch(ISO_Z);
  });

  it("the maximum window constant is exactly 7 days and the write timeout is at most 250 ms", () => {
    expect(SESSION_CALLER_COUNTER_MAX_WINDOW_MS).toBe(7 * DAY);
    expect(SESSION_CALLER_COUNTER_REMOVAL_GRACE_MS).toBe(14 * DAY);
    // Retention: window (<= 7 d) + analysis (7 d) <= 14 d, and data expiry never outlasts the removal grace.
    expect(SESSION_CALLER_COUNTER_ANALYSIS_MS).toBe(7 * DAY);
    expect(SESSION_CALLER_COUNTER_MAX_WINDOW_MS + SESSION_CALLER_COUNTER_ANALYSIS_MS).toBeLessThanOrEqual(14 * DAY);
    expect(SESSION_CALLER_COUNTER_ANALYSIS_MS).toBeLessThanOrEqual(SESSION_CALLER_COUNTER_REMOVAL_GRACE_MS);
    expect(SESSION_CALLER_COUNTER_WRITE_TIMEOUT_MS).toBeGreaterThan(0);
    expect(SESSION_CALLER_COUNTER_WRITE_TIMEOUT_MS).toBeLessThanOrEqual(250);
  });

  it("the window is either the inert epoch default or a non-empty window of at most 7 days", () => {
    if (isInertDefault) return;
    expect(end).toBeGreaterThan(start);
    expect(end - start).toBeLessThanOrEqual(7 * DAY);
  });

  it("an activated window has a removal deadline no later than end + 14 days", () => {
    if (isInertDefault) return;
    expect(removeBy).toBeGreaterThanOrEqual(end);
    expect(removeBy).toBeLessThanOrEqual(end + 14 * DAY);
  });

  it("SCHEDULED REMOVAL: the counter code must not outlive its removal deadline", () => {
    // Real clock on purpose. If this fails, land the removal commit (see the Gate A design record).
    expect(Date.now()).toBeLessThan(removeBy);
  });
});

describe("counter access and containment", () => {
  const rules = readFileSync(join(ROOT, "firestore.rules"), "utf8");

  it("firestore.rules never names the counter collection and keeps the catch-all deny", () => {
    expect(rules).not.toContain(SESSION_CALLER_COUNTER_COLLECTION);
    expect(rules).toMatch(/match \/\{document=\*\*\} \{\s*allow read, write: if false;\s*\}/);
    // No other recursive wildcard at the top level could match it.
    expect(rules.match(/match \/\{[a-zA-Z]+=\*\*\}/g)).toEqual(["match /{document=**}"]);
  });

  function files(dir: string): string[] {
    const out: string[] = [];
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name === "__tests__" || name.startsWith(".")) continue;
      const p = join(dir, name);
      if (statSync(p).isDirectory()) out.push(...files(p));
      else if (/\.(ts|tsx|js|mjs)$/.test(name)) out.push(p);
    }
    return out;
  }

  it("only the counter module and its config name the collection; only the session route imports the counter", () => {
    const shipped = ["app", "components", "lib", "hooks", "scripts"].flatMap((d) => files(join(ROOT, d)));
    const naming = shipped.filter((f) => readFileSync(f, "utf8").includes(SESSION_CALLER_COUNTER_COLLECTION)).map((f) => f.slice(ROOT.length + 1)).sort();
    expect(naming).toEqual(["lib/auth/sessionCallerCounter.ts", "lib/auth/sessionCallerCounterConfig.ts"]);
    const importers = shipped.filter((f) => /from ["'](?:@\/lib\/auth|\.)\/sessionCallerCounter["']/.test(readFileSync(f, "utf8"))).map((f) => f.slice(ROOT.length + 1)).sort();
    expect(importers).toEqual(["app/api/auth/session/route.ts"]);
  });

  it("the session route wraps exactly POST, DELETE and GET, each with its own literal method", () => {
    const src = readFileSync(join(ROOT, "app/api/auth/session/route.ts"), "utf8");
    const wraps = src.match(/^export const (\w+) = withSessionCallerCounter\("(\w+)", (\w+)\);$/gm) ?? [];
    expect(wraps).toEqual([
      'export const POST = withSessionCallerCounter("POST", handlePost);',
      'export const DELETE = withSessionCallerCounter("DELETE", handleDelete);',
      'export const GET = withSessionCallerCounter("GET", handleGet);',
    ]);
    expect(src).not.toMatch(/export async function (GET|POST|DELETE)\b/);
  });

  it("the counter module reads no request property other than the Authorization header and the __session cookie", () => {
    const src = readFileSync(join(ROOT, "lib/auth/sessionCallerCounter.ts"), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    const requestReads = src.match(/request\.[\w.?]+(\([^)]*\))?/g) ?? [];
    expect([...new Set(requestReads)].sort()).toEqual(['request.cookies?.get(SESSION_COOKIE_NAME)', 'request.headers.get("authorization")', "request.method"].sort());
    expect(src).not.toMatch(/posthog|sentry|captureException|fetch\(/i);
    // request.method is only ever compared with the literal "HEAD".
    expect(src.match(/request\.method/g)).toHaveLength(1);
    expect(src).toContain("recordedMethod(method, request.method)");
    expect(src).toMatch(/requestMethod === "HEAD" \? "HEAD" : method/);
  });
});
