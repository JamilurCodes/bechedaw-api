import { tryObjectId } from "../lib/ids.js";

/**
 * Persist an in-app notification. Never throws — notification delivery must not
 * break the business operation that triggered it.
 */
export async function createNotification(
  db,
  { recipientId, type, title, message, link = null, relatedIds = {} },
) {
  if (!recipientId) return null;
  try {
    const doc = {
      recipientId: String(recipientId),
      type,
      title,
      message,
      link,
      relatedIds,
      readAt: null,
      createdAt: new Date(),
    };
    const result = await db.collection("notifications").insertOne(doc);
    return { ...doc, _id: result.insertedId };
  } catch (error) {
    console.error(`[notifications] failed to create ${type}:`, error.message);
    return null;
  }
}

export async function createNotifications(db, items) {
  await Promise.all(items.filter(Boolean).map((item) => createNotification(db, item)));
}

export function serializeNotification(doc) {
  return {
    id: String(doc._id),
    type: doc.type,
    title: doc.title,
    message: doc.message,
    link: doc.link || null,
    relatedIds: doc.relatedIds || {},
    read: Boolean(doc.readAt),
    readAt: doc.readAt || null,
    createdAt: doc.createdAt,
  };
}

/** Audit trail for important admin decisions (no secrets). */
export async function logAudit(db, { adminId, action, entityType, entityId, details = {} }) {
  try {
    await db.collection("auditLogs").insertOne({
      adminId: adminId ? String(adminId) : null,
      action,
      entityType,
      entityId: entityId ? String(entityId) : null,
      details,
      createdAt: new Date(),
    });
  } catch (error) {
    console.error("[audit] failed to write audit log:", error.message);
  }
}

export { tryObjectId };
