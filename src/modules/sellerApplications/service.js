import { badRequest, conflict, forbidden, notFound } from "../../lib/errors.js";
import { tryObjectId } from "../../lib/ids.js";
import { escapeRegex, parsePagination } from "../../lib/validate.js";
import { APPLICATION_STATUSES, NOTIFICATION_TYPES, SELLER_STATUSES } from "../../lib/constants.js";
import { createNotification, logAudit } from "../../services/notificationService.js";
import { sendSellerAccountEmail, sendSellerApplicationEmail } from "../../services/emailService.js";
import { serializeUser } from "../users/service.js";

const applications = (db) => db.collection("sellerApplications");

export function serializeApplication(doc, { admin = false, upload = null, user = null } = {}) {
  const base = {
    id: String(doc._id),
    businessName: doc.businessName,
    businessDescription: doc.businessDescription || "",
    status: doc.status,
    reviewNote: doc.reviewNote || "",
    reviewedAt: doc.reviewedAt || null,
    createdAt: doc.createdAt || null,
    updatedAt: doc.updatedAt || null,
    document: upload
      ? { name: upload.originalName, mimeType: upload.mimeType, size: upload.size }
      : null,
  };
  if (!admin) return base;
  return {
    ...base,
    userId: doc.userId,
    reviewedBy: doc.reviewedBy || null,
    documentId: doc.documentId ? String(doc.documentId) : null,
    applicant: user
      ? {
          id: String(user._id),
          name: user.name || "",
          email: user.email || "",
          profileImage: user.image || null,
          role: user.role || "user",
          sellerStatus: user.sellerStatus || null,
          isBanned: Boolean(user.isBanned),
        }
      : null,
  };
}

async function hydrateApplications(db, docs, { admin = false } = {}) {
  if (!docs.length) return [];
  const documentIds = docs.map((d) => d.documentId).filter(Boolean);
  const userIds = [...new Set(docs.map((d) => d.userId).filter(Boolean))]
    .map((id) => tryObjectId(id))
    .filter(Boolean);
  const [uploads, users] = await Promise.all([
    documentIds.length
      ? db.collection("privateUploads").find({ _id: { $in: documentIds } }).toArray()
      : [],
    admin && userIds.length
      ? db.collection("users").find({ _id: { $in: userIds } }).toArray()
      : [],
  ]);
  const uploadMap = new Map(uploads.map((u) => [String(u._id), u]));
  const userMap = new Map(users.map((u) => [String(u._id), u]));
  return docs.map((doc) =>
    serializeApplication(doc, {
      admin,
      upload: uploadMap.get(String(doc.documentId)) || null,
      user: userMap.get(String(doc.userId)) || null,
    }),
  );
}

async function notifyApplicant(db, user, { approved, businessName, note = "" }) {
  if (!user) return;
  const type = approved
    ? NOTIFICATION_TYPES.SELLER_APPLICATION_APPROVED
    : NOTIFICATION_TYPES.SELLER_APPLICATION_REJECTED;
  await createNotification(db, {
    recipientId: String(user._id),
    type,
    title: approved ? "Seller application approved" : "Seller application update",
    message: approved
      ? `Your application for "${businessName}" was approved. You can now create listings.`
      : `Your application for "${businessName}" was not approved.${note ? ` Note: ${note}` : ""}`,
    link: approved ? "/dashboard/seller" : "/become-seller",
    relatedIds: { businessName },
  });
  if (user.email) {
    await sendSellerApplicationEmail({
      to: user.email,
      name: user.name || "there",
      status: approved ? "approved" : "rejected",
      businessName,
      note,
    });
  }
}

/* ---------------------------- Applicant ---------------------------- */

export async function submitApplication(db, authUser, input) {
  if (authUser.role === "seller") {
    throw conflict("Your account is already a seller account. Check your seller status page.", "ALREADY_SELLER");
  }
  if (authUser.role !== "user") {
    throw forbidden("Only buyer accounts can apply to become a seller", "ROLE_NOT_ELIGIBLE");
  }
  const existing = await applications(db).findOne({ userId: String(authUser.id), status: "pending" });
  if (existing) throw conflict("You already have a pending seller application", "APPLICATION_PENDING");

  const documentId = tryObjectId(input.documentId);
  if (!documentId) throw badRequest("A valid verification document is required", "INVALID_DOCUMENT");
  const upload = await db.collection("privateUploads").findOne({
    _id: documentId,
    ownerId: String(authUser.id),
    purpose: "seller-document",
  });
  if (!upload) {
    throw badRequest("Verification document not found. Please upload it again.", "INVALID_DOCUMENT");
  }

  const now = new Date();
  const doc = {
    userId: String(authUser.id),
    businessName: input.businessName,
    businessDescription: input.businessDescription,
    documentId: upload._id,
    status: "pending",
    reviewedBy: null,
    reviewedAt: null,
    reviewNote: "",
    createdAt: now,
    updatedAt: now,
  };
  try {
    const result = await applications(db).insertOne(doc);
    return serializeApplication({ ...doc, _id: result.insertedId }, { upload });
  } catch (error) {
    if (error?.code === 11000) throw conflict("You already have a pending seller application", "APPLICATION_PENDING");
    throw error;
  }
}

export async function getMyApplication(db, userId) {
  const doc = await applications(db)
    .find({ userId: String(userId) })
    .sort({ createdAt: -1 })
    .limit(1)
    .next();
  if (!doc) return null;
  const [serialized] = await hydrateApplications(db, [doc]);
  return serialized;
}

/* ------------------------------ Admin ------------------------------ */

async function listByStatus(db, query, { admin }) {
  const filter = {};
  const status = String(query.status ?? "");
  if (status) {
    if (!APPLICATION_STATUSES.includes(status)) throw badRequest("Invalid application status filter");
    filter.status = status;
  }
  const { page, limit, skip } = parsePagination(query, { defaultLimit: 15, maxLimit: 50 });
  const q = String(query.q ?? "").trim().slice(0, 100);
  if (admin && q) {
    const rx = new RegExp(escapeRegex(q), "i");
    filter.$or = [{ businessName: rx }, { businessDescription: rx }];
  }
  const [docs, total, countRows] = await Promise.all([
    applications(db).find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
    applications(db).countDocuments(filter),
    applications(db)
      .aggregate([{ $group: { _id: "$status", count: { $sum: 1 } } }])
      .toArray(),
  ]);
  const counts = { pending: 0, approved: 0, rejected: 0 };
  for (const row of countRows) if (row._id in counts) counts[row._id] = row.count;
  return {
    items: await hydrateApplications(db, docs, { admin }),
    counts,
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

export async function listApplicationsAdmin(db, query) {
  return listByStatus(db, query, { admin: true });
}

export async function getApplicationAdmin(db, id) {
  const oid = tryObjectId(id);
  if (!oid) throw notFound("Application not found");
  const doc = await applications(db).findOne({ _id: oid });
  if (!doc) throw notFound("Application not found");
  const [serialized] = await hydrateApplications(db, [doc], { admin: true });
  return serialized;
}

export async function approveApplication(db, admin, id, { note = "" } = {}) {
  const oid = tryObjectId(id);
  if (!oid) throw notFound("Application not found");
  const app = await applications(db).findOne({ _id: oid });
  if (!app) throw notFound("Application not found");
  if (app.status !== "pending") throw conflict(`Only pending applications can be approved (current: ${app.status})`);

  const userOid = tryObjectId(app.userId);
  const user = userOid ? await db.collection("users").findOne({ _id: userOid }) : null;
  if (!user) throw notFound("Applicant account no longer exists");

  const now = new Date();
  const updated = await applications(db).findOneAndUpdate(
    { _id: oid, status: "pending" },
    { $set: { status: "approved", reviewedBy: String(admin.id), reviewedAt: now, reviewNote: note || "", updatedAt: now } },
    { returnDocument: "after" },
  );
  if (!updated) throw conflict("Application state changed, please retry");

  const set = {
    sellerStatus: "approved",
    businessName: app.businessName,
    businessDescription: app.businessDescription || "",
    updatedAt: now,
  };
  if (user.role !== "admin") set.role = "seller";
  await db.collection("users").updateOne({ _id: userOid }, { $set: set });

  await notifyApplicant(db, user, { approved: true, businessName: app.businessName, note });
  await logAudit(db, {
    adminId: admin.id,
    action: "seller_application.approve",
    entityType: "sellerApplication",
    entityId: String(oid),
    details: { businessName: app.businessName, userId: app.userId },
  });
  return getApplicationAdmin(db, id);
}

export async function rejectApplication(db, admin, id, { note }) {
  const oid = tryObjectId(id);
  if (!oid) throw notFound("Application not found");
  const app = await applications(db).findOne({ _id: oid });
  if (!app) throw notFound("Application not found");
  if (app.status !== "pending") throw conflict(`Only pending applications can be rejected (current: ${app.status})`);

  const now = new Date();
  const updated = await applications(db).findOneAndUpdate(
    { _id: oid, status: "pending" },
    { $set: { status: "rejected", reviewedBy: String(admin.id), reviewedAt: now, reviewNote: note, updatedAt: now } },
    { returnDocument: "after" },
  );
  if (!updated) throw conflict("Application state changed, please retry");

  const userOid = tryObjectId(app.userId);
  const user = userOid ? await db.collection("users").findOne({ _id: userOid }) : null;
  // Rejection leaves the applicant as a buyer.
  if (user && user.role === "user" && user.sellerStatus) {
    await db.collection("users").updateOne({ _id: userOid }, { $set: { sellerStatus: null, updatedAt: now } });
  }

  await notifyApplicant(db, user, { approved: false, businessName: app.businessName, note });
  await logAudit(db, {
    adminId: admin.id,
    action: "seller_application.reject",
    entityType: "sellerApplication",
    entityId: String(oid),
    details: { businessName: app.businessName, userId: app.userId, note },
  });
  return getApplicationAdmin(db, id);
}

export async function getApplicationDocument(db, id) {
  const oid = tryObjectId(id);
  if (!oid) throw notFound("Application not found");
  const app = await applications(db).findOne({ _id: oid });
  if (!app) throw notFound("Application not found");
  const upload = app.documentId
    ? await db.collection("privateUploads").findOne({ _id: app.documentId, ownerId: app.userId })
    : null;
  if (!upload) throw notFound("Verification document not found");
  return { application: app, upload };
}

/* ------------------------- Seller accounts ------------------------- */

export async function listSellerAccounts(db, query) {
  const filter = { role: "seller" };
  const status = String(query.sellerStatus ?? "");
  if (status) {
    if (!SELLER_STATUSES.includes(status)) throw badRequest("Invalid seller status filter");
    filter.sellerStatus = status;
  }
  const q = String(query.q ?? "").trim().slice(0, 100);
  if (q) {
    const rx = new RegExp(escapeRegex(q), "i");
    filter.$or = [{ name: rx }, { email: rx }, { businessName: rx }];
  }
  const { page, limit, skip } = parsePagination(query, { defaultLimit: 15, maxLimit: 50 });
  const [docs, total, rows] = await Promise.all([
    db.collection("users").find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
    db.collection("users").countDocuments(filter),
    db
      .collection("users")
      .aggregate([{ $match: { role: "seller" } }, { $group: { _id: "$sellerStatus", count: { $sum: 1 } } }])
      .toArray(),
  ]);
  const counts = { pending: 0, approved: 0, rejected: 0, unspecified: 0 };
  for (const row of rows) {
    if (row._id && row._id in counts) counts[row._id] = row.count;
    else if (!row._id) counts.unspecified = row.count;
  }
  return {
    items: docs.map(serializeUser),
    counts,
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

async function notifySellerAccount(db, user, { approved, note = "" }) {
  await createNotification(db, {
    recipientId: String(user._id),
    type: approved ? NOTIFICATION_TYPES.SELLER_APPROVED : NOTIFICATION_TYPES.SELLER_REJECTED,
    title: approved ? "Seller account approved" : "Seller account not approved",
    message: approved
      ? "Your seller account is approved. You can now create listings and manage sales."
      : `Your seller account was not approved.${note ? ` Note: ${note}` : ""}`,
    link: approved ? "/dashboard/seller" : "/dashboard/seller/status",
  });
  if (user.email) {
    await sendSellerAccountEmail({
      to: user.email,
      name: user.name || "there",
      status: approved ? "approved" : "rejected",
      note,
    });
  }
}

export async function approveSellerAccount(db, admin, userId, { note = "" } = {}) {
  const oid = tryObjectId(userId);
  if (!oid) throw notFound("Seller account not found");
  const user = await db.collection("users").findOne({ _id: oid });
  if (!user || user.role !== "seller") throw notFound("Seller account not found");
  if (user.sellerStatus === "approved") throw conflict("Seller account is already approved");
  const now = new Date();
  const updated = await db.collection("users").findOneAndUpdate(
    { _id: oid, role: "seller", sellerStatus: { $ne: "approved" } },
    { $set: { sellerStatus: "approved", updatedAt: now } },
    { returnDocument: "after" },
  );
  if (!updated) throw conflict("Seller account state changed, please retry");
  await notifySellerAccount(db, updated, { approved: true, note });
  await logAudit(db, {
    adminId: admin.id,
    action: "seller_account.approve",
    entityType: "user",
    entityId: String(oid),
    details: { note },
  });
  return serializeUser(updated);
}

export async function rejectSellerAccount(db, admin, userId, { note }) {
  const oid = tryObjectId(userId);
  if (!oid) throw notFound("Seller account not found");
  const user = await db.collection("users").findOne({ _id: oid });
  if (!user || user.role !== "seller") throw notFound("Seller account not found");
  if (user.sellerStatus !== "pending") {
    throw conflict("Only pending seller accounts can be rejected");
  }
  const now = new Date();
  const updated = await db.collection("users").findOneAndUpdate(
    { _id: oid, role: "seller", sellerStatus: "pending" },
    { $set: { sellerStatus: "rejected", updatedAt: now } },
    { returnDocument: "after" },
  );
  if (!updated) throw conflict("Seller account state changed, please retry");
  await notifySellerAccount(db, updated, { approved: false, note });
  await logAudit(db, {
    adminId: admin.id,
    action: "seller_account.reject",
    entityType: "user",
    entityId: String(oid),
    details: { note },
  });
  return serializeUser(updated);
}

export async function promoteBuyerToSeller(db, admin, userId, { businessName = "", note = "" } = {}) {
  const oid = tryObjectId(userId);
  if (!oid) throw notFound("User not found");
  const user = await db.collection("users").findOne({ _id: oid });
  if (!user) throw notFound("User not found");
  if (user.role !== "user") throw conflict("Only buyer accounts can be promoted to seller");
  if (user.isBanned) throw conflict("Banned users cannot be promoted to seller");
  const now = new Date();
  const updated = await db.collection("users").findOneAndUpdate(
    { _id: oid, role: "user", isBanned: { $ne: true } },
    {
      $set: {
        role: "seller",
        sellerStatus: "approved",
        businessName: businessName || user.businessName || user.name,
        updatedAt: now,
      },
    },
    { returnDocument: "after" },
  );
  if (!updated) throw conflict("User state changed, please retry");
  await createNotification(db, {
    recipientId: String(oid),
    type: NOTIFICATION_TYPES.SELLER_APPROVED,
    title: "You are now an approved seller",
    message: "An administrator approved your account as a seller. You can now create listings.",
    link: "/dashboard/seller",
  });
  if (updated.email) {
    await sendSellerAccountEmail({
      to: updated.email,
      name: updated.name || "there",
      status: "approved",
      note,
    });
  }
  await logAudit(db, {
    adminId: admin.id,
    action: "user.promote_seller",
    entityType: "user",
    entityId: String(oid),
    details: { businessName: updated.businessName, note },
  });
  return serializeUser(updated);
}
