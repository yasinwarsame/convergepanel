/**
 * Checkout changes an existing subscription in place only when it is positively
 * established as this user's ConvergePanel subscription. The describe blocks are
 * numbered after the ten acceptance cases.
 *
 * The Stripe double rejects any method, parameter or item id the real API would
 * not accept, returns copies rather than live references, merges metadata as
 * Stripe does, sets the quantity to 1 on a price change without one, and raises an invoice when an update asks for one. Every write to
 * either double lands in a ledger, so a refusal is checked against all writes.
 */

process.env.STRIPE_PRICE_3_MODELS = "price_lite_m";
process.env.STRIPE_3_MODELS_ANNUAL = "price_lite_y";
process.env.STRIPE_PRICE_5_MODELS = "price_full_m";
process.env.STRIPE_5_MODELS_ANNUAL = "price_full_y";

jest.mock("@/lib/env", () => ({
  STRIPE_PRICE_3_MODELS: "price_lite_m",
  STRIPE_3_MODELS_ANNUAL: "price_lite_y",
  STRIPE_PRICE_5_MODELS: "price_full_m",
  STRIPE_5_MODELS_ANNUAL: "price_full_y",
}));

type Meta = Record<string, string>;
type Item = { id: string; quantity: number; price: { id: string; recurring: { interval: string; interval_count: number } } | null };
type Sub = { id: string; customer: string | { id: string }; status: string; metadata: Meta | null; items: { data: Item[]; has_more: boolean } | undefined };
type Cust = { id: string; metadata: Meta };
type Sess = { id: string; customer: string; mode: string; status: string; metadata: Meta; expires_at: number; url: string; line_items: Array<{ price: string; quantity: number }>; subscription_data: { metadata: Meta } };

const mockState = {
  customers: [] as Cust[],
  subs: [] as Sub[],
  sessions: [] as Sess[],
  invoices: [] as Array<{ subscription: string; reason: string }>,
  docs: {} as Record<string, Record<string, unknown>>,
  stripeWrites: [] as Array<{ method: string; args: unknown[] }>,
  firestoreWrites: [] as Array<{ op: string; path: string; data?: unknown }>,
  analytics: [] as unknown[],
  /** When set, `subscriptions.list` returns this, whatever customer was asked for. */
  listOverride: null as Sub[] | null,
};
const copy = <T,>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
const intervalOf = (priceId: string) => (priceId.endsWith("_y") ? "year" : "month");

function mockOnlyKeys(method: string, params: Record<string, unknown>, allowed: string[]) {
  for (const k of Object.keys(params)) if (!allowed.includes(k)) throw new Error(`Received unknown parameter: ${k} (${method})`);
}
/** Any method that is not modelled is itself a finding: record it and throw. */
function mockStrict<T extends object>(target: T, path: string): T {
  return new Proxy(target, {
    get(t, prop) {
      if (prop in t || typeof prop === "symbol" || prop === "then") return (t as Record<PropertyKey, unknown>)[prop];
      mockState.stripeWrites.push({ method: `UNMODELLED ${path}.${String(prop)}`, args: [] });
      throw new Error(`Unmodelled Stripe access: ${path}.${String(prop)}`);
    },
  });
}

jest.mock("@/lib/stripe/client", () => {
  const S = mockState;
  const missing = (what: string) => Object.assign(new Error(`No such ${what}`), { code: "resource_missing", statusCode: 404 });
  return {
    stripe: mockStrict(
      {
        prices: mockStrict({ retrieve: async (id: string) => ({ id, active: true, recurring: { interval: intervalOf(id), interval_count: 1 } }) }, "prices"),
        customers: mockStrict(
          {
            search: async (p: { query: string; limit?: number }) => {
              mockOnlyKeys("customers.search", p, ["query", "limit", "page"]);
              const m = /^metadata\['firebaseUid'\]:'([^']+)'$/.exec(p.query);
              if (!m) throw new Error(`Unsupported search query: ${p.query}`);
              return { data: copy(S.customers.filter((c) => c.metadata.firebaseUid === m[1])), has_more: false, next_page: null };
            },
            retrieve: async (id: string) => {
              const c = S.customers.find((x) => x.id === id);
              if (!c) throw missing("customer");
              return copy(c);
            },
            create: async (p: { email: string; metadata: Meta }, o?: unknown) => {
              S.stripeWrites.push({ method: "customers.create", args: [copy(p), o] });
              const c = { id: `cus_new_${S.customers.length}`, metadata: copy(p.metadata) };
              S.customers.push(c);
              return copy(c);
            },
          },
          "customers"
        ),
        subscriptions: mockStrict(
          {
            list: async (p: { customer: string; status?: string; limit?: number; starting_after?: string }) => {
              mockOnlyKeys("subscriptions.list", p, ["customer", "status", "limit", "starting_after"]);
              if (S.listOverride) return { data: copy(S.listOverride), has_more: false };
              const idOf = (s: Sub) => (typeof s.customer === "string" ? s.customer : s.customer.id);
              return { data: copy(S.subs.filter((s) => idOf(s) === p.customer && (p.status === "all" || s.status !== "canceled"))), has_more: false };
            },
            update: async (id: string, p: { items?: Array<{ id?: string; price: string; quantity?: number }>; metadata?: Meta; proration_behavior?: string }) => {
              S.stripeWrites.push({ method: "subscriptions.update", args: [id, copy(p)] });
              mockOnlyKeys("subscriptions.update", p, ["items", "metadata", "proration_behavior"]);
              const s = S.subs.find((x) => x.id === id);
              if (!s) throw missing("subscription");
              for (const change of p.items ?? []) {
                mockOnlyKeys("subscriptions.update items", change, ["id", "price", "quantity"]);
                const item = s.items!.data.find((i) => i.id === change.id);
                if (!item) throw missing("subscription item");
                const changed = item.price?.id !== change.price;
                // As documented by Stripe: a price change sets the quantity to 1 unless one is sent.
                item.quantity = change.quantity ?? (changed ? 1 : item.quantity);
                item.price = { id: change.price, recurring: { interval: intervalOf(change.price), interval_count: 1 } };
                if (changed && p.proration_behavior === "always_invoice") S.invoices.push({ subscription: id, reason: "subscription_update" });
              }
              s.metadata = { ...(s.metadata ?? {}), ...(p.metadata ?? {}) };
              return copy(s);
            },
          },
          "subscriptions"
        ),
        checkout: mockStrict(
          {
            sessions: mockStrict(
              {
                list: async (p: { customer: string; status?: string }) => {
                  mockOnlyKeys("checkout.sessions.list", p, ["customer", "status", "limit", "starting_after"]);
                  return { data: copy(S.sessions.filter((x) => x.customer === p.customer && x.status === p.status)), has_more: false };
                },
                create: async (p: Record<string, unknown>, o?: unknown) => {
                  S.stripeWrites.push({ method: "checkout.sessions.create", args: [copy(p), o] });
                  mockOnlyKeys("checkout.sessions.create", p, ["customer", "mode", "payment_method_types", "line_items", "success_url", "cancel_url", "metadata", "subscription_data"]);
                  const n = S.sessions.length + 1;
                  const sess = { ...copy(p), id: `cs_${n}`, status: "open", url: `https://checkout.stripe.test/cs_${n}`, expires_at: Math.floor(Date.now() / 1000) + 86_400 } as unknown as Sess;
                  S.sessions.push(sess);
                  return copy(sess);
                },
              },
              "checkout.sessions"
            ),
          },
          "checkout"
        ),
      },
      "stripe"
    ),
  };
});

let mockTxQueue: Promise<unknown> = Promise.resolve();
jest.mock("@/lib/firebase/admin", () => {
  type Doc = Record<string, unknown>;
  const S = mockState;
  const write = (op: "set" | "merge" | "update" | "delete", path: string, data?: Doc) => {
    S.firestoreWrites.push({ op, path, data });
    if (op === "delete") delete S.docs[path];
    else S.docs[path] = op === "set" ? { ...data } : { ...(S.docs[path] ?? {}), ...data };
  };
  const ref = (path: string) => ({
    path,
    get: async () => ({ exists: S.docs[path] !== undefined, data: () => copy(S.docs[path]) }),
    set: async (d: Doc, o?: { merge?: boolean }) => write(o?.merge ? "merge" : "set", path, d),
    update: async (d: Doc) => write("update", path, d),
    delete: async () => write("delete", path),
  });
  type Ref = ReturnType<typeof ref>;
  return {
    adminDb: {
      collection: (c: string) => ({ doc: (id: string) => ref(`${c}/${id}`) }),
      runTransaction: async (fn: (t: unknown) => Promise<unknown>) => {
        const run = mockTxQueue.then(async () => {
          const pending: Array<() => void> = [];
          const result = await fn({
            get: (r: Ref) => r.get(),
            set: (r: Ref, d: Doc, o?: { merge?: boolean }) => pending.push(() => write(o?.merge ? "merge" : "set", r.path, d)),
            update: (r: Ref, d: Doc) => pending.push(() => write("update", r.path, d)),
            delete: (r: Ref) => pending.push(() => write("delete", r.path)),
          });
          pending.forEach((p) => p());
          return result;
        });
        mockTxQueue = run.catch(() => undefined);
        return run;
      },
    },
  };
});

const UID = "uid_cp";
const OTHER_UID = "uid_someone_else";
const CC_UID = "uid_in_codecheck_project";
jest.mock("@/lib/auth/resolveRequestIdentity", () => ({ resolveRequestIdentity: async () => ({ status: "authenticated", uid: "uid_cp", source: "bearer" }) }));
jest.mock("@/lib/auth/identityResolutionTelemetry", () => ({ logIdentityResolutionFailure: jest.fn() }));
jest.mock("@/lib/posthog-server", () => ({ getPostHogClient: () => ({ capture: (e: unknown) => mockState.analytics.push(e), flush: async () => undefined }) }));
jest.mock("@/lib/logger", () => ({ logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import type { NextRequest } from "next/server";
import { POST } from "../route";
import { STRIPE_PRICE_TO_PLAN } from "@/lib/billing/planConfig";
import { logger } from "@/lib/logger";

const CUS = "cus_mine";
const CC_PRICE = "price_codecheck_silver_m";
const RETIRED = "price_retired_full_y";
const LEASE = `billingCheckoutLeases/${UID}`;
const USER = `users/${UID}`;
const PRICE_LIST = { ...STRIPE_PRICE_TO_PLAN };

const item = (priceId: string | null, id = "si_1"): Item => ({ id, quantity: 1, price: priceId === null ? null : { id: priceId, recurring: { interval: intervalOf(priceId), interval_count: 1 } } });
const sub = (o: Partial<Sub> & { price?: string | null } = {}): Sub => {
  const { price = CC_PRICE, ...rest } = o;
  return { id: "sub_1", customer: CUS, status: "active", metadata: {}, items: { data: [item(price)], has_more: false }, ...rest };
};
const ours = (price: string, o: Partial<Sub> = {}) => sub({ price, metadata: { firebaseUid: UID, email: "c@example.test", targetPlan: price.includes("full") ? "full" : "lite" }, ...o });

/** `bound`: the customer id is stored on the user. `unbound`: it is only discoverable by its uid marker. */
type Binding = "bound" | "unbound";
function given(subs: Sub[], binding: Binding = "bound", user: Record<string, unknown> = {}) {
  mockState.customers = [{ id: CUS, metadata: { firebaseUid: UID } }];
  mockState.subs = subs;
  mockState.docs = { [USER]: { email: "c@example.test", plan: "free", ...(binding === "bound" ? { stripeCustomerId: CUS } : {}), ...user } };
}
async function buy(planId = "full", interval = "month", extra: Record<string, unknown> = {}) {
  const req = { json: async () => ({ planId, interval, ...extra }), nextUrl: { origin: "https://app.test" }, headers: { get: () => null } } as unknown as NextRequest;
  const res = await POST(req);
  return { status: res.status, body: await res.json() };
}
const world = () => copy({ customers: mockState.customers, subs: mockState.subs, sessions: mockState.sessions, invoices: mockState.invoices, docs: mockState.docs });

/** Runs requests that must all be refused and proves that nothing at all changed. */
async function refusedWithoutTrace(run: () => Promise<Array<{ status: number; body: { code?: string; url?: string } }>>) {
  const before = world();
  const results = await run();
  for (const r of results) {
    expect(r.status).toBe(409);
    expect(r.body.url).toBeUndefined();
  }
  expect(mockState.stripeWrites).toEqual([]);
  expect(mockState.analytics).toEqual([]);
  // The per-user request lock is taken and released on every request. Nothing else may be written.
  expect(mockState.firestoreWrites.filter((w) => w.path !== LEASE)).toEqual([]);
  expect(world()).toEqual(before); // also proves that the lock is gone
  return results;
}
async function refusedAs(reason: string, planId = "full", interval = "month") {
  const [r] = await refusedWithoutTrace(async () => [await buy(planId, interval)]);
  expect(r.body.code).toBe("subscription_ownership_unverified");
  expect((r.body as { error?: string }).error).toMatch(/no changes.*contact support/i);
  expect(logger.error).toHaveBeenCalledWith("[billing] checkout_subscription_ownership_unverified", expect.objectContaining({ reason }));
}
const updates = () => mockState.stripeWrites.filter((w) => w.method === "subscriptions.update");
async function changedTo(priceId: string, planId: string, interval: string) {
  const r = await buy(planId, interval);
  expect(r.status).toBe(200);
  expect(r.body.upgraded).toBe(true);
  expect(mockState.stripeWrites.map((w) => w.method)).toEqual(["subscriptions.update"]);
  expect(mockState.subs[0].items!.data.map((i) => i.price!.id)).toEqual([priceId]);
  expect(mockState.invoices).toHaveLength(1);
}

beforeEach(() => {
  Object.assign(mockState, { customers: [], subs: [], sessions: [], invoices: [], docs: {}, stripeWrites: [], firestoreWrites: [], analytics: [], listOverride: null });
  Object.assign(STRIPE_PRICE_TO_PLAN, PRICE_LIST);
  (logger.error as jest.Mock).mockClear();
});

const BINDINGS: Binding[] = ["bound", "unbound"];

describe("case 1: a CodeCheck customer buys ConvergePanel", () => {
  it.each(BINDINGS.flatMap((b) => ["active", "trialing", "past_due"].map((s) => [b, s] as const)))(
    "%s customer, %s CodeCheck subscription: refused, nothing changed",
    async (binding, status) => {
      given([sub({ status, metadata: { firebaseUid: UID } })], binding);
      await refusedAs("unrecognized_price");
    }
  );

  it.each([
    ["written by CodeCheck's current checkout", { firebaseUid: CC_UID }, "uid_mismatch"],
    ["written by CodeCheck's older checkout", { userId: CC_UID, email: "c@example.test", plan: "individual" }, "unrecognized_price"],
    ["absent", {}, "unrecognized_price"],
  ])("CodeCheck metadata %s: refused", async (_n, metadata, reason) => {
    given([sub({ metadata: metadata as Meta })], "unbound");
    await refusedAs(reason);
  });

  it("an ended CodeCheck subscription does not block a new purchase, and is not touched", async () => {
    given([sub({ status: "canceled" })]);
    const before = copy(mockState.subs);
    const r = await buy();
    expect(r.status).toBe(200);
    expect(mockState.stripeWrites.map((w) => w.method)).toEqual(["checkout.sessions.create"]);
    expect(mockState.subs).toEqual(before);
  });
});

describe("case 2: a ConvergePanel customer buys CodeCheck (only what this repository controls; CodeCheck's own route is not covered)", () => {
  it("a new purchase carries only a listed price and exactly our three metadata keys", async () => {
    given([]);
    await buy("lite", "year");
    const [params] = mockState.stripeWrites[0].args as [{ line_items: unknown; metadata: Meta; subscription_data: { metadata: Meta } }];
    expect(params.line_items).toEqual([{ price: "price_lite_y", quantity: 1 }]);
    const expected = { firebaseUid: UID, email: "c@example.test", targetPlan: "lite" };
    expect(params.metadata).toEqual(expected);
    expect(params.subscription_data.metadata).toEqual(expected);
  });

  it("a plan change writes only a listed price and adds no other key", async () => {
    given([sub({ price: "price_lite_m", metadata: {} })]);
    await changedTo("price_full_y", "full", "year");
    expect(mockState.subs[0].metadata).toEqual({ firebaseUid: UID, email: "c@example.test", targetPlan: "full" });
  });

  it("a ConvergePanel subscription that was changed to a CodeCheck price is not changed back", async () => {
    // Our plan marker survives because Stripe merges metadata.
    given([sub({ metadata: { firebaseUid: CC_UID, email: "c@example.test", targetPlan: "full" } })]);
    await refusedAs("uid_mismatch");
  });
});

describe("case 3: a customer who holds both products", () => {
  it.each([[0], [1]])("both live on one Stripe customer (order %i): refused, nothing changed", async (order) => {
    const both = [ours("price_lite_m"), sub({ id: "sub_cc" })];
    for (const binding of BINDINGS) {
      given(order ? [...both].reverse() : both, binding);
      const [r] = await refusedWithoutTrace(async () => [await buy()]);
      expect(r.body.code).toBe("multiple_entitlement_subscriptions");
    }
  });

  it("each product on its own Stripe customer: ConvergePanel changes, CodeCheck does not", async () => {
    given([ours("price_lite_m"), sub({ id: "sub_cc", customer: "cus_cc", metadata: { firebaseUid: CC_UID } })]);
    mockState.customers.push({ id: "cus_cc", metadata: { firebaseUid: CC_UID } });
    const codecheck = copy(mockState.subs[1]);
    await changedTo("price_full_m", "full", "month");
    expect(mockState.subs[1]).toEqual(codecheck);
  });

  it("two customers of this user, one holding each product: refused, nothing changed", async () => {
    given([ours("price_lite_m"), sub({ id: "sub_cc", customer: "cus_cc" })]);
    mockState.customers.push({ id: "cus_cc", metadata: { firebaseUid: UID } });
    const [r] = await refusedWithoutTrace(async () => [await buy()]);
    expect(r.body.code).toBe("cross_customer_entitlement_subscriptions");
  });

  it("ConvergePanel ended, CodeCheck live: the CodeCheck one is not used instead", async () => {
    given([ours("price_lite_m", { id: "sub_old", status: "canceled" }), sub()]);
    await refusedAs("unrecognized_price");
  });

  it("CodeCheck ended, ConvergePanel live: the plan change works", async () => {
    given([ours("price_lite_m"), sub({ id: "sub_cc", status: "canceled" })]);
    await changedTo("price_full_m", "full", "month");
  });
});

describe("case 4: missing or inconsistent product information", () => {
  const cases: Array<[string, Sub, string]> = [
    ["no items", sub({ items: { data: [], has_more: false } }), "no_items"],
    ["item list absent", sub({ items: undefined }), "no_items"],
    ["item without a price, valid markers", sub({ price: null, metadata: { firebaseUid: UID, targetPlan: "full" } }), "missing_price"],
    ["our price beside a CodeCheck price", sub({ items: { data: [item("price_lite_m"), item(CC_PRICE, "si_2")], has_more: false }, metadata: { firebaseUid: UID, targetPlan: "lite" } }), "multiple_items"],
    ["more items than Stripe returned", sub({ items: { data: [item("price_lite_m")], has_more: true } }), "multiple_items"],
    ["our price, a plan marker we never write", sub({ price: "price_lite_m", metadata: { firebaseUid: UID, targetPlan: "team" } }), "invalid_plan_marker"],
    ["unlisted price, plan marker but no uid", sub({ price: RETIRED, metadata: { targetPlan: "full" } }), "unrecognized_price"],
    ["unlisted price, uid but no plan marker", sub({ price: RETIRED, metadata: { firebaseUid: UID } }), "unrecognized_price"],
    ["unlisted price, metadata null", sub({ price: RETIRED, metadata: null }), "unrecognized_price"],
  ];
  it.each(cases.flatMap(([n, s, r]) => BINDINGS.map((b) => [n, b, s, r] as const)))("%s (%s): refused", async (_n, binding, s, reason) => {
    given([copy(s)], binding);
    await refusedAs(reason);
  });

  it("the price list is not loaded: refused, even for our own price with valid markers", async () => {
    given([ours("price_lite_m")], "unbound");
    for (const k of Object.keys(STRIPE_PRICE_TO_PLAN)) delete STRIPE_PRICE_TO_PLAN[k];
    await refusedAs("price_list_unavailable");
  });

  it("the price list is loaded without the requested price: a retired price is not accepted on its marker", async () => {
    given([ours(RETIRED)], "unbound");
    delete STRIPE_PRICE_TO_PLAN.price_full_m;
    await refusedAs("price_list_unavailable");
  });

  it.each(BINDINGS)("the price list maps the requested price to our other plan (%s): refused", async (binding) => {
    given([ours("price_lite_m")], binding);
    STRIPE_PRICE_TO_PLAN.price_full_m = "lite";
    await refusedAs("price_list_unavailable");
  });
});

describe("case 5: incorrect subscription identifiers", () => {
  it("a stored subscription id that points elsewhere is not used", async () => {
    given([ours("price_lite_m", { id: "sub_live" }), sub({ id: "sub_cc", customer: "cus_cc" })], "bound", { stripeSubscriptionId: "sub_cc" });
    await changedTo("price_full_m", "full", "month");
    expect(updates()[0].args[0]).toBe("sub_live");
  });

  it("a stored subscription id naming the CodeCheck subscription does not establish ownership", async () => {
    given([sub()], "bound", { stripeSubscriptionId: "sub_1", plan: "full", planFromStripe: "5_models" });
    await refusedAs("unrecognized_price");
  });

  it("identifiers sent in the request are ignored", async () => {
    given([ours("price_lite_m"), sub({ id: "sub_cc", customer: "cus_cc" })]);
    const r = await buy("full", "month", { subscriptionId: "sub_cc", stripeSubscriptionId: "sub_cc", customerId: "cus_cc", priceId: CC_PRICE });
    expect(r.status).toBe(200);
    expect(updates().map((w) => w.args[0])).toEqual(["sub_1"]);
    expect(mockState.subs[0].items!.data[0].price!.id).toBe("price_full_m");
  });
});

describe("case 6: another customer's or user's subscription", () => {
  it.each([["as an id", "cus_other"], ["as an object", { id: "cus_other" }]])("a returned subscription that names another customer (%s): refused", async (_n, customer) => {
    given([], "unbound");
    mockState.listOverride = [ours("price_lite_m", { customer })];
    await refusedAs("customer_mismatch");
  });

  it.each([["null", null], ["absent", undefined], ["an object without an id", {}]])("a returned subscription whose customer is %s: refused", async (_n, customer) => {
    given([], "unbound");
    mockState.listOverride = [{ ...ours("price_lite_m"), customer } as unknown as Sub];
    await refusedAs("customer_mismatch");
  });

  it("the customer as an expanded object is accepted when it is the right one", async () => {
    given([ours("price_lite_m", { customer: { id: CUS } })]);
    await changedTo("price_full_m", "full", "month");
  });

  it.each([
    ["firebaseUid", { firebaseUid: OTHER_UID, targetPlan: "lite" }],
    ["firebase_uid", { firebase_uid: OTHER_UID, targetPlan: "lite" }],
    ["one of two uids", { firebaseUid: UID, firebase_uid: OTHER_UID, targetPlan: "lite" }],
  ])("our price, but %s names another user: refused", async (_n, metadata) => {
    for (const binding of BINDINGS) {
      given([sub({ price: "price_lite_m", metadata: metadata as Meta })], binding);
      await refusedAs("uid_mismatch");
    }
  });

  it("a stored customer that belongs to another user: refused", async () => {
    given([ours("price_lite_m", { customer: "cus_other" })]);
    mockState.customers = [{ id: "cus_other", metadata: { firebaseUid: OTHER_UID } }];
    mockState.docs[USER].stripeCustomerId = "cus_other";
    const [r] = await refusedWithoutTrace(async () => [await buy()]);
    expect(r.body.code).toBe("billing_identity_mismatch");
  });

  it("a user or workspace id in the request does not change whose subscription is used", async () => {
    given([ours("price_lite_m"), ours("price_lite_m", { id: "sub_other", customer: "cus_other" })]);
    mockState.customers.push({ id: "cus_other", metadata: { firebaseUid: OTHER_UID } });
    const other = copy(mockState.subs[1]);
    await buy("full", "month", { uid: OTHER_UID, workspaceId: "ws_other" });
    expect(updates().map((w) => w.args[0])).toEqual(["sub_1"]);
    expect(mockState.subs[1]).toEqual(other);
  });
});

describe("case 7: duplicate requests", () => {
  it("repeated requests against a CodeCheck subscription are all refused", async () => {
    given([sub()], "unbound");
    await refusedWithoutTrace(async () => [await buy(), await buy(), await buy("lite", "year")]);
  });

  it("the same plan change twice: one update, one invoice", async () => {
    given([ours("price_lite_m")]);
    expect((await buy()).body.upgraded).toBe(true);
    expect((await buy()).body.unchanged).toBe(true);
    expect(updates()).toHaveLength(1);
    expect(mockState.invoices).toHaveLength(1);
  });

  it("the same new purchase twice: one checkout session", async () => {
    given([]);
    const [a, b] = [await buy(), await buy()];
    expect(b.body.url).toBe(a.body.url);
    expect(mockState.sessions).toHaveLength(1);
  });
});

describe("case 8: concurrent requests", () => {
  it.each(BINDINGS)("%s customer with a CodeCheck subscription: all refused", async (binding) => {
    given([sub()], binding);
    const results = await refusedWithoutTrace(() => Promise.all([buy(), buy(), buy("lite", "year")]));
    expect(results.map((r) => r.body.code).sort()).toEqual(["checkout_in_progress", "checkout_in_progress", "subscription_ownership_unverified"]);
  });

  it("our own subscription: one change, one invoice, the other request is told to wait", async () => {
    given([ours("price_lite_m")]);
    const results = await Promise.all([buy(), buy()]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(updates()).toHaveLength(1);
    expect(mockState.invoices).toHaveLength(1);
  });
});

describe("case 9: genuine ConvergePanel plan changes still work", () => {
  const changes = ["price_lite_m", "price_lite_y", "price_full_m", "price_full_y"].flatMap((from) =>
    ([["price_lite_m", "lite", "month"], ["price_lite_y", "lite", "year"], ["price_full_m", "full", "month"], ["price_full_y", "full", "year"]] as const)
      .filter(([to]) => to !== from)
      .map(([to, plan, interval]) => [from, to, plan, interval] as const)
  );
  it.each(changes)("%s to %s", async (from, to, plan, interval) => {
    given([ours(from)]);
    await changedTo(to, plan, interval);
  });

  it.each(["active", "trialing", "past_due"])("a %s subscription", async (status) => {
    given([ours("price_lite_m", { status })]);
    await changedTo("price_full_m", "full", "month");
  });

  it.each([["empty", {}], ["null", null], ["older uid key only", { firebase_uid: UID }]])("our price with metadata %s", async (_n, metadata) => {
    given([sub({ price: "price_full_y", metadata: metadata as Meta | null })]);
    await changedTo("price_lite_m", "lite", "month");
  });

  it("a plan marker left behind by an earlier plan does not block the change", async () => {
    given([sub({ price: "price_full_m", metadata: { firebaseUid: UID, targetPlan: "lite" } })]);
    await changedTo("price_full_y", "full", "year");
  });

  it.each([["firebaseUid"], ["firebase_uid"]])("a retired price with our plan marker and %s", async (key) => {
    given([sub({ price: RETIRED, metadata: { [key]: UID, targetPlan: "full" } })]);
    await changedTo("price_full_y", "full", "year");
  });

  it("a discovered customer is stored once the subscription is confirmed as ours", async () => {
    given([ours("price_lite_m")], "unbound");
    await changedTo("price_full_m", "full", "month");
    expect(mockState.docs[USER].stripeCustomerId).toBe(CUS);
  });
});

describe("known older defect, not fixed here", () => {
  it("CHARACTERIZATION (L-1): a plan change sends no quantity, so a quantity of 3 becomes 1", async () => {
    given([ours("price_lite_m", { items: { data: [{ ...item("price_lite_m"), quantity: 3 }], has_more: false } })]);
    await changedTo("price_full_m", "full", "month");
    expect((updates()[0].args[1] as { items: unknown }).items).toEqual([{ id: "si_1", price: "price_full_m" }]);
    expect(mockState.subs[0].items!.data[0].quantity).toBe(1);
  });
});

describe("case 10: a refusal causes no invoice, subscription change or entitlement change", () => {
  // Every refusal in this file goes through `refusedWithoutTrace`. This block
  // proves that the check itself can fail: each kind of write is seen by it.
  it.each<[string, () => unknown]>([
    ["a Stripe write", () => mockState.stripeWrites.push({ method: "subscriptions.update", args: [] })],
    ["an invoice", () => mockState.invoices.push({ subscription: "sub_1", reason: "x" })],
    ["a changed subscription", () => { mockState.subs[0].items!.data[0].price!.id = "price_full_m"; }],
    ["a stored customer id", () => { mockState.docs[USER].stripeCustomerId = CUS; }],
    ["a changed plan", () => { mockState.docs[USER].plan = "full"; }],
    ["a write that ends in the same state", () => mockState.firestoreWrites.push({ op: "update", path: USER })],
    ["a lock left behind", () => { mockState.docs[LEASE] = { uid: UID }; }],
    ["an analytics event", () => mockState.analytics.push({})],
  ])("the no-trace check detects %s", async (_n, tamper) => {
    given([sub()], "unbound");
    await expect(refusedWithoutTrace(async () => { const r = await buy(); tamper(); return [r]; })).rejects.toThrow();
  });

  it("a paid user's stored plan is unchanged by a refusal", async () => {
    given([sub()], "bound", { plan: "full", planFromStripe: "5_models", subscriptionStatus: "active", monthlyLimit: 150 });
    await refusedAs("unrecognized_price", "lite", "month");
  });
});
