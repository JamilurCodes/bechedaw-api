import { fromMinorUnits } from "../../lib/currency.js";
import { env } from "../../config/env.js";
import { tryObjectId } from "../../lib/ids.js";
import { hydrateOrders } from "../orders/service.js";
import { serializeReview } from "../reviews/service.js";

/* ----------------------------- Date helpers ----------------------------- */

function monthKey(date) {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

function monthLabel(key) {
  const [year, month] = key.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, 1)).toLocaleString("en-US", {
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
}

/** Last N calendar months (UTC), oldest first, ending with the current month. */
export function monthBuckets(count = 6, now = new Date()) {
  const buckets = [];
  for (let i = count - 1; i >= 0; i -= 1) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    buckets.push({ key: monthKey(d), start: d });
  }
  return buckets;
}

function firstBucketStart(count = 6, now = new Date()) {
  return monthBuckets(count, now)[0].start;
}

function money(minor, currency = env.platformCurrency) {
  return fromMinorUnits(minor || 0, currency);
}

function zeroFilledSeries(rows, buckets, { valueField = "value", sumFields = [] } = {}) {
  const map = new Map(rows.map((r) => [r._id, r]));
  return buckets.map(({ key }) => {
    const row = map.get(key) || {};
    const point = { month: key, label: monthLabel(key), [valueField]: row.value || 0 };
    for (const f of sumFields) point[f] = row[f] || 0;
    return point;
  });
}

function monthlyAggregate(collection, dateField, match, buckets, extraGroup = {}) {
  return collection
    .aggregate([
      { $match: { ...match, [dateField]: { $gte: buckets[0].start, $lte: new Date() } } },
      {
        $group: {
          _id: { $dateToString: { format: "%Y-%m", date: `$${dateField}`, timezone: "UTC" } },
          ...extraGroup,
        },
      },
    ])
    .toArray();
}

/* ------------------------------ Admin ------------------------------ */

export async function getAdminOverview(db) {
  const now = new Date();
  const buckets = monthBuckets(6, now);
  const since = firstBucketStart(6, now);
  const currency = env.platformCurrency;
  const orders = db.collection("orders");
  const listings = db.collection("listings");
  const users = db.collection("users");
  const applications = db.collection("sellerApplications");

  const [
    usersByRole,
    sellersByStatus,
    pendingApplications,
    listingByStatus,
    archivedListings,
    orderByStatus,
    paidRevenue,
    monthlyOrders,
    monthlyRevenue,
    monthlyListings,
    monthlyApplications,
    popularCategories,
    newUsers,
    recentOrderDocs,
  ] = await Promise.all([
    users.aggregate([{ $group: { _id: "$role", count: { $sum: 1 } } }]).toArray(),
    users
      .aggregate([
        { $match: { role: "seller" } },
        { $group: { _id: "$sellerStatus", count: { $sum: 1 } } },
      ])
      .toArray(),
    applications.countDocuments({ status: "pending" }),
    listings
      .aggregate([
        { $match: { archivedAt: null } },
        { $group: { _id: "$status", count: { $sum: 1 }, views: { $sum: "$views" } } },
      ])
      .toArray(),
    listings.countDocuments({ archivedAt: { $ne: null } }),
    orders.aggregate([{ $group: { _id: "$status", count: { $sum: 1 } } }]).toArray(),
    orders
      .aggregate([
        { $match: { paymentStatus: "paid", status: { $in: ["confirmed", "shipped", "delivered"] } } },
        { $group: { _id: null, totalMinor: { $sum: "$amountMinor" }, count: { $sum: 1 } } },
      ])
      .toArray(),
    monthlyAggregate(orders, "createdAt", {}, buckets, { value: { $sum: 1 } }),
    monthlyAggregate(
      orders,
      "paidAt",
      { paymentStatus: "paid", status: { $in: ["confirmed", "shipped", "delivered"] } },
      buckets,
      { value: { $sum: "$amountMinor" } },
    ),
    monthlyAggregate(listings, "createdAt", {}, buckets, { value: { $sum: 1 } }),
    applications.aggregate([
      { $match: { reviewedAt: { $ne: null } } },
      {
        $group: {
          _id: {
            month: { $dateToString: { format: "%Y-%m", date: "$reviewedAt", timezone: "UTC" } },
            status: "$status",
          },
          count: { $sum: 1 },
        },
      },
      { $match: { "_id.month": { $gte: buckets[0].key } } },
    ]).toArray(),
    listings
      .aggregate([
        { $match: { archivedAt: null, status: { $ne: "rejected" } } },
        { $group: { _id: "$categoryId", count: { $sum: 1 } } },
        { $sort: { count: -1 } },
        { $limit: 6 },
        {
          $lookup: {
            from: "categories",
            localField: "_id",
            foreignField: "_id",
            as: "category",
          },
        },
        { $unwind: { path: "$category", preserveNullAndEmptyArrays: true } },
        {
          $project: {
            _id: 0,
            categoryId: { $toString: "$_id" },
            name: { $ifNull: ["$category.name", "Uncategorized"] },
            slug: { $ifNull: ["$category.slug", ""] },
            count: 1,
          },
        },
      ])
      .toArray(),
    users.countDocuments({ createdAt: { $gte: since } }),
    orders.find({}).sort({ createdAt: -1 }).limit(5).toArray(),
  ]);

  const roleCounts = { admin: 0, user: 0, seller: 0 };
  for (const row of usersByRole) if (row._id in roleCounts) roleCounts[row._id] = row.count;
  const totalUsers = Object.values(roleCounts).reduce((a, b) => a + b, 0);

  const sellerCounts = { pending: 0, approved: 0, rejected: 0, unspecified: 0 };
  for (const row of sellersByStatus) {
    if (row._id && row._id in sellerCounts) sellerCounts[row._id] = row.count;
    else if (!row._id) sellerCounts.unspecified = row.count;
  }
  const totalSellers = Object.values(sellerCounts).reduce((a, b) => a + b, 0);

  const listingCounts = { pending: 0, approved: 0, rejected: 0, sold: 0, archived: archivedListings };
  let totalListingViews = 0;
  for (const row of listingByStatus) {
    if (row._id in listingCounts) listingCounts[row._id] = row.count;
    totalListingViews += row.views || 0;
  }
  const totalListings = listingCounts.pending + listingCounts.approved + listingCounts.rejected + listingCounts.sold;

  const orderCounts = { pending: 0, confirmed: 0, shipped: 0, delivered: 0, cancelled: 0, refunded: 0 };
  for (const row of orderByStatus) if (row._id in orderCounts) orderCounts[row._id] = row.count;
  const totalOrders = Object.values(orderCounts).reduce((a, b) => a + b, 0);

  const revenueRow = paidRevenue[0] || { totalMinor: 0, count: 0 };

  const appTrendMap = new Map();
  for (const row of monthlyApplications) {
    const entry = appTrendMap.get(row._id.month) || { approved: 0, rejected: 0 };
    if (row._id.status === "approved" || row._id.status === "rejected") entry[row._id.status] = row.count;
    appTrendMap.set(row._id.month, entry);
  }
  const approvalTrends = buckets.map(({ key }) => ({
    month: key,
    label: monthLabel(key),
    ...(appTrendMap.get(key) || { approved: 0, rejected: 0 }),
  }));

  const revenueSeries = zeroFilledSeries(monthlyRevenue, buckets, { sumFields: ["value"] }).map((p) => ({
    month: p.month,
    label: p.label,
    valueMinor: p.value,
    value: money(p.value, currency),
  }));
  const ordersSeries = zeroFilledSeries(monthlyOrders, buckets);
  const listingsSeries = zeroFilledSeries(monthlyListings, buckets);

  const recentOrders = await hydrateOrders(db, recentOrderDocs, {
    viewer: { id: "admin", role: "admin" },
  });

  return {
    currency,
    generatedAt: now.toISOString(),
    users: { total: totalUsers, ...roleCounts, newLast6Months: newUsers },
    sellers: { total: totalSellers, ...sellerCounts },
    applications: { pending: pendingApplications, trends: approvalTrends },
    listings: { total: totalListings, ...listingCounts, totalViews: totalListingViews },
    orders: { total: totalOrders, ...orderCounts },
    revenue: { totalMinor: revenueRow.totalMinor || 0, total: money(revenueRow.totalMinor, currency), paidOrders: revenueRow.count || 0 },
    charts: {
      monthlyRevenue: revenueSeries,
      monthlyOrders: ordersSeries,
      monthlyListings: listingsSeries,
      sellerApprovalTrends: approvalTrends,
      popularCategories: popularCategories.map((c) => ({
        categoryId: c.categoryId,
        name: c.name,
        slug: c.slug,
        count: c.count,
      })),
    },
    recentOrders,
  };
}

/* ------------------------------ Seller ------------------------------ */

export async function getSellerOverview(db, sellerId) {
  const now = new Date();
  const buckets = monthBuckets(6, now);
  const currency = env.platformCurrency;
  const id = String(sellerId);
  const orders = db.collection("orders");
  const listings = db.collection("listings");

  const paidMatch = {
    sellerId: id,
    paymentStatus: "paid",
    status: { $in: ["confirmed", "shipped", "delivered"] },
  };

  const [
    listingByStatus,
    totalViewsRow,
    orderByStatus,
    paidRevenue,
    pendingShipments,
    monthlyRevenue,
    monthlySales,
    recentOrderDocs,
    topListings,
  ] = await Promise.all([
    listings
      .aggregate([
        { $match: { sellerId: id, archivedAt: null } },
        { $group: { _id: "$status", count: { $sum: 1 }, views: { $sum: "$views" } } },
      ])
      .toArray(),
    listings
      .aggregate([
        { $match: { sellerId: id, archivedAt: null } },
        { $group: { _id: null, views: { $sum: "$views" } } },
      ])
      .toArray(),
    orders.aggregate([{ $match: { sellerId: id } }, { $group: { _id: "$status", count: { $sum: 1 } } }]).toArray(),
    orders
      .aggregate([
        { $match: paidMatch },
        { $group: { _id: null, totalMinor: { $sum: "$amountMinor" }, count: { $sum: 1 } } },
      ])
      .toArray(),
    orders.countDocuments({ sellerId: id, status: "confirmed", paymentStatus: "paid" }),
    monthlyAggregate(orders, "paidAt", paidMatch, buckets, { value: { $sum: "$amountMinor" } }),
    monthlyAggregate(orders, "paidAt", paidMatch, buckets, { value: { $sum: 1 } }),
    orders.find({ sellerId: id }).sort({ createdAt: -1 }).limit(5).toArray(),
    orders
      .aggregate([
        { $match: paidMatch },
        { $group: { _id: "$listingId", sales: { $sum: 1 }, revenueMinor: { $sum: "$amountMinor" } } },
        { $sort: { revenueMinor: -1 } },
        { $limit: 5 },
        {
          $lookup: {
            from: "listings",
            localField: "_id",
            foreignField: "_id",
            as: "listing",
          },
        },
        { $unwind: { path: "$listing", preserveNullAndEmptyArrays: true } },
        {
          $project: {
            _id: 0,
            listingId: { $toString: "$_id" },
            title: { $ifNull: ["$listing.title", "Listing"] },
            sales: 1,
            revenueMinor: 1,
          },
        },
      ])
      .toArray(),
  ]);

  const listingCounts = { pending: 0, approved: 0, rejected: 0, sold: 0 };
  for (const row of listingByStatus) {
    if (row._id in listingCounts) listingCounts[row._id] = row.count;
  }
  const totalListings = Object.values(listingCounts).reduce((a, b) => a + b, 0);
  const orderCounts = { pending: 0, confirmed: 0, shipped: 0, delivered: 0, cancelled: 0, refunded: 0 };
  for (const row of orderByStatus) if (row._id in orderCounts) orderCounts[row._id] = row.count;
  const revenueRow = paidRevenue[0] || { totalMinor: 0, count: 0 };

  const recentOrders = await hydrateOrders(db, recentOrderDocs, {
    viewer: { id, role: "seller", sellerStatus: "approved" },
  });

  return {
    currency,
    generatedAt: now.toISOString(),
    listings: {
      total: totalListings,
      active: listingCounts.approved,
      pending: listingCounts.pending,
      rejected: listingCounts.rejected,
      sold: listingCounts.sold,
      totalViews: totalViewsRow[0]?.views || 0,
    },
    orders: { total: Object.values(orderCounts).reduce((a, b) => a + b, 0), ...orderCounts },
    revenue: {
      totalMinor: revenueRow.totalMinor || 0,
      total: money(revenueRow.totalMinor, currency),
      paidOrders: revenueRow.count || 0,
    },
    pendingShipments,
    charts: {
      monthlyRevenue: zeroFilledSeries(monthlyRevenue, buckets).map((p) => ({
        month: p.month,
        label: p.label,
        valueMinor: p.value,
        value: money(p.value, currency),
      })),
      monthlySales: zeroFilledSeries(monthlySales, buckets),
      topListings: topListings.map((t) => ({
        listingId: t.listingId,
        title: t.title,
        sales: t.sales,
        revenueMinor: t.revenueMinor,
        revenue: money(t.revenueMinor, currency),
      })),
    },
    recentOrders,
  };
}

/* ------------------------------- Buyer ------------------------------- */

export async function getBuyerOverview(db, userId) {
  const now = new Date();
  const id = String(userId);
  const currency = env.platformCurrency;
  const orders = db.collection("orders");

  const userOid = tryObjectId(id);
  const [orderByStatus, paidRow, wishlistDoc, recentOrderDocs, recentReviewDocs] = await Promise.all([
    orders.aggregate([{ $match: { buyerId: id } }, { $group: { _id: "$status", count: { $sum: 1 } } }]).toArray(),
    orders
      .aggregate([
        {
          $match: {
            buyerId: id,
            paymentStatus: "paid",
            status: { $in: ["confirmed", "shipped", "delivered"] },
          },
        },
        { $group: { _id: null, totalMinor: { $sum: "$amountMinor" }, count: { $sum: 1 } } },
      ])
      .toArray(),
    userOid ? db.collection("users").findOne({ _id: userOid }, { projection: { wishlist: 1 } }) : null,
    orders.find({ buyerId: id }).sort({ createdAt: -1 }).limit(5).toArray(),
    db.collection("reviews").find({ reviewerId: id }).sort({ createdAt: -1 }).limit(3).toArray(),
  ]);

  const orderCounts = { pending: 0, confirmed: 0, shipped: 0, delivered: 0, cancelled: 0, refunded: 0 };
  for (const row of orderByStatus) if (row._id in orderCounts) orderCounts[row._id] = row.count;

  const recentOrders = await hydrateOrders(db, recentOrderDocs, {
    viewer: { id, role: "user" },
  });

  const reviewOrderIds = recentReviewDocs.map((r) => r.orderId);
  const reviewOrders = reviewOrderIds.length
    ? await db
        .collection("orders")
        .find({ _id: { $in: reviewOrderIds } }, { projection: { orderNumber: 1, listingSnapshot: 1 } })
        .toArray()
    : [];
  const reviewOrderMap = new Map(reviewOrders.map((o) => [String(o._id), o]));

  return {
    currency,
    generatedAt: now.toISOString(),
    orders: { total: Object.values(orderCounts).reduce((a, b) => a + b, 0), ...orderCounts },
    spending: {
      totalMinor: paidRow[0]?.totalMinor || 0,
      total: money(paidRow[0]?.totalMinor, currency),
      paidOrders: paidRow[0]?.count || 0,
    },
    wishlistCount: Array.isArray(wishlistDoc?.wishlist) ? wishlistDoc.wishlist.length : 0,
    recentOrders,
    recentReviews: recentReviewDocs.map((doc) => {
      const order = reviewOrderMap.get(String(doc.orderId));
      return serializeReview(doc, {
        orderNumber: order?.orderNumber || null,
        listingTitle: order?.listingSnapshot?.title || null,
      });
    }),
  };
}
