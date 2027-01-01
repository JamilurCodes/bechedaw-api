import { tryObjectId } from "../../lib/ids.js";
import { throwIfAborted } from "../../lib/abort.js";
import { escapeRegex, parsePagination } from "../../lib/validate.js";
import {
  LISTING_CONDITIONS,
  LISTING_LIMITS,
  LISTING_SORTS,
  LISTING_STATUSES,
} from "../../lib/constants.js";

const listings = (db) => db.collection("listings");

export function listingsCollection(db) {
  return listings(db);
}

function priceParamToMinor(raw, name) {
  if (raw === undefined || raw === null || raw === "") return null;
  const value = String(raw).trim();
  if (!/^\d+(\.\d{1,2})?$/.test(value)) {
    throw new Error(`${name} must be a non-negative number with up to 2 decimals`);
  }
  const minor = Math.round(Number(value) * 100);
  if (!Number.isSafeInteger(minor) || minor < 0) throw new Error(`${name} is out of range`);
  return minor;
}

/**
 * Build a safe MongoDB query from validated search parameters.
 * Every value is validated against an allowlist or escaped — no raw input ever
 * reaches the query object.
 */
export async function buildListingFilter(db, query = {}, { admin = false, signal } = {}) {
  throwIfAborted(signal);
  const filter = {};
  const and = [];

  if (!admin) {
    filter.status = "approved";
    filter.archivedAt = null;
  } else {
    const status = query.status ? String(query.status) : "";
    if (status === "archived") {
      filter.archivedAt = { $ne: null };
    } else if (status) {
      if (!LISTING_STATUSES.includes(status)) throw new Error("Invalid listing status filter");
      filter.status = status;
      filter.archivedAt = null;
    }
  }

  // Keyword search across title and description (regex-escaped, length-capped).
  const q = String(query.q ?? "").trim().slice(0, LISTING_LIMITS.maxSearchLength);
  if (q) {
    const rx = new RegExp(escapeRegex(q), "i");
    and.push({ $or: [{ title: rx }, { description: rx }] });
  }

  // Category by id or slug.
  let emptyResult = false;
  const category = String(query.category ?? "").trim();
  if (category) {
    const oid = tryObjectId(category);
    if (oid) {
      filter.categoryId = oid;
    } else {
      const cat = await db
        .collection("categories")
        .findOne(
          { slug: category.toLowerCase() },
          { projection: { _id: 1 }, ...(signal ? { signal } : {}) },
        );
      if (cat) filter.categoryId = cat._id;
      else emptyResult = true;
    }
  }

  const minMinor = priceParamToMinor(query.minPrice, "minPrice");
  const maxMinor = priceParamToMinor(query.maxPrice, "maxPrice");
  if (minMinor !== null && maxMinor !== null && minMinor > maxMinor) {
    throw new Error("minPrice cannot be greater than maxPrice");
  }
  if (minMinor !== null || maxMinor !== null) {
    filter.priceMinor = {};
    if (minMinor !== null) filter.priceMinor.$gte = minMinor;
    if (maxMinor !== null) filter.priceMinor.$lte = maxMinor;
  }

  const condition = String(query.condition ?? "").trim();
  if (condition) {
    if (!LISTING_CONDITIONS.includes(condition)) throw new Error("Invalid condition filter");
    filter.condition = condition;
  }

  const location = String(query.location ?? "").trim().slice(0, 60);
  if (location) {
    filter.location = new RegExp(escapeRegex(location), "i");
  }

  if (String(query.featured ?? "") === "true") filter.isFeatured = true;
  else if (admin && String(query.featured ?? "") === "false") filter.isFeatured = { $ne: true };
  if (admin && query.sellerId) {
    const sellerId = String(query.sellerId);
    if (!tryObjectId(sellerId)) throw new Error("Invalid sellerId filter");
    filter.sellerId = sellerId;
  }

  const sortKey = String(query.sort ?? "newest");
  if (!Object.prototype.hasOwnProperty.call(LISTING_SORTS, sortKey)) {
    throw new Error("Invalid sort option");
  }

  const { page, limit, skip } = parsePagination(query, {
    defaultLimit: 12,
    maxLimit: LISTING_LIMITS.maxPageSize,
  });

  if (and.length) filter.$and = and;

  return { filter, sort: LISTING_SORTS[sortKey], sortKey, page, limit, skip, emptyResult };
}

export async function findListingsPage(db, { filter, sort, skip, limit, emptyResult }, { signal } = {}) {
  throwIfAborted(signal);
  if (emptyResult) {
    return { docs: [], total: 0 };
  }
  const findOptions = signal ? { signal } : undefined;
  const [docs, total] = await Promise.all([
    listings(db).find(filter, findOptions).sort(sort).skip(skip).limit(limit).toArray(),
    listings(db).countDocuments(filter, findOptions),
  ]);
  return { docs, total };
}

export function buildPageMeta({ page, limit, total }) {
  const totalPages = total === 0 ? 0 : Math.ceil(total / limit);
  return {
    page,
    pageSize: limit,
    limit,
    total,
    totalPages,
    hasPrev: page > 1 && totalPages > 0,
    hasNext: page < totalPages,
  };
}

export async function requireCategory(db, categoryId, { activeOnly = true } = {}) {
  const oid = tryObjectId(categoryId);
  if (!oid) return null;
  const category = await db.collection("categories").findOne({ _id: oid });
  if (!category) return null;
  if (activeOnly && !category.isActive) return null;
  return category;
}

export function isReservationActive(listing, now = new Date()) {
  return Boolean(
    listing?.reservation?.orderId &&
      listing.reservation.expiresAt &&
      new Date(listing.reservation.expiresAt).getTime() > now.getTime(),
  );
}
