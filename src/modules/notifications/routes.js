import { Router } from "express";
import verifyToken from "../../middleware/verifyToken.js";
import { asyncHandler, notFound } from "../../lib/errors.js";
import { tryObjectId } from "../../lib/ids.js";
import { parsePagination } from "../../lib/validate.js";
import { serializeNotification } from "../../services/notificationService.js";

/** Mounted at /api/notifications — every route is scoped to the authenticated recipient. */
const router = Router();
router.use(verifyToken);

router.get(
  "/",
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 20, maxLimit: 50 });
    const filter = { recipientId: req.user.id };
    if (String(req.query.unread ?? "") === "true") filter.readAt = null;
    const col = req.db.collection("notifications");
    const [docs, total, unread] = await Promise.all([
      col.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
      col.countDocuments(filter),
      col.countDocuments({ recipientId: req.user.id, readAt: null }),
    ]);
    res.json({
      success: true,
      data: {
        notifications: docs.map(serializeNotification),
        unreadCount: unread,
        meta: {
          page,
          pageSize: limit,
          total,
          totalPages: total === 0 ? 0 : Math.ceil(total / limit),
          hasPrev: page > 1,
          hasNext: page * limit < total,
        },
      },
    });
  }),
);

router.get(
  "/unread-count",
  asyncHandler(async (req, res) => {
    const unread = await req.db
      .collection("notifications")
      .countDocuments({ recipientId: req.user.id, readAt: null });
    res.json({ success: true, data: { unreadCount: unread } });
  }),
);

router.post(
  "/read-all",
  asyncHandler(async (req, res) => {
    const result = await req.db
      .collection("notifications")
      .updateMany({ recipientId: req.user.id, readAt: null }, { $set: { readAt: new Date() } });
    res.json({ success: true, data: { updated: result.modifiedCount } });
  }),
);

router.post(
  "/:id/read",
  asyncHandler(async (req, res) => {
    const oid = tryObjectId(req.params.id);
    if (!oid) throw notFound("Notification not found");
    const doc = await req.db.collection("notifications").findOneAndUpdate(
      { _id: oid, recipientId: req.user.id },
      { $set: { readAt: new Date() } },
      { returnDocument: "after" },
    );
    if (!doc) throw notFound("Notification not found");
    res.json({ success: true, data: { notification: serializeNotification(doc) } });
  }),
);

export default router;
