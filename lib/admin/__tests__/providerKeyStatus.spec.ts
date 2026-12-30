/**
 * G-15 O-1/O-2/O-3: the client-safe provider inventory and the GET /api/admin/keys response parser.
 *
 * - "absent" only for an explicit `configured: false`; anything else about a known provider is "unknown".
 * - A body that is not { status: { <known provider>: { configured: boolean } } } for at least one provider is null
 *   (status UNAVAILABLE), never an empty or all-absent result.
 * - The module stays client-safe (no imports at all), and its provider list and labels are pinned to CONNECTOR_MAP;
 *   the server presence module takes its list from here (one list, not three).
 */

import fs from "node:fs";
import path from "node:path";
import { CONNECTOR_MAP } from "@/lib/connectors";
import { PANEL_PROVIDERS, PANEL_PROVIDER_LABELS, parseProviderKeyStatus } from "@/lib/admin/providerKeyStatus";
import { PANEL_PROVIDERS as SERVER_PANEL_PROVIDERS } from "@/lib/admin/providerCredentialPresence";

const ROOT = path.resolve(__dirname, "..", "..", "..");
const AUTHORITATIVE = Object.keys(CONNECTOR_MAP).sort();
const all = (configured: unknown) => Object.fromEntries(PANEL_PROVIDERS.map((id) => [id, { configured }]));

describe("parseProviderKeyStatus — three states, never collapsed", () => {
  it("normal response: every provider present/absent exactly as reported", () => {
    const parsed = parseProviderKeyStatus({ status: { ...all(true), claude: { configured: false } }, source: "deployment_environment", verified: false });
    expect(parsed).not.toBeNull();
    expect(parsed!.states).toEqual({ chatgpt: "present", claude: "absent", grok: "present", perplexity: "present", gemini: "present" });
    expect([parsed!.present, parsed!.absent, parsed!.unknown]).toEqual([4, 1, 0]);
  });

  it("a missing provider is 'unknown', never 'absent'", () => {
    for (const missing of PANEL_PROVIDERS) {
      const status = all(true);
      delete status[missing];
      const parsed = parseProviderKeyStatus({ status });
      expect({ missing, state: parsed!.states[missing], absent: parsed!.absent, unknown: parsed!.unknown }).toEqual({ missing, state: "unknown", absent: 0, unknown: 1 });
    }
  });

  it("negative control: an explicit configured:false IS 'absent'", () => {
    const parsed = parseProviderKeyStatus({ status: all(false) });
    expect(parsed!.absent).toBe(PANEL_PROVIDERS.length);
    expect(parsed!.unknown).toBe(0);
  });

  it.each([["true"], [1], [0], [null], [undefined], [{}], [[true]]])("configured=%p is 'unknown'", (v) => {
    const parsed = parseProviderKeyStatus({ status: { ...all(true), gemini: { configured: v } } });
    expect(parsed!.states.gemini).toBe("unknown");
  });

  it.each([
    ["null", null],
    ["undefined", undefined],
    ["string", "ok"],
    ["array", []],
    ["empty object", {}],
    ["status null", { status: null }],
    ["status array", { status: [all(true)] }],
    ["status empty", { status: {} }],
    ["only unknown providers", { status: { deepseek: { configured: true } } }],
    ["all entries malformed", { status: all("yes") }],
    ["flat legacy shape", all(true)],
    ["status with a non-plain prototype", { status: Object.assign(Object.create({ chatgpt: { configured: true } }), {}) }],
  ])("%s → null (unavailable)", (_n, body) => {
    expect(parseProviderKeyStatus(body)).toBeNull();
  });

  it("a non-plain status (array or class instance) is rejected even when it carries provider-named own properties", () => {
    expect(parseProviderKeyStatus({ status: Object.assign([], all(true)) })).toBeNull();
    class Shaped {}
    expect(parseProviderKeyStatus({ status: Object.assign(new Shaped(), all(true)) })).toBeNull();
    expect(parseProviderKeyStatus(Object.assign(new Shaped(), { status: all(true) }))).toBeNull();
    // positive control: the same entries in a plain object parse
    expect(parseProviderKeyStatus({ status: all(true) })!.present).toBe(PANEL_PROVIDERS.length);
  });

  it("inherited (prototype) entries are not read as provider status", () => {
    const status = Object.assign({}, all(true));
    delete (status as Record<string, unknown>).gemini;
    expect(parseProviderKeyStatus({ status })!.states.gemini).toBe("unknown");
    // `constructor`/`toString` are inherited on plain objects; they are not providers and are never consulted.
    expect(Object.keys(parseProviderKeyStatus({ status: all(true) })!.states).sort()).toEqual([...PANEL_PROVIDERS].sort());
  });
});

describe("O-3: one client-safe provider list, pinned to CONNECTOR_MAP", () => {
  it("PANEL_PROVIDERS and PANEL_PROVIDER_LABELS cover exactly the CONNECTOR_MAP providers", () => {
    expect([...PANEL_PROVIDERS].sort()).toEqual(AUTHORITATIVE);
    expect(Object.keys(PANEL_PROVIDER_LABELS).sort()).toEqual(AUTHORITATIVE);
    for (const id of PANEL_PROVIDERS) expect(PANEL_PROVIDER_LABELS[id].trim().length).toBeGreaterThan(0);
  });

  it("the server presence module re-exports the SAME list object (not a second copy)", () => {
    expect(SERVER_PANEL_PROVIDERS).toBe(PANEL_PROVIDERS);
  });

  it("providerKeyStatus.ts imports nothing (client-safe: no env, connector, Firebase or server-only code)", () => {
    const src = fs.readFileSync(path.join(ROOT, "lib/admin/providerKeyStatus.ts"), "utf8");
    expect(src).not.toMatch(/^\s*import\b/m);
    expect(src).not.toMatch(/\brequire\s*\(/);
    expect(src).not.toMatch(/process\.env/);
  });

  it("the client admin pages import the shared module and no server-only presence/env/connector module", () => {
    for (const rel of ["app/admin/keys/page.tsx", "app/admin/page.tsx"]) {
      const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
      expect({ rel, client: src.startsWith('"use client"') }).toEqual({ rel, client: true });
      expect(src).toMatch(/from "@\/lib\/admin\/providerKeyStatus"/);
      expect(src).not.toMatch(/providerCredentialPresence|@\/lib\/env|@\/lib\/connectors|server-only|firebase\/admin/);
    }
  });

  it("the keys page no longer carries its own hand-written provider list", () => {
    const src = fs.readFileSync(path.join(ROOT, "app/admin/keys/page.tsx"), "utf8");
    expect(src).not.toMatch(/OpenAI \(ChatGPT\)|Anthropic \(Claude\)|"perplexity"/);
  });
});
