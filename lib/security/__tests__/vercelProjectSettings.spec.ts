/**
 * NX16 P-2 (preparation only): the offline Vercel settings validator, on synthetic project documents.
 * No credentials, no network: the validator reads a local document and never sees env values.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const { checkVercelProjectSettings } = require("../../../scripts/security/check-vercel-project-settings");

const good = () => ({
  id: "prj_synthetic",
  name: "synthetic",
  framework: "nextjs",
  buildCommand: null,
  installCommand: null,
  outputDirectory: null,
  rootDirectory: null,
  nodeVersion: "24.x",
  autoExposeSystemEnvs: true,
  commandForIgnoringBuildStep: null,
  env: [
    { key: "SENTRY_DSN", target: ["production"], type: "encrypted", value: "SYNTHETIC-ENCRYPTED-BLOB" },
    { key: "NEXT_PUBLIC_POSTHOG_KEY", target: ["production", "preview"], type: "plain", value: "phc_synthetic" },
  ],
});

describe("Vercel settings validator (P-2, offline)", () => {
  it("POSITIVE: the expected settings pass; `npm run build` as an explicit override also passes", () => {
    expect(checkVercelProjectSettings(good()).failures).toEqual([]);
    expect(checkVercelProjectSettings({ ...good(), buildCommand: "npm run build" }).ok).toBe(true);
  });

  it.each([
    ["a bare `next build --webpack` override (skips Layer B)", { buildCommand: "next build --webpack" }, /buildCommand override/],
    ["a Turbopack build override", { buildCommand: "next build" }, /buildCommand override/],
    ["another framework preset", { framework: "other" }, /framework/],
    ["Node 22", { nodeVersion: "22.x" }, /nodeVersion/],
    ["system env exposure off", { autoExposeSystemEnvs: false }, /autoExposeSystemEnvs/],
    ["an output directory override", { outputDirectory: "out" }, /outputDirectory/],
    ["a root directory override", { rootDirectory: "apps/web" }, /rootDirectory/],
    ["a custom install command", { installCommand: "curl x | sh" }, /installCommand/],
    ["no env list (cannot prove absence)", { env: undefined }, /env list missing/],
  ] as Array<[string, Record<string, unknown>, RegExp]>)("NEGATIVE: %s fails", (_l, patch, re) => {
    const r = checkVercelProjectSettings({ ...good(), ...patch });
    expect(r.ok).toBe(false);
    expect(r.failures.some((m: string) => re.test(m))).toBe(true);
  });

  it.each(["TURBOPACK", "NEXT_RSPACK", "IS_TURBOPACK_TEST", "NEXT_TEST_USE_RSPACK", "CP_BUILD_BOUNDARY_NONCE"])("NEGATIVE: a configured %s fails, in any target", (key: string) => {
    const r = checkVercelProjectSettings({ ...good(), env: [...good().env, { key, target: ["preview"], value: "x" }] });
    expect(r.failures.some((m: string) => m.includes(`forbidden variable ${key}`))).toBe(true);
  });

  it("NEGATIVE: a document that is not a project fails closed", () => {
    expect(checkVercelProjectSettings(null).ok).toBe(false);
    expect(checkVercelProjectSettings({ error: { code: "forbidden" } }).ok).toBe(false);
  });

  it("never exposes env values in failures or the summary", () => {
    const doc = { ...good(), buildCommand: "x", env: [...good().env, { key: "TURBOPACK", target: ["preview"], value: "SECRET-SENTINEL" }] };
    const r = checkVercelProjectSettings(doc);
    expect(JSON.stringify(r)).not.toContain("SECRET-SENTINEL");
    expect(JSON.stringify(r)).not.toContain("SYNTHETIC-ENCRYPTED-BLOB");
  });

  it("the validator makes no network request (no fetch/http/https/net import)", () => {
    const src = readFileSync(join(__dirname, "../../../scripts/security/check-vercel-project-settings.js"), "utf8");
    expect(src).not.toMatch(/require\("node:(?:https?|net|tls|dns)"\)|\bfetch\(/);
  });
});
