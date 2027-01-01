import { badRequest, conflict, notFound } from "../../lib/errors.js";
import { fromMinorUnits, assertPlatformCurrency, toMinorUnits } from "../../lib/currency.js";
import { isAbortError } from "../../lib/abort.js";
import { tryObjectId } from "../../lib/ids.js";
import { LISTING_LIMITS, NOTIFICATION_TYPES } from "../../lib/constants.js";
import {
  buildListingFilter,
  buildPageMeta,
  findListingsPage,
  isReservationActive,
} from "./repository.js";
import { hydrateListing, hydrateListings } from "./serializer.js";
import { createNotification } from "../../services/notificationService.js";
import { sendListingStatusEmail } from "../../services/emailService.js";

const listings = (db) => db.collection("listings");

async function findUserContact(db, userId) {
  const oid = tryObjectId(userId);
  if (!oid) return null;
  return db
    .collection("users")
    .findOne({ _id: oid }, { projection: { name: 1, email: 1 } });
}

export async function searchPublicListings(db, rawQuery = {}, { signal } = {}) {
  let filterInfo;
  try {
    filterInfo = await buildListingFilter(db, rawQuery, { admin: false, signal });
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw error;
    throw badRequest(error.message, "INVALID_SEARCH");
  }
  const { docs, total } = await findListingsPage(db, filterInfo, { signal });
  const items = await hydrateListings(db, docs, { signal });
  return {
    items,
    meta: buildPageMeta({ page: filterInfo.page, limit: filterInfo.limit, total }),
    sort: filterInfo.sortKey,
  };
}

/** Public listing detail. Only approved or sold, non-archived listings are visible. */
export async function getPublicListing(db, id) {
  const oid = tryObjectId(id);
  if (!oid) throw notFound("Listing not found");

  const incremented = await listings(db).findOneAndUpdate(
    { _id: oid, status: "approved", archivedAt: null },
    { $inc: { views: 1 } },
    { returnDocument: "after" },
  );
  let doc = incremented;
  if (!doc) {
    doc = await listings(db).findOne({
      _id: oid,
      status: { $in: ["approved", "sold"] },
      archivedAt: null,
    });
  }
  if (!doc) throw notFound("Listing not found");
  return hydrateListing(db, doc);
}

export async function getPublicFilterFacets(db) {
  const publicMatch = { status: "approved", archivedAt: null };
  const [locations, priceRange, conditions] = await Promise.all([
    db
      .collection("listings")
      .aggregate([
        { $match: publicMatch },
        { $group: { _id: "$location", count: { $sum: 1 } } },
        { $sort: { count: -1, _id: 1 } },
        { $limit: 40 },
      ])
      .toArray(),
    db
      .collection("listings")
      .aggregate([
        { $match: publicMatch },
        {
          $group: {
            _id: null,
            minMinor: { $min: "$priceMinor" },
            maxMinor: { $max: "$priceMinor" },
          },
        },
      ])
      .toArray(),
    db
      .collection("listings")
      .aggregate([
        { $match: publicMatch },
        { $group: { _id: "$condition", count: { $sum: 1 } } },
      ])
      .toArray(),
  ]);

  const range = priceRange[0] || { minMinor: 0, maxMinor: 0 };
  return {
    locations: locations.map((l) => ({ location: l._id, count: l.count })),
    conditions: conditions.map((c) => ({ condition: c._id, count: c.count })),
    priceRange: {
      min: fromMinorUnits(range.minMinor || 0),
      max: fromMinorUnits(range.maxMinor || 0),
    },
  };
}

function normalizeListingInput(input) {
  const out = {};
  if (input.title !== undefined) out.title = input.title;
  if (input.description !== undefined) out.description = input.description;
  if (input.condition !== undefined) out.condition = input.condition;
  if (input.location !== undefined) out.location = input.location;
  if (input.images !== undefined) out.images = input.images;
  if (input.price !== undefined) {
    const currency = assertPlatformCurrency(input.currency);
    out.priceMinor = toMinorUnits(input.price, currency);
    const maxMinor = toMinorUnits(LISTING_LIMITS.maxPriceMajor, currency);
    if (out.priceMinor > maxMinor) throw badRequest("Price exceeds the maximum allowed", "INVALID_PRICE");
    out.currency = currency;
  } else if (input.currency !== undefined) {
    assertPlatformCurrency(input.currency);
  }
  return out;
}

async function resolveCategoryOrThrow(db, categoryId) {
  const oid = tryObjectId(categoryId);
  if (!oid) throw badRequest("Invalid category", "INVALID_CATEGORY");
  const category = await db.collection("categories").findOne({ _id: oid, isActive: true });
  if (!category) throw badRequest("Selected category does not exist or is inactive", "INVALID_CATEGORY");
  return category._id;
}

export async function createListing(db, seller, input) {
  const fields = normalizeListingInput(input);
  const categoryId = await resolveCategoryOrThrow(db, input.categoryId);
  const now = new Date();
  const doc = {
    title: fields.title,
    description: fields.description,
    images: fields.images,
    priceMinor: fields.priceMinor,
    currency: fields.currency,
    categoryId,
    condition: fields.condition,
    location: fields.location,
    sellerId: String(seller.id),
    status: "pending",
    moderationNote: "",
    isFeatured: false,
    views: 0,
    archivedAt: null,
    soldAt: null,
    soldTo: null,
    soldOrderId: null,
    reservation: null,
    createdAt: now,
    updatedAt: now,
  };
  const result = await listings(db).insertOne(doc);
  return hydrateListing(db, { ...doc, _id: result.insertedId });
}

export async function listSellerListings(db, sellerId, rawQuery = {}) {
  const filter = { sellerId: String(sellerId), archivedAt: null };
  const status = String(rawQuery.status ?? "");
  if (status) {
    if (!["pending", "approved", "rejected", "sold"].includes(status)) {
      throw badRequest("Invalid status filter");
    }
    filter.status = status;
  }
  const page = Math.max(1, Number.parseInt(String(rawQuery.page ?? "1"), 10) || 1);
  const limit = Math.min(48, Math.max(1, Number.parseInt(String(rawQuery.limit ?? "24"), 10) || 24));
  const [docs, total, groups] = await Promise.all([
    listings(db)
      .find(filter)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .toArray(),
    listings(db).countDocuments(filter),
    listings(db)
      .aggregate([
        { $match: { sellerId: String(sellerId), archivedAt: null } },
        { $group: { _id: "$status", count: { $sum: 1 }, views: { $sum: "$views" } } },
      ])
      .toArray(),
  ]);
  const counts = { pending: 0, approved: 0, rejected: 0, sold: 0 };
  for (const g of groups) {
    if (g._id in counts) counts[g._id] = g.count;
  }
  const items = await hydrateListings(db, docs, { admin: true });
  return {
    items,
    meta: buildPageMeta({ page, limit, total }),
    counts,
  };
}

export async function getSellerListing(db, sellerId, id) {
  const oid = tryObjectId(id);
  if (!oid) throw notFound("Listing not found");
  const doc = await listings(db).findOne({ _id: oid, sellerId: String(sellerId) });
  if (!doc) throw notFound("Listing not found");
  return hydrateListing(db, doc, { admin: true });
}

export async function updateSellerListing(db, seller, id, input) {
  const oid = tryObjectId(id);
  if (!oid) throw notFound("Listing not found");
  const existing = await listings(db).findOne({ _id: oid, sellerId: String(seller.id) });
  if (!existing) throw notFound("Listing not found");
  if (existing.archivedAt) throw conflict("Archived listings cannot be edited");
  if (existing.status === "sold") throw conflict("Sold listings cannot be edited");
  if (isReservationActive(existing)) {
    throw conflict("This listing is currently in checkout and cannot be edited right now");
  }

  const fields = normalizeListingInput(input);
  const update = { ...fields };
  if (input.categoryId !== undefined) {
    update.categoryId = await resolveCategoryOrThrow(db, input.categoryId);
  }
  if (Object.keys(update).length === 0) throw badRequest("No valid fields provided to update");

  // Any material edit requires a fresh moderation pass.
  update.status = "pending";
  update.moderationNote = "";
  update.isFeatured = false;
  update.updatedAt = new Date();

  const doc = await listings(db).findOneAndUpdate(
    { _id: oid, sellerId: String(seller.id), archivedAt: null, status: { $ne: "sold" } },
    { $set: update },
    { returnDocument: "after" },
  );
  if (!doc) throw conflict("Listing could not be updated because its state changed");
  return hydrateListing(db, doc, { admin: true });
}

export async function archiveSellerListing(db, seller, id) {
  const oid = tryObjectId(id);
  if (!oid) throw notFound("Listing not found");
  const existing = await listings(db).findOne({ _id: oid, sellerId: String(seller.id) });
  if (!existing) throw notFound("Listing not found");
  if (existing.archivedAt) return { id: String(existing._id), archived: true };
  if (existing.status === "sold") {
    throw conflict("Sold listings are kept for order history and cannot be deleted");
  }
  if (isReservationActive(existing)) {
    throw conflict("This listing is currently in checkout and cannot be deleted right now");
  }
  const now = new Date();
  const result = await listings(db).updateOne(
    {
      _id: oid,
      sellerId: String(seller.id),
      archivedAt: null,
      status: { $ne: "sold" },
    },
    { $set: { archivedAt: now, updatedAt: now } },
  );
  if (result.modifiedCount === 0) throw conflict("Listing could not be deleted because its state changed");
  return { id: String(oid), archived: true };
}

/* ------------------------------- Admin ------------------------------- */

export async function adminListListings(db, rawQuery = {}) {
  let filterInfo;
  try {
    filterInfo = await buildListingFilter(db, rawQuery, { admin: true });
  } catch (error) {
    throw badRequest(error.message, "INVALID_SEARCH");
  }
  const { docs, total } = await findListingsPage(db, filterInfo);
  const items = await hydrateListings(db, docs, { admin: true });
  return {
    items,
    meta: buildPageMeta({ page: filterInfo.page, limit: filterInfo.limit, total }),
  };
}

async function loadListingForAdmin(db, id) {
  const oid = tryObjectId(id);
  if (!oid) throw notFound("Listing not found");
  const doc = await listings(db).findOne({ _id: oid });
  if (!doc) throw notFound("Listing not found");
  return doc;
}

async function notifySellerListing(db, sellerId, listing, status, note = "") {
  const approved = status === "approved";
  const rejected = status === "rejected";
  const title = approved ? "Listing approved" : rejected ? "Listing rejected" : "Listing updated";
  const message = approved
    ? `Your listing "${listing.title}" is now live on Bechedaw.`
    : rejected
      ? `Your listing "${listing.title}" was not approved.${note ? ` Note: ${note}` : ""}`
      : `Your listing "${listing.title}" was removed by a moderator.${note ? ` Note: ${note}` : ""}`;
  await createNotification(db, {
    recipientId: sellerId,
    type: rejected ? NOTIFICATION_TYPES.LISTING_REJECTED : NOTIFICATION_TYPES.LISTING_APPROVED,
    title,
    message,
    link: approved ? `/listings/${listing._id}` : "/dashboard/seller/listings",
    relatedIds: { listingId: String(listing._id) },
  });
  const user = await findUserContact(db, sellerId);
  if (user?.email) {
    await sendListingStatusEmail({
      to: user.email,
      name: user.name,
      listingTitle: listing.title,
      status: rejected ? "rejected" : "approved",
      note,
    });
  }
}

export async function moderateListing(db, admin, id, { status, note = "" }) {
  if (!["approved", "rejected", "pending"].includes(status)) {
    throw badRequest("Moderation status must be approved, rejected or pending");
  }
  const existing = await loadListingForAdmin(db, id);
  if (existing.archivedAt) throw conflict("Archived listings cannot be moderated");
  if (existing.status === "sold") throw conflict("Sold listings cannot be moderated");
  if (status === "approved" && existing.status === "approved") {
    throw conflict("Listing is already approved");
  }
  if (status === "rejected" && existing.status === "rejected") {
    throw conflict("Listing is already rejected");
  }
  if (status !== "approved" && isReservationActive(existing)) {
    throw conflict("A buyer is currently checking out this listing. Wait for the reservation to end.");
  }
  const now = new Date();
  const set = { status, moderationNote: note || "", updatedAt: now };
  if (status === "rejected") set.isFeatured = false;
  const doc = await listings(db).findOneAndUpdate(
    { _id: existing._id, status: existing.status, archivedAt: null },
    { $set: set },
    { returnDocument: "after" },
  );
  if (!doc) throw conflict("Listing state changed, please retry");
  await notifySellerListing(db, existing.sellerId, doc, status, note);
  return hydrateListing(db, doc, { admin: true });
}

export async function setListingFeatured(db, id, featured) {
  const existing = await loadListingForAdmin(db, id);
  if (existing.archivedAt) throw conflict("Archived listings cannot be featured");
  if (existing.status !== "approved") throw conflict("Only approved, available listings can be featured");
  const doc = await listings(db).findOneAndUpdate(
    { _id: existing._id, status: "approved", archivedAt: null },
    { $set: { isFeatured: Boolean(featured), updatedAt: new Date() } },
    { returnDocument: "after" },
  );
  if (!doc) throw conflict("Listing state changed, please retry");
  return hydrateListing(db, doc, { admin: true });
}

export async function removeListingAsAdmin(db, admin, id, { note = "" } = {}) {
  const existing = await loadListingForAdmin(db, id);
  if (existing.archivedAt) throw conflict("Listing is already removed");
  if (existing.status === "sold") throw conflict("Sold listings are kept for order and payment history");
  if (isReservationActive(existing)) {
    throw conflict("A buyer is currently checking out this listing. Wait for the reservation to end.");
  }
  const now = new Date();
  const doc = await listings(db).findOneAndUpdate(
    { _id: existing._id, archivedAt: null, status: { $ne: "sold" } },
    { $set: { archivedAt: now, moderationNote: note || "Removed by moderator", isFeatured: false, updatedAt: now } },
    { returnDocument: "after" },
  );
  if (!doc) throw conflict("Listing state changed, please retry");
  await notifySellerListing(db, existing.sellerId, doc, "removed", note);
  return { id: String(existing._id), archived: true };
}
