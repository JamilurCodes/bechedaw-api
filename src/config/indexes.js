/**
 * Index management. Safe to run repeatedly: createIndex is idempotent.
 * Unique indexes are only created after checking for duplicate data — when
 * duplicates exist we skip the index and report a remediation path instead of
 * deleting or mutating production data.
 */

const INDEX_SPECS = [
  // Users (owned by Better Auth, indexed for app lookups)
  { collection: "users", name: "users_email_unique", keys: { email: 1 }, unique: true, dedupe: { field: "email" } },
  { collection: "users", name: "users_role_status", keys: { role: 1, sellerStatus: 1 } },

  // Categories
  { collection: "categories", name: "categories_slug_unique", keys: { slug: 1 }, unique: true, dedupe: { field: "slug" } },
  { collection: "categories", name: "categories_active", keys: { isActive: 1 } },

  // Listings
  { collection: "listings", name: "listings_public_created", keys: { status: 1, archivedAt: 1, createdAt: -1 } },
  { collection: "listings", name: "listings_status_category_price", keys: { status: 1, categoryId: 1, priceMinor: 1 } },
  { collection: "listings", name: "listings_status_condition", keys: { status: 1, condition: 1 } },
  { collection: "listings", name: "listings_status_location", keys: { status: 1, location: 1 } },
  { collection: "listings", name: "listings_status_featured", keys: { status: 1, isFeatured: 1, createdAt: -1 } },
  { collection: "listings", name: "listings_status_views", keys: { status: 1, views: -1 } },
  { collection: "listings", name: "listings_seller_created", keys: { sellerId: 1, createdAt: -1 } },

  // Orders
  { collection: "orders", name: "orders_orderNumber_unique", keys: { orderNumber: 1 }, unique: true, dedupe: { field: "orderNumber" } },
  { collection: "orders", name: "orders_buyer_created", keys: { buyerId: 1, createdAt: -1 } },
  { collection: "orders", name: "orders_seller_created", keys: { sellerId: 1, createdAt: -1 } },
  { collection: "orders", name: "orders_listing_status", keys: { listingId: 1, status: 1 } },
  { collection: "orders", name: "orders_status_payment", keys: { status: 1, paymentStatus: 1 } },
  { collection: "orders", name: "orders_created", keys: { createdAt: -1 } },
  { collection: "orders", name: "orders_buyer_listing_status", keys: { buyerId: 1, listingId: 1, status: 1 } },

  // Payments
  {
    collection: "payments",
    name: "payments_checkoutSessionId_unique",
    keys: { checkoutSessionId: 1 },
    unique: true,
    partialFilterExpression: { checkoutSessionId: { $type: "string" } },
    dedupe: { field: "checkoutSessionId", requireType: "string" },
  },
  {
    collection: "payments",
    name: "payments_transactionId_unique",
    keys: { transactionId: 1 },
    unique: true,
    partialFilterExpression: { transactionId: { $type: "string" } },
    dedupe: { field: "transactionId", requireType: "string" },
  },
  { collection: "payments", name: "payments_order_created", keys: { orderId: 1, createdAt: -1 } },
  { collection: "payments", name: "payments_status_created", keys: { status: 1, createdAt: -1 } },

  // Reviews
  { collection: "reviews", name: "reviews_orderId_unique", keys: { orderId: 1 }, unique: true, dedupe: { field: "orderId" } },
  { collection: "reviews", name: "reviews_listing_created", keys: { listingId: 1, createdAt: -1 } },
  { collection: "reviews", name: "reviews_seller_created", keys: { sellerId: 1, createdAt: -1 } },

  // Seller applications — one pending application per user
  {
    collection: "sellerApplications",
    name: "sellerApplications_pending_user_unique",
    keys: { userId: 1 },
    unique: true,
    partialFilterExpression: { status: "pending" },
    dedupe: { field: "userId", filter: { status: "pending" } },
  },
  { collection: "sellerApplications", name: "sellerApplications_user_created", keys: { userId: 1, createdAt: -1 } },
  { collection: "sellerApplications", name: "sellerApplications_status_created", keys: { status: 1, createdAt: -1 } },

  // Notifications
  { collection: "notifications", name: "notifications_recipient_created", keys: { recipientId: 1, createdAt: -1 } },
  { collection: "notifications", name: "notifications_recipient_read", keys: { recipientId: 1, readAt: 1 } },

  // Audit log
  { collection: "auditLogs", name: "auditLogs_created", keys: { createdAt: -1 } },
  { collection: "auditLogs", name: "auditLogs_entity", keys: { entityType: 1, entityId: 1, createdAt: -1 } },

  // Private uploads
  { collection: "privateUploads", name: "privateUploads_owner_created", keys: { ownerId: 1, createdAt: -1 } },

  // Stripe webhook event idempotency + contact inbox
  { collection: "stripeWebhookEvents", name: "stripeWebhookEvents_eventId_unique", keys: { eventId: 1 }, unique: true },
  { collection: "stripeWebhookEvents", name: "stripeWebhookEvents_created", keys: { createdAt: -1 } },
  { collection: "contactMessages", name: "contactMessages_created", keys: { createdAt: -1 } },
  { collection: "contactMessages", name: "contactMessages_email_created", keys: { email: 1, createdAt: -1 } },
];

async function findDuplicates(db, spec) {
  const { field, filter = {}, requireType } = spec.dedupe;
  const match = { ...filter, [field]: { $exists: true, $ne: null } };
  if (requireType) match[field].$type = requireType;
  const rows = await db
    .collection(spec.collection)
    .aggregate([
      { $match: match },
      { $group: { _id: `$${field}`, count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
      { $limit: 5 },
    ])
    .toArray();
  return rows.map((row) => ({ value: String(row._id).slice(0, 80), count: row.count }));
}

export async function ensureIndexes(db, { logger = console } = {}) {
  const report = { created: [], skipped: [], duplicates: [] };

  for (const spec of INDEX_SPECS) {
    const options = { name: spec.name };
    if (spec.unique) options.unique = true;
    if (spec.partialFilterExpression) options.partialFilterExpression = spec.partialFilterExpression;

    try {
      if (spec.unique && spec.dedupe) {
        const duplicates = await findDuplicates(db, spec);
        if (duplicates.length > 0) {
          const message =
            `Cannot create unique index ${spec.name}: duplicate ${spec.dedupe.field} values found ` +
            `(e.g. ${duplicates.map((d) => `${d.value} ×${d.count}`).join(", ")}). ` +
            `Remediation: merge or remove the duplicate records manually, then rerun "npm run indexes".`;
          logger.error?.(`[indexes] ${message}`);
          report.skipped.push({ name: spec.name, reason: "duplicates", duplicates });
          continue;
        }
      }
      const existing = await db.collection(spec.collection).indexes().catch(() => []);
      const already = existing.some((idx) => idx.name === spec.name);
      await db.collection(spec.collection).createIndex(spec.keys, options);
      report.created.push({ name: spec.name, existed: already });
    } catch (error) {
      logger.error?.(`[indexes] Failed to create ${spec.name}: ${error.message}`);
      report.skipped.push({ name: spec.name, reason: error.message });
    }
  }

  return report;
}

export { INDEX_SPECS };
