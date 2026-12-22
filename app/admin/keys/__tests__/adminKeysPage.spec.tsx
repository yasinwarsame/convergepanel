/**
 * G-15 coverage gap B3 (GAP-3 in G15-TEST-REMOVAL-AUDIT.md) — the rewritten presence-only admin keys page.
 *
 * Renders the real `app/admin/keys/page.tsx` with react-test-renderer (this repo's component-test convention; Jest
 * runs in the node environment, no jsdom). Only the boundaries are doubled: `useAuth` and `authedFetch`.
 *
 * Proves: correct presence indicators; one row per CONNECTOR_MAP provider (B2, page side); no credential value or
 * fragment in the rendered tree even when the response carries one (B1, page side); a visible error state when the
 * status is unavailable (401, 403, 5xx, network failure); no text claiming a key is valid/verified/working; read-only
 * (no input, no form, GET only).
 *
 * G-15 O-1/O-2 fix: three states, never collapsed. "No key" ONLY for an explicit `configured: false`; a provider with
 * no usable entry shows "Status unavailable"; an empty or structurally incomplete 200 shows an explicit
 * unavailable-status message instead of a blank list.
 */

import React from "react";
import TestRenderer, { act, type ReactTestRendererJSON } from "react-test-renderer";
import { CONNECTOR_MAP } from "@/lib/connectors";

const authState: { user: unknown; loading: boolean; authReady: boolean; isAdmin: boolean } = { user: { uid: "u-sys" }, loading: false, authReady: true, isAdmin: true };
jest.mock("@/components/AuthProvider", () => ({ useAuth: () => authState }));

type FakeRes = { ok: boolean; status: number; json: () => Promise<unknown> };
let nextResponse: () => Promise<FakeRes>;
const authedFetch = jest.fn(async (..._a: unknown[]) => nextResponse());
jest.mock("@/lib/client/authedFetch", () => ({ authedFetch: (...a: unknown[]) => authedFetch(...a) }));

import AdminKeysPage from "@/app/admin/keys/page";

const AUTHORITATIVE = Object.keys(CONNECTOR_MAP);
const okWith = (body: unknown) => async (): Promise<FakeRes> => ({ ok: true, status: 200, json: async () => body });
const statusWith = (code: number) => async (): Promise<FakeRes> => ({ ok: false, status: code, json: async () => ({ error: "x" }) });
const allStatus = (configured: (id: string) => boolean) => Object.fromEntries(AUTHORITATIVE.map((id) => [id, { configured: configured(id) }]));

/** Synthetic canary credential (never a real key). */
const CANARY = "sk-CANARYa1b2Qz7Xw4Vb9Kp2z9Y8";
const CANARY_UNIQUE = "a1b2Qz7Xw4Vb9Kp2z9Y8";
function canaryNeedles(): string[] {
  const out = new Set<string>([CANARY, CANARY.slice(0, 4), CANARY.slice(-4), "CANARY", "•"]);
  for (let i = 0; i + 4 <= CANARY_UNIQUE.length; i++) out.add(CANARY_UNIQUE.slice(i, i + 4));
  return [...out];
}

type Rendered = { tree: string; texts: string[]; types: string[] };
function walk(node: ReactTestRendererJSON | ReactTestRendererJSON[] | string | null, texts: string[], types: string[]) {
  if (node === null) return;
  if (typeof node === "string") {
    texts.push(node);
    return;
  }
  if (Array.isArray(node)) {
    for (const n of node) walk(n, texts, types);
    return;
  }
  types.push(node.type);
  for (const c of node.children ?? []) walk(c as ReactTestRendererJSON | string, texts, types);
}

async function renderPage(): Promise<Rendered> {
  let r: TestRenderer.ReactTestRenderer;
  await act(async () => {
    r = TestRenderer.create(<AdminKeysPage />);
  });
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((res) => setImmediate(res));
    });
  }
  const json = r!.toJSON();
  const texts: string[] = [];
  const types: string[] = [];
  walk(json, texts, types);
  r!.unmount();
  return { tree: JSON.stringify(json), texts: texts.map((t) => t.trim()).filter(Boolean), types };
}

const count = (r: Rendered, s: string) => r.texts.filter((t) => t === s).length;
const PRESENT = "Key present";
const ABSENT = "No key";
const UNKNOWN = "Status unavailable";
const UNAVAILABLE_MESSAGE = /^Provider key status is unavailable\. The server response was empty or incomplete/;
const hasUnavailableMessage = (r: Rendered) => r.texts.some((t) => UNAVAILABLE_MESSAGE.test(t));
const DISCLAIMER = /Present does not mean the key is valid\./;

/** No text claims operational validity. The single disclaimer sentence ("does not mean the key is valid") is allowed. */
function expectNoValidityClaim(r: Rendered) {
  const joined = r.texts.join("\n").replace(DISCLAIMER, "");
  expect(joined).not.toMatch(/\b(valid|validated|verified|working|healthy|active|tested|authori[sz]ed)\b/i);
  expect(joined).not.toMatch(/[✓✔]/);
  // Short, non-sentence texts mentioning a key are indicators or the heading; only these are allowed.
  const indicatorTexts = r.texts.filter((t) => /key/i.test(t) && t.length < 40 && !t.endsWith("."));
  for (const t of indicatorTexts) expect([PRESENT, ABSENT, "Provider API keys"]).toContain(t);
}
function expectNoRows(r: Rendered) {
  expect(count(r, PRESENT)).toBe(0);
  expect(count(r, ABSENT)).toBe(0);
  expect(count(r, UNKNOWN)).toBe(0);
}
function expectNoCanary(r: Rendered) {
  const hits = canaryNeedles().filter((n) => r.tree.includes(n));
  expect(hits).toEqual([]);
}

beforeEach(() => {
  authedFetch.mockClear();
  authState.user = { uid: "u-sys" };
  authState.loading = false;
  authState.authReady = true;
  authState.isAdmin = true;
  nextResponse = okWith({ status: allStatus(() => true), source: "deployment_environment", verified: false });
});

describe("B3 admin keys page — presence indicators", () => {
  it("all present: one 'Key present' row per CONNECTOR_MAP provider, no 'No key'", async () => {
    const r = await renderPage();
    expect(count(r, PRESENT)).toBe(AUTHORITATIVE.length);
    expect(count(r, ABSENT)).toBe(0);
    expectNoValidityClaim(r);
  });

  it("some absent: exactly the absent providers show 'No key', each next to its own label", async () => {
    const absent = new Set(["claude", "gemini"]);
    nextResponse = okWith({ status: allStatus((id) => !absent.has(id)), source: "deployment_environment", verified: false });
    const r = await renderPage();
    expect(count(r, PRESENT)).toBe(AUTHORITATIVE.length - absent.size);
    expect(count(r, ABSENT)).toBe(absent.size);
    const pairs = r.texts.flatMap((t, i) => (t === PRESENT || t === ABSENT ? [[r.texts[i - 1], t]] : []));
    expect(pairs).toEqual(
      expect.arrayContaining([
        ["Anthropic (Claude)", ABSENT],
        ["Google (Gemini)", ABSENT],
        ["OpenAI (ChatGPT)", PRESENT],
      ]),
    );
    expectNoValidityClaim(r);
  });

  it("each CONNECTOR_MAP provider has its own row: turning one off flips exactly one indicator (B2, page side)", async () => {
    for (const off of AUTHORITATIVE) {
      nextResponse = okWith({ status: allStatus((id) => id !== off), source: "deployment_environment", verified: false });
      const r = await renderPage();
      expect({ off, present: count(r, PRESENT), absent: count(r, ABSENT) }).toEqual({ off, present: AUTHORITATIVE.length - 1, absent: 1 });
    }
  });

  it("only the literal boolean true counts as present; a non-boolean entry ('true', 1, {}) is 'Status unavailable', not 'No key'", async () => {
    const [a, b, c] = AUTHORITATIVE;
    nextResponse = okWith({ status: { ...allStatus(() => true), [a]: { configured: "true" }, [b]: { configured: 1 }, [c]: {} } });
    const r = await renderPage();
    expect(count(r, UNKNOWN)).toBe(3);
    expect(count(r, ABSENT)).toBe(0);
    expect(count(r, PRESENT)).toBe(AUTHORITATIVE.length - 3);
  });

  it("an unexpected provider id in the response adds no row and no text (B2, page side)", async () => {
    nextResponse = okWith({ status: { ...allStatus(() => true), deepseek: { configured: true }, mistral: { configured: true } } });
    const r = await renderPage();
    expect(count(r, PRESENT)).toBe(AUTHORITATIVE.length);
    expect(r.tree).not.toMatch(/deepseek|mistral/i);
  });

  it("a provider missing from the response is never shown as present", async () => {
    const [missing, ...rest] = AUTHORITATIVE;
    nextResponse = okWith({ status: Object.fromEntries(rest.map((id) => [id, { configured: true }])) });
    const r = await renderPage();
    expect(count(r, PRESENT)).toBe(rest.length);
    expect(missing).toBeTruthy();
  });
});

describe("G-15 O-1: unavailable status is distinct from an absent key", () => {
  const rowState = (r: Rendered, label: string) => {
    const i = r.texts.indexOf(label);
    return i >= 0 ? r.texts[i + 1] : undefined;
  };

  it("a provider MISSING from the status shows 'Status unavailable' next to its own label, never 'No key'", async () => {
    for (const missing of AUTHORITATIVE) {
      const rest = AUTHORITATIVE.filter((id) => id !== missing);
      nextResponse = okWith({ status: Object.fromEntries(rest.map((id) => [id, { configured: true }])), source: "deployment_environment", verified: false });
      const r = await renderPage();
      expect({ missing, present: count(r, PRESENT), absent: count(r, ABSENT), unknown: count(r, UNKNOWN) }).toEqual({ missing, present: rest.length, absent: 0, unknown: 1 });
      expect(hasUnavailableMessage(r)).toBe(false);
      expectNoValidityClaim(r);
    }
    nextResponse = okWith({ status: { chatgpt: { configured: true }, claude: { configured: false }, grok: { configured: true }, perplexity: { configured: true } } });
    const r = await renderPage();
    expect(rowState(r, "Google (Gemini)")).toBe(UNKNOWN);
    expect(rowState(r, "Anthropic (Claude)")).toBe(ABSENT);
    expect(r.texts.join(" ")).toMatch(/Status is unavailable for 1 of 5 providers\. Unavailable does not mean the key is missing\./);
  });

  it("negative control: an explicit configured:false shows 'No key' (and no unavailable text)", async () => {
    nextResponse = okWith({ status: allStatus((id) => id !== "gemini"), source: "deployment_environment", verified: false });
    const r = await renderPage();
    expect(rowState(r, "Google (Gemini)")).toBe(ABSENT);
    expect(count(r, ABSENT)).toBe(1);
    expect(count(r, UNKNOWN)).toBe(0);
    expect(r.texts.join(" ")).not.toMatch(/unavailable/i);
  });

  it("an entry that is null, an array or a primitive is 'Status unavailable', never 'No key'", async () => {
    const [a, b, c, d] = AUTHORITATIVE;
    nextResponse = okWith({ status: { ...allStatus(() => false), [a]: null, [b]: [false], [c]: false, [d]: "configured" } });
    const r = await renderPage();
    expect(count(r, UNKNOWN)).toBe(4);
    expect(count(r, ABSENT)).toBe(AUTHORITATIVE.length - 4);
  });
});

describe("G-15 O-2: an empty or incomplete 200 shows an explicit unavailable message, never a blank list", () => {
  it.each([
    ["empty status object", { status: {} }],
    ["empty body", {}],
    ["null body", null],
    ["array body", []],
    ["status null", { status: null }],
    ["status array", { status: [] }],
    ["status string", { status: "ok" }],
    ["only unexpected providers", { status: { deepseek: { configured: true } } }],
    ["every entry malformed", { status: Object.fromEntries(AUTHORITATIVE.map((id) => [id, { configured: "yes" }])) }],
    ["legacy flat shape (no status wrapper)", Object.fromEntries(AUTHORITATIVE.map((id) => [id, { configured: true }]))],
  ])("%s: unavailable message, no rows, no claim either way", async (_name, body) => {
    nextResponse = okWith(body);
    const r = await renderPage();
    expect(hasUnavailableMessage(r)).toBe(true);
    expectNoRows(r);
    expectNoValidityClaim(r);
  });

  it("negative control: a normal 200 renders all rows and NO unavailable message (unchanged behaviour)", async () => {
    const r = await renderPage();
    expect(hasUnavailableMessage(r)).toBe(false);
    expect(count(r, PRESENT)).toBe(AUTHORITATIVE.length);
    expect(count(r, UNKNOWN)).toBe(0);
    expect(r.texts.join(" ")).not.toMatch(/unavailable/i);
  });

  it("an HTTP error shows its own error only, not the unavailable-response message", async () => {
    nextResponse = statusWith(503);
    const r = await renderPage();
    expect(hasUnavailableMessage(r)).toBe(false);
    expect(r.texts).toContain("Could not load provider key status.");
  });
});

describe("B3 admin keys page — no credential value or fragment is ever rendered (B1, page side)", () => {
  it("even when the response carries value/masked/prefix fields (e.g. a rolled-back server), only presence renders", async () => {
    const leaky = Object.fromEntries(
      AUTHORITATIVE.map((id) => [id, { configured: true, value: CANARY, masked: `${CANARY.slice(0, 4)}…${CANARY.slice(-4)}`, prefix: CANARY.slice(0, 8), last4: CANARY.slice(-4) }]),
    );
    nextResponse = okWith({ status: leaky, source: CANARY, verified: false, masked: CANARY });
    const r = await renderPage();
    expect(count(r, PRESENT)).toBe(AUTHORITATIVE.length);
    expectNoCanary(r);
  });

  it("positive control: the fragment scanner catches a rendered first-4/last-4 mask", () => {
    const fake: Rendered = { tree: `["Key present","${CANARY.slice(0, 4)}••••${CANARY.slice(-4)}"]`, texts: [], types: [] };
    expect(canaryNeedles().filter((n) => fake.tree.includes(n)).length).toBeGreaterThan(0);
  });

  it("read-only: no input, textarea, select, form or button; one GET request only", async () => {
    const r = await renderPage();
    for (const t of ["input", "textarea", "select", "form", "button"]) expect(r.types).not.toContain(t);
    expect(authedFetch).toHaveBeenCalledTimes(1);
    const [url, opts] = authedFetch.mock.calls[0] as [string, { method?: string }];
    expect(url).toBe("/api/admin/keys");
    expect(opts.method).toBe("GET");
  });
});

describe("B3 admin keys page — status unavailable", () => {
  it.each([
    [500, "Could not load provider key status."],
    [503, "Could not load provider key status."],
    [401, "Your session may have expired. Please refresh the page or sign in again."],
    [403, "This page requires the system administrator role."],
  ])("HTTP %s: shows the error and NO presence rows (never a guessed status)", async (code, message) => {
    nextResponse = statusWith(code as number);
    const r = await renderPage();
    expect(r.texts).toContain(message);
    expectNoRows(r);
    expectNoValidityClaim(r);
  });

  it("network failure: shows an error and no presence rows", async () => {
    nextResponse = async () => {
      throw new Error("Failed to fetch");
    };
    const r = await renderPage();
    expect(r.texts).toContain("Failed to fetch");
    expectNoRows(r);
  });

  it("malformed 200 (no status object): no presence rows, no claim either way, the unavailable message shows", async () => {
    nextResponse = okWith({ unexpected: true });
    const r = await renderPage();
    expectNoRows(r);
    expect(hasUnavailableMessage(r)).toBe(true);
  });

  it("not an admin (unauthorized client state): no request is made and no rows render", async () => {
    authState.isAdmin = false;
    const r = await renderPage();
    expect(authedFetch).not.toHaveBeenCalled();
    expectNoRows(r);
  });

  it("the page states that presence is not validity", async () => {
    const r = await renderPage();
    expect(r.texts.join(" ")).toMatch(DISCLAIMER);
  });
});

describe("review R1 fixes", () => {
  it.each([
    ["empty body", "Unexpected end of JSON input"],
    ["HTML body", "Unexpected token '<', \"<!DOCTYPE \"... is not valid JSON"],
  ])("200 with an %s: the unavailable message shows, not the parser's error text", async (_name, parserText) => {
    nextResponse = async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError(parserText);
      },
    });
    const r = await renderPage();
    expect(hasUnavailableMessage(r)).toBe(true);
    expect(r.tree).not.toContain("JSON");
    expectNoRows(r);
  });

  /** Mounts once, then changes the signed-in state in place, as an account switch in one tab does. */
  async function switchInPlace(change: () => void): Promise<{ before: string; after: string }> {
    let r: TestRenderer.ReactTestRenderer;
    const settle = async () => {
      for (let i = 0; i < 5; i++) await act(async () => { await new Promise((res) => setImmediate(res)); });
    };
    await act(async () => { r = TestRenderer.create(<AdminKeysPage />); });
    await settle();
    const before = JSON.stringify(r!.toJSON());
    change();
    await act(async () => { r!.update(<AdminKeysPage />); });
    await settle();
    const after = JSON.stringify(r!.toJSON());
    r!.unmount();
    return { before, after };
  }

  it("switching to an account that gets a 403 clears the earlier account's rows", async () => {
    const { before, after } = await switchInPlace(() => {
      authState.user = { uid: "u-other" };
      nextResponse = statusWith(403);
    });
    expect(before).toContain(PRESENT);
    expect(after).toContain("This page requires the system administrator role.");
    expect(after).not.toContain(PRESENT);
  });

  it("losing the admin state clears the rows without another request", async () => {
    const { before, after } = await switchInPlace(() => { authState.isAdmin = false; });
    expect(before).toContain(PRESENT);
    expect(after).not.toContain(PRESENT);
    expect(authedFetch).toHaveBeenCalledTimes(1);
  });

  it("a later success clears an earlier error", async () => {
    nextResponse = statusWith(403);
    const { before, after } = await switchInPlace(() => {
      authState.user = { uid: "u-other" };
      nextResponse = okWith({ status: allStatus(() => true), source: "deployment_environment", verified: false });
    });
    expect(before).toContain("This page requires the system administrator role.");
    expect(after).not.toContain("This page requires the system administrator role.");
    expect(after).toContain(PRESENT);
  });
});
