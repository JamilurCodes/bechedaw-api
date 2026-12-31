import { badRequest, conflict, forbidden, notFound } from "../../lib/errors.js";
import { tryObjectId } from "../../lib/ids.js";
import { escapeRegex, parsePagination } from "../../lib/validate.js";
import { NOTIFICATION_TYPES } from "../../lib/constants.js";
import { createNotification, logAudit } from "../../services/notificationService.js";

const reviews = (db) => db.collection("reviews");

export function serializeReview(doc, extra = {}) {
  return {
    id: String(doc._id),
    orderId: String(doc.orderId),
    reviewerId: String(doc.reviewerId),
    sellerId: String(doc.sellerId),
    listingId: String(doc.listingId),
    rating: doc.rating,
    comment: doc.comment,
    createdAt: doc.createdAt || null,
    ...extra,
  };
}

async function userMiniMap(db, ids) {
  const oids = [...new Set(ids)].map((id) => tryObjectId(id)).filter(Boolean);
  const map = new Map();
  if (!oids.length) return map;
  const docs = await db
    .collection("users")
    .find({ _id: { $in: oids } }, { projection: { name: 1, image: 1, businessName: 1 } })
    .toArray();
  for (const d of docs) {
    map.set(String(d._id), {
      id: String(d._id),
      name: d.name || "Bechedaw member",
      profileImage: d.image || null,
    });
  }
  return map;
}

/**
 * Create a review. Seller, listing and order references are derived from the
 * order document — never from the request body.
 */
export async function createReview(db, user, { orderId, rating, comment }) {
  const oid = tryObjectId(orderId);
  if (!oid) throw notFound("Order not found");
  const order = await db.collection("orders").findOne({ _id: oid });
  if (!order) throw notFound("Order not found");
  if (String(order.buyerId) !== String(user.id)) {
    throw forbidden("Only the buyer of this order can review it");
  }
  if (order.paymentStatus !== "paid" || order.status !== "delivered") {
    throw conflict(
      "You can leave a review only after a paid order has been delivered",
      "REVIEW_NOT_ELIGIBLE",
    );
  }
  const existing = await reviews(db).findOne({ orderId: order._id });
  if (existing) throw conflict("You have already reviewed this order", "REVIEW_EXISTS");

  const now = new Date();
  const doc = {
    orderId: order._id,
    reviewerId: String(order.buyerId),
    sellerId: String(order.sellerId),
    listingId: order.listingId,
    rating,
    comment,
    createdAt: now,
  };
  let insertedId;
  try {
    const result = await reviews(db).insertOne(doc);
    insertedId = result.insertedId;
  } catch (error) {
    if (error?.code === 11000) throw conflict("You have already reviewed this order", "REVIEW_EXISTS");
    throw error;
  }

  const listingTitle = order.listingSnapshot?.title || "your purchase";
  await createNotification(db, {
    recipientId: order.sellerId,
    type: NOTIFICATION_TYPES.REVIEW_RECEIVED,
    title: "New review received",
    message: `A buyer rated "${listingTitle}" ${rating}/5.`,
    link: `/listings/${order.listingId}`,
    relatedIds: { orderId: String(order._id), listingId: String(order.listingId) },
  });

  return serializeReview({ ...doc, _id: insertedId }, { orderNumber: order.orderNumber, listingTitle });
}

export async function listMyReviews(db, userId) {
  const docs = await reviews(db).find({ reviewerId: String(userId) }).sort({ createdAt: -1 }).limit(50).toArray();
  const orderIds = docs.map((d) => d.orderId);
  const orders = orderIds.length
    ? await db.collection("orders").find({ _id: { $in: orderIds } }, { projection: { orderNumber: 1, listingSnapshot: 1 } }).toArray()
    : [];
  const orderMap = new Map(orders.map((o) => [String(o._id), o]));
  return docs.map((doc) => {
    const order = orderMap.get(String(doc.orderId));
    return serializeReview(doc, {
      orderNumber: order?.orderNumber || null,
      listingTitle: order?.listingSnapshot?.title || null,
    });
  });
}

export async function listListingReviews(db, listingId, rawQuery = {}) {
  const oid = tryObjectId(listingId);
  if (!oid) throw notFound("Listing not found");
  const listing = await db
    .collection("listings")
    .findOne({ _id: oid, status: { $in: ["approved", "sold"] }, archivedAt: null }, { projection: { _id: 1 } });
  if (!listing) throw notFound("Listing not found");

  const page = Math.max(1, Number.parseInt(String(rawQuery.page ?? "1"), 10) || 1);
  const limit = Math.min(20, Math.max(1, Number.parseInt(String(rawQuery.limit ?? "10"), 10) || 10));
  const [docs, total, agg] = await Promise.all([
    reviews(db).find({ listingId: oid }).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).toArray(),
    reviews(db).countDocuments({ listingId: oid }),
    reviews(db)
      .aggregate([{ $match: { listingId: oid } }, { $group: { _id: null, average: { $avg: "$rating" }, count: { $sum: 1 } } }])
      .toArray(),
  ]);
  const users = await userMiniMap(db, docs.map((d) => d.reviewerId));
  return {
    items: docs.map((doc) =>
      serializeReview(doc, { reviewer: users.get(String(doc.reviewerId)) || { name: "Bechedaw member", profileImage: null } }),
    ),
    summary: {
      average: Math.round((agg[0]?.average || 0) * 10) / 10,
      count: agg[0]?.count || 0,
    },
    meta: { page, pageSize: limit, total, totalPages: total === 0 ? 0 : Math.ceil(total / limit), hasPrev: page > 1, hasNext: page * limit < total },
  };
}

export async function listRecentReviews(db, rawQuery = {}) {
  const limit = Math.min(6, Math.max(1, Number.parseInt(String(rawQuery.limit ?? "3"), 10) || 3));
  const docs = await reviews(db).find({}).sort({ createdAt: -1 }).limit(limit).toArray();
  const [users, listings] = await Promise.all([
    userMiniMap(db, docs.map((d) => d.reviewerId)),
    docs.length
      ? db.collection("listings").find({ _id: { $in: docs.map((d) => d.listingId) } }, { projection: { title: 1, status: 1, archivedAt: 1 } }).toArray()
      : [],
  ]);
  const listingMap = new Map(listings.map((l) => [String(l._id), l]));
  return docs
    .filter((doc) => {
      const l = listingMap.get(String(doc.listingId));
      return l && !l.archivedAt; // never surface reviews for removed listings
    })
    .map((doc) => {
      const l = listingMap.get(String(doc.listingId));
      return serializeReview(doc, {
        reviewer: users.get(String(doc.reviewerId)) || { name: "Bechedaw member", profileImage: null },
        listing: { id: String(l._id), title: l.title },
      });
    });
}

/* ------------------------------ Admin ------------------------------ */

export async function listReviewsAdmin(db, rawQuery = {}) {
  const filter = {};
  const rating = String(rawQuery.rating ?? "");
  if (rating) {
    const r = Number.parseInt(rating, 10);
    if (!Number.isInteger(r) || r < 1 || r > 5) throw badRequest("Invalid rating filter");
    filter.rating = r;
  }
  const q = String(rawQuery.q ?? "").trim().slice(0, 100);
  if (q) filter.comment = new RegExp(escapeRegex(q), "i");
  const { page, limit, skip } = parsePagination(rawQuery, { defaultLimit: 15, maxLimit: 50 });
  const [docs, total] = await Promise.all([
    reviews(db).find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
    reviews(db).countDocuments(filter),
  ]);
  const [users, listings, orders] = await Promise.all([
    userMiniMap(db, docs.flatMap((d) => [d.reviewerId, d.sellerId])),
    docs.length
      ? db.collection("listings").find({ _id: { $in: docs.map((d) => d.listingId) } }, { projection: { title: 1 } }).toArray()
      : [],
    docs.length
      ? db.collection("orders").find({ _id: { $in: docs.map((d) => d.orderId) } }, { projection: { orderNumber: 1 } }).toArray()
      : [],
  ]);
  const listingMap = new Map(listings.map((l) => [String(l._id), l]));
  const orderMap = new Map(orders.map((o) => [String(o._id), o]));
  return {
    items: docs.map((doc) =>
      serializeReview(doc, {
        reviewer: users.get(String(doc.reviewerId)) || null,
        seller: users.get(String(doc.sellerId)) || null,
        listing: listingMap.get(String(doc.listingId)) ? { id: String(doc.listingId), title: listingMap.get(String(doc.listingId)).title } : null,
        orderNumber: orderMap.get(String(doc.orderId))?.orderNumber || null,
      }),
    ),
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

export async function deleteReviewAdmin(db, admin, reviewId) {
  const oid = tryObjectId(reviewId);
  if (!oid) throw notFound("Review not found");
  const review = await reviews(db).findOne({ _id: oid });
  if (!review) throw notFound("Review not found");
  await reviews(db).deleteOne({ _id: oid });
  await logAudit(db, {
    adminId: admin.id,
    action: "review.remove",
    entityType: "review",
    entityId: String(oid),
    details: { orderId: String(review.orderId), listingId: String(review.listingId), rating: review.rating },
  });
  return { id: String(oid), removed: true };
}
