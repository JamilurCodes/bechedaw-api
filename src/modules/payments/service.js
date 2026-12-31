import { ObjectId } from "mongodb";
import {
  badGateway,
  badRequest,
  conflict,
  forbidden,
  notFound,
} from "../../lib/errors.js";
import { fromMinorUnits } from "../../lib/currency.js";
import { tryObjectId } from "../../lib/ids.js";
import { escapeRegex, parsePagination } from "../../lib/validate.js";
import {
  CHECKOUT_SESSION_TTL_SECONDS,
  NOTIFICATION_TYPES,
  PAYMENT_STATUSES,
  RESERVATION_TTL_MS,
} from "../../lib/constants.js";
import { env } from "../../config/env.js";
import { createNotification, logAudit } from "../../services/notificationService.js";
import { sendOrderEmail } from "../../services/emailService.js";
import { generateOrderNumber, hydrateOrders, releaseListingReservation } from "../orders/service.js";
import { getStripe, isStripeConfigured, sanitizeRefund, sanitizeSession } from "./stripe.js";

const orders = (db) => db.collection("orders");
const payments = (db) => db.collection("payments");
const listings = (db) => db.collection("listings");

const CHECKOUT_SESSION_ID_RE = /^cs_(test|live)_[A-Za-z0-9]{10,200}$/;

function nowPlus(ms) {
  return new Date(Date.now() + ms);
}

async function findContacts(db, ids) {
  const oids = [...new Set(ids)].map((id) => tryObjectId(id)).filter(Boolean);
  const map = new Map();
  if (!oids.length) return map;
  const docs = await db
    .collection("users")
    .find({ _id: { $in: oids } }, { projection: { name: 1, email: 1, businessName: 1 } })
    .toArray();
  for (const doc of docs) map.set(String(doc._id), doc);
  return map;
}

function assertPurchasable(listing, buyerId) {
  if (!listing || listing.archivedAt) {
    throw conflict("This listing is no longer available", "LISTING_UNAVAILABLE");
  }
  if (listing.status === "sold") {
    throw conflict("This listing has already been sold", "LISTING_SOLD");
  }
  if (listing.status !== "approved") {
    throw conflict("This listing is not available for purchase", "LISTING_UNAVAILABLE");
  }
  if (String(listing.sellerId) === String(buyerId)) {
    throw badRequest("You cannot buy your own listing", "SELF_PURCHASE");
  }
}

/** Atomically reserve a single-item listing for one buyer's checkout session. */
function tryReserveListing(db, listingId, orderId, buyerId) {
  const now = new Date();
  return listings(db).findOneAndUpdate(
    {
      _id: listingId,
      status: "approved",
      archivedAt: null,
      $or: [
        { reservation: null },
        { reservation: { $exists: false } },
        { "reservation.orderId": orderId },
        { "reservation.expiresAt": { $lte: now } },
      ],
    },
    {
      $set: {
        reservation: { orderId, buyerId: String(buyerId), expiresAt: nowPlus(RESERVATION_TTL_MS) },
        updatedAt: now,
      },
    },
    { returnDocument: "after" },
  );
}

async function reservationConflictError(db, listingId, buyerId) {
  const listing = await listings(db).findOne({ _id: listingId });
  if (!listing || listing.archivedAt || listing.status === "sold") {
    return conflict("This listing is no longer available", "LISTING_SOLD");
  }
  if (listing.status !== "approved") {
    return conflict("This listing is not available for purchase", "LISTING_UNAVAILABLE");
  }
  if (listing.reservation && new Date(listing.reservation.expiresAt).getTime() > Date.now()) {
    if (String(listing.reservation.buyerId) === String(buyerId)) {
      return conflict(
        "You already have a checkout in progress for this listing. Please finish or cancel it first.",
        "CHECKOUT_IN_PROGRESS",
      );
    }
    return conflict(
      "Another buyer is currently checking out this listing. Please try again in a few minutes.",
      "LISTING_RESERVED",
    );
  }
  return conflict("This listing could not be reserved right now. Please try again.", "LISTING_UNAVAILABLE");
}

/**
 * Reuse one eligible pending order per (buyer, listing), or create one.
 * Reservation guarantees that no two buyers can hold an active checkout for the
 * same single-item listing at the same time.
 */
async function getOrCreatePendingOrder(db, listing, buyer, shippingAddress) {
  const now = new Date();
  const existing = await orders(db).findOne(
    { buyerId: String(buyer.id), listingId: listing._id, status: "pending", paymentStatus: "pending" },
    { sort: { createdAt: -1 } },
  );

  if (existing) {
    const reserved = await tryReserveListing(db, listing._id, existing._id, buyer.id);
    if (!reserved) throw await reservationConflictError(db, listing._id, buyer.id);
    if (shippingAddress) {
      await orders(db).updateOne(
        { _id: existing._id },
        { $set: { shippingAddress, updatedAt: now } },
      );
      existing.shippingAddress = shippingAddress;
    }
    return { order: existing, reused: true };
  }

  const orderId = new ObjectId();
  const reserved = await tryReserveListing(db, listing._id, orderId, buyer.id);
  if (!reserved) throw await reservationConflictError(db, listing._id, buyer.id);

  const amountMinor = listing.priceMinor;
  const currency = listing.currency || env.platformCurrency;
  const doc = {
    _id: orderId,
    orderNumber: generateOrderNumber(),
    buyerId: String(buyer.id),
    sellerId: String(listing.sellerId),
    listingId: listing._id,
    listingSnapshot: {
      listingId: listing._id,
      title: listing.title,
      image: Array.isArray(listing.images) ? listing.images[0] || null : null,
      priceMinor: amountMinor,
      currency,
      condition: listing.condition || null,
    },
    amountMinor,
    currency,
    status: "pending",
    paymentStatus: "pending",
    shippingAddress,
    checkoutAttempts: 0,
    timeline: [{ status: "pending", at: now, by: "buyer" }],
    createdAt: now,
    updatedAt: now,
  };
  try {
    await orders(db).insertOne(doc);
  } catch (error) {
    await releaseListingReservation(db, listing._id, orderId);
    throw error;
  }
  return { order: doc, reused: false };
}

function buildMetadata(order, listing) {
  return {
    orderId: String(order._id),
    orderNumber: String(order.orderNumber || ""),
    listingId: String(order.listingId),
    buyerId: String(order.buyerId),
    sellerId: String(order.sellerId),
    currency: String(order.currency),
    productTitle: String(listing?.title || order.listingSnapshot?.title || "Bechedaw item").slice(0, 200),
  };
}

async function createStripeSession(db, order, listing, buyer) {
  const stripe = getStripe();
  const metadata = buildMetadata(order, listing);
  const title = metadata.productTitle;
  const session = await stripe.checkout.sessions.create(
    {
      mode: "payment",
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: String(order.currency).toLowerCase(),
            unit_amount: order.amountMinor,
            product_data: {
              name: `Bechedaw purchase: ${title}`.slice(0, 250),
              description: `Pre-owned item from a verified Bechedaw seller · Order ${order.orderNumber}`.slice(0, 500),
            },
          },
        },
      ],
      client_reference_id: String(order._id),
      customer_email: buyer.email || undefined,
      metadata,
      success_url: `${env.clientUrl}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${env.clientUrl}/payment/cancel?orderId=${order._id}&listingId=${order.listingId}`,
      expires_at: Math.floor(Date.now() / 1000) + CHECKOUT_SESSION_TTL_SECONDS,
    },
    { idempotencyKey: `checkout_${order._id}_${order.checkoutAttempts}` },
  );
  return session;
}

async function openExistingSession(db, payment) {
  const stripe = getStripe();
  try {
    return await stripe.checkout.sessions.retrieve(payment.checkoutSessionId);
  } catch (error) {
    if (error?.statusCode === 404 || error?.code === "resource_missing") return null;
    console.error(`[payments] Stripe retrieve failed: ${error?.message || error}`);
    throw badGateway(
      "We couldn't reach Stripe to resume your checkout. Your order is still pending — please try again shortly.",
      "STRIPE_UNAVAILABLE",
    );
  }
}

/** Mark a pending payment attempt failed and cancel the still-pending order. */
async function expirePendingAttempt(db, payment, order, note) {
  const now = new Date();
  const gatewayResponse = {
    ...(payment.gatewayResponse && typeof payment.gatewayResponse === "object" ? payment.gatewayResponse : {}),
    note,
  };
  const updatedPayment = await payments(db).findOneAndUpdate(
    { _id: payment._id, status: "pending" },
    { $set: { status: "failed", updatedAt: now, gatewayResponse } },
    { returnDocument: "after" },
  );
  if (updatedPayment && order) {
    await orders(db).findOneAndUpdate(
      { _id: order._id, status: "pending", paymentStatus: "pending" },
      {
        $set: { status: "cancelled", paymentStatus: "failed", cancelledAt: now, updatedAt: now },
        $push: { timeline: { status: "cancelled", at: now, by: "system", note } },
      },
    );
    await releaseListingReservation(db, order.listingId, order._id);
  }
  return Boolean(updatedPayment);
}

function checkoutResult(order, session, extra = {}) {
  return {
    orderId: String(order._id),
    orderNumber: order.orderNumber,
    sessionId: session.id,
    checkoutUrl: session.url,
    amountMinor: order.amountMinor,
    amount: fromMinorUnits(order.amountMinor, order.currency),
    currency: order.currency,
    ...extra,
  };
}

/**
 * Create (or resume) a Stripe Checkout Session for a listing purchase.
 * The price, currency, seller and buyer all come from the database / verified JWT.
 */
export async function createCheckout(db, buyer, { listingId, shippingAddress }) {
  getStripe(); // fail fast with 503 when payments are not configured
  const listingOid = tryObjectId(listingId);
  if (!listingOid) throw notFound("Listing not found");
  let listing = await listings(db).findOne({ _id: listingOid });
  if (!listing) throw notFound("Listing not found");
  assertPurchasable(listing, buyer.id);

  let { order } = await getOrCreatePendingOrder(db, listing, buyer, shippingAddress);

  // 1) Resume an open Checkout Session for the latest pending attempt, if any.
  const pendingAttempt = await payments(db)
    .find({ orderId: order._id, status: "pending" })
    .sort({ createdAt: -1 })
    .limit(1)
    .next();

  if (pendingAttempt?.checkoutSessionId) {
    const session = await openExistingSession(db, pendingAttempt);
    if (session?.status === "open" && session.url) {
      // Make sure this order still owns the reservation; if not, invalidate the session.
      const reserved = await tryReserveListing(db, listing._id, order._id, buyer.id);
      if (!reserved) {
        try {
          await getStripe().checkout.sessions.expire(session.id);
        } catch {
          /* best effort */
        }
        await expirePendingAttempt(db, pendingAttempt, order, "Reservation taken by another checkout");
        throw await reservationConflictError(db, listing._id, buyer.id);
      }
      return checkoutResult(order, session, { reused: true });
    }
    if (session?.status === "complete" && session.payment_status === "paid") {
      await processPaidSession(db, pendingAttempt, session);
      return {
        orderId: String(order._id),
        orderNumber: order.orderNumber,
        sessionId: session.id,
        checkoutUrl: `${env.clientUrl}/payment/success?session_id=${session.id}`,
        amountMinor: order.amountMinor,
        currency: order.currency,
        reused: true,
        alreadyPaid: true,
      };
    }
    // Session is expired or complete-but-unpaid: it can never be paid now.
    await expirePendingAttempt(
      db,
      pendingAttempt,
      order,
      session?.status === "expired" ? "Checkout session expired" : "Checkout session closed before payment",
    );
    listing = await listings(db).findOne({ _id: listingOid });
    if (!listing) throw notFound("Listing not found");
    assertPurchasable(listing, buyer.id);
    ({ order } = await getOrCreatePendingOrder(db, listing, buyer, shippingAddress));
  }

  // 2) Reuse a pending attempt that has no Stripe session yet (idempotent recovery
  //    after an uncertain network failure), or start a new attempt.
  let attemptDoc = pendingAttempt && !pendingAttempt.checkoutSessionId ? pendingAttempt : null;
  if (attemptDoc) {
    order = await orders(db).findOne({ _id: order._id });
  } else {
    const bumped = await orders(db).findOneAndUpdate(
      { _id: order._id, status: "pending", paymentStatus: "pending" },
      { $inc: { checkoutAttempts: 1 }, $set: { updatedAt: new Date() } },
      { returnDocument: "after" },
    );
    if (!bumped) throw conflict("This order is no longer awaiting payment", "ORDER_NOT_PENDING");
    order = bumped;
    const now = new Date();
    attemptDoc = {
      orderId: order._id,
      buyerId: order.buyerId,
      sellerId: order.sellerId,
      amountMinor: order.amountMinor,
      currency: order.currency,
      method: "stripe_checkout",
      status: "pending",
      attempt: order.checkoutAttempts,
      transactionId: null,
      checkoutSessionId: null,
      gatewayResponse: null,
      createdAt: now,
      updatedAt: now,
    };
    const inserted = await payments(db).insertOne(attemptDoc);
    attemptDoc._id = inserted.insertedId;
  }

  // 3) Ask Stripe for a hosted Checkout Session.
  let session;
  try {
    session = await createStripeSession(db, order, listing, buyer);
  } catch (error) {
    console.error(`[payments] Stripe session create failed: ${error?.type || error?.code || error?.message}`);
    // Keep the pending order & attempt retryable (same idempotency key) but free the
    // listing reservation so a transient Stripe outage cannot lock it for 40 minutes.
    await releaseListingReservation(db, listing._id, order._id);
    throw badGateway(
      "We couldn't start Stripe Checkout right now. Your order is still pending — please try again in a moment.",
      "STRIPE_UNAVAILABLE",
    );
  }
  if (!session?.id || !session.url) {
    await releaseListingReservation(db, listing._id, order._id);
    throw badGateway("Stripe did not return a checkout URL. Please try again.", "STRIPE_UNAVAILABLE");
  }

  try {
    await payments(db).updateOne(
      { _id: attemptDoc._id },
      { $set: { checkoutSessionId: session.id, updatedAt: new Date() } },
    );
  } catch (error) {
    await releaseListingReservation(db, listing._id, order._id);
    throw error;
  }

  return checkoutResult(order, session, { reused: false });
}

/* ---------------------- Paid session processing ---------------------- */

function paymentSummary(order, payment, extra = {}) {
  const paid = payment?.status === "paid" || payment?.status === "refunded";
  return {
    orderId: String(order._id),
    orderNumber: order.orderNumber,
    listingId: String(order.listingId),
    paymentStatus: order.paymentStatus,
    orderStatus: order.status,
    amountMinor: order.amountMinor,
    amount: fromMinorUnits(order.amountMinor, order.currency),
    currency: order.currency,
    transactionId: paid ? payment?.transactionId || null : null,
    receiptAvailable: order.paymentStatus === "paid" && order.status !== "refunded",
    ...extra,
  };
}

async function claimListingForOrder(db, order) {
  const now = new Date();
  const claimed = await listings(db).findOneAndUpdate(
    {
      _id: order.listingId,
      status: "approved",
      archivedAt: null,
      $or: [
        { "reservation.orderId": order._id },
        { reservation: null },
        { reservation: { $exists: false } },
        { "reservation.expiresAt": { $lte: now } },
      ],
    },
    {
      $set: {
        status: "sold",
        soldAt: now,
        soldTo: String(order.buyerId),
        soldOrderId: order._id,
        updatedAt: now,
      },
      $unset: { reservation: "" },
    },
    { returnDocument: "after" },
  );
  if (claimed) return claimed;
  const existing = await listings(db).findOne({ _id: order.listingId });
  if (existing?.status === "sold" && String(existing.soldOrderId) === String(order._id)) {
    return existing;
  }
  return null;
}

async function notifyPaymentSuccess(db, order) {
  const title = order.listingSnapshot?.title || "your item";
  await Promise.all([
    createNotification(db, {
      recipientId: order.buyerId,
      type: NOTIFICATION_TYPES.PAYMENT_SUCCESS,
      title: "Payment successful",
      message: `Your payment for "${title}" was confirmed. Order ${order.orderNumber} is now confirmed.`,
      link: `/dashboard/user/orders/${order._id}`,
      relatedIds: { orderId: String(order._id), listingId: String(order.listingId) },
    }),
    createNotification(db, {
      recipientId: order.sellerId,
      type: NOTIFICATION_TYPES.NEW_ORDER,
      title: "New paid order",
      message: `You have a new paid order (${order.orderNumber}) for "${title}". Please prepare it for shipping.`,
      link: "/dashboard/seller/sales",
      relatedIds: { orderId: String(order._id), listingId: String(order.listingId) },
    }),
  ]);
  const contacts = await findContacts(db, [order.buyerId, order.sellerId]);
  const buyer = contacts.get(String(order.buyerId));
  const seller = contacts.get(String(order.sellerId));
  const amount = `${order.currency} ${fromMinorUnits(order.amountMinor, order.currency).toFixed(2)}`;
  if (buyer?.email) {
    void sendOrderEmail({
      to: buyer.email,
      name: buyer.name || "there",
      title: "Payment confirmed",
      subject: `Payment received for order ${order.orderNumber}`,
      lines: [
        `We received your payment of ${amount} for "${title}".`,
        `Order ${order.orderNumber} is confirmed. You can track it from your Bechedaw dashboard.`,
      ],
    });
  }
  if (seller?.email) {
    void sendOrderEmail({
      to: seller.email,
      name: seller.name || "there",
      title: "You have a new paid order",
      subject: `New paid order ${order.orderNumber}`,
      lines: [
        `You received a new paid order for "${title}" (${amount}).`,
        "Please ship the item and mark the order as shipped from your seller dashboard.",
      ],
    });
  }
}

/**
 * Auto-refund a paid Checkout Session that cannot be fulfilled (e.g. listing was
 * already sold to another buyer, or the order was cancelled before payment landed).
 */
async function autoRefundPaidOrder(db, payment, order, reason) {
  if (!payment.transactionId) {
    console.error(`[payments] cannot auto-refund order ${order._id}: missing payment_intent`);
    return false;
  }
  try {
    const stripe = getStripe();
    const refund = await stripe.refunds.create(
      {
        payment_intent: payment.transactionId,
        reason: "requested_by_customer",
        metadata: { orderId: String(order._id), note: reason.slice(0, 200) },
      },
      { idempotencyKey: `auto_refund_${order._id}` },
    );
    const now = new Date();
    await payments(db).updateOne(
      { _id: payment._id, status: "paid" },
      {
        $set: {
          status: "refunded",
          refundId: refund.id,
          refundedAt: now,
          updatedAt: now,
          gatewayResponse: { ...(payment.gatewayResponse || {}), refund: sanitizeRefund(refund), refundReason: reason },
        },
      },
    );
    await orders(db).updateOne(
      { _id: order._id, paymentStatus: { $ne: "refunded" } },
      {
        $set: { status: "refunded", paymentStatus: "refunded", refundedAt: now, refundReason: reason, updatedAt: now },
        $push: { timeline: { status: "refunded", at: now, by: "system", note: reason } },
      },
    );
    await releaseListingReservation(db, order.listingId, order._id);
    await createNotification(db, {
      recipientId: order.buyerId,
      type: NOTIFICATION_TYPES.PAYMENT_REFUNDED,
      title: "Payment refunded",
      message: `Your payment for order ${order.orderNumber} was refunded automatically because ${reason.toLowerCase()}.`,
      link: `/dashboard/user/orders/${order._id}`,
      relatedIds: { orderId: String(order._id) },
    });
    console.warn(`[payments] auto-refunded order ${order._id}: ${reason}`);
    return true;
  } catch (error) {
    console.error(`[payments] AUTO-REFUND FAILED for order ${order._id}: ${error?.message || error}`);
    try {
      await payments(db).updateOne(
        { _id: payment._id },
        { $set: { "gatewayResponse.autoRefundError": true, "gatewayResponse.autoRefundNote": reason, updatedAt: new Date() } },
      );
    } catch {
      /* ignore */
    }
    return false;
  }
}

/**
 * Apply the trusted result of a Stripe Checkout Session (already fetched from
 * Stripe by the caller). All state changes are atomic & idempotent.
 */
export async function processPaidSession(db, paymentDoc, session) {
  let payment = await payments(db).findOne({ _id: paymentDoc._id });
  if (!payment) throw notFound("Payment record not found");
  const order = await orders(db).findOne({ _id: payment.orderId });
  if (!order) throw notFound("Order not found");

  if (payment.status === "refunded") {
    return paymentSummary(order, payment, { refunded: true });
  }

  if (session.status === "expired") {
    await expirePendingAttempt(db, payment, order, "Checkout session expired");
    const refreshed = await orders(db).findOne({ _id: order._id });
    return paymentSummary(refreshed, payment, { expired: true });
  }

  if (session.payment_status !== "paid") {
    // Never mark an unpaid session as paid. Keep it pending/retryable.
    return paymentSummary(order, payment, { pending: true, unpaid: true, sessionStatus: session.status });
  }

  // ---- Stripe says paid: verify every association before trusting it. ----
  const metadata = session.metadata || {};
  const mismatches = [];
  if (session.client_reference_id !== String(order._id)) mismatches.push("client_reference_id");
  if (metadata.orderId !== String(order._id)) mismatches.push("metadata.orderId");
  if (metadata.listingId !== String(order.listingId)) mismatches.push("metadata.listingId");
  if (metadata.buyerId !== String(order.buyerId) || String(payment.buyerId) !== String(order.buyerId)) mismatches.push("buyerId");
  if (metadata.sellerId !== String(order.sellerId)) mismatches.push("sellerId");
  if (metadata.currency !== payment.currency || metadata.currency !== order.currency) mismatches.push("metadata.currency");
  if (session.currency?.toUpperCase() !== payment.currency) mismatches.push("currency");
  if (session.amount_total !== payment.amountMinor || session.amount_total !== order.amountMinor) mismatches.push("amount");
  if (mismatches.length) {
    console.error(`[payments] verification mismatch for session ${session.id}: ${mismatches.join(", ")}`);
    throw conflict("Payment details did not match this order. No changes were made.", "PAYMENT_MISMATCH");
  }

  const pi = session.payment_intent;
  const transactionId = typeof pi === "string" ? pi : pi?.id;
  if (!transactionId) {
    throw badGateway("Stripe did not return a payment reference. Please retry verification.", "PAYMENT_REFERENCE_MISSING");
  }

  const now = new Date();
  // 1) Atomically claim the pending/failed payment record -> paid.
  let paidPayment = await payments(db).findOneAndUpdate(
    { _id: payment._id, status: { $in: ["pending", "failed"] } },
    {
      $set: {
        status: "paid",
        transactionId,
        paidAt: now,
        updatedAt: now,
        gatewayResponse: sanitizeSession(session),
      },
    },
    { returnDocument: "after" },
  );

  let firstProcessing = false;
  if (paidPayment) {
    firstProcessing = true;
  } else {
    paidPayment = await payments(db).findOne({ _id: payment._id });
    if (!paidPayment || !["paid", "refunded"].includes(paidPayment.status)) {
      throw conflict("Payment record is in an unexpected state", "PAYMENT_STATE_CONFLICT");
    }
    if (paidPayment.status === "refunded") {
      const freshOrder = await orders(db).findOne({ _id: order._id });
      return paymentSummary(freshOrder, paidPayment, { refunded: true });
    }
  }

  // 2) Atomically confirm the order only while it is still pending.
  const confirmedOrder = await orders(db).findOneAndUpdate(
    { _id: order._id, status: "pending", paymentStatus: "pending" },
    {
      $set: {
        status: "confirmed",
        paymentStatus: "paid",
        paidAt: now,
        transactionId,
        updatedAt: now,
      },
      $push: { timeline: { status: "paid", at: now, by: "system" } },
    },
    { returnDocument: "after" },
  );

  if (confirmedOrder) {
    // 3) Atomically claim the single-item listing.
    const claimed = await claimListingForOrder(db, order);
    if (claimed) {
      if (firstProcessing) await notifyPaymentSuccess(db, confirmedOrder);
      return paymentSummary(confirmedOrder, paidPayment, { alreadyProcessed: !firstProcessing });
    }
    // The listing was sold to someone else / removed → money cannot be kept.
    await autoRefundPaidOrder(db, paidPayment, confirmedOrder, "The listing was no longer available");
    const refreshedOrder = await orders(db).findOne({ _id: order._id });
    const refreshedPayment = await payments(db).findOne({ _id: payment._id });
    return paymentSummary(refreshedOrder, refreshedPayment, { refunded: refreshedPayment.status === "refunded" });
  }

  // Order was not pending: either already paid (idempotent replay) or cancelled.
  const freshOrder = await orders(db).findOne({ _id: order._id });
  if (freshOrder?.paymentStatus === "paid" && !["cancelled", "refunded"].includes(freshOrder.status)) {
    // Reconcile listing if the earlier attempt crashed between payment and claim.
    await claimListingForOrder(db, freshOrder);
    // If the first request crashed before notifications, firstProcessing=true here covers it.
    if (firstProcessing) await notifyPaymentSuccess(db, freshOrder);
    return paymentSummary(freshOrder, paidPayment, { alreadyProcessed: true });
  }

  // Order was cancelled before a late payment completed → refund automatically.
  await autoRefundPaidOrder(db, paidPayment, freshOrder || order, "The order was no longer awaiting payment");
  const finalOrder = await orders(db).findOne({ _id: order._id });
  const finalPayment = await payments(db).findOne({ _id: payment._id });
  return paymentSummary(finalOrder, finalPayment, {
    refunded: finalPayment?.status === "refunded",
    refundPending: finalPayment?.status === "paid",
  });
}

async function retrieveSessionForPayment(payment) {
  const stripe = getStripe();
  try {
    return await stripe.checkout.sessions.retrieve(payment.checkoutSessionId);
  } catch (error) {
    if (error?.statusCode === 404 || error?.code === "resource_missing") {
      throw notFound("Checkout session was not found at Stripe", "SESSION_NOT_FOUND");
    }
    console.error(`[payments] Stripe retrieve failed: ${error?.type || error?.message || error}`);
    throw badGateway(
      "We couldn't reach Stripe to verify this payment right now. Your order status is unchanged — please retry in a moment.",
      "STRIPE_UNAVAILABLE",
    );
  }
}

/** Protected success-return verification. Never trusts the browser URL alone. */
export async function verifyCheckoutSession(db, viewer, rawSessionId) {
  const sessionId = String(rawSessionId || "").trim();
  if (!CHECKOUT_SESSION_ID_RE.test(sessionId)) {
    throw badRequest("Invalid checkout session id", "INVALID_SESSION_ID");
  }
  const payment = await payments(db).findOne({ checkoutSessionId: sessionId });
  if (!payment) throw notFound("Checkout session not found", "SESSION_NOT_FOUND");
  if (String(payment.buyerId) !== String(viewer.id) && viewer.role !== "admin") {
    throw forbidden("You do not have access to this payment");
  }

  const session = await retrieveSessionForPayment(payment);
  if (session.metadata?.orderId && String(payment.orderId) !== String(session.metadata.orderId)) {
    throw conflict("Checkout session does not belong to this payment record", "PAYMENT_MISMATCH");
  }
  const summary = await processPaidSession(db, payment, session);
  return { ...summary, verifiedAt: new Date().toISOString() };
}

/** Status polling endpoint — syncs a pending session from Stripe; stops on final states. */
export async function getPaymentStatus(db, viewer, orderId) {
  const oid = tryObjectId(orderId);
  if (!oid) throw notFound("Order not found");
  const order = await orders(db).findOne({ _id: oid });
  if (!order) throw notFound("Order not found");
  const allowed =
    String(order.buyerId) === String(viewer.id) ||
    String(order.sellerId) === String(viewer.id) ||
    viewer.role === "admin";
  if (!allowed) throw forbidden("You do not have access to this order");

  const finalStates = ["paid", "refunded"];
  if (finalStates.includes(order.paymentStatus) || order.status === "cancelled") {
    const latest = await payments(db)
      .find({ orderId: order._id })
      .sort({ createdAt: -1 })
      .limit(1)
      .next();
    return paymentSummary(order, latest, { final: true });
  }

  const pending = await payments(db)
    .find({ orderId: order._id, status: "pending" })
    .sort({ createdAt: -1 })
    .limit(1)
    .next();
  if (!pending?.checkoutSessionId) {
    return paymentSummary(order, pending, { final: false });
  }
  if (!isStripeConfigured()) {
    return paymentSummary(order, pending, { final: false, stripeUnavailable: true });
  }

  let session;
  try {
    session = await getStripe().checkout.sessions.retrieve(pending.checkoutSessionId);
  } catch (error) {
    console.warn(`[payments] status sync deferred: ${error?.type || error?.message || error}`);
    return paymentSummary(order, pending, { final: false, stripeUnavailable: true });
  }
  const summary = await processPaidSession(db, pending, session);
  return { ...summary, final: ["paid", "refunded"].includes(summary.paymentStatus) || summary.orderStatus === "cancelled" };
}

/** Admin refund for an eligible paid order (full refund of the payment intent). */
export async function refundOrderByAdmin(db, admin, orderId, { reason }) {
  const oid = tryObjectId(orderId);
  if (!oid) throw notFound("Order not found");
  const order = await orders(db).findOne({ _id: oid });
  if (!order) throw notFound("Order not found");
  if (order.paymentStatus !== "paid" || !["confirmed", "shipped", "delivered"].includes(order.status)) {
    throw conflict("Only paid, non-refunded orders can be refunded", "REFUND_NOT_ELIGIBLE");
  }
  const payment = await payments(db).findOne({ orderId: oid, status: "paid" });
  if (!payment?.transactionId) throw conflict("No paid transaction found for this order", "REFUND_NOT_ELIGIBLE");

  let refund;
  try {
    refund = await getStripe().refunds.create(
      {
        payment_intent: payment.transactionId,
        reason: "requested_by_customer",
        metadata: { orderId: String(oid), adminId: String(admin.id), note: reason.slice(0, 200) },
      },
      { idempotencyKey: `admin_refund_${oid}` },
    );
  } catch (error) {
    const code = error?.code || error?.raw?.code;
    if (code === "charge_already_refunded" || code === "payment_intent_already_refunded") {
      refund = null; // already refunded at Stripe — reconcile local state below
    } else {
      console.error(`[payments] admin refund failed: ${error?.type || code || error?.message}`);
      throw badGateway("Stripe could not process the refund right now. No local changes were made — please retry.", "REFUND_FAILED");
    }
  }

  const now = new Date();
  await payments(db).updateOne(
    { _id: payment._id, status: "paid" },
    {
      $set: {
        status: "refunded",
        refundId: refund?.id || payment.refundId || null,
        refundedAt: now,
        updatedAt: now,
        gatewayResponse: { ...(payment.gatewayResponse || {}), refund: sanitizeRefund(refund), refundReason: reason },
      },
    },
  );
  const updatedOrder = await orders(db).findOneAndUpdate(
    { _id: oid, paymentStatus: "paid" },
    {
      $set: { status: "refunded", paymentStatus: "refunded", refundedAt: now, refundReason: reason, updatedAt: now },
      $push: { timeline: { status: "refunded", at: now, by: "admin", note: reason } },
    },
    { returnDocument: "after" },
  );
  if (!updatedOrder) throw conflict("Order state changed while refunding, please refresh");

  await createNotification(db, {
    recipientId: order.buyerId,
    type: NOTIFICATION_TYPES.ORDER_REFUNDED,
    title: "Order refunded",
    message: `Order ${order.orderNumber} was refunded. Reason: ${reason}`,
    link: `/dashboard/user/orders/${oid}`,
    relatedIds: { orderId: String(oid) },
  });
  await createNotification(db, {
    recipientId: order.sellerId,
    type: NOTIFICATION_TYPES.ORDER_REFUNDED,
    title: "Order refunded",
    message: `Order ${order.orderNumber} was refunded by an administrator. Reason: ${reason}`,
    link: "/dashboard/seller/sales",
    relatedIds: { orderId: String(oid) },
  });
  await logAudit(db, {
    adminId: admin.id,
    action: "order.refund",
    entityType: "order",
    entityId: String(oid),
    details: { reason, refundId: refund?.id || null, amountMinor: order.amountMinor },
  });

  const [hydrated] = await hydrateOrders(db, [updatedOrder], { viewer: admin });
  return hydrated;
}

/* --------------------------- Transactions --------------------------- */

export async function listTransactionsAdmin(db, rawQuery = {}) {
  const filter = {};
  const status = String(rawQuery.status ?? "");
  if (status) {
    if (!PAYMENT_STATUSES.includes(status)) throw badRequest("Invalid payment status filter");
    filter.status = status;
  }
  const q = String(rawQuery.q ?? "").trim().slice(0, 100);
  if (q) {
    const rx = new RegExp(escapeRegex(q), "i");
    const matchingOrders = await orders(db)
      .find({ orderNumber: rx }, { projection: { _id: 1 } })
      .limit(50)
      .toArray();
    filter.$or = [
      { transactionId: rx },
      { checkoutSessionId: rx },
      { orderId: { $in: matchingOrders.map((o) => o._id) } },
    ];
  }
  const { page, limit, skip } = parsePagination(rawQuery, { defaultLimit: 15, maxLimit: 50 });
  const [docs, total, statusRows, paidTotals] = await Promise.all([
    payments(db).find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
    payments(db).countDocuments(filter),
    payments(db).aggregate([{ $group: { _id: "$status", count: { $sum: 1 }, amountMinor: { $sum: "$amountMinor" } } }]).toArray(),
    payments(db)
      .aggregate([
        { $match: { status: { $in: ["paid", "refunded"] } } },
        { $group: { _id: null, totalMinor: { $sum: "$amountMinor" } } },
      ])
      .toArray(),
  ]);

  const orderIds = docs.map((d) => d.orderId);
  const orderDocs = orderIds.length
    ? await orders(db).find({ _id: { $in: orderIds } }).toArray()
    : [];
  const orderMap = new Map(orderDocs.map((o) => [String(o._id), o]));

  const counts = { pending: 0, paid: 0, failed: 0, refunded: 0 };
  for (const row of statusRows) {
    if (row._id in counts) counts[row._id] = row.count;
  }

  const items = docs.map((p) => {
    const order = orderMap.get(String(p.orderId));
    return {
      id: String(p._id),
      orderId: String(p.orderId),
      orderNumber: order?.orderNumber || null,
      buyerId: String(p.buyerId),
      sellerId: String(p.sellerId),
      listingTitle: order?.listingSnapshot?.title || null,
      amountMinor: p.amountMinor,
      amount: fromMinorUnits(p.amountMinor, p.currency),
      currency: p.currency,
      method: p.method,
      status: p.status,
      transactionId: p.transactionId || null,
      checkoutSessionId: p.checkoutSessionId || null,
      createdAt: p.createdAt || null,
      paidAt: p.paidAt || null,
      refundedAt: p.refundedAt || null,
    };
  });

  return {
    items,
    counts,
    totals: { settledMinor: paidTotals[0]?.totalMinor || 0, currency: env.platformCurrency },
    meta: {
      page,
      pageSize: limit,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / limit),
      hasPrev: page > 1,
      hasNext: page * limit < total,
    },
  };
}

/** Receipt data — only for paid, non-refunded orders. */
export async function getReceiptData(db, viewer, orderId) {
  const oid = tryObjectId(orderId);
  if (!oid) throw notFound("Order not found");
  const order = await orders(db).findOne({ _id: oid });
  if (!order) throw notFound("Order not found");
  const isOwner = String(order.buyerId) === String(viewer.id);
  if (!isOwner && viewer.role !== "admin") throw forbidden("You do not have access to this receipt");
  if (order.paymentStatus !== "paid" || order.status === "refunded") {
    throw conflict("Receipts are only available for successfully paid orders", "RECEIPT_NOT_AVAILABLE");
  }
  const payment = await payments(db).findOne({ orderId: oid, status: "paid" });
  if (!payment) throw conflict("Receipts are only available for successfully paid orders", "RECEIPT_NOT_AVAILABLE");
  const contacts = await findContacts(db, [order.buyerId, order.sellerId]);
  return {
    order,
    payment,
    buyer: contacts.get(String(order.buyerId)) || null,
    seller: contacts.get(String(order.sellerId)) || null,
  };
}
