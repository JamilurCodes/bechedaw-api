import { badRequest, conflict, notFound } from "../../lib/errors.js";
import { tryObjectId } from "../../lib/ids.js";

const categories = (db) => db.collection("categories");

export function slugify(value) {
  const slug = String(value || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return slug;
}

export function serializeCategory(doc, extra = {}) {
  return {
    id: String(doc._id),
    name: doc.name,
    slug: doc.slug,
    description: doc.description || "",
    image: doc.image || "",
    isActive: doc.isActive !== false,
    ...extra,
    createdAt: doc.createdAt || null,
    updatedAt: doc.updatedAt || null,
  };
}

async function listingCounts(db, match = {}) {
  const rows = await db
    .collection("listings")
    .aggregate([
      { $match: match },
      { $group: { _id: "$categoryId", count: { $sum: 1 } } },
    ])
    .toArray();
  return new Map(rows.map((r) => [String(r._id), r.count]));
}

/** Public categories: only active categories, with count of public approved listings. */
export async function listPublicCategories(db) {
  const [docs, counts] = await Promise.all([
    categories(db).find({ isActive: true }).sort({ name: 1 }).toArray(),
    listingCounts(db, { status: "approved", archivedAt: null }),
  ]);
  return docs.map((doc) => serializeCategory(doc, { listingCount: counts.get(String(doc._id)) || 0 }));
}

export async function getPublicCategoryBySlug(db, slug) {
  const clean = String(slug || "").trim().toLowerCase();
  if (!clean || clean.length > 60) throw notFound("Category not found");
  const doc = await categories(db).findOne({ slug: clean, isActive: true });
  if (!doc) throw notFound("Category not found");
  const listingCount = await db
    .collection("listings")
    .countDocuments({ categoryId: doc._id, status: "approved", archivedAt: null });
  return serializeCategory(doc, { listingCount });
}

export async function listAllCategoriesAdmin(db) {
  const docs = await categories(db).find({}).sort({ name: 1 }).toArray();
  const counts = await listingCounts(db, {});
  return docs.map((doc) =>
    serializeCategory(doc, { listingCount: counts.get(String(doc._id)) || 0 }),
  );
}

export async function createCategory(db, input) {
  const now = new Date();
  const slug = input.slug || slugify(input.name);
  if (!slug) throw badRequest("Category name must contain letters or numbers", "INVALID_SLUG");
  const existing = await categories(db).findOne({ slug });
  if (existing) throw conflict("A category with this slug already exists", "CATEGORY_EXISTS");
  const doc = {
    name: input.name,
    slug,
    description: input.description || "",
    image: input.image || "",
    isActive: input.isActive !== false,
    createdAt: now,
    updatedAt: now,
  };
  const result = await categories(db).insertOne(doc);
  return serializeCategory({ ...doc, _id: result.insertedId }, { listingCount: 0 });
}

export async function updateCategory(db, id, input) {
  const oid = tryObjectId(id);
  if (!oid) throw notFound("Category not found");
  const existing = await categories(db).findOne({ _id: oid });
  if (!existing) throw notFound("Category not found");

  const set = { updatedAt: new Date() };
  if (input.name !== undefined) set.name = input.name;
  if (input.description !== undefined) set.description = input.description;
  if (input.image !== undefined) set.image = input.image;
  if (input.isActive !== undefined) set.isActive = Boolean(input.isActive);
  if (input.slug !== undefined || input.name !== undefined) {
    const slug = input.slug || slugify(input.name ?? existing.name);
    if (!slug) throw badRequest("Category slug is invalid", "INVALID_SLUG");
    if (slug !== existing.slug) {
      const clash = await categories(db).findOne({ slug, _id: { $ne: oid } });
      if (clash) throw conflict("A category with this slug already exists", "CATEGORY_EXISTS");
    }
    set.slug = slug;
  }

  const doc = await categories(db).findOneAndUpdate(
    { _id: oid },
    { $set: set },
    { returnDocument: "after" },
  );
  const count = await db.collection("listings").countDocuments({ categoryId: oid });
  return serializeCategory(doc, { listingCount: count });
}

export async function deleteCategory(db, id) {
  const oid = tryObjectId(id);
  if (!oid) throw notFound("Category not found");
  const existing = await categories(db).findOne({ _id: oid });
  if (!existing) throw notFound("Category not found");
  const referenced = await db.collection("listings").countDocuments({ categoryId: oid });
  if (referenced > 0) {
    throw conflict(
      `This category is used by ${referenced} listing(s) and cannot be deleted. ` +
        "Deactivate it instead, or reassign those listings to another category first.",
      "CATEGORY_IN_USE",
    );
  }
  await categories(db).deleteOne({ _id: oid });
  return { id: String(oid), deleted: true };
}
