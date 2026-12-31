import { processPaidSession } from "./service.js";

const PAYMENT_SESSION_EVENTS = new Set([
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.expired",
]);

/**
 * Apply a verified Stripe webhook event. Additive/optional companion to the
 * protected return verification (`GET /api/payments/verify`), which remains
 * unchanged. Processing is idempotent:
 *  - Events are deduplicated by Stripe event id (`stripeWebhookEvents`).
 *  - `processPaidSession` itself atomically claims payment/order/listing state,
 *    so a replay under a different event id is a safe no-op.
 */
export async function handleStripeWebhookEvent(db, event) {
  const events = db.collection("stripeWebhookEvents");
  const payments = db.collection("payments");
  const now = new Date();

  try {
    // Use the Stripe event id as `_id` so deduplication relies only on MongoDB's
    // built-in unique _id index and works even before ensureIndexes has run.
    await events.insertOne({
      _id: event.id,
      eventId: event.id,
      type: event.type,
      status: "processing",
      createdAt: now,
      updatedAt: now,
    });
  } catch (error) {
    if (error?.code === 11000) {
      return { received: true, duplicate: true };
    }
    throw error;
  }

  try {
    let result = { received: true, ignored: true, reason: "unhandled_event_type" };

    if (PAYMENT_SESSION_EVENTS.has(event.type)) {
      const session = event.data?.object;
      const sessionId = typeof session?.id === "string" ? session.id : "";
      if (!sessionId) {
        result = { received: true, ignored: true, reason: "missing_session" };
      } else {
        const payment = await payments.findOne({ checkoutSessionId: sessionId });
        if (!payment) {
          result = { received: true, ignored: true, reason: "unknown_session" };
        } else if (session.metadata?.orderId && String(payment.orderId) !== String(session.metadata.orderId)) {
          console.error(`[webhook] session ${sessionId} does not belong to payment ${payment._id}`);
          result = { received: true, ignored: true, reason: "payment_mismatch" };
        } else {
          const summary = await processPaidSession(db, payment, session);
          result = {
            received: true,
            processed: true,
            eventType: event.type,
            alreadyProcessed: Boolean(summary.alreadyProcessed),
            orderStatus: summary.orderStatus,
            paymentStatus: summary.paymentStatus,
          };
        }
      }
    }

    await events.updateOne(
      { eventId: event.id },
      {
        $set: {
          status: "processed",
          processedAt: new Date(),
          updatedAt: new Date(),
          result: result.processed ? "processed" : "ignored",
          reason: result.reason || null,
        },
      },
    );
    return result;
  } catch (error) {
    // Release the dedupe marker so Stripe can retry this event later.
    await events.deleteOne({ eventId: event.id, status: "processing" }).catch(() => {});
    throw error;
  }
}
