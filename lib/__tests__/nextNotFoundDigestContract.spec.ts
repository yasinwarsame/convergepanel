/**
 * Next.js 16 migration (NX16): the concealment contract's framework signal.
 *
 * Every private-record page conceals "missing", "not a member", "other tenant" and "not signed in" behind ONE
 * outcome: next/navigation's real `notFound()`, which Next renders as HTTP 404. The page specs assert that exact
 * digest (24 suites). Up to Next.js 14 it was "NEXT_NOT_FOUND"; from Next.js 15 it is
 * "NEXT_HTTP_ERROR_FALLBACK;404". This spec pins the installed framework's real value, so a future framework
 * change fails HERE with a clear reason instead of silently turning every concealment assertion stale.
 *
 * No mocks: the real next/navigation and Next's own classifier.
 */
import { notFound } from "next/navigation";
import {
  getAccessFallbackHTTPStatus,
  isHTTPAccessFallbackError,
} from "next/dist/client/components/http-access-fallback/http-access-fallback";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const CONCEALMENT_DIGEST = "NEXT_HTTP_ERROR_FALLBACK;404";

function capture(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error("expected a throw");
}

describe("notFound() digest contract (Next.js 16)", () => {
  it("the installed Next.js is 16.5.3", () => {
    const pkg = JSON.parse(readFileSync(join(process.cwd(), "node_modules/next/package.json"), "utf8")) as { version: string };
    expect(pkg.version).toBe("16.5.3");
  });

  it("real notFound() throws an Error whose digest is exactly the concealment digest", () => {
    const err = capture(() => notFound()) as Error & { digest?: unknown };
    expect(err).toBeInstanceOf(Error);
    expect(err.digest).toBe(CONCEALMENT_DIGEST);
  });

  it("Next's own classifier treats it as an HTTP access fallback with status 404 (not 401, 403 or 500)", () => {
    const err = capture(() => notFound());
    expect(isHTTPAccessFallbackError(err)).toBe(true);
    expect(getAccessFallbackHTTPStatus(err as never)).toBe(404);
  });

  it("negative controls: a plain Error, a 500-style error and the legacy Next 14 digest are NOT concealment", () => {
    const plain = new Error("boom");
    const legacy = Object.assign(new Error("NEXT_NOT_FOUND"), { digest: "NEXT_NOT_FOUND" });
    const fake500 = Object.assign(new Error("x"), { digest: "NEXT_HTTP_ERROR_FALLBACK;500" });
    for (const e of [plain, legacy, fake500]) {
      expect((e as { digest?: unknown }).digest).not.toBe(CONCEALMENT_DIGEST);
    }
    expect(isHTTPAccessFallbackError(plain)).toBe(false);
    expect(isHTTPAccessFallbackError(legacy)).toBe(false);
  });

  it("two calls produce byte-identical digests and messages (no per-call variation that could distinguish outcomes)", () => {
    const a = capture(() => notFound()) as Error & { digest?: unknown };
    const b = capture(() => notFound()) as Error & { digest?: unknown };
    expect([a.digest, a.message]).toEqual([b.digest, b.message]);
  });
});
