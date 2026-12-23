/**
 * Checkout may change an existing subscription in place only when that
 * subscription is positively established as this user's ConvergePanel one. The
 * Stripe account is shared with another product, and a customer can hold
 * subscriptions of either.
 *
 * The default is the opposite of the webhook's. The webhook treats anything
 * unclear as ours, so that nobody keeps paid access because an event was
 * ignored. Checkout moves money, so anything unclear is refused.
 *
 * Pure, zero I/O, never throws.
 */

import type Stripe from "stripe";
import { getPlanIdFromPriceId } from "./planConfig";
import { readLegacyPlanMetadata, type LegacyPaidPlanId } from "./legacyPlanMetadata";

export type CheckoutOwnershipRefusal =
  /** The loaded price list does not map the requested price to the requested plan, so it cannot be used to recognise ours. */
  | "price_list_unavailable"
  | "customer_mismatch"
  | "uid_mismatch"
  | "no_items"
  | "multiple_items"
  | "missing_price"
  /** A `targetPlan` that checkout never writes. */
  | "invalid_plan_marker"
  /** Not a listed price, and not provably a retired one of ours. */
  | "unrecognized_price";

export type CheckoutOwnership = { ok: true } | { ok: false; reason: CheckoutOwnershipRefusal };

const refuse = (reason: CheckoutOwnershipRefusal): CheckoutOwnership => ({ ok: false, reason });

export function verifyCheckoutSubscriptionOwnership(args: {
  subscription: Stripe.Subscription;
  uid: string;
  customerId: string;
  requested: { planId: LegacyPaidPlanId; priceId: string };
}): CheckoutOwnership {
  const { subscription, uid, customerId, requested } = args;

  if (getPlanIdFromPriceId(requested.priceId) !== requested.planId) return refuse("price_list_unavailable");

  const holder = typeof subscription.customer === "string" ? subscription.customer : subscription.customer?.id;
  if (holder !== customerId) return refuse("customer_mismatch");

  const metadata = subscription.metadata ?? {};
  const uidMarkers = [metadata.firebaseUid, metadata.firebase_uid].filter(Boolean);
  if (uidMarkers.some((marker) => marker !== uid)) return refuse("uid_mismatch");

  const items = subscription.items?.data ?? [];
  if (items.length === 0) return refuse("no_items");
  if (items.length > 1 || subscription.items.has_more) return refuse("multiple_items");
  const priceId = items[0]?.price?.id;
  if (!priceId) return refuse("missing_price");

  // "lite" on a "full" price is not a contradiction about ownership: both are
  // ours, and the price already takes precedence everywhere the plan is read.
  const planMarker = readLegacyPlanMetadata(subscription);
  if (metadata.targetPlan && planMarker === null) return refuse("invalid_plan_marker");

  if (getPlanIdFromPriceId(priceId) !== null) return { ok: true };

  // A retired price is no longer listed. Checkout has always written the plan
  // marker and the uid together, so both are required to recognise one.
  if (planMarker !== null && uidMarkers.length > 0) return { ok: true };
  return refuse("unrecognized_price");
}
