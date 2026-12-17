/**
 * API-1 contract closure (owner directions DOC-1..5, Q-1..Q-4, 2026-12-07; D-A..D-B, 2026-12-17).
 * Checks the code (error bodies, import boundary) and the API-0 documents (openapi.yaml, PRD §9.2,
 * tenancy-and-auth §4.3–§6) against each other by reading the real files. Dependency-free: the YAML blocks are extracted by indentation and only
 * flow-style lists/consts are read, so no unlisted package is needed.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { apiErrorBody, API_ERRORS, type ApiErrorCode } from "@/lib/apiPlatform/errors";

const ROOT = path.resolve(__dirname, "../../..");
const read = (p: string) => readFileSync(path.join(ROOT, p), "utf8");
const OPENAPI = read("docs/product/api-0/openapi.yaml");
const PRD = read("docs/product/api-platform-prd.md");
const TA = read("docs/product/api-0/tenancy-and-auth.md");
const LB = read("docs/product/api-0/ledger-and-billing.md");
const RD = read("docs/product/api-0/retention-and-deletion.md");

/** The lines of the YAML mapping entry `key:` at `indent`, up to the next sibling or shallower key. */
function block(src: string, key: string, indent: number): string {
  const lines = src.split("\n");
  const start = lines.findIndex((l) => l === `${" ".repeat(indent)}${key}:`);
  if (start < 0) throw new Error(`block ${key} not found`);
  const out: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() !== "" && !l.trimStart().startsWith("#") && l.length - l.trimStart().length <= indent) break;
    out.push(l);
  }
  return out.join("\n");
}
const flowList = (s: string, label: string): string[] => {
  const m = new RegExp(`${label}:\\s*\\[([^\\]]*)\\]`).exec(s);
  if (!m) throw new Error(`no ${label} list`);
  return m[1].split(",").map((x) => x.trim().replace(/^'|'$/g, "")).filter(Boolean);
};

/** Every code the principal guard returns, plus the generic route-level 500. */
const PRINCIPAL_CODES: ApiErrorCode[] = ["invalid_api_key", "org_suspended", "live_key_requires_plan", "insufficient_scope", "api_unavailable", "internal_error"];

describe("DOC-4 / D-A: the ModelCatalogV1 contract is design only, consistent across documents, and not implemented", () => {
  const schema = block(OPENAPI, "ModelCatalogV1", 4);
  const prdAt = PRD.indexOf("**Models (`ModelCatalogV1`; contract only, not served by API-1: owner decision D-A, 2026-12-17)**");
  const example = (): Record<string, unknown> & { models: Array<Record<string, unknown>> } =>
    JSON.parse(/```json\n([\s\S]*?)\n```/.exec(PRD.slice(prdAt))![1]);

  it("the PRD example has exactly the schema's required keys and consts", () => {
    expect(prdAt).toBeGreaterThan(0);
    const ex = example();
    expect([...flowList(schema, "required")].sort()).toEqual(Object.keys(ex).sort());
    expect(schema.match(/additionalProperties: false/g)?.length).toBe(2);
    expect(schema).toContain(`object: { const: ${String(ex.object)} }`);
    expect(schema).toContain(`catalog_version: { const: '${String(ex.catalog_version)}' }`);
    expect(typeof ex.notice).toBe("string");
  });

  it("entries: required = example entry keys; id enum = example ids = lib/types.ts ModelId (real source, sorted)", () => {
    const items = block(schema, "items", 10);
    expect(flowList(items, "required").sort()).toEqual(["display_name", "id"]);
    const ex = example();
    for (const e of ex.models) expect(Object.keys(e).sort()).toEqual(["display_name", "id"]);
    const ids = ex.models.map((m) => String(m.id));
    expect(flowList(items, "enum")).toEqual(ids);
    const typesSrc = read("lib/types.ts");
    const union = /export type ModelId\s*=\s*([^;]+);/.exec(typesSrc);
    expect(union).not.toBeNull();
    expect(ids).toEqual([...union![1].matchAll(/"([a-z]+)"/g)].map((x) => x[1]).sort());
  });

  it("GET /models: 200 → ModelCatalogV1 (not ModelList), documents 401/403/500/503, and states it is not implemented in API-1", () => {
    const op = block(OPENAPI, "/models", 2);
    expect(op).toContain("$ref: '#/components/schemas/ModelCatalogV1'");
    expect(op).not.toContain("ModelList");
    for (const r of ["'200'", "'401'", "'403'", "'500'", "'503'"]) expect(op).toContain(`${r}:`);
    expect(op.replace(/\s+/g, " ")).toContain("Not implemented in API-1 (owner decision D-A, 2026-12-17)");
  });

  it("ModelList/Model are retained only as unreferenced definitions (Q-3 keeps the disclosure fields)", () => {
    expect(OPENAPI).toContain("    ModelList:");
    expect(block(OPENAPI, "ModelList", 4)).toContain("pipeline_providers");
    expect(OPENAPI.match(/#\/components\/schemas\/ModelList'/g) ?? []).toEqual([]);
  });

  it("route inventory: no models handler or catalog module, no v1 route directory, and nothing references them", () => {
    const API = path.join(ROOT, "lib/apiPlatform");
    expect(readdirSync(API).filter((n) => /model/i.test(n))).toEqual([]);
    const hits: string[] = [];
    const scan = (d: string): void => {
      for (const n of readdirSync(d)) {
        if (n === "node_modules" || n.startsWith(".")) continue;
        const p = path.join(d, n);
        if (statSync(p).isDirectory()) { if (/^v1$|^models$/.test(n) && d.startsWith(path.join(ROOT, "app"))) hits.push(path.relative(ROOT, p)); scan(p); continue; }
        if (/\.(ts|tsx|js|mjs)$/.test(n) && /modelsHandler|modelCatalog|handleListModels|MODEL_CATALOG_V1/.test(readFileSync(p, "utf8")) && p !== __filename) hits.push(path.relative(ROOT, p));
      }
    };
    for (const d of ["app", "lib", "components", "hooks", "scripts"]) {
      try { if (statSync(path.join(ROOT, d)).isDirectory()) scan(path.join(ROOT, d)); } catch { /* absent */ }
    }
    expect(hits).toEqual([]);
  });

  it("positive control: the route-inventory pattern recognises the removed names", () => {
    expect(/modelsHandler|modelCatalog|handleListModels|MODEL_CATALOG_V1/.test('import { handleListModels } from "@/lib/apiPlatform/modelsHandler"')).toBe(true);
  });
});

describe("error bodies conform to the openapi Error schema and documented responses", () => {
  const err = block(block(OPENAPI, "Error", 4), "error", 8);
  const required = flowList(err, "required");
  const props = [...err.matchAll(/^ {12}([a-z_]+):/gm)].map((m) => m[1]);
  const knownTypes = /Known: ([^.]+)\./.exec(err.replace(/\s+/g, " "))![1].split(",").map((s) => s.trim());
  const responseFor: Record<number, string> = { 401: "Unauthorized", 403: "Forbidden", 500: "InternalError", 503: "ServiceUnavailable" };

  it.each(PRINCIPAL_CODES)("%s: required fields present, no undeclared field, known type, listed in its response", (code) => {
    const body = apiErrorBody(code, "req_x");
    expect(Object.keys(body)).toEqual(["error"]);
    for (const r of required) expect(body.error).toHaveProperty(r);
    for (const k of Object.keys(body.error)) expect(props).toContain(k);
    expect(knownTypes).toContain(body.error.type);
    const resp = block(block(OPENAPI, "responses", 2), responseFor[API_ERRORS[code].status], 4);
    expect(resp).toContain(`\`${code}\``);
  });
});

describe("contract text: approved clauses present, superseded clauses gone (DOC-1..5, Q-1..Q-4)", () => {
  const ALL = `${PRD}\n${TA}\n${OPENAPI}\n${LB}\n${RD}`;
  it.each([
    ["DOC-1 suspension reads", "reads continue for 30 days"],
    ["DOC-2 cancellation grace", "test keys keep working for 30 days"],
    ["DOC-3 lastUsedAt write", "`lastUsedAt` is written at most once"],
    ["DOC-3 data-plane writer", "`lastUsedAt` by data plane"],
    ["Q-4 pepper via env.ts", "read through `lib/env.ts`"],
    ["DOC-4 availability in /v1/models", "`/v1/models` shows"],
    ["Q-2 two-403 sentence", "only two states return `403`"],
    ["R1 rehash-on-verify", "rewrites the hash under the new one"],
    ["R3 two-403 step 5", "two states return a `403`"],
    ["R4 lastUsedAt field (T&A)", "`createdAt`, `lastUsedAt`"],
    ["R4 lastUsedAt field (PRD)", "createdAt, lastUsedAt"],
    ["R4 old hash formula (T&A)", "`hash = HMAC-SHA-256(pepper, secret)`"],
    ["R4 old hash formula (PRD)", "`hash = HMAC-SHA256(API_KEY_PEPPER, secret)`"],
    ["R2 P-8 readable via API", "results stay readable for 30 days"],
    ["DOC-1 ledger §4.4", "reads continue 30 days"],
    ["DOC-2 ledger §4.4", "test keys work 30 days"],
    ["R2 retention 'readable'", "data stays readable for 30 days"],
  ])("%s is gone", (_n, phrase) => {
    expect(ALL).not.toContain(phrase);
  });

  it("Q-2 precedence table rows are in the approved order", () => {
    const rows = [...TA.matchAll(/^\| (\d) \| [^|]+\| ([^|]+)\|$/gm)].map((m) => [Number(m[1]), m[2].trim()] as const);
    expect(rows.map((r) => r[0])).toEqual([0, 1, 2, 3, 4, 5, 6]);
    const resp = rows.map((r) => r[1].split(/[ ,]/)[0].replace(/`/g, ""));
    expect(resp).toEqual(["404", "503", "identical", "403", "403", "403", "500"]);
    expect(rows.map((r) => /`\d{3} (\w+)`/.exec(r[1])?.[1] ?? null)).toEqual([null, "api_unavailable", "invalid_api_key", "org_suspended", "live_key_requires_plan", "insufficient_scope", "internal_error"]);
    expect(TA).toContain("`429` rate limiting is a future requirement");
  });

  it("D-B / D1: precedence row 1 names the pepper set and the server clock, checked before the credential is parsed", () => {
    expect(TA).toContain("| 1 | A dependency the request actually needs is unavailable (the pepper set and the server clock for every request, checked before the credential is parsed; the store only once the request reaches a store read) | `503 api_unavailable`, generic |");
  });

  it("D2 (R-6): §4.5 Rotate states the implemented semantics and §6 lists every event the store writes", () => {
    expect(TA).not.toContain("create new key → customer deploys → revoke old");
    expect(TA).toContain("sets the old key's `rotatedTo` and `expiresAt = min(existing expiry, now + overlap)`, with overlap ≤ 30 days. Overlap 0 revokes the old key at once. A key rotates at most once");
    const events = TA.slice(TA.indexOf("## 6. Audit events"), TA.indexOf("## 7."));
    const typesSrc = read("lib/apiPlatform/types.ts");
    const written = [.../export type AuditEventType =([^;]+);/.exec(typesSrc)![1].matchAll(/"([a-z_.]+)"/g)].map((m) => m[1]);
    expect(written.length).toBeGreaterThanOrEqual(6);
    for (const e of written) expect([e, events.includes(`\`${e}\``)]).toEqual([e, true]);
  });

  it("Q-1: org.canceled is in the audit catalog, atomic with the transition, writer deferred", () => {
    expect(TA).toMatch(/`org\.canceled` \| [^\n]*same transaction as the status change[^\n]*deferred/);
  });

  it("Q-4: the pepper is read only by secrets.server.ts; exception subject to governance approval", () => {
    expect(TA).toContain("read only by the server-only secret reader `lib/apiPlatform/secrets.server.ts`");
    expect(TA).toContain("takes effect only with the governance approval of the API-1 merge");
  });

  it("Q-3: pipeline_providers disclosure preserved and gated before content is accepted", () => {
    expect(PRD).toContain("must be defined and approved **before any endpoint accepts customer content**");
    expect(PRD).toContain("`pipeline_providers` discloses every provider that can receive a request's content");
  });
});

describe("R2: API-key access, retention and web-session access are kept separate", () => {
  it("P-8, retention and ledger state that keys end at cancellation, retention is unchanged, and the export path is an open owner decision", () => {
    for (const doc of [PRD, RD]) expect(doc).toContain("R2-open");
    expect(PRD).toMatch(/\(1\) \*\*API-key access\*\* ends when the cancellation is committed[\s\S]*\(2\) \*\*Retention\*\* is unchanged[\s\S]*\(3\) \*\*Signed-in web or management-session access\*\* is not changed/);
    expect(RD).toContain("data is retained for 30 days for export");
    expect(LB).toContain("including the 30-day export window");
  });
});

describe("no deployed route or credential-issuance path", () => {
  function walk(dir: string, out: string[] = []): string[] {
    for (const n of readdirSync(dir)) {
      if (n === "node_modules" || n === "__tests__" || n.startsWith(".")) continue;
      const p = path.join(dir, n);
      if (statSync(p).isDirectory()) walk(p, out);
      else if (/\.(ts|tsx|js|mjs)$/.test(n) && !/\.(spec|test)\./.test(n)) out.push(p);
    }
    return out;
  }
  const importsApiPlatform = (src: string) => /(from\s+|require\(\s*|import\(\s*)["'][^"']*lib\/apiPlatform\b/.test(src);

  it("no non-test file outside lib/apiPlatform imports lib/apiPlatform (no route, no key minting, no store)", () => {
    const files = ["app", "lib", "components", "hooks", "scripts", "pages"]
      .map((d) => path.join(ROOT, d))
      .filter((d) => { try { return statSync(d).isDirectory(); } catch { return false; } })
      .flatMap((d) => walk(d))
      .concat(["middleware.ts", "next.config.js"].map((f) => path.join(ROOT, f)).filter((f) => { try { return statSync(f).isFile(); } catch { return false; } }))
      .filter((f) => !f.startsWith(path.join(ROOT, "lib/apiPlatform") + path.sep));
    expect(files.length).toBeGreaterThan(100);
    expect(files.filter((f) => importsApiPlatform(readFileSync(f, "utf8"))).map((f) => path.relative(ROOT, f))).toEqual([]);
  });

  it("positive control: the import detector sees static, require and dynamic imports", () => {
    expect(importsApiPlatform('import { mintApiKey } from "@/lib/apiPlatform/keys";')).toBe(true);
    expect(importsApiPlatform('const s = require("../../lib/apiPlatform/store")')).toBe(true);
    expect(importsApiPlatform('await import("@/lib/apiPlatform/principal")')).toBe(true);
    expect(importsApiPlatform('import x from "@/lib/apiPlatformX"')).toBe(false);
  });
});

describe("N3–N5 and the keys.ts comment (review of 6bed7f5e)", () => {
  const A0 = "docs/product/api-0/";
  const PRD = "docs/product/api-platform-prd.md";
  it.each([
    [A0 + "retention-and-deletion.md", "`GET /v1/models` `pipeline_providers`"],
    [A0 + "threat-model.md", "disclosed in `GET /v1/models`"],
    [A0 + "threat-model.md", "`/v1/models` `degraded`"],
    [A0 + "result-schema.md", "`GET /v1/models` omits `research`"],
    [PRD, "Model selection from `GET /v1/models`"],
    [PRD, "Model availability in `/v1/models`"],
    ["lib/apiPlatform/keys.ts", "HMAC(pepper, secret)"],
  ])("N3/comment: %s no longer contains %j", (file, phrase) => {
    expect(read(file)).not.toContain(phrase);
  });

  it("N3: no api-0 doc or the PRD attributes availability, types or pipeline_providers to GET /v1/models", () => {
    const files = [PRD, ...readdirSync(path.join(ROOT, A0)).filter((n) => n.endsWith(".md")).map((n) => A0 + n)]
      .filter((f) => !f.endsWith("api-1a-contract-reconciliation.md")); // the reconciliation records the history
    for (const f of files) {
      for (const line of read(f).split("\n")) {
        if (!/\/v1\/models(?!\/|\?)/.test(line.replace(/\/v1\/verifications\/\{id\}\/models/g, ""))) continue;
        expect([f, /pipeline_providers|\bdegraded\b|omits `research`|Model selection from/.test(line) && !/deferred|model-selection and processing-disclosure contract/.test(line)])
          .toEqual([f, false]);
      }
    }
  });

  it("N4: retrieval through GET is stated as conditional on an active org", () => {
    expect(read(A0 + "retention-and-deletion.md")).toContain("While the org is active, every retained result, report and compact model result is retrievable");
    expect(read(PRD)).toContain("While the org is active, customers can retrieve every result they own");
  });

  it("N5: both apiKeys field lists include keyId and the explicit revokedAt", () => {
    expect(read(A0 + "tenancy-and-auth.md")).toMatch(/\| `apiKeys\/\{keyId\}` \| `keyId`, `orgId`,[^\n]*`revokedAt` \(`null` while active/);
    expect(read(PRD)).toMatch(/`apiKeys\/\{keyId\}` = `\{ keyId, orgId, appId, mode, scopes\[\], appScoped, hash, hashVersion,[^`]*revokedAt, /);
  });
});

describe("F3: stored apiKeys fields documented as explicit-null, matching authentication and rotation", () => {
  const TA = "docs/product/api-0/tenancy-and-auth.md";
  const PRD = "docs/product/api-platform-prd.md";
  it.each([
    [TA, "`expiresAt?`"], [TA, "`rotatedTo?`"], [TA, "`revokedBy?`"], [TA, "if `revokedAt` is set"],
    [PRD, "expiresAt?"], [PRD, "rotatedTo?"], [PRD, "revokedBy?"], [PRD, "if `revokedAt` is set"],
  ])("%s no longer contains %j", (file, phrase) => {
    expect(read(file)).not.toContain(phrase);
  });
  it("both field lists require expiresAt, revokedAt and rotatedTo with explicit null", () => {
    expect(read(TA)).toContain("`expiresAt`, `revokedAt` and `rotatedTo` must be present with an explicit `null` when unset");
    expect(read(PRD)).toContain("A record missing `expiresAt`, `revokedAt` or `rotatedTo` is invalid");
    expect(read(TA)).toContain("unless `revokedAt` is exactly `null`");
    expect(read(PRD)).toContain("reject unless `revokedAt` is exactly `null`");
  });
});
