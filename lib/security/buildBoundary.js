/**
 * BUILD BOUNDARY (PR #295, owner-authorized architectural correction).
 *
 * The SYSTEM_ADMIN claim tool is OFFLINE OPERATOR CODE. S2-b's authority pins
 * exempt its `admin`-claim reads only because no deployed module can load it.
 * This module enforces that inside the REAL Next.js/webpack build:
 *
 *   Layer A — enforcement. A webpack plugin installed into every Next
 *   compiler (server, edge-server, client) and, through webpack's copying of
 *   these hooks, every child compilation (workers, etc.). It checks the
 *   resource webpack's OWN resolver produced — after aliases (incl. Next's
 *   private-next-* aliases), package.json main/exports fields, tsconfig
 *   baseUrl/paths/extends, symlinks, require.context / import.meta
 *   .webpackContext, `new Worker(new URL(...))` entries — canonicalised with
 *   realpath. A forbidden module fails the build.
 *
 *   Layer B evidence — the plugin writes one manifest per compilation listing
 *   every module it holds, stamped with CP_BUILD_BOUNDARY_NONCE, so the
 *   independent checker (scripts/security/check-build-boundary.js) can prove
 *   the evidence is complete and from THIS build.
 *
 * No runtime code imports this file; it runs only inside the build. It never
 * imports the claim tool: it names files by path.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const crypto = require("node:crypto");

const PLUGIN = "CpBuildBoundaryPlugin";
const VIOLATION = "CP_BUILD_BOUNDARY_VIOLATION";

/** Forbidden operator-tool files and directories, repo-relative. Exactly what S2-b's operator exemptions rely on. */
const FORBIDDEN_FILES = Object.freeze([
  "lib/admin/systemAdminClaimSafety.ts",
  "lib/admin/systemAdminClaimExecution.ts",
]);
const FORBIDDEN_DIRS = Object.freeze(["scripts/admin"]);

/** realpath; for a path that does not exist, the realpath of its nearest existing ancestor + the rest (never a non-canonical fallback). */
const real = (p) => {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync.native(abs);
  } catch {
    const parent = path.dirname(abs);
    if (parent === abs) return abs;
    return path.join(real(parent), path.basename(abs));
  }
};

/** Canonical forbidden set for a repository root (realpath; case-folded on case-insensitive volumes). */
function forbiddenSet(rawRoot) {
  const root = real(rawRoot);
  const fold = caseInsensitive(root) ? (s) => s.toLowerCase() : (s) => s;
  return {
    fold,
    files: new Set(FORBIDDEN_FILES.map((f) => fold(real(path.join(root, f))))),
    dirs: FORBIDDEN_DIRS.map((d) => fold(real(path.join(root, d))) + path.sep),
  };
}

function caseInsensitive(root) {
  try {
    const probe = path.join(root, "package.json");
    const swapped = path.join(root, "PACKAGE.JSON");
    return fs.existsSync(probe) && fs.existsSync(swapped) && fs.statSync(probe).ino === fs.statSync(swapped).ino;
  } catch {
    return false;
  }
}

/** True when `resource` (a resolved path, query/fragment allowed) is a forbidden operator module. */
function isForbidden(resource, set) {
  if (typeof resource !== "string" || resource === "") return false;
  const bare = resource.replace(/[?#].*$/, "");
  if (!path.isAbsolute(bare)) return false;
  const c = set.fold(real(bare));
  return set.files.has(c) || set.dirs.some((d) => c.startsWith(d));
}

class CpBuildBoundaryPlugin {
  /** @param {{ root: string, compilerName: string, distDir: string, nonce: string|null, buildNonce?: string|null, writeManifests: boolean }} opts */
  constructor(opts) {
    this.buildNonce = opts.buildNonce || null;
    this.root = real(opts.root); // canonical: a symlinked root (e.g. /var -> /private/var) must not skew relative paths
    this.compilerName = opts.compilerName;
    this.distDir = opts.distDir;
    this.nonce = opts.nonce || null;
    this.writeManifests = opts.writeManifests;
    this.set = forbiddenSet(opts.root);
    this.seq = 0;
  }

  rel(p) {
    return path.relative(this.root, real(p.replace(/[?#].*$/, ""))).split(path.sep).join("/");
  }

  violation(resource, via) {
    return new Error(`${VIOLATION}: the ${this.compilerName} compilation resolved forbidden operator module ${this.rel(resource)} (request ${JSON.stringify(via || "")}). The SYSTEM_ADMIN claim tool must never be reachable from deployed code (lib/security/buildBoundary.js).`);
  }

  apply(compiler) {
    // Layer A: the resolver's own answer, before the module is built.
    compiler.hooks.normalModuleFactory.tap(PLUGIN, (nmf) => {
      nmf.hooks.afterResolve.tap(PLUGIN, (resolveData) => {
        const cd = resolveData && resolveData.createData ? resolveData.createData : {};
        if (isForbidden(cd.resource, this.set)) throw this.violation(cd.resource, resolveData.request);
        return undefined;
      });
    });
    compiler.hooks.contextModuleFactory.tap(PLUGIN, (cmf) => {
      cmf.hooks.afterResolve.tap(PLUGIN, (data) => {
        // A context over a forbidden DIRECTORY (require.context / import.meta.webpackContext).
        if (data && typeof data.resource === "string") {
          const dir = this.set.fold(real(data.resource)) + path.sep;
          if (this.set.dirs.some((d) => dir.startsWith(d))) throw this.violation(data.resource, data.request);
        }
        return undefined;
      });
    });

    // Second check + Layer B evidence: every module the compilation (or child compilation) holds.
    compiler.hooks.compilation.tap(PLUGIN, (compilation) => {
      compilation.hooks.finishModules.tap(PLUGIN, (modules) => {
        const resources = [];
        const externals = [];
        const other = [];
        for (const m of modules) {
          const type = m && m.constructor ? m.constructor.name : typeof m;
          if (typeof m.resource === "string" && m.resource) {
            if (isForbidden(m.resource, this.set)) compilation.errors.push(this.violation(m.resource, m.rawRequest || m.userRequest));
            resources.push(path.isAbsolute(m.resource.replace(/[?#].*$/, "")) ? this.rel(m.resource) : m.resource);
          } else if (type === "ExternalModule") {
            externals.push({ request: typeof m.request === "string" ? m.request : JSON.stringify(m.request), externalType: m.externalType || null });
          } else {
            const loaders = Array.isArray(m.loaders)
              ? m.loaders.map((l) => {
                  const lp = typeof l === "string" ? l : l && l.loader;
                  const mm = /[\\/]next[\\/]dist[\\/]build[\\/]webpack[\\/]loaders[\\/]([\w-]+)/.exec(String(lp || ""));
                  return mm ? `next:${mm[1]}` : `other:${String(lp || "").slice(-120)}`;
                })
              : [];
            const context = type === "ContextModule" && typeof m.context === "string" ? m.context : null;
            if (context) {
              const dir = this.set.fold(real(context)) + path.sep;
              if (this.set.dirs.some((d) => dir.startsWith(d))) compilation.errors.push(this.violation(context, m.identifier && m.identifier()));
            }
            other.push({
              type,
              moduleType: typeof m.type === "string" ? m.type : null,
              loaders,
              context: context ? this.rel(context) : null,
              id: typeof m.identifier === "function" ? String(m.identifier()).slice(0, 200) : null,
            });
          }
        }
        if (!this.writeManifests) return;
        const dir = path.join(this.distDir, "cp-build-boundary");
        fs.mkdirSync(dir, { recursive: true });
        const parent = compilation.compiler && compilation.compiler.parentCompilation;
        const file = path.join(dir, `${this.compilerName}.${process.pid}.${++this.seq}.json`);
        fs.writeFileSync(file, JSON.stringify({
          version: 1,
          nonce: this.nonce,
          buildNonce: this.buildNonce,
          compiler: this.compilerName,
          compilationName: compilation.name || null,
          child: Boolean(parent),
          moduleCount: modules.size !== undefined ? modules.size : resources.length + externals.length + other.length,
          resources: [...new Set(resources)].sort(),
          externals,
          other,
        }));
      });
    });
  }
}

/**
 * Bundler guard (Next.js 16 migration). Next 16 builds with Turbopack unless `--webpack` is passed, and
 * Turbopack never calls next.config.js `webpack()`: Layer A would silently not run (PR #336's Preview built
 * that way and reported success). next.config.js calls this BEFORE returning any config, so a Turbopack or
 * Rspack build fails at config load instead of producing an unbounded artifact. The Next CLI sets TURBOPACK
 * ("auto" when no bundler flag is given, "1" for --turbopack) and NEXT_RSPACK before it loads the config.
 */
const NON_WEBPACK_BUNDLER_ENV = Object.freeze(["TURBOPACK", "IS_TURBOPACK_TEST", "NEXT_RSPACK", "NEXT_TEST_USE_RSPACK"]);
function assertWebpackBundler(env) {
  const set = NON_WEBPACK_BUNDLER_ENV.filter((k) => env[k] !== undefined && env[k] !== "");
  if (set.length) {
    throw new Error(
      `${VIOLATION}: a non-webpack bundler was selected (${set.map((k) => `${k}=${env[k]}`).join(", ")}). ` +
        "The build boundary (lib/security/buildBoundary.js) runs only inside webpack: build with `next build --webpack`.",
    );
  }
}

/**
 * P-1 (NX16): per-build evidence for the Layer B check that `npm run build` itself runs (and so does every
 * Vercel build that uses the repository's build script). An environment variable is NOT the proof: the build
 * script's first boundary step (`check-build-boundary.js --begin`) writes a fresh crypto-random nonce to a file
 * outside the dist directory; every compiler stamps it into its manifest (`buildNonce`); the last step
 * (`--in-build`) consumes the file (one use) and requires every manifest to carry exactly that nonce. Evidence
 * left by an earlier build, a configured value or a skipped step cannot match.
 */
const BUILD_EVIDENCE_DIR = ".cp-build-boundary";
const BUILD_NONCE_FILE = "build-nonce.json";
const BUILD_NONCE_MAX_AGE_MS = 2 * 60 * 60 * 1000; // Vercel builds time out long before this
const BUILD_NONCE_RE = /^[0-9a-f]{64}$/;
const buildNoncePath = (root) => path.join(root, BUILD_EVIDENCE_DIR, BUILD_NONCE_FILE);

/** The current build's nonce record, or null when absent, malformed, a symlink, or not fresh. */
function readBuildNonce(root, now = Date.now()) {
  const p = buildNoncePath(root);
  try {
    if (fs.lstatSync(path.dirname(p)).isSymbolicLink() || !fs.lstatSync(p).isFile()) return null;
    const r = JSON.parse(fs.readFileSync(p, "utf8"));
    if (!r || r.version !== 1 || typeof r.nonce !== "string" || !BUILD_NONCE_RE.test(r.nonce)) return null;
    if (typeof r.createdAt !== "number" || !(now - r.createdAt <= BUILD_NONCE_MAX_AGE_MS && r.createdAt - now <= 5 * 60 * 1000)) return null;
    return { nonce: r.nonce, createdAt: r.createdAt };
  } catch {
    return null;
  }
}

/** Start a build: replace any previous record with a fresh random nonce (exclusive create, owner-only). */
function beginBuildNonce(root, now = Date.now()) {
  const p = buildNoncePath(root);
  const dir = path.dirname(p);
  try {
    if (fs.lstatSync(dir).isSymbolicLink()) throw new Error(`${VIOLATION}: ${BUILD_EVIDENCE_DIR} is a symlink`);
  } catch (e) {
    if (e && e.code !== "ENOENT") throw e;
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.rmSync(p, { force: true });
  const nonce = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(p, JSON.stringify({ version: 1, nonce, createdAt: now }), { flag: "wx", mode: 0o600 });
  return nonce;
}

/** Consume the record (one use): read it, then delete it whatever the check's outcome. */
function consumeBuildNonce(root, now = Date.now()) {
  const r = readBuildNonce(root, now);
  fs.rmSync(buildNoncePath(root), { force: true });
  return r;
}

/**
 * Config-load guard for Vercel builds: a Vercel build that bypasses the repository build script (e.g. a
 * dashboard build-command override such as a bare `next build --webpack`) has no fresh build record and fails
 * here, before any page is built. Outside Vercel the build script's own `--in-build` step is the gate.
 */
function assertBoundaryBuildStarted(env, root, now = Date.now()) {
  if (env.VERCEL !== "1") return;
  if (!readBuildNonce(root, now)) {
    throw new Error(
      `${VIOLATION}: this Vercel build did not start through the repository build script (no fresh ${BUILD_EVIDENCE_DIR}/${BUILD_NONCE_FILE}). ` +
        "Use the project's `npm run build`; the build-boundary check (scripts/security/check-build-boundary.js --in-build) must run on the generated output.",
    );
  }
}

/** next.config.js `webpack` hook: install the plugin on every Next compiler. */
function withBuildBoundary(config, ctx) {
  const root = ctx.dir;
  const distDir = path.join(root, (ctx.config && ctx.config.distDir) || ".next");
  const compilerName = ctx.nextRuntime === "edge" ? "edge-server" : ctx.isServer ? "server" : "client";
  config.plugins = config.plugins || [];
  config.plugins.push(new CpBuildBoundaryPlugin({
    root,
    compilerName,
    distDir,
    nonce: process.env.CP_BUILD_BOUNDARY_NONCE || null,
    buildNonce: ctx.dev ? null : (readBuildNonce(root) || {}).nonce || null,
    writeManifests: !ctx.dev,
  }));
  return config;
}

module.exports = { CpBuildBoundaryPlugin, withBuildBoundary, assertWebpackBundler, assertBoundaryBuildStarted, readBuildNonce, beginBuildNonce, consumeBuildNonce, buildNoncePath, BUILD_NONCE_MAX_AGE_MS, NON_WEBPACK_BUNDLER_ENV, isForbidden, forbiddenSet, FORBIDDEN_FILES, FORBIDDEN_DIRS, VIOLATION };
