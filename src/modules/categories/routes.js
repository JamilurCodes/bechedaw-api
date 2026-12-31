import { Router } from "express";
import verifyToken from "../../middleware/verifyToken.js";
import { requireAdmin } from "../../middleware/roles.js";
import { writeLimiter } from "../../middleware/rateLimit.js";
import {
  adminCreateCategoryHandler,
  adminDeleteCategoryHandler,
  adminListCategoriesHandler,
  adminUpdateCategoryHandler,
  getPublicCategoryHandler,
  listPublicCategoriesHandler,
} from "./controller.js";

/** Mounted at /api/categories */
export const publicCategoriesRouter = Router();
publicCategoriesRouter.get("/", listPublicCategoriesHandler);
publicCategoriesRouter.get("/:slug", getPublicCategoryHandler);

/** Mounted at /api/admin/categories */
export const adminCategoriesRouter = Router();
adminCategoriesRouter.use(verifyToken, requireAdmin);
adminCategoriesRouter.get("/", adminListCategoriesHandler);
adminCategoriesRouter.post("/", writeLimiter, adminCreateCategoryHandler);
adminCategoriesRouter.patch("/:id", writeLimiter, adminUpdateCategoryHandler);
adminCategoriesRouter.delete("/:id", writeLimiter, adminDeleteCategoryHandler);
