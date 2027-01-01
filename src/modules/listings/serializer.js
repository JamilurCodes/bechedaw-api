import { fromMinorUnits } from "../../lib/currency.js";
import { throwIfAborted } from "../../lib/abort.js";
import { tryObjectId } from "../../lib/ids.js";
import { isReservationActive } from "./repository.js";

/**
 * Hydrate listing documents with category, public seller info and review
 * ratings using a fixed number of batched queries (no N+1).
 */
export async function hydrateListings(db, docs, { admin = false, signal } = {}) {
  if (!docs.length) return [];
  throwIfAborted(signal);

  const categoryIds = [
    ...new Set(docs.map((d) => d.categoryId).filter(Boolean).map((id) => String(id))),
  ]
    .map((id) => tryObjectId(id))
    .filter(Boolean);
  const sellerIds = [...new Set(docs.map((d) => d.sellerId).filter(Boolean).map(String))];
  const sellerObjectIds = sellerIds.map((id) => tryObjectId(id)).filter(Boolean);
  const listingIds = docs.map((d) => d._id);

  const signalOptions = signal ? { signal } : undefined;
  const [categories, sellers, ratingRows] = await Promise.all([
    categoryIds.length
      ? db
          .collection("categories")
          .find({ _id: { $in: categoryIds } }, signalOptions)
          .toArray()
      : [],
    sellerObjectIds.length
      ? db
          .collection("users")
          .find(
            { _id: { $in: sellerObjectIds } },
            {
              projection: {
                name: 1,
                image: 1,
                businessName: 1,
                sellerStatus: 1,
                isBanned: 1,
                createdAt: 1,
              },
              ...(signal ? { signal } : {}),
            },
          )
          .toArray()
      : [],
    db
      .collection("reviews")
      .aggregate(
        [
          { $match: { listingId: { $in: listingIds } } },
          {
            $group: {
              _id: "$listingId",
              average: { $avg: "$rating" },
              count: { $sum: 1 },
            },
          },
        ],
        signalOptions,
      )
      .toArray(),
  ]);

  const categoryMap = new Map(categories.map((c) => [String(c._id), c]));
  const sellerMap = new Map(sellers.map((s) => [String(s._id), s]));
  const ratingMap = new Map(
    ratingRows.map((r) => [
      String(r._id),
      { average: Math.round((r.average || 0) * 10) / 10, count: r.count || 0 },
    ]),
  );

  return docs.map((doc) => {
    const category = categoryMap.get(String(doc.categoryId));
    const seller = sellerMap.get(String(doc.sellerId));
    const rating = ratingMap.get(String(doc._id)) || { average: 0, count: 0 };
    const currency = doc.currency || "BDT";

    const base = {
      id: String(doc._id),
      title: doc.title,
      description: doc.description,
      images: Array.isArray(doc.images) ? doc.images : [],
      priceMinor: doc.priceMinor,
      price: fromMinorUnits(doc.priceMinor, currency),
      currency,
      condition: doc.condition,
      category: category
        ? { id: String(category._id), name: category.name, slug: category.slug }
        : null,
      categoryId: doc.categoryId ? String(doc.categoryId) : null,
      location: doc.location,
      sellerId: doc.sellerId ? String(doc.sellerId) : null,
      seller: {
        id: doc.sellerId ? String(doc.sellerId) : null,
        name: seller?.businessName || seller?.name || "Bechedaw seller",
        contactName: seller?.name || null,
        profileImage: seller?.image || null,
        businessName: seller?.businessName || null,
        verified: Boolean(seller && seller.sellerStatus === "approved" && !seller.isBanned),
        memberSince: seller?.createdAt || null,
      },
      status: doc.status,
      isFeatured: Boolean(doc.isFeatured),
      views: doc.views || 0,
      rating,
      createdAt: doc.createdAt || null,
      updatedAt: doc.updatedAt || null,
      archived: Boolean(doc.archivedAt),
    };

    if (!admin) return base;

    return {
      ...base,
      moderationNote: doc.moderationNote || "",
      archivedAt: doc.archivedAt || null,
      soldAt: doc.soldAt || null,
      soldTo: doc.soldTo ? String(doc.soldTo) : null,
      reservation: isReservationActive(doc)
        ? { buyerId: doc.reservation.buyerId, expiresAt: doc.reservation.expiresAt }
        : null,
    };
  });
}

export async function hydrateListing(db, doc, options = {}) {
  const [result] = await hydrateListings(db, [doc], options);
  return result;
}

/** Minimal public listing projection sent to the AI model / assistant UI. */
export function serializeAssistantListing(listing) {
  return {
    id: listing.id,
    title: listing.title,
    price: listing.price,
    priceMinor: listing.priceMinor,
    currency: listing.currency,
    condition: listing.condition,
    location: listing.location,
    category: listing.category?.name || null,
    image: listing.images?.[0] || null,
    status: listing.status,
    available: listing.status === "approved",
    url: `/listings/${listing.id}`,
  };
}
