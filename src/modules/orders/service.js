import { ObjectId } from "mongodb";
import { badRequest, conflict, forbidden, notFound } from "../../lib/errors.js";
import { fromMinorUnits } from "../../lib/currency.js";
import { tryObjectId } from "../../lib/ids.js";
import { escapeRegex, parsePagination } from "../../lib/validate.js";
import {
  NOTIFICATION_TYPES,
  ORDER_STATUSES,
  PAYMENT_STATUSES,
} from "../../lib/constants.js";
import { createNotification } from "../../services/notificationService.js";
import { sendOrderEmail } from "../../services/emailService.js";
import { getStripe, isStripeConfigured } from "../payments/stripe.js";

const orders = (db) => db.collection("orders");
const payments = (db) => db.collection("payments");

export function generateOrderNumber() {
  const time = Date.now().toString(36).toUpperCase().slice(-6);
  const rand = Math.random().toString(36).toUpperCase().slice(2, 5).padEnd(3, "X");
  return `BC-${time}${rand}`;
}

export function releaseListingReservation(db, listingId, orderId) {
  return db.collection("listings").updateOne(
    { _id: listingId, "reservation.orderId": orderId, status: "approved" },
    { $unset: { reservation: "" }, $set: { updatedAt: new Date() } },
  );
}

async function userContactMap(db, ids) {
  const unique = [...new Set(ids.filter(Boolean).map(String))];
  const oids = unique.map((id) => tryObjectId(id)).filter(Boolean);
  const map = new Map();
  if (!oids.length) return map;
  const docs = await db
    .collection("users")
    .find(
      { _id: { $in: oids } },
      { projection: { name: 1, email: 1, image: 1, businessName: 1 } },
    )
    .toArray();
  for (const doc of docs) {
    map.set(String(doc._id), {
      id: String(doc._id),
      name: doc.name || "",
      email: doc.email || "",
      profileImage: doc.image || null,
      businessName: doc.businessName || null,
    });
  }
  return map;
}

function contactFor(map, id, fallback = "Unknown user") {
  return (
    map.get(String(id)) || {
      id: id ? String(id) : null,
      name: fallback,
      email: "",
      profileImage: null,
      businessName: null,
    }
  );
}

export function serializeOrderBase(order, { buyer, seller, reviewed }) {
  const currency = order.currency || "BDT";
  const snapshot = order.listingSnapshot || {};
  return {
    id: String(order._id),
    orderNumber: order.orderNumber,
    buyerId: String(order.buyerId),
    sellerId: String(order.sellerId),
    listingId: String(order.listingId),
    listing: {
      id: snapshot.listingId ? String(snapshot.listingId) : String(order.listingId),
      title: snapshot.title || "Listing",
      image: snapshot.image || null,
      condition: snapshot.condition || null,
      priceMinor: snapshot.priceMinor ?? order.amountMinor,
      price: fromMinorUnits(snapshot.priceMinor ?? order.amountMinor, currency),
      currency,
    },
    amountMinor: order.amountMinor,
    amount: fromMinorUnits(order.amountMinor, currency),
    currency,
    status: order.status,
    paymentStatus: order.paymentStatus,
    shippingAddress: order.shippingAddress || null,
    timeline: Array.isArray(order.timeline) ? order.timeline : [],
    buyer,
    seller,
    reviewed: Boolean(reviewed),
    paidAt: order.paidAt || null,
    shippedAt: order.shippedAt || null,
    deliveredAt: order.deliveredAt || null,
    cancelledAt: order.cancelledAt || null,
    refundedAt: order.refundedAt || null,
    refundReason: order.refundReason || "",
    createdAt: order.createdAt || null,
    updatedAt: order.updatedAt || null,
  };
}

export function computeOrderActions(order, viewer, { reviewed = false } = {}) {
  if (!viewer) return {};
  const isBuyer = order.buyerId === String(viewer.id);
  const isSeller = order.sellerId === String(viewer.id);
  const isAdmin = viewer.role === "admin";
  const paid = order.paymentStatus === "paid";
  return {
    canShip: isSeller && !isAdmin && viewer.sellerStatus === "approved" && order.status === "confirmed" && paid,
    canDeliver: isBuyer && order.status === "shipped" && paid,
    canCancel: isBuyer && order.status === "pending" && order.paymentStatus === "pending",
    canReview: isBuyer && order.status === "delivered" && paid && !reviewed,
    canRefund: isAdmin && paid && order.status !== "refunded" && order.status !== "pending",
    canDownloadReceipt: paid && order.status !== "refunded" && (isBuyer || isAdmin),
  };
}

export async function hydrateOrders(db, docs, { viewer = null } = {}) {
  if (!docs.length) return [];
  const orderObjectIds = docs.map((d) => d._id);
  const [contacts, reviews] = await Promise.all([
    userContactMap(db, docs.flatMap((d) => [d.buyerId, d.sellerId])),
    db
      .collection("reviews")
      .find({ orderId: { $in: orderObjectIds } }, { projection: { orderId: 1, rating: 1 } })
      .toArray(),
  ]);
  const reviewMap = new Map(reviews.map((r) => [String(r.orderId), r]));
  return docs.map((order) => {
    const reviewed = reviewMap.has(String(order._id));
    return {
      ...serializeOrderBase(order, {
        buyer: contactFor(contacts, order.buyerId),
        seller: contactFor(contacts, order.sellerId),
        reviewed,
      }),
      review: reviewed ? { rating: reviewMap.get(String(order._id)).rating } : null,
      actions: computeOrderActions(order, viewer, { reviewed }),
    };
  });
}

export async function getOrderDoc(db, id) {
  const oid = tryObjectId(id);
  if (!oid) throw notFound("Order not found");
  const order = await orders(db).findOne({ _id: oid });
  if (!order) throw notFound("Order not found");
  return order;
}

export async function getOrderForViewer(db, orderId, viewer) {
  const order = await getOrderDoc(db, orderId);
  const involved =
    order.buyerId === String(viewer.id) ||
    order.sellerId === String(viewer.id) ||
    viewer.role === "admin";
  if (!involved) throw forbidden("You do not have access to this order");
  const [hydrated] = await hydrateOrders(db, [order], { viewer });
  const paymentDocs = await payments(db)
    .find({ orderId: order._id })
    .sort({ createdAt: -1 })
    .limit(5)
    .toArray();
  hydrated.payments = paymentDocs.map((p) => ({
    id: String(p._id),
    status: p.status,
    method: p.method,
    amountMinor: p.amountMinor,
    amount: fromMinorUnits(p.amountMinor, p.currency),
    currency: p.currency,
    transactionId: p.transactionId || null,
    checkoutSessionId: p.checkoutSessionId || null,
    createdAt: p.createdAt || null,
    paidAt: p.paidAt || null,
    refundedAt: p.refundedAt || null,
  }));
  return hydrated;
}

async function listOrdersForParty(db, field, userId, query, viewer) {
  const filter = { [field]: String(userId) };
  const status = String(query.status ?? "");
  if (status) {
    if (!ORDER_STATUSES.includes(status)) throw badRequest("Invalid order status filter");
    filter.status = status;
  }
  const { page, limit, skip } = parsePagination(query, { defaultLimit: 10, maxLimit: 50 });
  const [docs, total] = await Promise.all([
    orders(db).find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
    orders(db).countDocuments(filter),
  ]);
  const items = await hydrateOrders(db, docs, { viewer });
  return {
    items,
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

export function listBuyerOrders(db, buyerId, query, viewer) {
  return listOrdersForParty(db, "buyerId", buyerId, query, viewer);
}

export function listSellerOrders(db, sellerId, query, viewer) {
  return listOrdersForParty(db, "sellerId", sellerId, query, viewer);
}

export async function shipOrder(db, viewer, orderId) {
  const order = await getOrderDoc(db, orderId);
  if (order.sellerId !== String(viewer.id)) {
    throw forbidden("Only the seller of this order can mark it as shipped");
  }
  if (viewer.role !== "seller" || viewer.sellerStatus !== "approved") {
    throw forbidden("Only approved sellers can ship orders", "SELLER_NOT_APPROVED");
  }
  if (order.status !== "confirmed" || order.paymentStatus !== "paid") {
    throw conflict("Only paid, confirmed orders can be marked as shipped");
  }
  const now = new Date();
  const updated = await orders(db).findOneAndUpdate(
    { _id: order._id, status: "confirmed", paymentStatus: "paid" },
    {
      $set: { status: "shipped", shippedAt: now, updatedAt: now },
      $push: { timeline: { status: "shipped", at: now, by: "seller" } },
    },
    { returnDocument: "after" },
  );
  if (!updated) throw conflict("Order state changed, please retry");

  await createNotification(db, {
    recipientId: order.buyerId,
    type: NOTIFICATION_TYPES.ORDER_SHIPPED,
    title: "Your order has been shipped",
    message: `Order ${order.orderNumber} (${order.listingSnapshot?.title || "item"}) is on its way.`,
    link: `/dashboard/user/orders/${order._id}`,
    relatedIds: { orderId: String(order._id) },
  });
  const contacts = await userContactMap(db, [order.buyerId]);
  const buyer = contacts.get(String(order.buyerId));
  if (buyer?.email) {
    void sendOrderEmail({
      to: buyer.email,
      name: buyer.name || "there",
      title: "Your order has been shipped",
      subject: `Order ${order.orderNumber} shipped`,
      lines: [
        `Your order ${order.orderNumber} for "${order.listingSnapshot?.title || "your item"}" has been marked as shipped by the seller.`,
        "Once you receive it, confirm delivery in your Bechedaw dashboard so you can leave a review.",
      ],
    });
  }
  const [hydrated] = await hydrateOrders(db, [updated], { viewer });
  return hydrated;
}

export async function deliverOrder(db, viewer, orderId) {
  const order = await getOrderDoc(db, orderId);
  if (order.buyerId !== String(viewer.id)) {
    throw forbidden("Only the buyer of this order can confirm delivery");
  }
  if (order.status !== "shipped" || order.paymentStatus !== "paid") {
    throw conflict("Only shipped, paid orders can be marked as delivered");
  }
  const now = new Date();
  const updated = await orders(db).findOneAndUpdate(
    { _id: order._id, buyerId: String(viewer.id), status: "shipped", paymentStatus: "paid" },
    {
      $set: { status: "delivered", deliveredAt: now, updatedAt: now },
      $push: { timeline: { status: "delivered", at: now, by: "buyer" } },
    },
    { returnDocument: "after" },
  );
  if (!updated) throw conflict("Order state changed, please retry");

  await createNotification(db, {
    recipientId: order.sellerId,
    type: NOTIFICATION_TYPES.ORDER_DELIVERED,
    title: "Order delivered",
    message: `Buyer confirmed delivery of order ${order.orderNumber} (${order.listingSnapshot?.title || "item"}).`,
    link: "/dashboard/seller/sales",
    relatedIds: { orderId: String(order._id) },
  });
  const contacts = await userContactMap(db, [order.sellerId]);
  const seller = contacts.get(String(order.sellerId));
  if (seller?.email) {
    void sendOrderEmail({
      to: seller.email,
      name: seller.name || "there",
      title: "Order delivered",
      subject: `Order ${order.orderNumber} was delivered`,
      lines: [
        `The buyer confirmed delivery of order ${order.orderNumber} for "${order.listingSnapshot?.title || "your item"}".`,
      ],
    });
  }
  const [hydrated] = await hydrateOrders(db, [updated], { viewer });
  return hydrated;
}

export async function cancelOrder(db, viewer, orderId) {
  const order = await getOrderDoc(db, orderId);
  if (order.buyerId !== String(viewer.id) && viewer.role !== "admin") {
    throw forbidden("Only the buyer can cancel this order");
  }
  if (order.status !== "pending" || order.paymentStatus !== "pending") {
    throw conflict("Only unpaid pending orders can be cancelled");
  }
  const now = new Date();
  const updated = await orders(db).findOneAndUpdate(
    { _id: order._id, status: "pending", paymentStatus: "pending" },
    {
      $set: { status: "cancelled", cancelledAt: now, updatedAt: now },
      $push: { timeline: { status: "cancelled", at: now, by: viewer.role === "admin" ? "admin" : "buyer" } },
    },
    { returnDocument: "after" },
  );
  if (!updated) throw conflict("Order state changed, please retry");

  // Pending payment attempts can no longer complete; paid attempts are never downgraded.
  const pendingPayments = await payments(db)
    .find({ orderId: order._id, status: "pending" })
    .toArray();
  for (const payment of pendingPayments) {
    await payments(db).updateOne(
      { _id: payment._id, status: "pending" },
      {
        $set: {
          status: "failed",
          updatedAt: now,
          gatewayResponse: {
            ...(payment.gatewayResponse || {}),
            note: "Order cancelled before payment completed",
          },
        },
      },
    );
    if (payment.checkoutSessionId && isStripeConfigured()) {
      try {
        await getStripe().checkout.sessions.expire(payment.checkoutSessionId);
      } catch {
        // Best effort — an expired/cancelled local order can never be marked paid by verify.
      }
    }
  }
  await releaseListingReservation(db, order.listingId, order._id);

  const [hydrated] = await hydrateOrders(db, [updated], { viewer });
  return hydrated;
}

/* ------------------------------ Admin ------------------------------ */

export async function listOrdersAdmin(db, rawQuery = {}) {
  const filter = {};
  const status = String(rawQuery.status ?? "");
  if (status) {
    if (!ORDER_STATUSES.includes(status)) throw badRequest("Invalid order status filter");
    filter.status = status;
  }
  const paymentStatus = String(rawQuery.paymentStatus ?? "");
  if (paymentStatus) {
    if (!PAYMENT_STATUSES.includes(paymentStatus)) throw badRequest("Invalid payment status filter");
    filter.paymentStatus = paymentStatus;
  }
  const from = rawQuery.from ? new Date(String(rawQuery.from)) : null;
  const to = rawQuery.to ? new Date(String(rawQuery.to)) : null;
  if (from && Number.isNaN(from.getTime())) throw badRequest("Invalid 'from' date");
  if (to && Number.isNaN(to.getTime())) throw badRequest("Invalid 'to' date");
  if (from || to) {
    filter.createdAt = {};
    if (from) filter.createdAt.$gte = from;
    if (to) {
      const end = new Date(to);
      end.setHours(23, 59, 59, 999);
      filter.createdAt.$lte = end;
    }
  }
  const q = String(rawQuery.q ?? "").trim().slice(0, 100);
  if (q) {
    const rx = new RegExp(escapeRegex(q), "i");
    const userDocs = await db
      .collection("users")
      .find({ $or: [{ name: rx }, { email: rx }, { businessName: rx }] }, { projection: { _id: 1 } })
      .limit(50)
      .toArray();
    const userIds = userDocs.map((u) => String(u._id));
    filter.$or = [
      { orderNumber: rx },
      { buyerId: { $in: userIds } },
      { sellerId: { $in: userIds } },
      { "listingSnapshot.title": rx },
    ];
  }
  const { page, limit, skip } = parsePagination(rawQuery, { defaultLimit: 15, maxLimit: 50 });
  const [docs, total] = await Promise.all([
    orders(db).find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
    orders(db).countDocuments(filter),
  ]);
  const items = await hydrateOrders(db, docs, { viewer: { id: "admin", role: "admin" } });
  return {
    items,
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

export { ObjectId, orders, payments };
