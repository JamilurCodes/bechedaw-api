import { notFound } from "../../lib/errors.js";
import { tryObjectId } from "../../lib/ids.js";

export function serializeUser(doc) {
  return {
    id: String(doc._id),
    name: doc.name || "",
    email: doc.email || "",
    role: doc.role || "user",
    sellerStatus: doc.sellerStatus || null,
    profileImage: doc.image || doc.profileImage || null,
    phone: doc.phone || "",
    address: doc.address || "",
    businessName: doc.businessName || "",
    businessDescription: doc.businessDescription || "",
    isBanned: Boolean(doc.isBanned),
    emailVerified: Boolean(doc.emailVerified),
    wishlistCount: Array.isArray(doc.wishlist) ? doc.wishlist.length : 0,
    createdAt: doc.createdAt || null,
    updatedAt: doc.updatedAt || null,
  };
}

/** Safe public seller profile — never includes email, phone, address or auth data. */
export function serializePublicUser(doc) {
  if (!doc) return null;
  return {
    id: String(doc._id),
    name: doc.businessName || doc.name || "Bechedaw seller",
    contactName: doc.name || null,
    profileImage: doc.image || null,
    businessName: doc.businessName || null,
    verified: doc.role === "seller" && doc.sellerStatus === "approved" && !doc.isBanned,
    memberSince: doc.createdAt || null,
  };
}

export async function getUserDocById(db, userId) {
  const oid = tryObjectId(userId);
  if (!oid) return null;
  return db.collection("users").findOne({ _id: oid });
}

export async function getMe(db, authUser) {
  const doc = await getUserDocById(db, authUser.id);
  if (!doc) throw notFound("Account not found");
  return serializeUser(doc);
}

const PROFILE_FIELDS = new Set(["name", "profileImage", "phone", "address"]);

export async function updateProfile(db, authUser, input) {
  const set = { updatedAt: new Date() };
  if (input.name !== undefined) set.name = input.name;
  if (input.phone !== undefined) set.phone = input.phone;
  if (input.address !== undefined) set.address = input.address;
  if (input.profileImage !== undefined) {
    const image = input.profileImage || null;
    set.image = image;
    set.profileImage = image;
  }
  // Defensive: only allowlisted fields can ever be written here.
  for (const key of Object.keys(set)) {
    if (key !== "updatedAt" && !PROFILE_FIELDS.has(key)) delete set[key];
  }
  const oid = tryObjectId(authUser.id);
  if (!oid) throw notFound("Account not found");
  const doc = await db
    .collection("users")
    .findOneAndUpdate({ _id: oid }, { $set: set }, { returnDocument: "after" });
  if (!doc) throw notFound("Account not found");
  return serializeUser(doc);
}

/** Safe contact lookup for admin/order use. */
export async function getPublicContact(db, userId) {
  const doc = await getUserDocById(db, userId);
  if (!doc) return null;
  return {
    id: String(doc._id),
    name: doc.name || "",
    email: doc.email || "",
    profileImage: doc.image || null,
    businessName: doc.businessName || null,
  };
}
