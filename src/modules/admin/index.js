import { Router } from "express";
import verifyToken from "../../middleware/verifyToken.js";
import { requireAdmin } from "../../middleware/roles.js";
import { asyncHandler } from "../../lib/errors.js";
import { parsePagination } from "../../lib/validate.js";
import { adminCategoriesRouter } from "../categories/routes.js";
import { adminListingsRouter } from "../listings/routes.js";
import { adminOrdersRouter, adminTransactionsRouter } from "../payments/routes.js";
import { adminReviewsRouter } from "../reviews/routes.js";
import { adminApplicationsRouter, adminSellersRouter } from "../sellerApplications/routes.js";
import adminUsersRouter from "./users.js";

/** All admin routers are mounted at /api/admin/* — every one enforces admin auth. */
export const adminRouter = Router();

adminRouter.use("/users", adminUsersRouter);
adminRouter.use("/seller-applications", adminApplicationsRouter);
adminRouter.use("/sellers", adminSellersRouter);
adminRouter.use("/listings", adminListingsRouter);
adminRouter.use("/categories", adminCategoriesRouter);
adminRouter.use("/orders", adminOrdersRouter);
adminRouter.use("/transactions", adminTransactionsRouter);
adminRouter.use("/reviews", adminReviewsRouter);

/** Audit trail — read-only admin view of important decisions. */
const auditRouter = Router();
auditRouter.use(verifyToken, requireAdmin);
auditRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 20, maxLimit: 50 });
    const col = req.db.collection("auditLogs");
    const [docs, total] = await Promise.all([
      col.find({}).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
      col.countDocuments({}),
    ]);
    res.json({
      success: true,
      data: {
        items: docs.map((d) => ({
          id: String(d._id),
          adminId: d.adminId,
          action: d.action,
          entityType: d.entityType,
          entityId: d.entityId,
          details: d.details || {},
          createdAt: d.createdAt,
        })),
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
adminRouter.use("/audit-logs", auditRouter);
