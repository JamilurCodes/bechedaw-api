import Stripe from "stripe";
import { env } from "../../config/env.js";
import { serviceUnavailable } from "../../lib/errors.js";

let stripeClient = null;

export function isStripeConfigured() {
  return Boolean(env.stripeSecretKey);
}

export function getStripe() {
  if (!env.stripeSecretKey) {
    throw serviceUnavailable(
      "Online payments are not configured on this server (missing STRIPE_SECRET_KEY).",
      "PAYMENTS_NOT_CONFIGURED",
    );
  }
  if (!stripeClient) {
    stripeClient = new Stripe(env.stripeSecretKey, {
      maxNetworkRetries: 1,
      timeout: 20000,
    });
  }
  return stripeClient;
}

/** Allowlisted, non-sensitive subset of a Stripe Checkout Session for persistence. */
export function sanitizeSession(session) {
  if (!session) return null;
  const pi = session.payment_intent;
  return {
    id: session.id || null,
    object: "checkout.session",
    status: session.status || null,
    payment_status: session.payment_status || null,
    amount_total: session.amount_total ?? null,
    currency: session.currency || null,
    client_reference_id: session.client_reference_id || null,
    payment_intent: typeof pi === "string" ? pi : pi?.id || null,
    mode: session.mode || null,
    livemode: Boolean(session.livemode),
    created: session.created || null,
    metadata: session.metadata || {},
  };
}

export function sanitizeRefund(refund) {
  if (!refund) return null;
  return {
    id: refund.id || null,
    object: "refund",
    status: refund.status || null,
    amount: refund.amount ?? null,
    currency: refund.currency || null,
    reason: refund.reason || null,
    created: refund.created || null,
  };
}
