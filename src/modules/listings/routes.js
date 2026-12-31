import { Router } from "express";
import verifyToken from "../../middleware/verifyToken.js";
import { requireAdmin, requireApprovedSeller } from "../../middleware/roles.js";
import { uploadLimiter, writeLimiter } from "../../middleware/rateLimit.js";
import {
  adminFeatureListingHandler,
  adminListListingsHandler,
  adminModerateListingHandler,
  adminRemoveListingHandler,
  getListingFacetsHandler,
  getListingHandler,
  searchListingsHandler,
  sellerCreateListingHandler,
  sellerDeleteListingHandler,
  sellerGetListingHandler,
  sellerListListingsHandler,
  sellerUpdateListingHandler,
} from "./controller.js";
import { listListingReviewsHandler } from "../reviews/controller.js";

/** Public listing routes mounted at /api/listings */
export const publicListingsRouter = Router();
publicListingsRouter.get("/", searchListingsHandler);
publicListingsRouter.get("/facets", getListingFacetsHandler);
publicListingsRouter.get("/:id/reviews", listListingReviewsHandler);
publicListingsRouter.get("/:id", getListingHandler);

/** Seller routes mounted at /api/seller/listings — approved sellers only */
export const sellerListingsRouter = Router();
sellerListingsRouter.use(verifyToken, requireApprovedSeller);
sellerListingsRouter.get("/", sellerListListingsHandler);
sellerListingsRouter.post("/", uploadLimiter, sellerCreateListingHandler);
sellerListingsRouter.get("/:id", sellerGetListingHandler);
sellerListingsRouter.patch("/:id", writeLimiter, sellerUpdateListingHandler);
sellerListingsRouter.delete("/:id", writeLimiter, sellerDeleteListingHandler);

/** Admin routes mounted at /api/admin/listings */
export const adminListingsRouter = Router();
adminListingsRouter.use(verifyToken, requireAdmin);
adminListingsRouter.get("/", adminListListingsHandler);
adminListingsRouter.patch("/:id/status", writeLimiter, adminModerateListingHandler);
adminListingsRouter.patch("/:id/feature", writeLimiter, adminFeatureListingHandler);
adminListingsRouter.delete("/:id", writeLimiter, adminRemoveListingHandler);
