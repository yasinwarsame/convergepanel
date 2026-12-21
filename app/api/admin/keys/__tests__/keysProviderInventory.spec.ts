/**
 * G-15 coverage gap B2 (GAP-2 in G15-TEST-REMOVAL-AUDIT.md) — provider inventory pinned to the authoritative
 * provider contract, CONNECTOR_MAP (lib/connectors/index.ts).
 *
 * - The expected set is DERIVED from CONNECTOR_MAP, not re-typed: PANEL_PROVIDERS (the presence module's list) and
 *   the route's response must equal it, each provider exactly once.
 * - One explicit snapshot of the current set is kept on purpose, so adding or removing a connector forces a
 *   deliberate test update here (and a decision about the admin status page).
 * - Unexpected provider identifiers (DeepSeek fallback key, unknown *_API_KEY variables, a ?provider= query) cannot
 *   add an entry or any data to the response.
 * The page-side inventory (one row per CONNECTOR_MAP provider) is in app/admin/keys/__tests__/adminKeysPage.spec.tsx.
 */

jest.mock("@/lib/firebase/admin", () => require("@/lib/admin/__tests__/privilegedRouteHarness").firebaseAdminModuleDouble());

const mockEnv: Record<string, string | undefined> = {};
jest.mock("@/lib/env", () => {
  const actual = jest.requireActual("@/lib/env");
  const out: Record<string, unknown> = { ...actual };
  for (const k of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "XAI_API_KEY", "PERPLEXITY_API_KEY", "GEMINI_API_KEY", "DEEPSEEK_API_KEY", "MISTRAL_API_KEY", "COHERE_API_KEY"]) {
    Object.defineProperty(out, k, { get: () => mockEnv[k], enumerable: true });
  }
  return out;
});

import { CONNECTOR_MAP } from "@/lib/connectors";
import { PANEL_PROVIDERS, providerCredentialPresence } from "@/lib/admin/providerCredentialPresence";
import { installPrivilegedHarness, routeRequest, signInAs } from "@/lib/admin/__tests__/privilegedRouteHarness";
import * as ROUTE from "../route";

installPrivilegedHarness();

const AUTHORITATIVE = Object.keys(CONNECTOR_MAP).sort();
const ALL_SET = { OPENAI_API_KEY: "sk-SYNTH-inv-1", ANTHROPIC_API_KEY: "sk-ant-SYNTH-inv-2", XAI_API_KEY: "xai-SYNTH-inv-3", PERPLEXITY_API_KEY: "pplx-SYNTH-inv-4", GEMINI_API_KEY: "AIzaSYNTH-inv-5" };
const UNEXPECTED = { DEEPSEEK_API_KEY: "sk-ds-SYNTHUNEXPECTED-Qw7Rz", MISTRAL_API_KEY: "mistral-SYNTHUNEXPECTED-Kp3Lm", COHERE_API_KEY: "co-SYNTHUNEXPECTED-Hx9Vb" };
const savedProcessEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of Object.keys(mockEnv)) delete mockEnv[k];
  Object.assign(mockEnv, ALL_SET);
});
afterEach(() => {
  for (const [k, v] of Object.entries(savedProcessEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    delete savedProcessEnv[k];
  }
});

const getAsSystem = (url = "/api/admin/keys") => ROUTE.GET(routeRequest(url, { creds: { bearer: signInAs("system").bearer } }));

describe("B2 provider inventory — pinned to CONNECTOR_MAP", () => {
  it("explicit snapshot of the current connector set (a change here must be a deliberate test update)", () => {
    expect(AUTHORITATIVE).toEqual(["chatgpt", "claude", "gemini", "grok", "perplexity"]);
  });

  it("PANEL_PROVIDERS equals the CONNECTOR_MAP keys, each exactly once", () => {
    expect(new Set(PANEL_PROVIDERS).size).toBe(PANEL_PROVIDERS.length);
    expect([...PANEL_PROVIDERS].sort()).toEqual(AUTHORITATIVE);
  });

  it("providerCredentialPresence() returns one entry per CONNECTOR_MAP provider and nothing else", () => {
    expect(Object.keys(providerCredentialPresence()).sort()).toEqual(AUTHORITATIVE);
  });

  it("the route response has exactly the CONNECTOR_MAP providers, each once, each { configured: boolean } only", async () => {
    const json = await (await getAsSystem()).json();
    const keys = Object.keys(json.status);
    expect(keys.length).toBe(AUTHORITATIVE.length);
    expect([...keys].sort()).toEqual(AUTHORITATIVE);
    for (const id of AUTHORITATIVE) expect(json.status[id]).toEqual({ configured: true });
  });

  it("each CONNECTOR_MAP provider is wired to its own key: clearing one flips exactly that provider", async () => {
    for (const envName of Object.keys(ALL_SET)) {
      for (const k of Object.keys(mockEnv)) delete mockEnv[k];
      Object.assign(mockEnv, ALL_SET);
      delete mockEnv[envName];
      const { status } = await (await getAsSystem()).json();
      const off = AUTHORITATIVE.filter((id) => status[id].configured === false);
      expect({ envName, offCount: off.length }).toEqual({ envName, offCount: 1 });
    }
  });
});

describe("B2 unexpected provider identifiers cannot expose additional data", () => {
  it("DeepSeek fallback, unknown *_API_KEY exports and process.env variables add no entry, no field, no value", async () => {
    Object.assign(mockEnv, UNEXPECTED);
    for (const [k, v] of Object.entries(UNEXPECTED)) {
      savedProcessEnv[k] = process.env[k];
      process.env[k] = v;
    }
    const res = await getAsSystem();
    const text = await res.text();
    const json = JSON.parse(text);
    expect(Object.keys(json).sort()).toEqual(["source", "status", "verified"]);
    expect(Object.keys(json.status).sort()).toEqual(AUTHORITATIVE);
    expect(text).not.toMatch(/deepseek|mistral|cohere|SYNTHUNEXPECTED|SYNTH-inv/i);
  });

  it("a ?provider= / ?id= query naming an unexpected provider changes nothing", async () => {
    Object.assign(mockEnv, UNEXPECTED);
    const baseline = await (await getAsSystem()).text();
    for (const q of ["?provider=deepseek", "?provider=__proto__", "?id=mistral&reveal=true", "?providers=chatgpt,deepseek"]) {
      expect({ q, body: await (await getAsSystem(`/api/admin/keys${q}`)).text() }).toEqual({ q, body: baseline });
    }
  });
});
