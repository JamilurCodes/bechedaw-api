import { Router } from "express";
import verifyToken from "../../middleware/verifyToken.js";
import { requireAdmin } from "../../middleware/roles.js";
import { uploadLimiter, writeLimiter } from "../../middleware/rateLimit.js";
import {
  adminApproveApplicationHandler,
  adminApproveSellerHandler,
  adminDownloadDocumentHandler,
  adminGetApplicationHandler,
  adminListApplicationsHandler,
  adminListSellersHandler,
  adminPromoteSellerHandler,
  adminRejectApplicationHandler,
  adminRejectSellerHandler,
  getMyApplicationHandler,
  submitApplicationHandler,
} from "./controller.js";

/** Applicant routes mounted at /api/seller-applications */
export const sellerApplicationsRouter = Router();
sellerApplicationsRouter.use(verifyToken);
sellerApplicationsRouter.get("/me", getMyApplicationHandler);
sellerApplicationsRouter.post("/", uploadLimiter, submitApplicationHandler);

/** Admin application review mounted at /api/admin/seller-applications */
export const adminApplicationsRouter = Router();
adminApplicationsRouter.use(verifyToken, requireAdmin);
adminApplicationsRouter.get("/", adminListApplicationsHandler);
adminApplicationsRouter.get("/:id", adminGetApplicationHandler);
adminApplicationsRouter.get("/:id/document", adminDownloadDocumentHandler);
adminApplicationsRouter.post("/:id/approve", writeLimiter, adminApproveApplicationHandler);
adminApplicationsRouter.post("/:id/reject", writeLimiter, adminRejectApplicationHandler);

/** Admin seller-account management mounted at /api/admin/sellers */
export const adminSellersRouter = Router();
adminSellersRouter.use(verifyToken, requireAdmin);
adminSellersRouter.get("/", adminListSellersHandler);
adminSellersRouter.post("/:userId/approve", writeLimiter, adminApproveSellerHandler);
adminSellersRouter.post("/:userId/reject", writeLimiter, adminRejectSellerHandler);
adminSellersRouter.post("/:userId/make-seller", writeLimiter, adminPromoteSellerHandler);
