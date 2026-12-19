/**
 * NX16 P-1: Layer B runs inside the build script itself (so in every Vercel build that uses `npm run build`),
 * proven by a fresh per-build nonce that the build generates, not by an environment variable.
 *
 *   --begin      writes a crypto-random nonce outside the dist directory (exclusive create, owner-only);
 *   plugin       stamps it into every manifest (`buildNonce`);
 *   --in-build   consumes it (one use) and requires every manifest to carry it, plus every existing check;
 *   next.config  refuses a Vercel build that did not start through the build script.
 */
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const BB = require("../buildBoundary");
const { checkBuildBoundary, TOOL_LITERALS } = require("../../../scripts/security/check-build-boundary");
const { beginBuildNonce, readBuildNonce, consumeBuildNonce, buildNoncePath, assertBoundaryBuildStarted, withBuildBoundary, BUILD_NONCE_MAX_AGE_MS, VIOLATION } = BB;

const REPO = join(__dirname, "..", "..", "..");
const tmp = () => mkdtempSync(join(tmpdir(), "cpbb-p1-"));

/** A minimal repository + build satisfying every positive control; manifests stamped with `buildNonce`. */
function fixture(buildNonce: string | null | undefined, envNonce: string | null = null) {
  const root = tmp();
  const w = (f: string, c: string) => {
    mkdirSync(join(root, f, ".."), { recursive: true });
    writeFileSync(join(root, f), c);
  };
  w("package.json", "{}");
  w("lib/admin/systemAdminClaimSafety.ts", TOOL_LITERALS.map((l: string) => JSON.stringify(l)).join(";\n"));
  w("lib/admin/systemAdminClaimExecution.ts", "export {};\n");
  w("lib/admin/privilegedAccess.ts", "export {};\n");
  w(".next/BUILD_ID", "b");
  w(".next/server/app/page.js.nft.json", JSON.stringify({ version: 1, files: ["../../../lib/admin/privilegedAccess.ts"] }));
  w(".next/server/app/page.js", "module.exports=1;");
  const man = (compiler: string, resources: string[], bn: string | null | undefined = buildNonce) => {
    const m: Record<string, unknown> = { version: 1, nonce: envNonce, compiler, compilationName: compiler, child: false, moduleCount: resources.length, resources, externals: [], other: [] };
    if (bn !== undefined) m.buildNonce = bn;
    w(`.next/cp-build-boundary/${compiler}.1.1.json`, JSON.stringify(m));
  };
  man("server", ["app/api/admin/access/route.ts", "lib/admin/privilegedAccess.ts", "lib/admin/auditLog.ts", "app/api/admin/set-role/route.ts"]);
  man("edge-server", ["middleware.ts"]);
  man("client", ["components/AuthProvider.tsx"]);
  return { root, w, man };
}
const N = "a".repeat(64);
const M = "b".repeat(64);

describe("per-build nonce lifecycle", () => {
  it("begin writes a fresh 256-bit nonce, owner-only, outside the dist directory; each build gets a new one", () => {
    const root = tmp();
    try {
      const a = beginBuildNonce(root);
      const b = beginBuildNonce(root);
      expect(a).toMatch(/^[0-9a-f]{64}$/);
      expect(b).not.toBe(a);
      expect(readBuildNonce(root)!.nonce).toBe(b);
      expect(buildNoncePath(root)).not.toContain(".next");
      expect(statSync(buildNoncePath(root)).mode & 0o077).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("consume is one use: the second read is null", () => {
    const root = tmp();
    try {
      const n = beginBuildNonce(root);
      expect(consumeBuildNonce(root)!.nonce).toBe(n);
      expect(existsSync(buildNoncePath(root))).toBe(false);
      expect(consumeBuildNonce(root)).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    ["stale (older than the maximum build age)", (r: string) => writeFileSync(buildNoncePath(r), JSON.stringify({ version: 1, nonce: N, createdAt: Date.now() - BUILD_NONCE_MAX_AGE_MS - 1 }))],
    ["from the future", (r: string) => writeFileSync(buildNoncePath(r), JSON.stringify({ version: 1, nonce: N, createdAt: Date.now() + 60 * 60 * 1000 }))],
    ["malformed JSON", (r: string) => writeFileSync(buildNoncePath(r), "{")],
    ["a short / non-hex nonce (e.g. a configured value)", (r: string) => writeFileSync(buildNoncePath(r), JSON.stringify({ version: 1, nonce: "dpl_abc", createdAt: Date.now() }))],
    ["wrong version", (r: string) => writeFileSync(buildNoncePath(r), JSON.stringify({ version: 2, nonce: N, createdAt: Date.now() }))],
  ] as Array<[string, (r: string) => void]>)("NEGATIVE: a record that is %s is not accepted", (_l, write) => {
    const root = tmp();
    try {
      mkdirSync(join(buildNoncePath(root), ".."), { recursive: true });
      write(root);
      expect(readBuildNonce(root)).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("NEGATIVE: a symlinked evidence directory is refused (begin throws, read is null)", () => {
    const root = tmp();
    const elsewhere = tmp();
    try {
      symlinkSync(elsewhere, join(root, ".cp-build-boundary"));
      writeFileSync(join(elsewhere, "build-nonce.json"), JSON.stringify({ version: 1, nonce: N, createdAt: Date.now() }));
      expect(readBuildNonce(root)).toBeNull();
      expect(() => beginBuildNonce(root)).toThrow(VIOLATION);
      expect(lstatSync(join(root, ".cp-build-boundary")).isSymbolicLink()).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });
});

describe("the webpack hook stamps the build nonce into every compiler's plugin", () => {
  it("reads the fresh record from the project root; none when absent; never in dev", () => {
    const root = tmp();
    try {
      const plugin = (dev: boolean) => withBuildBoundary({ plugins: [] }, { dir: root, isServer: true, dev, config: {} }).plugins[0];
      expect(plugin(false).buildNonce).toBeNull();
      const n = beginBuildNonce(root);
      expect(plugin(false).buildNonce).toBe(n);
      expect(plugin(true).buildNonce).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("Layer B in-build mode (fails closed)", () => {
  const run = (root: string, buildNonce: string | null, nonce: string | null = null) => checkBuildBoundary({ root, dist: ".next", nonce, buildNonce });

  it("POSITIVE: every manifest carries this build's nonce (no environment nonce needed)", () => {
    const f = fixture(N);
    try {
      const r = run(f.root, N);
      expect(r.failures).toEqual([]);
      expect(r.ok).toBe(true);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  it("POSITIVE: in CI both nonces are stamped and both are checked", () => {
    const f = fixture(N, "ci-1");
    try {
      expect(run(f.root, N, "ci-1").ok).toBe(true);
      expect(run(f.root, N, "ci-2").failures.some((m: string) => /stale or foreign/.test(m))).toBe(true);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  it.each([
    ["the build did not start with --begin (no record)", N, null, undefined, /no build nonce/],
    ["evidence from another build", N, M, undefined, /build nonce .*\(stale or foreign/],
    ["manifests without build evidence (plugin did not stamp)", undefined, N, undefined, /build nonce undefined/],
    ["one compiler's manifest from another build", N, N, () => M, /build nonce .*\(stale or foreign/],
  ] as Array<[string, string | undefined, string | null, (() => string) | undefined, RegExp]>)("NEGATIVE: %s fails", (_l, stamped, expected, override, re) => {
    const f = fixture(stamped);
    try {
      if (override) f.man("client", ["components/AuthProvider.tsx"], override());
      const r = run(f.root, expected);
      expect(r.ok).toBe(false);
      expect(r.failures.some((m: string) => re.test(m))).toBe(true);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  it("CI gate mode is unchanged: without buildNonce the environment nonce is still required", () => {
    const f = fixture(N);
    try {
      const r = checkBuildBoundary({ root: f.root, dist: ".next", nonce: null });
      expect(r.failures.some((m: string) => /no nonce: set CP_BUILD_BOUNDARY_NONCE/.test(m))).toBe(true);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  it("every existing evidence check still applies in in-build mode (forbidden module)", () => {
    const f = fixture(N);
    try {
      f.man("server", ["app/api/admin/access/route.ts", "lib/admin/privilegedAccess.ts", "lib/admin/auditLog.ts", "app/api/admin/set-role/route.ts", "lib/admin/systemAdminClaimSafety.ts"]);
      expect(run(f.root, N).failures.some((m: string) => /FORBIDDEN module/.test(m))).toBe(true);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });
});

describe("the real CLI: --begin then --in-build (copied into a synthetic repository)", () => {
  function cliRepo() {
    const f = fixture(null);
    for (const p of ["lib/security/buildBoundary.js", "scripts/security/check-build-boundary.js"]) {
      mkdirSync(join(f.root, p, ".."), { recursive: true });
      copyFileSync(join(REPO, p), join(f.root, p));
    }
    const cli = (...args: string[]) => spawnSync(process.execPath, [join(f.root, "scripts/security/check-build-boundary.js"), ...args], { cwd: f.root, encoding: "utf8", env: { PATH: process.env.PATH } });
    return { ...f, cli };
  }

  it("POSITIVE then NEGATIVE: a build stamped with the begun nonce passes once; a rerun fails (consumed)", () => {
    const r = cliRepo();
    try {
      expect(r.cli("--begin").status).toBe(0);
      const n = JSON.parse(readFileSync(join(r.root, ".cp-build-boundary/build-nonce.json"), "utf8")).nonce;
      for (const [c, res] of [["server", ["app/api/admin/access/route.ts", "lib/admin/privilegedAccess.ts", "lib/admin/auditLog.ts", "app/api/admin/set-role/route.ts"]], ["edge-server", ["middleware.ts"]], ["client", ["components/AuthProvider.tsx"]]] as Array<[string, string[]]>) r.man(c, res, n);
      const ok = r.cli("--dist", ".next", "--in-build");
      expect({ status: ok.status, passed: ok.stdout.includes("CP_BUILD_BOUNDARY_CHECK_PASSED") }).toEqual({ status: 0, passed: true });
      const again = r.cli("--dist", ".next", "--in-build");
      expect(again.status).toBe(1);
      expect(again.stderr).toMatch(/no build nonce/);
    } finally {
      rmSync(r.root, { recursive: true, force: true });
    }
  });

  it("NEGATIVE: evidence from an earlier build fails after a new --begin", () => {
    const r = cliRepo();
    try {
      r.cli("--begin");
      const old = JSON.parse(readFileSync(join(r.root, ".cp-build-boundary/build-nonce.json"), "utf8")).nonce;
      for (const [c, res] of [["server", ["app/api/admin/access/route.ts", "lib/admin/privilegedAccess.ts", "lib/admin/auditLog.ts", "app/api/admin/set-role/route.ts"]], ["edge-server", ["middleware.ts"]], ["client", ["components/AuthProvider.tsx"]]] as Array<[string, string[]]>) r.man(c, res, old);
      r.cli("--begin"); // a new build starts; the old manifests are not its evidence
      const res = r.cli("--dist", ".next", "--in-build");
      expect(res.status).toBe(1);
      expect(res.stderr).toMatch(/build nonce .*\(stale or foreign/);
    } finally {
      rmSync(r.root, { recursive: true, force: true });
    }
  });

  it("NEGATIVE: setting the environment nonce does not substitute for the build record", () => {
    const r = cliRepo();
    try {
      const res = spawnSync(process.execPath, [join(r.root, "scripts/security/check-build-boundary.js"), "--dist", ".next", "--in-build"], { cwd: r.root, encoding: "utf8", env: { PATH: process.env.PATH, CP_BUILD_BOUNDARY_NONCE: "anything" } });
      expect(res.status).toBe(1);
      expect(res.stderr).toMatch(/no build nonce/);
    } finally {
      rmSync(r.root, { recursive: true, force: true });
    }
  });
});

describe("Vercel config-load guard", () => {
  it("outside Vercel it is a no-op (the build script's --in-build step is the gate)", () => {
    const root = tmp();
    try {
      expect(() => assertBoundaryBuildStarted({}, root)).not.toThrow();
      expect(() => assertBoundaryBuildStarted({ CI: "true" }, root)).not.toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("NEGATIVE: a Vercel build that bypassed the build script (no record, stale record, configured nonce) fails at config load", () => {
    const root = tmp();
    try {
      expect(() => assertBoundaryBuildStarted({ VERCEL: "1" }, root)).toThrow(new RegExp(`^${VIOLATION}: this Vercel build did not start through the repository build script`));
      expect(() => assertBoundaryBuildStarted({ VERCEL: "1", CP_BUILD_BOUNDARY_NONCE: "x", VERCEL_DEPLOYMENT_ID: "dpl_x" }, root)).toThrow(VIOLATION);
      mkdirSync(join(buildNoncePath(root), ".."), { recursive: true });
      writeFileSync(buildNoncePath(root), JSON.stringify({ version: 1, nonce: N, createdAt: Date.now() - BUILD_NONCE_MAX_AGE_MS - 1 }));
      expect(() => assertBoundaryBuildStarted({ VERCEL: "1" }, root)).toThrow(VIOLATION);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("POSITIVE: a Vercel build started by the build script loads", () => {
    const root = tmp();
    try {
      beginBuildNonce(root);
      expect(() => assertBoundaryBuildStarted({ VERCEL: "1" }, root)).not.toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("pins: the build script and next.config.js wire P-1", () => {
  const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as { scripts: Record<string, string> };
  const steps = pkg.scripts.build.split(" && ");

  it("begin runs before `next build --webpack`; the in-build check is the LAST step, after the build; all chained with &&", () => {
    const begin = steps.indexOf("node scripts/security/check-build-boundary.js --begin");
    const build = steps.indexOf("next build --webpack");
    const check = steps.indexOf("node scripts/security/check-build-boundary.js --dist .next --in-build");
    expect(begin).toBeGreaterThan(-1);
    expect(build).toBeGreaterThan(begin);
    expect(check).toBe(steps.length - 1);
    expect(pkg.scripts.build).not.toMatch(/\|\||;|\|/);
    expect(pkg.scripts.build).not.toMatch(/CP_BUILD_BOUNDARY_NONCE=/);
  });

  it("next.config.js runs the Vercel guard at load, after the bundler guard, before any config is exported", () => {
    const cfg = readFileSync(join(REPO, "next.config.js"), "utf8");
    const bundler = cfg.indexOf("assertWebpackBundler(process.env);");
    const guard = cfg.indexOf("assertBoundaryBuildStarted(process.env, __dirname);");
    expect(guard).toBeGreaterThan(bundler);
    expect(bundler).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(cfg.indexOf("const nextConfig = {"));
  });

  it("the per-build record is never committed", () => {
    expect(readFileSync(join(REPO, ".gitignore"), "utf8")).toMatch(/^\/\.cp-build-boundary\/$/m);
  });
});

