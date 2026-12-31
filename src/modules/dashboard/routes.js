import { Router } from "express";
import verifyToken from "../../middleware/verifyToken.js";
import { requireAdmin, requireApprovedSeller } from "../../middleware/roles.js";
import { asyncHandler } from "../../lib/errors.js";
import { getAdminOverview, getBuyerOverview, getSellerOverview } from "./service.js";

/** Mounted at /api/dashboard */
const router = Router();
router.use(verifyToken);

router.get(
  "/buyer",
  asyncHandler(async (req, res) => {
    const overview = await getBuyerOverview(req.db, req.user.id);
    res.json({ success: true, data: overview });
  }),
);

router.get(
  "/seller",
  requireApprovedSeller,
  asyncHandler(async (req, res) => {
    const overview = await getSellerOverview(req.db, req.user.id);
    res.json({ success: true, data: overview });
  }),
);

router.get(
  "/admin",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const overview = await getAdminOverview(req.db);
    res.json({ success: true, data: overview });
  }),
);

export default router;
