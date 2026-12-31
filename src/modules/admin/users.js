import { Router } from "express";
import { z } from "zod";
import verifyToken from "../../middleware/verifyToken.js";
import { requireAdmin } from "../../middleware/roles.js";
import { writeLimiter } from "../../middleware/rateLimit.js";
import { asyncHandler, badRequest, conflict, notFound } from "../../lib/errors.js";
import { tryObjectId } from "../../lib/ids.js";
import { escapeRegex, parsePagination, validate } from "../../lib/validate.js";
import { serializeUser } from "../users/service.js";
import { logAudit } from "../../services/notificationService.js";

const listQuerySchema = z.object({
  q: z.string().trim().max(100).optional().default(""),
  role: z.enum(["admin", "user", "seller"]).optional(),
  banned: z.enum(["true", "false"]).optional(),
  page: z.coerce.number().int().min(1).max(100000).optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
});

const banSchema = z
  .object({
    banned: z.boolean(),
    reason: z.string().trim().max(300).optional().default(""),
  })
  .strict();

/** Mounted at /api/admin/users — admin only, never returns auth secrets. */
const router = Router();
router.use(verifyToken, requireAdmin);

router.get(
  "/",
  asyncHandler(async (req, res) => {
    const query = validate(listQuerySchema, req.query, "Query");
    const filter = {};
    if (query.role) filter.role = query.role;
    if (query.banned) filter.isBanned = query.banned === "true";
    if (query.q) {
      const rx = new RegExp(escapeRegex(query.q), "i");
      filter.$or = [{ name: rx }, { email: rx }, { businessName: rx }];
    }
    const { page, limit, skip } = parsePagination(query, { defaultLimit: 15, maxLimit: 50 });
    const [docs, total, roleRows] = await Promise.all([
      req.db.collection("users").find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
      req.db.collection("users").countDocuments(filter),
      req.db.collection("users").aggregate([{ $group: { _id: "$role", count: { $sum: 1 } } }]).toArray(),
    ]);
    const counts = { admin: 0, user: 0, seller: 0 };
    for (const row of roleRows) if (row._id in counts) counts[row._id] = row.count;
    res.json({
      success: true,
      data: {
        users: docs.map(serializeUser),
        counts,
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
  "/:id",
  asyncHandler(async (req, res) => {
    const oid = tryObjectId(req.params.id);
    if (!oid) throw notFound("User not found");
    const user = await req.db.collection("users").findOne({ _id: oid });
    if (!user) throw notFound("User not found");
    const userId = String(oid);
    const [buyerOrders, sellerOrders, listings, applications, paidSpend] = await Promise.all([
      req.db.collection("orders").countDocuments({ buyerId: userId }),
      req.db.collection("orders").countDocuments({ sellerId: userId }),
      req.db.collection("listings").countDocuments({ sellerId: userId, archivedAt: null }),
      req.db.collection("sellerApplications").countDocuments({ userId }),
      req.db
        .collection("orders")
        .aggregate([
          { $match: { buyerId: userId, paymentStatus: "paid" } },
          { $group: { _id: null, totalMinor: { $sum: "$amountMinor" } } },
        ])
        .toArray(),
    ]);
    res.json({
      success: true,
      data: {
        user: serializeUser(user),
        stats: {
          buyerOrders,
          sellerOrders,
          listings,
          applications,
          totalSpentMinor: paidSpend[0]?.totalMinor || 0,
        },
      },
    });
  }),
);

router.patch(
  "/:id/ban",
  writeLimiter,
  asyncHandler(async (req, res) => {
    const input = validate(banSchema, req.body, "Ban request");
    const oid = tryObjectId(req.params.id);
    if (!oid) throw notFound("User not found");
    if (String(oid) === String(req.user.id)) throw conflict("You cannot ban your own account");
    const target = await req.db.collection("users").findOne({ _id: oid });
    if (!target) throw notFound("User not found");
    if (target.role === "admin") throw conflict("Admin accounts cannot be banned");
    if (input.banned && !input.reason) throw badRequest("Please provide a reason for banning this user");

    const now = new Date();
    const updated = await req.db.collection("users").findOneAndUpdate(
      { _id: oid, role: { $ne: "admin" } },
      {
        $set: {
          isBanned: input.banned,
          bannedReason: input.banned ? input.reason : null,
          bannedAt: input.banned ? now : null,
          updatedAt: now,
        },
      },
      { returnDocument: "after" },
    );
    if (!updated) throw conflict("User state changed, please retry");

    if (input.banned) {
      // Best-effort session revocation so the banned user cannot keep using a cookie session.
      try {
        await req.db.collection("sessions").deleteMany({ userId: oid });
      } catch (error) {
        console.warn(`[admin] could not revoke sessions: ${error.message}`);
      }
    }
    await logAudit(req.db, {
      adminId: req.user.id,
      action: input.banned ? "user.ban" : "user.unban",
      entityType: "user",
      entityId: String(oid),
      details: { reason: input.reason || "" },
    });
    res.json({ success: true, data: { user: serializeUser(updated) } });
  }),
);

export default router;
