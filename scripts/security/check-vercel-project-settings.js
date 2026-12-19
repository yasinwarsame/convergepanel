#!/usr/bin/env node
/**
 * NX16 P-2 (design + isolated preparation; NOT wired into CI, holds no credentials).
 *
 * Validates a Vercel project-settings document — the JSON body of `GET /v9/projects/{id}` — against the settings
 * the build boundary depends on. Offline only: it reads a LOCAL file and never makes a network request. Fetching
 * that document needs a Vercel token, which is an owner decision (see the P-2 design record).
 *
 * Environment variables are examined by NAME and TARGET only. Values are never read, printed or required: every
 * `value` field is dropped before any check.
 *
 * Usage: node scripts/security/check-vercel-project-settings.js --project project.json
 * Exit 0 only when every check passes; 1 otherwise (every reason printed).
 */
"use strict";

const fs = require("node:fs");
const { NON_WEBPACK_BUNDLER_ENV } = require("../../lib/security/buildBoundary");

/** Build commands that run the repository build script (P-1: begin → next build --webpack → in-build check). */
const ALLOWED_BUILD_COMMANDS = Object.freeze([null, "", "npm run build"]);
const ALLOWED_INSTALL_COMMANDS = Object.freeze([null, "", "npm install", "npm ci"]);
const EXPECTED = Object.freeze({ framework: "nextjs", nodeMajor: "24", autoExposeSystemEnvs: true });
/** Names that must never be configured in any Vercel environment: they select another bundler or pre-set evidence. */
const FORBIDDEN_ENV_NAMES = Object.freeze([...NON_WEBPACK_BUNDLER_ENV, "CP_BUILD_BOUNDARY_NONCE"]);

/** Keep only what the checker may see of an env entry: never its value. */
const envShape = (e) => ({ key: e && typeof e.key === "string" ? e.key : null, target: Array.isArray(e && e.target) ? e.target.slice().sort() : typeof (e && e.target) === "string" ? [e.target] : [] });

function checkVercelProjectSettings(project) {
  const failures = [];
  const fail = (m) => failures.push(m);
  if (!project || typeof project !== "object" || typeof project.id !== "string") {
    return { ok: false, failures: ["not a Vercel project document (no id): fail closed"], summary: null };
  }
  if (project.framework !== EXPECTED.framework) fail(`framework is ${JSON.stringify(project.framework)}, expected "nextjs"`);
  const bc = project.buildCommand === undefined ? null : project.buildCommand;
  if (!ALLOWED_BUILD_COMMANDS.includes(bc)) fail(`buildCommand override ${JSON.stringify(bc)}: Vercel must run the repository build script (npm run build), which runs the Layer B check`);
  const ic = project.installCommand === undefined ? null : project.installCommand;
  if (!ALLOWED_INSTALL_COMMANDS.includes(ic)) fail(`installCommand override ${JSON.stringify(ic)} is not an approved install command`);
  if (project.outputDirectory !== undefined && project.outputDirectory !== null && project.outputDirectory !== "") fail(`outputDirectory override ${JSON.stringify(project.outputDirectory)}`);
  if (project.rootDirectory !== undefined && project.rootDirectory !== null && project.rootDirectory !== "" && project.rootDirectory !== ".") fail(`rootDirectory override ${JSON.stringify(project.rootDirectory)}`);
  if (typeof project.nodeVersion !== "string" || project.nodeVersion.split(".")[0] !== EXPECTED.nodeMajor) fail(`nodeVersion ${JSON.stringify(project.nodeVersion)}, expected ${EXPECTED.nodeMajor}.x`);
  if (project.autoExposeSystemEnvs !== EXPECTED.autoExposeSystemEnvs) fail("autoExposeSystemEnvs is not true: VERCEL_ENV / NEXT_PUBLIC_VERCEL_ENV (Firebase isolation and the build guards) would be missing");

  if (!Array.isArray(project.env)) fail("env list missing: cannot prove no forbidden variable is configured (fail closed)");
  const env = Array.isArray(project.env) ? project.env.map(envShape) : [];
  for (const e of env) {
    if (!e.key) fail("env entry without a key");
    else if (FORBIDDEN_ENV_NAMES.includes(e.key)) fail(`forbidden variable ${e.key} is configured for ${e.target.join(",") || "no target"}`);
  }

  const summary = {
    framework: project.framework ?? null,
    buildCommand: bc,
    nodeVersion: project.nodeVersion ?? null,
    commandForIgnoringBuildStep: project.commandForIgnoringBuildStep ?? null, // reported, not enforced (owner-managed)
    envNames: env.length,
  };
  return { ok: failures.length === 0, failures, summary };
}

if (require.main === module) {
  const i = process.argv.indexOf("--project");
  if (i < 0 || !process.argv[i + 1]) {
    console.error("usage: check-vercel-project-settings.js --project <local project.json>");
    process.exit(1);
  }
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(process.argv[i + 1], "utf8"));
  } catch {
    console.error("CP_VERCEL_SETTINGS_CHECK_FAILED: unreadable or malformed project document");
    process.exit(1);
  }
  const r = checkVercelProjectSettings(doc);
  console.log(JSON.stringify(r.summary));
  if (!r.ok) {
    for (const f of r.failures) console.error(`CP_VERCEL_SETTINGS_CHECK_FAILED: ${f}`);
    process.exit(1);
  }
  console.log("CP_VERCEL_SETTINGS_CHECK_PASSED");
}

module.exports = { checkVercelProjectSettings, FORBIDDEN_ENV_NAMES, ALLOWED_BUILD_COMMANDS };
