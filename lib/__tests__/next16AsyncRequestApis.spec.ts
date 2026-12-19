/**
 * Next.js 16 migration (NX16): async request APIs.
 *
 * From Next.js 15, `params` and `searchParams` passed to pages, layouts and route handlers are Promises, and
 * `cookies()` / `headers()` / `draftMode()` return Promises. Next 16 removed the synchronous compatibility shim:
 * reading `params.workspaceId` synchronously yields `undefined`, which on a Team page gate means every Team page
 * 404s (availability), and on an unaudited path could mean a lookup by `undefined`.
 *
 * `tsc` + `next typegen` catch route handlers (RouteHandlerConfig) but NOT pages and layouts, so this spec is the
 * structural guard for every framework entry file. The scanner is proven non-vacuous on synthetic sources below.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const REPO = process.cwd();
const ENTRY = /\/(page|layout|default|template|not-found|route)\.(ts|tsx)$/;

function entryFiles(): string[] {
  return execFileSync("git", ["ls-files", "app"], { cwd: REPO, encoding: "utf8" })
    .split("\n")
    .filter((f) => ENTRY.test(f) && !f.includes("__tests__"));
}

/**
 * Synchronous prop typing: `params: {`, `params?: {`, `searchParams: Record<` etc., not wrapped in Promise<…>.
 * Not preceded by `(`: a helper's own first parameter that happens to be called `params` is not a framework prop.
 */
const SYNC_TYPE = /(?<!\()\b(params|searchParams)\??:\s*(\{|Record<)/g;
/** A request API call that is not immediately awaited. */
const SYNC_REQUEST_API = /(?<!await\s)(?<!await\s\()\b(cookies|headers|draftMode)\(\)/g;

/** Comments removed (block and line), so prose mentioning cookies() is not code. */
function code(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

export function scan(raw: string): { syncTypes: string[]; syncRequestApis: string[] } {
  const src = code(raw);
  const usesNextHeaders = /from\s+["']next\/headers["']/.test(src);
  return {
    syncTypes: [...src.matchAll(SYNC_TYPE)].map((m) => m[0]),
    syncRequestApis: usesNextHeaders ? [...src.matchAll(SYNC_REQUEST_API)].map((m) => m[0]) : [],
  };
}

describe("scanner falsification (synthetic sources)", () => {
  it("flags the Next 14 synchronous shapes", () => {
    expect(scan(`export default async function P({ params }: { params: { id: string } }) {}`).syncTypes).toEqual(["params: {"]);
    expect(scan(`function P({ searchParams }: { searchParams?: Record<string, string> }) {}`).syncTypes).toEqual(["searchParams?: Record<"]);
    expect(scan(`import { cookies } from "next/headers";\nconst c = cookies().get("x");`).syncRequestApis).toEqual(["cookies()"]);
    expect(scan(`import { headers } from "next/headers";\nconst h = headers();`).syncRequestApis).toEqual(["headers()"]);
  });

  it("accepts the Next 16 shapes", () => {
    expect(scan(`export default async function P({ params }: { params: Promise<{ id: string }> }) {}`).syncTypes).toEqual([]);
    expect(scan(`import { cookies } from "next/headers";\nconst c = (await cookies()).get("x");`).syncRequestApis).toEqual([]);
    expect(scan(`import { cookies } from "next/headers";\nconst c = await cookies();`).syncRequestApis).toEqual([]);
    expect(scan(`import { cookies } from "next/headers";\n// cookies() is async\n/* headers() */ const c = await cookies();`).syncRequestApis).toEqual([]);
    expect(scan(`function helper(params: { a: string }) {}`).syncTypes).toEqual([]);
  });
});

describe("every app/ framework entry file uses the async request APIs", () => {
  const files = entryFiles();

  it("the inventory is non-trivial (guards against an empty glob)", () => {
    expect(files.length).toBeGreaterThanOrEqual(170);
    expect(files.filter((f) => f.includes("[")).length).toBeGreaterThanOrEqual(100);
  });

  it("no page, layout or route handler types params/searchParams synchronously", () => {
    const offenders = files
      .map((f) => ({ f, hits: scan(readFileSync(join(REPO, f), "utf8")).syncTypes }))
      .filter((x) => x.hits.length > 0);
    expect(offenders).toEqual([]);
  });

  it("every dynamic-segment entry file that reads params awaits them", () => {
    const missing = files
      .filter((f) => f.includes("["))
      .filter((f) => {
        const src = readFileSync(join(REPO, f), "utf8");
        if (!/\bparams\b/.test(src)) return false; // e.g. app/ingest/[...path] reads the URL, not params
        if (/^\s*["']use client["']/m.test(src)) return false; // client pages read useParams(), not the prop
        return !/params: Promise</.test(src) || !/await (params|paramsPromise|context\.params|ctx\.params)\b/.test(src);
      });
    expect(missing).toEqual([]);
  });

  it("no cookies()/headers()/draftMode() call is used synchronously anywhere in app/, lib/ or components/", () => {
    const all = execFileSync("git", ["ls-files", "app", "lib", "components", "middleware.ts"], { cwd: REPO, encoding: "utf8" })
      .split("\n")
      .filter((f) => /\.(ts|tsx)$/.test(f) && !f.includes("__tests__"));
    const offenders = all
      .map((f) => ({ f, hits: scan(readFileSync(join(REPO, f), "utf8")).syncRequestApis }))
      .filter((x) => x.hits.length > 0);
    expect(offenders).toEqual([]);
    // Positive control: the one next/headers consumer is in the scanned set and awaits.
    const identity = readFileSync(join(REPO, "lib/auth/resolveServerComponentIdentity.ts"), "utf8");
    expect(identity).toMatch(/\(await cookies\(\)\)\.get\("__session"\)/);
  });
});
