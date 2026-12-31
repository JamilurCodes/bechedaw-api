import { z } from "zod";
import { asyncHandler, badRequest } from "../../lib/errors.js";
import { validate } from "../../lib/validate.js";
import { objectIdString } from "../../lib/schemas.js";
import {
  createReview,
  deleteReviewAdmin,
  listListingReviews,
  listMyReviews,
  listRecentReviews,
  listReviewsAdmin,
} from "./service.js";

const createReviewSchema = z
  .object({
    orderId: objectIdString,
    rating: z.coerce.number().int("Rating must be a whole number").min(1, "Rating must be 1–5").max(5, "Rating must be 1–5"),
    comment: z.string().trim().min(3, "Please write a short review").max(1000),
  })
  .strict();

export const createReviewHandler = asyncHandler(async (req, res) => {
  const input = validate(createReviewSchema, req.body, "Review");
  const review = await createReview(req.db, req.user, input);
  res.status(201).json({ success: true, data: { review } });
});

export const myReviewsHandler = asyncHandler(async (req, res) => {
  const reviews = await listMyReviews(req.db, req.user.id);
  res.json({ success: true, data: { reviews } });
});

export const listListingReviewsHandler = asyncHandler(async (req, res) => {
  const result = await listListingReviews(req.db, req.params.id || req.params.listingId, req.query);
  res.json({ success: true, data: result });
});

export const recentReviewsHandler = asyncHandler(async (req, res) => {
  const reviews = await listRecentReviews(req.db, req.query);
  res.json({ success: true, data: { reviews } });
});

export const adminListReviewsHandler = asyncHandler(async (req, res) => {
  try {
    const result = await listReviewsAdmin(req.db, req.query);
    res.json({ success: true, data: result });
  } catch (error) {
    if (error instanceof Error && error.message === "Invalid rating filter") {
      throw badRequest(error.message);
    }
    throw error;
  }
});

export const adminDeleteReviewHandler = asyncHandler(async (req, res) => {
  const result = await deleteReviewAdmin(req.db, req.user, req.params.id);
  res.json({ success: true, data: result });
});
