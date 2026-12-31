import { z } from "zod";
import { asyncHandler, badRequest, serviceUnavailable } from "../../lib/errors.js";
import { validate } from "../../lib/validate.js";
import { objectIdString } from "../../lib/schemas.js";
import { env } from "../../config/env.js";
import { getStripe, isStripeConfigured } from "./stripe.js";
import { handleStripeWebhookEvent } from "./webhook.js";
import {
  cancelOrder,
  deliverOrder,
  getOrderDoc,
  getOrderForViewer,
  listBuyerOrders,
  listOrdersAdmin,
  listSellerOrders,
  shipOrder,
} from "../orders/service.js";
import {
  createCheckout,
  getPaymentStatus,
  getReceiptData,
  listTransactionsAdmin,
  refundOrderByAdmin,
  verifyCheckoutSession,
} from "./service.js";
import { buildReceiptPdf } from "./receipt.js";

const phoneSchema = z
  .string()
  .trim()
  .regex(/^[0-9+\-\s()]{6,20}$/, "Enter a valid phone number");

const shippingAddressSchema = z
  .object({
    fullName: z.string().trim().min(2, "Full name is required").max(80),
    phone: phoneSchema,
    address: z.string().trim().min(5, "Street address is required").max(200),
    city: z.string().trim().min(2, "City is required").max(60),
    area: z.string().trim().max(80).optional().default(""),
    postalCode: z.string().trim().max(12).optional().default(""),
    notes: z.string().trim().max(300).optional().default(""),
  })
  .strict();

const checkoutSchema = z
  .object({
    listingId: objectIdString,
    shippingAddress: shippingAddressSchema,
  })
  .strict();

const verifyQuerySchema = z.object({
  session_id: z.string().trim().min(10, "session_id is required").max(250),
});

const refundSchema = z
  .object({
    reason: z.string().trim().min(3, "Please provide a refund reason").max(300),
  })
  .strict();

/* ----------------------------- Payments ----------------------------- */

/* ----------------------------- Webhook ------------------------------ */

/**
 * POST /api/payments/webhook — optional Stripe webhook. Mounted in app.js
 * before the JSON body parser with `express.raw`, so `req.body` is the exact
 * signed payload. Unconfigured webhook support safely returns 503 without
 * affecting checkout or protected return verification.
 */
export const stripeWebhookHandler = asyncHandler(async (req, res) => {
  if (!env.stripeWebhookSecret || !isStripeConfigured()) {
    throw serviceUnavailable(
      "Stripe webhook handling is not configured on this server.",
      "WEBHOOK_NOT_CONFIGURED",
    );
  }
  const signature = req.headers["stripe-signature"];
  if (!signature || typeof signature !== "string" || !Buffer.isBuffer(req.body) || req.body.length === 0) {
    throw badRequest("Missing Stripe webhook signature or payload", "INVALID_SIGNATURE");
  }

  let event;
  try {
    event = getStripe().webhooks.constructEvent(req.body, signature, env.stripeWebhookSecret);
  } catch (error) {
    console.warn(`[webhook] signature verification failed: ${error?.message || error}`);
    throw badRequest("Invalid Stripe webhook signature", "INVALID_SIGNATURE");
  }

  const result = await handleStripeWebhookEvent(req.db, event);
  res.json({ success: true, data: result });
});

/* ----------------------------- Payments ----------------------------- */

export const createCheckoutHandler = asyncHandler(async (req, res) => {
  const input = validate(checkoutSchema, req.body, "Checkout");
  const result = await createCheckout(req.db, req.user, input);
  res.status(201).json({ success: true, data: result });
});

export const verifyCheckoutHandler = asyncHandler(async (req, res) => {
  const query = validate(verifyQuerySchema, req.query, "Verification");
  const result = await verifyCheckoutSession(req.db, req.user, query.session_id);
  res.json({ success: true, data: result });
});

export const paymentStatusHandler = asyncHandler(async (req, res) => {
  const result = await getPaymentStatus(req.db, req.user, req.params.orderId);
  res.json({ success: true, data: result });
});

export const receiptHandler = asyncHandler(async (req, res) => {
  const data = await getReceiptData(req.db, req.user, req.params.orderId);
  const pdf = await buildReceiptPdf(data);
  const filename = `bechedaw-receipt-${data.order.orderNumber}.pdf`;
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Length", String(pdf.length));
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.setHeader("Cache-Control", "private, no-store");
  res.send(pdf);
});

/* ------------------------------ Orders ------------------------------ */

export const myOrdersHandler = asyncHandler(async (req, res) => {
  const result = await listBuyerOrders(req.db, req.user.id, req.query, req.user);
  res.json({ success: true, data: result });
});

export const sellerSalesHandler = asyncHandler(async (req, res) => {
  const result = await listSellerOrders(req.db, req.user.id, req.query, req.user);
  res.json({ success: true, data: result });
});

export const orderDetailHandler = asyncHandler(async (req, res) => {
  const order = await getOrderForViewer(req.db, req.params.id, req.user);
  res.json({ success: true, data: { order } });
});

export const shipOrderHandler = asyncHandler(async (req, res) => {
  const order = await shipOrder(req.db, req.user, req.params.id);
  res.json({ success: true, data: { order } });
});

export const deliverOrderHandler = asyncHandler(async (req, res) => {
  const order = await deliverOrder(req.db, req.user, req.params.id);
  res.json({ success: true, data: { order } });
});

export const cancelOrderHandler = asyncHandler(async (req, res) => {
  const order = await cancelOrder(req.db, req.user, req.params.id);
  res.json({ success: true, data: { order } });
});

/* ------------------------------ Admin ------------------------------ */

export const adminListOrdersHandler = asyncHandler(async (req, res) => {
  const result = await listOrdersAdmin(req.db, req.query);
  res.json({ success: true, data: result });
});

export const adminGetOrderHandler = asyncHandler(async (req, res) => {
  // Admin can view any order; reuse the viewer-scoped detail lookup.
  await getOrderDoc(req.db, req.params.id);
  const order = await getOrderForViewer(req.db, req.params.id, { id: req.user.id, role: "admin" });
  res.json({ success: true, data: { order } });
});

export const adminRefundOrderHandler = asyncHandler(async (req, res) => {
  const input = validate(refundSchema, req.body, "Refund");
  const order = await refundOrderByAdmin(req.db, req.user, req.params.id, input);
  res.json({ success: true, data: { order } });
});

export const adminListTransactionsHandler = asyncHandler(async (req, res) => {
  const result = await listTransactionsAdmin(req.db, req.query);
  res.json({ success: true, data: result });
});
