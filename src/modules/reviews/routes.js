import { Router } from "express";
import verifyToken from "../../middleware/verifyToken.js";
import { requireAdmin } from "../../middleware/roles.js";
import { writeLimiter } from "../../middleware/rateLimit.js";
import {
  adminDeleteReviewHandler,
  adminListReviewsHandler,
  createReviewHandler,
  listListingReviewsHandler,
  myReviewsHandler,
  recentReviewsHandler,
} from "./controller.js";

/** Mounted at /api/reviews */
export const reviewsRouter = Router();
reviewsRouter.get("/recent", recentReviewsHandler);
reviewsRouter.get("/listing/:listingId", listListingReviewsHandler);
reviewsRouter.post("/", verifyToken, writeLimiter, createReviewHandler);
reviewsRouter.get("/my", verifyToken, myReviewsHandler);

/** Mounted at /api/admin/reviews */
export const adminReviewsRouter = Router();
adminReviewsRouter.use(verifyToken, requireAdmin);
adminReviewsRouter.get("/", adminListReviewsHandler);
adminReviewsRouter.delete("/:id", writeLimiter, adminDeleteReviewHandler);
